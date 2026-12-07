import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { defaultMachineSettings } from '@agent-board/shared';
import type { MachineSettings, MachineSettingsOnBoard } from '@agent-board/shared';
import { BackendError } from '../backend/backend.mts';
import { UsageError } from '../cli.mts';
import { readBoardSettingsState, writeBoardSettingsState } from '../config/board-settings.mts';
import { configSchema, configSchemaText } from '../config/schema.mts';
import type { LinkingContext } from '../cli.mts';
import { runBoard } from './program.mts';
import type { ProgramOptions } from './program-shared.mts';
import { CONFIG, fakeBackend, linkTo } from '../__tests__/helpers/fakes.mts';

interface Fixture {
  root: string;
  configFile: string;
  text: () => string;
  json: () => Record<string, unknown>;
}

const BASE = {
  machine: 'here',
  repos: { 'acme/app.js': '/srv/app' },
  agents: { reviewer: { description: 'Reviews', tools: ['Read'] } },
};

function fixture(context: TestContext, config: Record<string, unknown> | string | null = BASE): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'board-config-test-')));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'config'));
  const configFile = join(root, 'config', 'config.json');
  if (config !== null)
    writeFileSync(configFile, typeof config === 'string' ? config : `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o640,
    });
  return {
    root,
    configFile,
    text: () => readFileSync(configFile, 'utf8'),
    json: () => JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>,
  };
}

interface Run {
  backend: ReturnType<typeof fakeBackend>;
  printed: string[];
  out: string[];
  go: (argv: string[], overrides?: ProgramOptions) => Promise<void>;
}

function runner(fx: Fixture, base: ProgramOptions = {}): Run {
  const backend = fakeBackend([]);
  const printed: string[] = [];
  const out: string[] = [];
  const makeContext = (dryRun: boolean): LinkingContext => ({
    config: CONFIG,
    backend,
    dryRun,
    taskLink: linkTo,
    print: (line) => printed.push(line),
  });
  const go = (argv: string[], overrides: ProgramOptions = {}) =>
    runBoard(argv, {
      env: { AGENT_BOARD_CONFIG_DIR: join(fx.root, 'config') },
      context: makeContext,
      writeOut: (text) => out.push(text.trimEnd()),
      writeErr: (text) => printed.push(text.trimEnd()),
      ...base,
      ...overrides,
    });
  return { backend, printed, out, go };
}

const said = (run: Run): string => run.printed.join('\n');

// The board holds `overrides` on the defaults as this machine's settings at `version`, and this machine applied them.
function holdSettings(run: Run, fx: Fixture, overrides: Partial<MachineSettings> = {}, version = 2): MachineSettings {
  const settings = { ...defaultMachineSettings(), ...overrides };
  run.backend.boardSettings.held = { version, document: { version, ...settings } };
  writeBoardSettingsState(fx.configFile, { version, settings });
  return settings;
}

const heldOf = (run: Run): MachineSettingsOnBoard => run.backend.boardSettings.held;

const TWO_LANES = { general: { slots: 3, default: true as const }, reviews: { slots: 2 } };
const dirsWrites = (run: Run): string[] => run.backend.writes.filter((write) => write.startsWith('dirs '));

test('show prints the path, every setting with where it comes from, lanes, repos, agents and dirs', async (context) => {
  const fx = fixture(context, { ...BASE, autoUpdate: 'never' });
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES, pauseAfterMinutes: 9, usageLimits: { fiveHour: 80, priority: 'high' } }, 4);
  await run.go(['config']);
  const lines = run.printed;
  assert.equal(lines[0], fx.configFile);
  assert.ok(lines.includes('machine            here  (local)'));
  assert.ok(lines.includes('pauseAfterMinutes  9  (board v4)'));
  assert.ok(lines.includes('autoUpdate         never  (local)'));
  assert.ok(lines.includes('inactivityMinutes  15  (board v4)'));
  assert.ok(lines.some((line) => /^defaultCwd .*\(default\)$/.test(line)));
  assert.ok(lines.includes('lanes              (board v4)'));
  assert.ok(lines.some((line) => /^ {2}reviews {2}slots 2$/.test(line)));
  assert.ok(lines.includes('usageLimits        5-hour 80%, holds below high  (board v4)'));
  assert.ok(lines.includes('  acme/app.js  /srv/app'));
  assert.ok(lines.includes('  reviewer'));
  assert.ok(lines.some((line) => line.startsWith('dirs') && line.includes('not set')));
  assert.ok(!lines.some((line) => line.startsWith('warning')));
  const explicit = runner(fx);
  await explicit.go(['config', 'show']);
  assert.deepEqual(explicit.printed, lines);
});

test('show before the board settings are applied marks the tuning keys as defaults and warns about the ones left in the file', async (context) => {
  const fx = fixture(context, { ...BASE, maxRunHours: 2, dirs: { '/srv/a': { label: 'A', lane: 'reviews' } } });
  const run = runner(fx);
  await run.go(['config']);
  assert.ok(run.printed.includes('maxRunHours        6  (default)'));
  assert.ok(run.printed.some((line) => line.startsWith('no settings from the board are applied yet')));
  assert.ok(run.printed.some((line) => line.startsWith('warning: maxRunHours is ignored here')));
  assert.ok(run.printed.some((line) => line.startsWith('warning: dirs["/srv/a"].label is ignored here')));
  const held = runner(fx);
  holdSettings(held, fx, { lanes: { general: { slots: 3, default: true } } });
  await held.go(['config']);
  assert.ok(held.printed.some((line) => line.includes('names the lane "reviews", which the board')));
  writeBoardSettingsState(fx.configFile, { ...readBoardSettingsState(fx.configFile), problem: 'v3 refused' });
  const refused = runner(fx);
  await refused.go(['config']);
  assert.ok(
    refused.printed.some((line) => line.startsWith("warning: the board's newer settings are not applied: v3 refused")),
  );
});

test('show lists a broken agent with its error, the dirs list and the warnings of the file', async (context) => {
  const fx = fixture(context, {
    ...BASE,
    agents: { reviewer: { description: 'Reviews', tools: ['Read'] }, broken: { description: 'x', tool: ['Read'] } },
    dirs: { '/srv/a': {}, '/srv/b': {} },
    inactivityMinuts: 3,
  });
  const run = runner(fx);
  await run.go(['config']);
  assert.ok(run.printed.some((line) => line.startsWith('  broken  broken: config: agents.broken has no key "tool"')));
  assert.ok(run.printed.some((line) => line.startsWith('dirs') && line.includes('2 listed, enforced')));
  assert.ok(run.printed.some((line) => line.startsWith('warning: unknown key "inactivityMinuts"')));
});

test('show --json prints the settings as the CLI reads them: the file without its tuning keys, and the board settings; path prints the path alone', async (context) => {
  const fx = fixture(context, { ...BASE, maxRunHours: 99 });
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES, labels: { '/srv/a': 'A' } });
  await run.go(['config', 'show', '--json']);
  assert.deepEqual(JSON.parse(run.out.join('\n')), {
    ...BASE,
    lanes: TWO_LANES,
    pauseAfterMinutes: 5,
    inactivityMinutes: 15,
    maxRunHours: 6,
  });
  assert.deepEqual(run.printed, []);
  const other = runner(fx);
  await other.go(['config', 'path']);
  assert.deepEqual(other.printed, [fx.configFile]);
  await assert.rejects(other.go(['config', 'path', '--json']), /--json belongs to show/);
});

test('a missing config file is named for show, get and set, with the pointer to board init', async (context) => {
  const fx = fixture(context, null);
  const run = runner(fx);
  for (const argv of [['config'], ['config', 'get', 'machine'], ['config', 'set', 'maxRunHours', '3']])
    await assert.rejects(run.go(argv), /config file missing: .*config\.json \(run "board init"\)/);
});

test('get prints a string bare and anything else as JSON, and follows names that hold dots', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES });
  await run.go(['config', 'get', 'machine']);
  await run.go(['config', 'get', 'lanes.reviews.slots']);
  await run.go(['config', 'get', 'lanes.reviews']);
  await run.go(['config', 'get', 'agents.reviewer.tools']);
  await run.go(['config', 'get', 'repos.acme/app.js']);
  assert.deepEqual(run.printed, [
    'here',
    '2',
    JSON.stringify({ slots: 2 }, null, 2),
    JSON.stringify(['Read'], null, 2),
    '/srv/app',
  ]);
});

test('get reads a dirs entry and its setting by path, and prints the default of a setting the file leaves out', async (context) => {
  const fx = fixture(context, { ...BASE, dirs: { '/srv/a.b': { repo: 'acme/dotted' } } });
  const run = runner(fx);
  await run.go(['config', 'get', 'dirs./srv/a.b.repo']);
  await run.go(['config', 'get', 'maxRunHours']);
  await run.go(['config', 'get', 'autoUpdate']);
  await run.go(['config', 'get', 'dirs']);
  assert.deepEqual(run.printed, [
    'acme/dotted',
    '6',
    'incompatible',
    JSON.stringify({ '/srv/a.b': { repo: 'acme/dotted' } }, null, 2),
  ]);
  await assert.rejects(
    run.go(['config', 'get', 'lanes.nope.slots']),
    /lanes\.nope\.slots is not set in the board's settings/,
  );
  await assert.rejects(run.go(['config', 'get', 'intake']), UsageError);
});

test('set takes JSON or a string for a key of the file, creates the objects on the way and keeps the key order', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  await run.go(['config', 'set', 'autoUpdate', 'never']);
  await run.go(['config', 'set', 'agents.reviewer.tools', '["Read","Bash"]']);
  await run.go(['config', 'set', 'repos.acme/web.js', fx.root]);
  await run.go(['config', 'set', 'agents.writer', '{"description":"Writes","tools":["Write"]}']);
  const after = fx.json();
  assert.equal(after['autoUpdate'], 'never');
  assert.deepEqual((after['agents'] as Record<string, Record<string, unknown>>)['reviewer']?.['tools'], [
    'Read',
    'Bash',
  ]);
  assert.equal((after['repos'] as Record<string, unknown>)['acme/web.js'], fx.root);
  assert.deepEqual(Object.keys(after), ['machine', 'repos', 'agents', 'autoUpdate']);
  assert.ok(fx.text().includes('\n  "machine": "here"') && fx.text().endsWith('}\n'));
  assert.ok(said(run).includes('set autoUpdate to "never"'));
  assert.ok(said(run).includes('takes effect at the next dispatch tick'));
  assert.deepEqual(readdirSync(join(fx.root, 'config')), ['config.json']);
  assert.deepEqual(run.backend.writes, [], 'nothing of the file reaches the board');
});

test('handover is a tuning key: set saves it on the board, and show and describe tell what it is', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES }, 3);
  await run.go(['config', 'show']);
  assert.ok(run.printed.includes('handover           off  (board v3)'));
  await run.go(['config', 'set', 'handover', '{"afterMinutes":45}']);
  await run.go(['config', 'set', 'handover.minContextTokens', '1000']);
  const held = run.backend.boardSettings.held;
  assert.ok(held !== null && 'document' in held);
  assert.deepEqual(held.document.handover, { afterMinutes: 45, minContextTokens: 1000 });
  const shown = runner(fx);
  await shown.go(['config', 'show']);
  assert.ok(shown.printed.includes('handover           after 45 min, from 1000 tokens of context  (board v5)'));
  await assert.rejects(run.go(['config', 'set', 'handover.afterMinutes', '55']), /afterMinutes/);
  const described = runner(fx);
  await described.go(['config', 'describe', 'handover']);
  assert.match(described.printed.join('\n'), /hand-over/i);
});

test('set of a tuning key saves the next version on the board, applies it here, and leaves the file alone', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES }, 3);
  const before = fx.text();
  await run.go(['config', 'set', 'pauseAfterMinutes', '10']);
  await run.go(['config', 'set', 'lanes.docs', '{"slots":1}']);
  await run.go(['config', 'set', 'lanes.docs.slots', '4']);
  await run.go(['config', 'set', 'usageLimits.fiveHour', '80']);
  await run.go(['config', 'set', 'maxRunHours', '3']);
  assert.equal(fx.text(), before);
  const held = run.backend.boardSettings.held;
  assert.ok(held !== null && 'document' in held);
  assert.equal(held.version, 8);
  assert.deepEqual(held.document.lanes, { ...TWO_LANES, docs: { slots: 4 } });
  assert.equal(held.document.pauseAfterMinutes, 10);
  assert.equal(held.document.maxRunHours, 3);
  assert.deepEqual(held.document.usageLimits, { fiveHour: 80, priority: 'urgent' });
  assert.deepEqual(run.backend.writes, [
    'settings here v4',
    'settings here v5',
    'settings here v6',
    'settings here v7',
    'settings here v8',
  ]);
  const applied = readBoardSettingsState(fx.configFile);
  assert.equal(applied.version, 8, 'this machine applies what it saved');
  assert.equal(applied.settings.maxRunHours, 3);
  assert.ok(said(run).includes('set pauseAfterMinutes to 10'));
  assert.ok(said(run).includes('saved settings v4 on the board'));
});

test('set of a tuning key on a board without settings imports config.json first, so nothing the file had is lost', async (context) => {
  const fx = fixture(context, {
    ...BASE,
    lanes: { general: { slots: 3, default: true }, reviews: { slots: 7 } },
    inactivityMinutes: 30,
  });
  const run = runner(fx);
  await run.go(['config', 'set', 'maxRunHours', '2']);
  const held = run.backend.boardSettings.held;
  assert.ok(held !== null && 'document' in held);
  assert.equal(held.version, 2);
  assert.equal(held.document.lanes['reviews']?.slots, 7);
  assert.equal(held.document.inactivityMinutes, 30);
  assert.equal(held.document.maxRunHours, 2);
  assert.deepEqual(run.backend.writes, ['settings here v1', 'settings here v2']);
  assert.deepEqual(fx.json(), BASE, 'the tuning keys left the file');
  assert.ok(readdirSync(join(fx.root, 'config')).includes('config.json.pre-settings'));
});

test('a save that lost the race to the browser writes nothing and says to run it again', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES }, 3);
  run.backend.boardSettings.conflicts = 1;
  await assert.rejects(
    run.go(['config', 'set', 'maxRunHours', '2']),
    /changed while this ran.*nothing was written.*again/,
  );
  assert.equal(readBoardSettingsState(fx.configFile).settings.maxRunHours, 6);
  assert.equal(readBoardSettingsState(fx.configFile).version, 3);
  await run.go(['config', 'set', 'maxRunHours', '2']);
  assert.equal(readBoardSettingsState(fx.configFile).version, 4);
});

test('a board that cannot be reached or refuses its own document is a clear error, and the file is untouched', async (context) => {
  const fx = fixture(context);
  const before = fx.text();
  const run = runner(fx);
  run.backend.boardSettings.failure = new BackendError('offline', 0, true);
  await assert.rejects(
    run.go(['config', 'set', 'maxRunHours', '2']),
    /could not reach the board's settings of this machine: offline/,
  );
  assert.equal(fx.text(), before);
});

test('a document this CLI cannot read, or one with keys it does not know, is never overwritten', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  run.backend.boardSettings.held = { version: 5, unreadable: true, problem: 'it does not open' };
  await assert.rejects(
    run.go(['config', 'set', 'maxRunHours', '2']),
    /v5 for this machine do not open here \(it does not open\); nothing was written\. Update the CLI \(board self-update\) and run it again/,
  );
  run.backend.boardSettings.held = {
    version: 6,
    document: { version: 6, ...defaultMachineSettings() },
    ignored: ['the settings has the setting "newKey", which this CLI does not know'],
  };
  await assert.rejects(run.go(['config', 'set', 'maxRunHours', '2']), /v6 for this machine do not open here.*newKey/);
  assert.deepEqual(run.backend.writes, []);
});

test('a board that lost its document gets this machine’s copy again, above the applied version, by an explicit set', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  writeBoardSettingsState(fx.configFile, { version: 5, settings: { ...defaultMachineSettings(), maxRunHours: 11 } });
  await run.go(['config', 'set', 'pauseAfterMinutes', '9']);
  const held = heldOf(run);
  assert.ok(held !== null && 'document' in held);
  assert.equal(held.version, 6);
  assert.equal(held.document.maxRunHours, 11);
  assert.equal(held.document.pauseAfterMinutes, 9);
  assert.equal(readBoardSettingsState(fx.configFile).version, 6);
});

test('set creates a nested object under a tuning key the board leaves out', async (context) => {
  const fx = fixture(context, { machine: 'here' });
  const run = runner(fx);
  await run.go(['config', 'set', 'lanes.reviews.slots', '2']);
  const held = run.backend.boardSettings.held;
  assert.ok(held !== null && 'document' in held);
  assert.deepEqual(held.document.lanes, { general: { slots: 3, default: true }, reviews: { slots: 2 } });
});

test('get of a defaulted key reads from dirs', async (context) => {
  const fx = fixture(context, { machine: 'here' });
  const work = join(fx.root, 'work');
  mkdirSync(work);
  writeFileSync(fx.configFile, JSON.stringify({ machine: 'here', dirs: { [work]: { default: true } } }));
  const dirs = runner(fx);
  await dirs.go(['config', 'get', 'defaultCwd']);
  assert.deepEqual(dirs.printed, [work]);
  const lanes = runner(fx);
  await lanes.go(['config', 'get', 'lanes']);
  assert.deepEqual(JSON.parse(lanes.printed.join('\n')), { general: { slots: 3, default: true } });
});

test('a repo name that continues an existing one with a dot can be set, and read back', async (context) => {
  const fx = fixture(context, null);
  writeFileSync(fx.configFile, JSON.stringify({ machine: 'here', repos: { 'acme/app': fx.root } }));
  const run = runner(fx);
  await run.go(['config', 'set', 'repos.acme/app.js', fx.root]);
  assert.deepEqual(fx.json()['repos'], { 'acme/app': fx.root, 'acme/app.js': fx.root });
  const read = runner(fx);
  await read.go(['config', 'get', 'repos.acme/app.js']);
  assert.deepEqual(read.printed, [fx.root]);
});

test('set and unset refuse a route that was fine and now is not a directory or not listed, and name it', async (context) => {
  const fx = fixture(context, null);
  const listed = join(fx.root, 'listed');
  const other = join(fx.root, 'other');
  mkdirSync(listed);
  mkdirSync(other);
  writeFileSync(fx.configFile, JSON.stringify({ machine: 'here', dirs: { [listed]: { default: true } } }));
  const before = fx.text();
  const run = runner(fx);
  const refused = async (argv: string[], message: RegExp): Promise<void> => {
    await assert.rejects(run.go(['config', ...argv]), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, message);
      return true;
    });
    assert.equal(fx.text(), before);
  };
  await refused(['set', 'repos.acme/app', other], /repos acme\/app .* is in no listed directory/);
  await refused(['set', 'repos.acme/app', join(fx.root, 'gone')], /repos acme\/app .* is not an existing directory/);
  await run.go(['config', 'set', 'repos.acme/app', listed]);
  assert.equal((fx.json()['repos'] as Record<string, string>)['acme/app'], listed);
  const plain = fixture(context);
  await assert.rejects(
    runner(plain).go(['config', 'set', 'defaultCwd', join(plain.root, 'gone')]),
    /defaultCwd .* is not an existing directory/,
  );
  await runner(plain).go(['config', 'set', 'autoUpdate', 'never']);
  assert.equal(plain.json()['autoUpdate'], 'never', 'a route that was broken already does not block other changes');
});

test('a changed dirs list that drops a directory warns that pinned work stops, and edit warns about a broken route', async (context) => {
  const fx = fixture(context, null);
  const a = join(fx.root, 'a');
  const b = join(fx.root, 'b');
  mkdirSync(a);
  mkdirSync(b);
  writeFileSync(fx.configFile, JSON.stringify({ machine: 'here', dirs: { [a]: { default: true }, [b]: {} } }));
  const run = runner(fx);
  await run.go(['config', 'set', 'dirs', JSON.stringify({ [a]: { default: true } })]);
  assert.ok(run.printed.some((line) => line.startsWith('warning: dirs no longer lists') && line.includes(b)));
  assert.ok(said(run).includes('"board dirs rm" checks'));
  const kept = runner(fx);
  await kept.go(['config', 'set', 'autoUpdate', 'never']);
  assert.ok(!said(kept).includes('no longer lists'));
  const edit = editor(JSON.stringify({ machine: 'here', dirs: { [a]: {} }, repos: { 'x/y': join(fx.root, 'gone') } }));
  const edited = runner(fx);
  await edited.go(['config', 'edit'], withEditor(fx, { EDITOR: 'vi' }, { runEditor: edit.run }));
  assert.ok(edited.printed.some((line) => line.startsWith('warning: repos x/y') && line.includes('not an existing')));
  assert.equal((fx.json()['repos'] as Record<string, string>)['x/y'], join(fx.root, 'gone'));
});

test('a change of a limit says the dispatcher applies it to runs already going, and another key does not', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  holdSettings(run, fx);
  await run.go(['config', 'set', 'maxRunHours', '2']);
  assert.ok(
    said(run).includes(
      'the dispatcher applies the new maxRunHours (a run past it is stopped then) to runs that are already going from its next tick',
    ),
  );
  assert.ok(said(run).includes('keeps the other settings it started with'));
  const slots = runner(fx);
  holdSettings(slots, fx);
  await slots.go(['config', 'set', 'lanes.general.slots', '5']);
  assert.ok(!said(slots).includes('the dispatcher applies'));
  assert.ok(said(slots).includes('count from the next claim'));
  const other = runner(fx);
  await other.go(['config', 'set', 'autoUpdate', 'never']);
  assert.ok(!said(other).includes('the dispatcher applies'));
});

test('set with the value already there says so and writes nothing', async (context) => {
  const fx = fixture(context);
  const before = fx.text();
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES });
  await run.go(['config', 'set', 'machine', 'here']);
  await run.go(['config', 'set', 'lanes.reviews', '{"slots":2}']);
  await run.go(['config', 'set', 'maxRunHours', '6']);
  assert.ok(run.printed.every((line) => line.includes('is already')));
  assert.equal(run.printed.length, 3);
  assert.equal(fx.text(), before);
  assert.deepEqual(run.backend.writes, []);
});

test('set refuses a value the config would not load, an unknown key and a new broken agent, and writes nothing', async (context) => {
  const fx = fixture(context);
  const before = fx.text();
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES });
  const refused = async (argv: string[], message: RegExp): Promise<void> => {
    await assert.rejects(run.go(['config', ...argv]), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.match(error.message, message);
      return true;
    });
    assert.equal(fx.text(), before);
  };
  await refused(
    ['set', 'pauseAfterMinutes', '0'],
    /pauseAfterMinutes cannot be 0: pauseAfterMinutes must be a positive integer/,
  );
  await refused(['set', 'autoUpdate', 'sometimes'], /autoUpdate must be one of/);
  await refused(
    ['set', 'pauseAfterMinuts', '3'],
    /unknown key "pauseAfterMinuts", ignored; did you mean "pauseAfterMinutes"\?/,
  );
  await refused(['set', 'lanes.reviews.slotz', '3'], /lanes\.reviews has no setting "slotz"/);
  await refused(['set', 'lanes.reviews.cwd', '"/srv"'], /the `lane` setting of a directory/);
  await refused(['set', 'lanes.reviews.default', 'true'], /are all marked default/);
  await refused(['set', 'usageLimits.priority', '"low"'], /must not be low/);
  await refused(
    ['set', 'agents.reviewer.tool', '["Read"]'],
    /agents\.reviewer has no key "tool"; did you mean "tools"\?/,
  );
  await refused(['set', 'agents.writer', '{"description":"W"}'], /agents\.writer\.tools must be a non-empty list/);
  await refused(['set', 'machine', 'bad name'], /machine must be a name/);
  await refused(['set', 'agents.reviewer.tools.0', '"x"'], /is a list, not an object/);
  await refused(['set', 'lanes.reviews.slots.deep', '1'], /lanes\.reviews\.slots is a number, not an object/);
  assert.deepEqual(run.backend.writes, []);
});

test('set refuses a key below dirs and points to board dirs; the whole dirs object can be set', async (context) => {
  const fx = fixture(context, { ...BASE, dirs: { '/srv/a': {} } });
  const before = fx.text();
  const run = runner(fx);
  await assert.rejects(run.go(['config', 'set', 'dirs./srv/a.label', 'A']), /board dirs/);
  await assert.rejects(run.go(['config', 'unset', 'dirs./srv/a']), /board dirs/);
  assert.equal(fx.text(), before);
  await run.go(['config', 'set', 'dirs', '{"/srv/a":{"label":"A"},"/srv/b":{}}']);
  assert.deepEqual(Object.keys(fx.json()['dirs'] as object), ['/srv/a', '/srv/b']);
});

test('unset removes a key so the default applies, and says so when it is not there', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES, maxRunHours: 2 });
  await run.go(['config', 'unset', 'maxRunHours']);
  await run.go(['config', 'unset', 'maxRunHours']);
  await run.go(['config', 'unset', 'lanes.reviews']);
  await run.go(['config', 'unset', 'repos.acme/app.js']);
  const held = run.backend.boardSettings.held;
  assert.ok(held !== null && 'document' in held);
  assert.equal(held.document.maxRunHours, 6);
  assert.deepEqual(Object.keys(held.document.lanes), ['general']);
  assert.deepEqual(fx.json()['repos'], {});
  assert.ok(said(run).includes('maxRunHours is already at its default'));
  assert.ok(said(run).includes('unset maxRunHours; the default applies again'));
});

test('unset of a lane a directory names is saved with a warning that the directory routes nothing; the last lane stays', async (context) => {
  const fx = fixture(context, { ...BASE, dirs: { '/srv/a': { lane: 'reviews' } } });
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES });
  await run.go(['config', 'unset', 'lanes.reviews']);
  assert.ok(run.printed.some((line) => line.startsWith('warning: dirs["/srv/a"].lane names the lane "reviews"')));
  await assert.rejects(run.go(['config', 'unset', 'lanes.general']), /lanes must be an object with at least one lane/);
});

test('a change keeps the mode of the file, and a config that is a link is changed where it points', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  await run.go(['config', 'set', 'autoUpdate', 'never']);
  assert.equal(statSync(fx.configFile).mode & 0o777, 0o640);

  const linked = fixture(context, null);
  const target = join(linked.root, 'dotfiles.json');
  writeFileSync(target, `${JSON.stringify(BASE)}\n`, { mode: 0o600 });
  symlinkSync(target, linked.configFile);
  await runner(linked).go(['config', 'set', 'autoUpdate', 'never']);
  assert.ok(statSync(linked.configFile, { throwIfNoEntry: false })?.isFile());
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).autoUpdate, 'never');
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(linked.root, 'config')), ['config.json']);
});

test('a dry run prints what would be written and writes nothing', async (context) => {
  const fx = fixture(context);
  const before = fx.text();
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES });
  await run.go(['config', '--dry-run', 'set', 'autoUpdate', 'never']);
  await run.go(['config', 'unset', '--dry-run', 'repos.acme/app.js']);
  assert.equal(fx.text(), before);
  assert.ok(run.printed.some((line) => line.startsWith('DRY set autoUpdate to "never" (in ')));
  assert.ok(run.printed.some((line) => line.startsWith('DRY unset repos.acme/app.js (in ')));
  assert.ok(!said(run).includes('takes effect'));
  await assert.rejects(
    run.go(['--dry-run', 'config', 'set', 'autoUpdate', 'sometimes']),
    /must be one of/,
    'a dry run is refused for the same reasons',
  );
  assert.deepEqual(run.backend.writes, []);
  assert.equal(readBoardSettingsState(fx.configFile).version, 2);
});

test('set, unset and edit are refused inside a board run; show, get and path work', async (context) => {
  const fx = fixture(context);
  const before = fx.text();
  const run = runner(fx);
  const inRun = { env: { AGENT_BOARD_TASK: 'Zt0Test1', AGENT_BOARD_CONFIG_DIR: join(fx.root, 'config') } };
  await run.go(['config'], inRun);
  await run.go(['config', 'get', 'machine'], inRun);
  await run.go(['config', 'path'], inRun);
  for (const argv of [['set', 'maxRunHours', '2'], ['unset', 'maxRunHours'], ['edit']])
    await assert.rejects(run.go(['config', ...argv], inRun), /not available inside a board run/);
  assert.equal(fx.text(), before);
});

test('words and flags that do not belong are refused', async (context) => {
  const run = runner(fixture(context));
  await assert.rejects(run.go(['config', 'frob']), /config takes nothing, or show, get, set, unset, edit, path/);
  await assert.rejects(run.go(['config', 'get']), /takes a key/);
  await assert.rejects(run.go(['config', 'set', 'machine']), /takes a key and a value/);
  await assert.rejects(run.go(['config', 'path', 'x']), /takes nothing more/);
  await assert.rejects(run.go(['config', 'get', 'a..b']), /is not a key of config\.json/);
});

test('a change to dirs is sent to the board, one to another key is not, and a failure is a warning', async (context) => {
  const fx = fixture(context, { ...BASE, dirs: { '/srv/a': {} } });
  const run = runner(fx);
  await run.go(['config', 'set', 'autoUpdate', 'never']);
  assert.deepEqual(dirsWrites(run), []);
  await run.go(['config', 'set', 'dirs', '{"/srv/a":{"ciIgnore":["x"]}}']);
  assert.deepEqual(dirsWrites(run), ['dirs here: '], 'a directory that is not there is not sent');
  const dir = join(fx.root, 'work');
  mkdirSync(dir);
  holdSettings(run, fx, { labels: { [dir]: 'Work' } });
  await run.go(['config', 'set', 'dirs', JSON.stringify({ [dir]: { ciIgnore: ['x'] } })]);
  assert.deepEqual(dirsWrites(run), ['dirs here: ', `dirs here: ${dir}=Work`]);
  assert.ok(said(run).includes('the board has the list'));

  const failing = runner(fx);
  failing.backend.checkDirs = () => Promise.reject(new BackendError('offline', 0, true));
  await failing.go(['config', 'unset', 'dirs']);
  assert.ok(!('dirs' in fx.json()));
  assert.ok(said(failing).includes('the dirs list is gone'));
});

test('a change of machine warns what depends on the name', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  await run.go(['config', 'set', 'machine', 'there']);
  assert.equal(fx.json()['machine'], 'there');
  const warning = run.printed.find((line) =>
    line.startsWith('warning: this machine\'s name changed from "here" to "there"'),
  );
  assert.ok(warning?.includes('by its token'));
  assert.ok(warning?.includes('will not resume here'));
  const other = runner(fx);
  await other.go(['config', 'set', 'autoUpdate', 'never']);
  assert.ok(!said(other).includes('name changed'));
});

// An editor that replaces the content of the copy with `edited` (or leaves it when `edited` is undefined), and records its command line.
function editor(edited: string | undefined, status = 0): { run: (argv: string[]) => number; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: (argv) => {
      calls.push(argv);
      if (edited !== undefined) writeFileSync(argv[argv.length - 1] ?? '', edited);
      return status;
    },
  };
}

const withEditor = (fx: Fixture, variables: Record<string, string>, extra: ProgramOptions): ProgramOptions => ({
  env: { AGENT_BOARD_CONFIG_DIR: join(fx.root, 'config'), ...variables },
  interactive: true,
  ...extra,
});

test('edit opens a copy in $VISUAL, then $EDITOR, and replaces the file with the valid result', async (context) => {
  const fx = fixture(context);
  const seen: string[] = [];
  const fake = editor(`${JSON.stringify({ ...BASE, maxRunHours: 2, zzz: 1 })}\n`);
  const run = runner(fx);
  await run.go(
    ['config', 'edit'],
    withEditor(
      fx,
      { VISUAL: 'code -w', EDITOR: 'vi' },
      {
        runEditor: (argv) => {
          seen.push(readFileSync(argv[argv.length - 1] ?? '', 'utf8'));
          return fake.run(argv);
        },
      },
    ),
  );
  assert.deepEqual(fake.calls[0]?.slice(0, 4), ['/bin/sh', '-c', 'code -w "$@"', 'editor']);
  assert.equal(fake.calls[0]?.length, 5);
  const copy = fake.calls[0]?.[4] ?? '';
  assert.equal(copy.startsWith(`${fx.configFile}.edit-`) && copy.endsWith('.json'), true);
  assert.equal(seen[0]?.includes('"machine": "here"'), true, 'the copy starts as the file');
  assert.equal(fx.json()['maxRunHours'], 2);
  assert.equal(fx.text().startsWith('{"machine"'), true, 'the text is kept as the user wrote it');
  assert.equal(statSync(fx.configFile).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(join(fx.root, 'config')), ['config.json']);
  assert.ok(run.printed.some((line) => line.startsWith('warning: unknown key "zzz"')));
  assert.ok(said(run).includes(`edited ${fx.configFile}`));

  const second = editor(undefined);
  await run.go(['config', 'edit'], withEditor(fx, { EDITOR: 'nano' }, { runEditor: second.run }));
  assert.equal(second.calls[0]?.[2], 'nano "$@"');
});

test('edit runs the editor through the shell, so quotes and arguments in $EDITOR work', async (context) => {
  const fx = fixture(context);
  const folder = join(fx.root, 'with space');
  mkdirSync(folder);
  const script = join(folder, 'ed.sh');
  writeFileSync(script, '#!/bin/sh\nprintf "%s" "$1" > "$2.args"\nprintf \'{"machine":"here"}\' > "$3"\n', {
    mode: 0o755,
  });
  let copy = '';
  const real = (argv: string[]): number | undefined => {
    copy = argv[argv.length - 1] ?? '';
    return spawnSync(argv[0] ?? '', argv.slice(1)).status ?? undefined;
  };
  await runner(fx).go(
    ['config', 'edit'],
    withEditor(fx, { EDITOR: `"${script}" 'one two' ${join(fx.root, 'seen')}` }, { runEditor: real }),
  );
  assert.equal(readFileSync(join(fx.root, 'seen.args'), 'utf8'), 'one two');
  assert.ok(copy.startsWith(fx.configFile));
  assert.equal(fx.text(), '{"machine":"here"}');
});

test('edit with an invalid result keeps the file and the copy and names the copy', async (context) => {
  const fx = fixture(context);
  const before = fx.text();
  for (const edited of ['{ not json', '[]', JSON.stringify({ ...BASE, defaultCwd: 'relative' })]) {
    const fake = editor(edited);
    const run = runner(fx);
    let message = '';
    await run
      .go(['config', 'edit'], withEditor(fx, { EDITOR: 'vi' }, { runEditor: fake.run }))
      .catch((error: unknown) => {
        message = error instanceof Error ? error.message : '';
      });
    const copy = fake.calls[0]?.[4] ?? '';
    assert.ok(message.includes('is unchanged') && message.includes(copy), message);
    assert.equal(fx.text(), before);
    assert.equal(readFileSync(copy, 'utf8'), edited);
    assert.equal(statSync(copy).mode & 0o777, 0o600);
    rmSync(copy);
  }
});

test('edit says unchanged and removes the copy, and does not run the editor without an editor variable or a terminal', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  const same = editor(undefined);
  await run.go(['config', 'edit'], withEditor(fx, { EDITOR: 'vi' }, { runEditor: same.run }));
  assert.ok(said(run).includes('unchanged'));
  assert.deepEqual(readdirSync(join(fx.root, 'config')), ['config.json']);

  const never = editor('{}');
  await assert.rejects(
    run.go(['config', 'edit'], withEditor(fx, {}, { runEditor: never.run })),
    /no editor: set \$VISUAL or \$EDITOR/,
  );
  await assert.rejects(
    run.go(['config', 'edit'], withEditor(fx, { EDITOR: '  ' }, { runEditor: never.run })),
    /no editor/,
  );
  await assert.rejects(
    run.go(['config', 'edit'], withEditor(fx, { EDITOR: 'vi' }, { runEditor: never.run, interactive: false })),
    /needs a terminal/,
  );
  await assert.rejects(
    run.go(['--dry-run', 'config', 'edit'], withEditor(fx, { EDITOR: 'vi' }, { runEditor: never.run })),
    /--dry-run does not apply to edit/,
  );
  assert.deepEqual(never.calls, []);
});

test('edit that fails to start or ends with an error leaves the file and removes the copy', async (context) => {
  const fx = fixture(context);
  const before = fx.text();
  const run = runner(fx);
  await assert.rejects(
    run.go(['config', 'edit'], withEditor(fx, { EDITOR: 'nonesuch' }, { runEditor: () => undefined })),
    /could not start the editor "nonesuch"/,
  );
  await assert.rejects(
    run.go(['config', 'edit'], withEditor(fx, { EDITOR: 'vi' }, { runEditor: editor('{}', 1).run })),
    /ended with status 1/,
  );
  assert.equal(fx.text(), before);
  assert.deepEqual(readdirSync(join(fx.root, 'config')), ['config.json']);
});

test('edit repairs a file that is not valid JSON, and refuses to overwrite a change made meanwhile', async (context) => {
  const broken = fixture(context, '{ nope');
  await runner(broken).go(
    ['config', 'edit'],
    withEditor(broken, { EDITOR: 'vi' }, { runEditor: editor(`${JSON.stringify(BASE)}\n`).run }),
  );
  assert.deepEqual(broken.json(), BASE);

  const fx = fixture(context);
  const racing = (argv: string[]): number => {
    writeFileSync(fx.configFile, '{"machine":"other"}\n');
    writeFileSync(argv[argv.length - 1] ?? '', `${JSON.stringify(BASE)}\n`);
    return 0;
  };
  await assert.rejects(
    runner(fx).go(['config', 'edit'], withEditor(fx, { EDITOR: 'vi' }, { runEditor: racing })),
    /changed while the editor was open/,
  );
  assert.equal(fx.json()['machine'], 'other');
  assert.equal(readdirSync(join(fx.root, 'config')).length, 2, 'the copy with the edits is kept');
});

const schemaFile = (fx: Fixture): string => join(fx.root, 'config', 'config.schema.json');

test('schema prints the JSON Schema and writes nothing', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  await run.go(['config', 'schema']);
  assert.deepEqual(JSON.parse(run.out.join('\n')), configSchema());
  assert.deepEqual(run.printed, []);
  assert.deepEqual(readdirSync(join(fx.root, 'config')), ['config.json']);
});

test('schema works without a config.json', async (context) => {
  const fx = fixture(context, null);
  const run = runner(fx);
  await run.go(['config', 'schema']);
  await run.go(['config', 'describe', 'machine']);
  assert.equal(JSON.parse(run.out.join('\n'))['$schema'], 'https://json-schema.org/draft/2020-12/schema');
});

test('schema --write saves the file beside config.json and names it first in config.json, keeping its mode', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  await run.go(['config', 'schema', '--write']);
  assert.equal(readFileSync(schemaFile(fx), 'utf8'), configSchemaText());
  assert.equal(statSync(schemaFile(fx)).mode & 0o777, 0o644);
  const after = fx.json();
  assert.deepEqual(Object.keys(after), ['$schema', ...Object.keys(BASE)]);
  assert.equal(after['$schema'], './config.schema.json');
  assert.equal(statSync(fx.configFile).mode & 0o777, 0o640);
  assert.deepEqual(run.printed, [
    `wrote ${schemaFile(fx)}`,
    `added "$schema": "./config.schema.json" to ${fx.configFile}`,
  ]);
  const text = fx.text();
  const again = runner(fx);
  await again.go(['config', 'schema', '--write']);
  assert.deepEqual(again.printed, [`${schemaFile(fx)} is up to date`]);
  assert.equal(fx.text(), text);
  await again.go(['config', 'show']);
  assert.ok(!again.printed.some((line) => line.startsWith('warning')), 'the $schema key is not an unknown key');
});

test('schema --write replaces an older schema file and leaves another $schema alone', async (context) => {
  const fx = fixture(context, { $schema: 'https://example.com/mine.json', machine: 'here' });
  writeFileSync(schemaFile(fx), '{"old": true}\n', { mode: 0o600 });
  const run = runner(fx);
  await run.go(['config', 'schema', '--write']);
  assert.equal(readFileSync(schemaFile(fx), 'utf8'), configSchemaText());
  assert.equal(statSync(schemaFile(fx)).mode & 0o777, 0o600);
  assert.equal(fx.json()['$schema'], 'https://example.com/mine.json');
  assert.ok(said(run).includes('left as it is'));
});

test('schema --write without a config.json writes the schema and says why there is no key to add', async (context) => {
  const fx = fixture(context, null);
  const run = runner(fx);
  await run.go(['config', 'schema', '--write']);
  assert.equal(readFileSync(schemaFile(fx), 'utf8'), configSchemaText());
  assert.ok(said(run).includes('board init'));
});

test('schema --write checks config.json first, honours --dry-run and is refused inside a run', async (context) => {
  const broken = fixture(context, { ...BASE, defaultCwd: 'relative' });
  await assert.rejects(runner(broken).go(['config', 'schema', '--write']), /defaultCwd/);
  assert.deepEqual(readdirSync(join(broken.root, 'config')), ['config.json']);
  const fx = fixture(context);
  const before = fx.text();
  const dry = runner(fx);
  await dry.go(['--dry-run', 'config', 'schema', '--write']);
  assert.deepEqual(dry.printed, [`DRY write ${schemaFile(fx)}`, `DRY add "$schema" to ${fx.configFile}`]);
  assert.equal(fx.text(), before);
  assert.deepEqual(readdirSync(join(fx.root, 'config')), ['config.json']);
  const inRun = { env: { AGENT_BOARD_TASK: 'Zt0Test1', AGENT_BOARD_CONFIG_DIR: join(fx.root, 'config') } };
  await assert.rejects(runner(fx).go(['config', 'schema', '--write'], inRun), /not available inside a board run/);
  await runner(fx).go(['config', 'schema'], inRun);
  await assert.rejects(runner(fx).go(['config', 'get', 'machine', '--write']), /--write belongs to schema/);
  await assert.rejects(runner(fx).go(['config', 'schema', 'extra']), /takes nothing more/);
});

test('describe prints the description, type, default, limits and docs link of one key', async (context) => {
  const run = runner(fixture(context));
  await run.go(['config', 'describe', 'maxRunHours']);
  assert.deepEqual(run.printed, [
    'maxRunHours',
    '  A run is stopped after this long, however busy.',
    '  where    the settings the board holds for this machine ("board config set", "board config edit --board")',
    '  type     integer',
    '  default  6',
    '  limits   at least 1',
    '  docs     docs/setup.md#config',
  ]);
  const nested = runner(fixture(context));
  await nested.go(['config', 'describe', 'usageLimits.priority']);
  await nested.go(['config', 'describe', 'lanes.reviews.slots']);
  await nested.go(['config', 'describe', 'dirs.~/work/app.js.ciIgnore']);
  await nested.go(['config', 'describe', 'agents.<name>.tools']);
  const lines = nested.printed;
  assert.ok(lines.includes('  limits   one of urgent, high, normal'));
  assert.ok(lines.includes('  docs     docs/workers.md#usage-limits'));
  assert.ok(lines.includes('lanes.<name>.slots'));
  assert.ok(lines.includes('dirs.<path>.ciIgnore'));
  assert.ok(lines.includes('  limits   1 to 20 items; each at most 100 characters'));
  assert.ok(lines.includes('  docs     docs/setup.md#ciignore'));
  assert.ok(lines.includes('  type     array (required)'));
  assert.ok(lines.includes('  default  none'));
});

test('describe without a key lists every key, and --json prints the same as data', async (context) => {
  const run = runner(fixture(context));
  await run.go(['config', 'describe']);
  assert.ok(run.printed.some((line) => /^maxRunHours {2,}board {2}A run is stopped after this long/.test(line)));
  assert.ok(run.printed.some((line) => /^dirs\.<path>\.ciIgnore {2,}local {2}Check names/.test(line)));
  const all = runner(fixture(context));
  await all.go(['config', 'describe', '--json']);
  const list = JSON.parse(all.out.join('\n')) as { key: string; type: string; docs: string }[];
  assert.ok(list.some((entry) => entry.key === 'lanes.<name>.slots' && entry.type === 'integer'));
  assert.ok(list.every((entry) => entry.docs.startsWith('docs/')));
  assert.ok(list.some((entry) => entry.key === 'lanes' && (entry as { scope?: string }).scope === 'board'));
  assert.ok(list.some((entry) => entry.key === 'machine' && (entry as { scope?: string }).scope === 'local'));
  const one = runner(fixture(context));
  await one.go(['config', 'describe', 'autoUpdate', '--json']);
  assert.deepEqual(JSON.parse(one.out.join('\n')), {
    key: 'autoUpdate',
    type: 'string',
    enum: ['incompatible', 'always', 'never'],
    default: 'incompatible',
    scope: 'local',
    description: 'What the dispatcher does when this CLI is behind the board.',
    docs: 'docs/setup.md#autoupdate',
  });
});

test('describe names the nearest key for one it does not know', async (context) => {
  const run = runner(fixture(context));
  const failing = (key: string): Promise<void> => run.go(['config', 'describe', key]);
  await assert.rejects(
    failing('maxRunHour'),
    /"maxRunHour" is not a key of config\.json; did you mean "maxRunHours"\?/,
  );
  await assert.rejects(failing('usageLimits.priorty'), /did you mean "usageLimits\.priority"\?/);
  await assert.rejects(failing('lanes.reviews.slotz'), /did you mean "lanes\.reviews\.slots"\?/);
  await assert.rejects(failing('lane.reviews.slots'), /did you mean "lanes\.reviews\.slots"\?/);
  await assert.rejects(
    failing('zzzzzzzz'),
    (error: Error) => error instanceof UsageError && !error.message.includes('did you mean'),
  );
  await assert.rejects(failing('intake'), UsageError);
  await assert.rejects(run.go(['config', 'describe', 'a', 'b']), /takes nothing more/);
});

test('edit --board edits the board settings as JSON without the labels, and saves the result as the next version after the checks of set', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES, labels: { '/srv/a': 'A' } }, 3);
  const seen: string[] = [];
  const edited = editor(
    JSON.stringify({ lanes: TWO_LANES, maxRunHours: 2, pauseAfterMinutes: 5, inactivityMinutes: 15 }),
  );
  await run.go(
    ['config', 'edit', '--board'],
    withEditor(
      fx,
      { EDITOR: 'vi' },
      {
        runEditor: (argv) => {
          seen.push(readFileSync(argv[argv.length - 1] ?? '', 'utf8'));
          return edited.run(argv);
        },
      },
    ),
  );
  const shownText = JSON.parse(seen[0] ?? '{}') as Record<string, unknown>;
  assert.deepEqual(Object.keys(shownText), ['lanes', 'pauseAfterMinutes', 'inactivityMinutes', 'maxRunHours']);
  const held = run.backend.boardSettings.held;
  assert.ok(held !== null && 'document' in held);
  assert.equal(held.version, 4);
  assert.equal(held.document.maxRunHours, 2);
  assert.deepEqual(held.document.labels, { '/srv/a': 'A' }, 'the labels are kept');
  assert.ok(said(run).includes('edited the settings on the board'));
  assert.deepEqual(readdirSync(join(fx.root, 'config')).sort(), ['config.json', 'settings.board.json']);
  assert.equal(readBoardSettingsState(fx.configFile).version, 4);
});

test('edit --board that is invalid, unchanged or lost to a save of the browser leaves the board alone and keeps the copy where it matters', async (context) => {
  const fx = fixture(context);
  const run = runner(fx);
  holdSettings(run, fx, { lanes: TWO_LANES }, 3);
  const withTheEditor = (edited: string | undefined, status = 0) => {
    const fake = editor(edited, status);
    return { fake, options: withEditor(fx, { EDITOR: 'vi' }, { runEditor: fake.run }) };
  };
  for (const bad of ['{ nope', '[]', JSON.stringify({ maxRunHours: 0 }), JSON.stringify({ cwd: '/x' })]) {
    const { fake, options } = withTheEditor(bad);
    let message = '';
    await run.go(['config', 'edit', '--board'], options).catch((error: unknown) => {
      message = error instanceof Error ? error.message : '';
    });
    const copy = fake.calls[0]?.[4] ?? '';
    assert.ok(message.includes('are unchanged') && message.includes(copy), message);
    assert.equal(readFileSync(copy, 'utf8'), bad);
    rmSync(copy);
  }
  assert.equal(readBoardSettingsState(fx.configFile).version, 3);
  const same = withTheEditor(undefined);
  await run.go(['config', 'edit', '--board'], same.options);
  assert.ok(said(run).includes('unchanged'));
  run.backend.boardSettings.conflicts = 1;
  const racing = withTheEditor(JSON.stringify({ lanes: TWO_LANES, maxRunHours: 1 }));
  let message = '';
  await run.go(['config', 'edit', '--board'], racing.options).catch((error: unknown) => {
    message = error instanceof Error ? error.message : '';
  });
  assert.match(message, /changed while this ran.*nothing was written.*Your edits are kept in /);
  rmSync(racing.fake.calls[0]?.[4] ?? '', { force: true });
  assert.equal(readdirSync(join(fx.root, 'config')).filter((name) => name.includes('.edit-')).length, 0);
  await assert.rejects(
    run.go(['config', 'edit', '--board'], withEditor(fx, {}, { runEditor: same.fake.run })),
    /no editor/,
  );
  await assert.rejects(run.go(['config', '--board', 'show']), /--board belongs to edit/);
  await assert.rejects(
    run.go(['config', 'edit', '--board'], {
      env: { AGENT_BOARD_TASK: 'Zt0Test1', AGENT_BOARD_CONFIG_DIR: join(fx.root, 'config') },
    }),
    /not available inside a board run/,
  );
});

test('describe says where a key lives: the file or the board', async (context) => {
  const run = runner(fixture(context));
  await run.go(['config', 'describe', 'lanes.reviews.slots']);
  await run.go(['config', 'describe', 'dirs./srv/a.label']);
  await run.go(['config', 'describe', 'dirs./srv/a.ciIgnore']);
  await run.go(['config', 'describe', 'machine']);
  const where = run.printed.filter((line) => line.startsWith('  where'));
  assert.match(where[0] ?? '', /the settings the board holds for this machine \("board config set"/);
  assert.match(where[1] ?? '', /"board dirs set <path> label <text>"/);
  assert.match(where[2] ?? '', /config\.json/);
  assert.match(where[3] ?? '', /config\.json/);
  assert.equal(
    run.printed.some((line) => line.includes('lanes.<name>.cwd')),
    false,
    'a lane has no directory of its own any more',
  );
});
