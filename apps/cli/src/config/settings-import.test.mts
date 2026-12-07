import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { defaultMachineSettings } from '@agent-board/shared';
import { fakeBackend } from '../__tests__/helpers/fakes.mts';
import { BackendError } from '../backend/backend.mts';
import { readBoardSettingsState, writeBoardSettingsState } from './board-settings.mts';
import { ConfigError } from './config-error.mts';
import {
  BACKUP_FILE,
  convertLaneCwds,
  IMPORT_NOTES_FILE,
  importMachineSettings,
  readImportNotes,
  settingsFromConfig,
  syncOrImportSettings,
  withoutTuning,
} from './settings-import.mts';

const same = (path: string): string | undefined => path;

test('settingsFromConfig reads the tuning keys, the labels and the defaults, and the old lenient forms', () => {
  const { settings, cwds } = settingsFromConfig({
    lanes: { reviews: { skills: ['review-pr'], slots: 2, cwd: '~/work/app' }, general: { skills: ['*'], slots: 3 } },
    pauseAfterMinutes: 7,
    usageLimits: { fiveHour: 80, extra: 1, priority: null },
    handover: { afterMinutes: 30 },
    dirs: { '/srv/a': { label: '  App  ' }, '/srv/b': {}, '/srv/c/../d': { label: 'D' } },
  });
  assert.deepEqual(settings.lanes, { reviews: { slots: 2 }, general: { slots: 3, default: true } });
  assert.deepEqual(cwds, [{ lane: 'reviews', cwd: '~/work/app' }]);
  assert.equal(settings.pauseAfterMinutes, 7);
  assert.equal(settings.inactivityMinutes, 15);
  assert.equal(settings.maxRunHours, 6);
  assert.deepEqual(settings.usageLimits, { fiveHour: 80, priority: 'urgent' });
  assert.deepEqual(settings.handover, { afterMinutes: 30, minContextTokens: 40_000 });
  assert.deepEqual(settings.labels, { '/srv/a': 'App', '/srv/d': 'D' });
  assert.deepEqual(settingsFromConfig({}).settings, defaultMachineSettings());
});

test('settingsFromConfig refuses a value out of its limits instead of importing a default for it', () => {
  for (const [raw, message] of [
    [{ maxRunHours: 0 }, /maxRunHours must be a positive integer/],
    [{ lanes: { a: { slots: 0 } } }, /lanes.a.slots/],
    [{ lanes: { a: { default: true }, b: { default: true } } }, /are all marked default/],
    [{ lanes: { a: { skills: ['*'] }, b: { skills: ['*'] } } }, /"\*" is in lanes a, b/],
    [{ lanes: [] }, /at least one lane/],
    [{ usageLimits: { fiveHour: 0 } }, /usageLimits.fiveHour/],
    [{ usageLimits: { priority: 'low' } }, /must not be low/],
    [{ dirs: { '/a': { label: '' } } }, /label must be a label the board takes/],
  ] as const)
    assert.throws(
      () => settingsFromConfig(raw),
      (error) => error instanceof ConfigError && message.test(error.message),
      JSON.stringify(raw),
    );
});

test('a lane cwd that is a listed directory sets that entry’s lane, whatever way the path is written', () => {
  // The case that prompted it: the lane's cwd is written with ~, the dirs entry as the absolute path.
  const checkout = join(homedir(), 'workspace/cosuno/cosuno');
  const converted = convertLaneCwds(
    { [checkout]: { repo: 'cosuno/cosuno' }, '/srv/other': {} },
    [{ lane: 'reviews', cwd: '~/workspace/cosuno/cosuno' }],
    ['general', 'reviews'],
    same,
  );
  assert.deepEqual(converted.routed, [{ lane: 'reviews', path: checkout, how: 'set' }]);
  assert.deepEqual(converted.dirs?.[checkout], { repo: 'cosuno/cosuno', lane: 'reviews' });
  assert.deepEqual(converted.dropped, []);
  const exact = convertLaneCwds(
    { '/srv/a/': { repo: 'o/a' } },
    [{ lane: 'reviews', cwd: '/srv/a' }],
    ['reviews'],
    same,
  );
  assert.deepEqual(exact.dirs, { '/srv/a/': { repo: 'o/a', lane: 'reviews' } });
  assert.deepEqual(exact.dropped, []);
});

test('a lane cwd below a listed directory gets an entry of its own with the lane; the parent stays as it is', () => {
  const converted = convertLaneCwds(
    { '/srv/app': { repo: 'o/app' } },
    [{ lane: 'reviews', cwd: '/srv/app/packages/x' }],
    ['reviews'],
    same,
  );
  assert.deepEqual(converted.dirs, { '/srv/app': { repo: 'o/app' }, '/srv/app/packages/x': { lane: 'reviews' } });
  assert.deepEqual(converted.routed, [{ lane: 'reviews', path: '/srv/app/packages/x', how: 'added' }]);
});

test('a lane cwd no listed directory covers is dropped and noted; so is any cwd when the file has no dirs key', () => {
  const uncovered = convertLaneCwds(
    { '/srv/app': {} },
    [{ lane: 'reviews', cwd: '/srv/elsewhere' }],
    ['reviews'],
    same,
  );
  assert.deepEqual(uncovered.dirs, { '/srv/app': {} });
  assert.deepEqual(uncovered.dropped, [
    { lane: 'reviews', cwd: '/srv/elsewhere', reason: 'no listed directory covers it' },
  ]);
  const none = convertLaneCwds(undefined, [{ lane: 'reviews', cwd: '/srv/app' }], ['reviews'], same);
  assert.equal(none.dirs, undefined, 'a dirs key is never added: that would start to enforce the list');
  assert.deepEqual(none.dropped, [
    { lane: 'reviews', cwd: '/srv/app', reason: 'config.json has no dirs list to put it in' },
  ]);
  const sibling = convertLaneCwds(
    { '/srv/app': {} },
    [{ lane: 'reviews', cwd: '/srv/application' }],
    ['reviews'],
    same,
  );
  assert.equal(sibling.dropped.length, 1, 'a path that merely starts with a listed one is not below it');
});

test('a lane cwd the directory settings already settle, or cannot take, is not forced', () => {
  const kept = convertLaneCwds(
    { '/srv/a': { lane: 'reviews' }, '/srv/b': {} },
    [{ lane: 'reviews', cwd: '/srv/b' }],
    ['reviews'],
    same,
  );
  assert.deepEqual(
    kept.dirs,
    { '/srv/a': { lane: 'reviews' }, '/srv/b': {} },
    'one entry per lane: the setting wins, as it did',
  );
  assert.deepEqual(kept.routed, [{ lane: 'reviews', path: '/srv/a', how: 'kept' }]);
  const taken = convertLaneCwds(
    { '/srv/a': { lane: 'docs' } },
    [{ lane: 'reviews', cwd: '/srv/a' }],
    ['reviews', 'docs'],
    same,
  );
  assert.match(taken.dropped[0]?.reason ?? '', /already routes the lane "docs"/);
  const gone = convertLaneCwds({ '/srv/a': {} }, [{ lane: 'nope', cwd: '/srv/a' }], ['reviews'], same);
  assert.equal(gone.dropped[0]?.reason, 'the board has no such lane');
  const relative = convertLaneCwds({ '/srv/a': {} }, [{ lane: 'reviews', cwd: 'rel' }], ['reviews'], same);
  assert.equal(relative.dropped[0]?.reason, 'it is not an absolute path');
});

test('a linked directory counts as the listed one, by its real path', () => {
  const real = (path: string): string | undefined => (path === '/link/app' ? '/srv/app' : path);
  const converted = convertLaneCwds({ '/srv/app': {} }, [{ lane: 'reviews', cwd: '/link/app' }], ['reviews'], real);
  assert.deepEqual(converted.dirs, { '/srv/app': { lane: 'reviews' } });
});

test('withoutTuning drops the tuning keys and the labels, keeps the other keys in their order, and leaves a file without dirs alone', () => {
  const raw = {
    $schema: './config.schema.json',
    machine: 'here',
    lanes: { a: {} },
    defaultCwd: '/x',
    pauseAfterMinutes: 1,
    dirs: { '/srv/a': { label: 'A', repo: 'o/a' } },
    usageLimits: {},
    agents: {},
  };
  const out = withoutTuning(raw, { '/srv/a': { label: 'A', repo: 'o/a', lane: 'reviews' } });
  assert.deepEqual(out, {
    $schema: './config.schema.json',
    machine: 'here',
    defaultCwd: '/x',
    dirs: { '/srv/a': { repo: 'o/a', lane: 'reviews' } },
    agents: {},
  });
  assert.deepEqual(Object.keys(out), ['$schema', 'machine', 'defaultCwd', 'dirs', 'agents']);
  assert.deepEqual(withoutTuning({ machine: 'x', lanes: {} }, undefined), { machine: 'x' });
});

interface Fixture {
  dir: string;
  configFile: string;
  json: () => Record<string, unknown>;
  logs: string[];
}

function fixture(context: TestContext, config: Record<string, unknown> | string | null = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'board-import-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const configFile = join(dir, 'config.json');
  if (config !== null)
    writeFileSync(configFile, typeof config === 'string' ? config : `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o640,
    });
  return {
    dir,
    configFile,
    json: () => JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>,
    logs: [],
  };
}

const depsOf = (fx: Fixture, backend: ReturnType<typeof fakeBackend>, dryRun = false) => ({
  backend,
  machine: 'here',
  configFile: fx.configFile,
  dryRun,
  log: (line: string) => fx.logs.push(line),
});

test('the import of a file with lanes, labels and a lane directory under a listed one', async (context) => {
  const fx = fixture(context, null);
  const work = join(fx.dir, 'work');
  const sub = join(work, 'sub');
  mkdirSync(sub, { recursive: true });
  writeFileSync(
    fx.configFile,
    `${JSON.stringify(
      {
        machine: 'here',
        lanes: {
          general: { slots: 2, default: true },
          reviews: { slots: 1, cwd: sub },
          docs: { slots: 1, cwd: '/not/listed' },
        },
        maxRunHours: 9,
        autoUpdate: 'never',
        dirs: { [work]: { label: 'Work', repo: 'o/work' } },
      },
      null,
      2,
    )}\n`,
    { mode: 0o640 },
  );
  const backend = fakeBackend([]);
  assert.equal(await importMachineSettings(depsOf(fx, backend)), 'imported');
  const held = backend.boardSettings.held;
  assert.ok(held !== null && 'document' in held);
  assert.equal(held.version, 1);
  assert.deepEqual(held.document.lanes, {
    general: { slots: 2, default: true },
    reviews: { slots: 1 },
    docs: { slots: 1 },
  });
  assert.deepEqual(held.document.labels, { [work]: 'Work' });
  assert.equal(held.document.maxRunHours, 9);
  assert.deepEqual(fx.json(), {
    machine: 'here',
    autoUpdate: 'never',
    dirs: { [work]: { repo: 'o/work' }, [sub]: { lane: 'reviews' } },
  });
  assert.equal(statSync(fx.configFile).mode & 0o777, 0o640);
  const backup = JSON.parse(readFileSync(join(fx.dir, BACKUP_FILE), 'utf8')) as Record<string, unknown>;
  assert.equal(backup['maxRunHours'], 9, 'the old file is kept as it was');
  assert.equal(statSync(join(fx.dir, BACKUP_FILE)).mode & 0o777, 0o600);
  assert.equal(readBoardSettingsState(fx.configFile).version, 1);
  assert.ok(
    fx.logs.some(
      (line) => line.startsWith('ROUTED lane reviews:') && line.includes('a new entry below a listed directory'),
    ),
  );
  assert.ok(
    fx.logs.some((line) =>
      line.startsWith('WARN lane docs: its cwd /not/listed was dropped: no listed directory covers it'),
    ),
  );
  const notes = readImportNotes(readFileSync(join(fx.dir, IMPORT_NOTES_FILE), 'utf8'));
  assert.deepEqual(notes, [{ lane: 'docs', cwd: '/not/listed', reason: 'no listed directory covers it' }]);
  assert.equal(statSync(join(fx.dir, IMPORT_NOTES_FILE)).mode & 0o777, 0o600);
});

test('a file without dirs imports its lanes, drops every lane cwd with a note, and gets no dirs key', async (context) => {
  const fx = fixture(context, { machine: 'here', lanes: { general: { default: true, cwd: '/srv/app' } } });
  const backend = fakeBackend([]);
  await importMachineSettings(depsOf(fx, backend));
  assert.deepEqual(fx.json(), { machine: 'here' });
  assert.equal(readImportNotes(readFileSync(join(fx.dir, IMPORT_NOTES_FILE), 'utf8')).length, 1);
});

test('a file with nothing to move still imports the defaults, and an existing backup is never overwritten', async (context) => {
  const fx = fixture(context, { machine: 'here' });
  writeFileSync(join(fx.dir, BACKUP_FILE), 'the first backup');
  const backend = fakeBackend([]);
  assert.equal(await importMachineSettings(depsOf(fx, backend)), 'imported');
  const held = backend.boardSettings.held;
  assert.ok(held !== null && 'document' in held);
  const { version, ...settings } = held.document;
  assert.deepEqual(settings, defaultMachineSettings());
  assert.equal(version, 1);
  assert.equal(readFileSync(join(fx.dir, BACKUP_FILE), 'utf8'), 'the first backup');
  assert.equal(existsSync(join(fx.dir, IMPORT_NOTES_FILE)), false);
});

test('when the browser saved first the import takes the board’s document and leaves the tuning keys of the file where they are', async (context) => {
  const fx = fixture(context, { machine: 'here', maxRunHours: 12 });
  const backend = fakeBackend([]);
  backend.boardSettings.held = { version: 1, document: { version: 1, ...defaultMachineSettings(), maxRunHours: 3 } };
  backend.boardSettings.reported = null;
  assert.equal(await importMachineSettings(depsOf(fx, backend)), 'adopted');
  assert.equal(readBoardSettingsState(fx.configFile).settings.maxRunHours, 3);
  assert.ok(fx.logs.some((line) => line.startsWith("ADOPTED the board's settings v1")));
  assert.deepEqual(backend.writes, []);
});

test('a race with a document this CLI cannot read keeps config.json as it is', async (context) => {
  const fx = fixture(context, { machine: 'here', maxRunHours: 12 });
  const before = readFileSync(fx.configFile, 'utf8');
  const backend = fakeBackend([]);
  backend.boardSettings.held = { version: 1, unreadable: true, problem: 'bad' };
  backend.boardSettings.reported = null;
  assert.equal(await importMachineSettings(depsOf(fx, backend)), 'kept');
  assert.equal(readFileSync(fx.configFile, 'utf8'), before);
  assert.equal(existsSync(join(fx.dir, BACKUP_FILE)), false);
});

test('a file that does not read or whose tuning keys are out of their limits is not imported and not touched', async (context) => {
  for (const config of ['{ nope', JSON.stringify({ machine: 'here', maxRunHours: 0 })]) {
    const fx = fixture(context, config);
    const backend = fakeBackend([]);
    assert.equal(await importMachineSettings(depsOf(fx, backend)), 'skipped');
    assert.equal(readFileSync(fx.configFile, 'utf8'), config);
    assert.deepEqual(backend.writes, []);
    assert.equal(backend.boardSettings.held, null);
    assert.ok(fx.logs.some((line) => line.startsWith('WARN settings not imported:')));
  }
});

test('a failing board save leaves the file alone, to be tried again at the next tick', async (context) => {
  const fx = fixture(context, { machine: 'here', maxRunHours: 12 });
  const before = readFileSync(fx.configFile, 'utf8');
  const backend = fakeBackend([]);
  backend.boardSettings.failure = new BackendError('offline', 0, true);
  await assert.rejects(importMachineSettings(depsOf(fx, backend)), /offline/);
  assert.equal(readFileSync(fx.configFile, 'utf8'), before);
  assert.equal(readdirSync(fx.dir).sort().join(), 'config.json');
});

test('a board that lost its document is not given one by the unattended tick: the copy is kept and the problem recorded', async (context) => {
  const fx = fixture(context, { machine: 'here', maxRunHours: 3 });
  const before = readFileSync(fx.configFile, 'utf8');
  writeBoardSettingsState(fx.configFile, { version: 5, settings: { ...defaultMachineSettings(), maxRunHours: 11 } });
  const backend = fakeBackend([]);
  assert.equal(await importMachineSettings(depsOf(fx, backend)), 'kept');
  assert.deepEqual(backend.writes, []);
  const state = readBoardSettingsState(fx.configFile);
  assert.equal(state.version, 5);
  assert.equal(state.settings.maxRunHours, 11);
  assert.match(state.problem ?? '', /holds no settings for this machine, but v5 was applied here.*edit --board/);
  assert.equal(readFileSync(fx.configFile, 'utf8'), before);
});

test('the local half runs when the board already has a document: a crash before the rewrite is finished by the next tick', async (context) => {
  const fx = fixture(context, null);
  const work = join(fx.dir, 'work');
  const sub = join(work, 'sub');
  mkdirSync(sub, { recursive: true });
  writeFileSync(
    fx.configFile,
    JSON.stringify({
      machine: 'here',
      lanes: { reviews: { slots: 1, cwd: sub } },
      maxRunHours: 9,
      dirs: { [work]: { label: 'W', ciIgnore: ['gate*'] } },
    }),
  );
  writeFileSync(join(fx.dir, BACKUP_FILE), 'the first backup');
  const backend = fakeBackend([]);
  backend.boardSettings.held = {
    version: 1,
    document: { version: 1, ...defaultMachineSettings(), lanes: { reviews: { slots: 1, default: true } } },
  };
  assert.equal(await syncOrImportSettings(depsOf(fx, backend)), 'applied');
  assert.deepEqual(fx.json(), {
    machine: 'here',
    dirs: { [work]: { ciIgnore: ['gate*'] }, [sub]: { lane: 'reviews', ciIgnore: ['gate*'] } },
  });
  assert.equal(readFileSync(join(fx.dir, BACKUP_FILE), 'utf8'), 'the first backup', 'an existing backup stays');
  assert.equal(await syncOrImportSettings(depsOf(fx, backend)), 'current');
  assert.deepEqual(backend.writes, []);
});

test('two paths that do not exist are not the same directory', () => {
  const none = (): string | undefined => undefined;
  const converted = convertLaneCwds({ '/srv/a': {} }, [{ lane: 'reviews', cwd: '/srv/b' }], ['reviews'], none);
  assert.deepEqual(converted.dirs, { '/srv/a': {} });
  assert.equal(converted.dropped.length, 1);
});

test('a dry run imports nothing and writes nothing', async (context) => {
  const fx = fixture(context, { machine: 'here', maxRunHours: 12 });
  const before = readFileSync(fx.configFile, 'utf8');
  const backend = fakeBackend([]);
  await importMachineSettings(depsOf(fx, backend, true));
  assert.equal(readFileSync(fx.configFile, 'utf8'), before);
  assert.equal(readdirSync(fx.dir).sort().join(), 'config.json');
  assert.ok(fx.logs.some((line) => line.startsWith('DRY move the tuning keys out of')));
});

test('a config.json that is a link is rewritten where it points', async (context) => {
  const fx = fixture(context, null);
  const target = join(fx.dir, 'dotfiles.json');
  writeFileSync(target, '{"machine":"here","maxRunHours":4}\n', { mode: 0o600 });
  symlinkSync(target, fx.configFile);
  await importMachineSettings(depsOf(fx, fakeBackend([])));
  assert.equal(statSync(fx.configFile, { throwIfNoEntry: false })?.isFile(), true);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { machine: 'here' });
  assert.equal(statSync(target).mode & 0o777, 0o600);
  chmodSync(target, 0o600);
});

test('syncOrImportSettings imports only when the board holds none', async (context) => {
  const fx = fixture(context, { machine: 'here', maxRunHours: 12 });
  const backend = fakeBackend([]);
  assert.equal(await syncOrImportSettings(depsOf(fx, backend)), 'imported');
  assert.equal(await syncOrImportSettings(depsOf(fx, backend)), 'current');
  backend.boardSettings.supported = false;
  assert.equal(await syncOrImportSettings(depsOf(fx, backend)), 'unsupported');
});
