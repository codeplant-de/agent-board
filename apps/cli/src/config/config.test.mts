import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defaultMachineSettings } from '@agent-board/shared';
import type { MachineSettings } from '@agent-board/shared';
import type { BoardSettingsState } from './board-settings.mts';
import {
  ConfigError,
  configWarnings,
  IGNORED_BOARD_KEY,
  IGNORED_DIR_LABEL,
  isIgnoredBoardKeyWarning,
  isMissingLaneWarning,
  isOverrideWarning,
  isSafeMode,
  MISSING_LANE,
  loadConfig,
  loadConfigWarnings,
  parseConfig,
  readSecretFile,
  REMOVED_INTAKE,
  defaultLane,
} from './config.mts';

const valid = {
  repos: { 'cosuno/cosuno': '~/x' },
};

// The board's settings as this machine applied them, with `overrides` on the defaults.
const board = (overrides: Partial<MachineSettings> = {}, version = 3): BoardSettingsState => ({
  version,
  settings: { ...defaultMachineSettings(), ...overrides },
});

test('a valid config gets defaults', () => {
  const config = parseConfig(valid);
  assert.deepEqual(config.lanes, [{ name: 'general', slots: 3, default: true }]);
  assert.ok(config.defaultCwd.startsWith('/') && !config.defaultCwd.includes('~'));
  assert.deepEqual([config.pauseAfterMinutes, config.inactivityMinutes, config.maxRunHours], [5, 15, 6]);
  assert.ok(!config.repos['cosuno/cosuno']?.startsWith('~'));
});

test('titlePrompt is optional text of bounded length, kept as written', () => {
  assert.equal(parseConfig(valid).titlePrompt, undefined);
  assert.equal(parseConfig({ ...valid, titlePrompt: 'Name it in 3 words.' }).titlePrompt, 'Name it in 3 words.');
  for (const bad of ['', '  ', 5, null, 'x'.repeat(2001)])
    assert.throws(
      () => parseConfig({ ...valid, titlePrompt: bad }),
      /titlePrompt must be text of 1 to 2000 characters/,
    );
});

test('invalid configs are refused with a pointed message', () => {
  const cases: [unknown, RegExp][] = [
    ['nope', /top level/],
    [{ ...valid, defaultCwd: 'relative' }, /defaultCwd/],
    [{ ...valid, repos: { bad: '/x' } }, /owner\/name/],
  ];
  for (const [input, message] of cases)
    assert.throws(
      () => parseConfig(input),
      (error) => error instanceof ConfigError && message.test(error.message),
    );
});

test('a machine name that is too long is refused with the limit, and one of 64 characters is accepted', () => {
  assert.throws(
    () => parseConfig({ ...valid, machine: 'm'.repeat(65) }),
    (error) =>
      error instanceof ConfigError && /1 to 64 characters/.test(error.message) && /65 characters/.test(error.message),
  );
  assert.equal(parseConfig({ ...valid, machine: 'm'.repeat(64) }).machine, 'm'.repeat(64));
});

test('only modes 600 and 400 pass', () => {
  assert.equal(isSafeMode(0o100600), true);
  assert.equal(isSafeMode(0o100400), true);
  for (const mode of [0o644, 0o640, 0o660, 0o700, 0o666]) assert.equal(isSafeMode(mode), false);
});

test('a secret file is refused unless owner-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-board-'));
  const file = join(dir, 'secret');
  writeFileSync(file, 'x\n');
  chmodSync(file, 0o644);
  assert.throws(() => readSecretFile(file, 'secret file'), /mode 600 or 400, is 644/);
  chmodSync(file, 0o600);
  assert.equal(readSecretFile(file, 'secret file'), 'x\n');
  assert.throws(() => readSecretFile(join(dir, 'missing'), 'secret file'), /secret file missing/);
});

test('a pipe is read whatever its mode: macOS shows 440 for the pipe behind /dev/stdin, and only a regular file is checked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-board-'));
  const fifo = join(dir, 'pipe');
  try {
    execFileSync('mkfifo', ['-m', '0666', fifo]);
    const writer = spawn('sh', ['-c', `echo piped > '${fifo}'`], { stdio: 'ignore' });
    assert.equal(readSecretFile(fifo, 'secret file'), 'piped\n');
    writer.kill();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('old keys of earlier versions are ignored', () => {
  const config = parseConfig({
    ...valid,
    backend: { command: ['~/bin/web-backend'] },
    labels: ['x'],
    intakeLabel: 'y',
    sandbox: {},
  });
  assert.equal(config.machine, parseConfig(valid).machine);
  assert.ok(!('backendCommand' in config));
});

test('a missing config.json is the defaults only when the command allows it; any other problem is an error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-board-'));
  try {
    const path = join(dir, 'config.json');
    assert.throws(() => loadConfig(path), /config file missing: .*run "board init"/);
    assert.deepEqual(loadConfig(path, { optionalConfig: true }).lanes, [{ name: 'general', slots: 3, default: true }]);
    writeFileSync(path, '{ nope');
    assert.throws(() => loadConfig(path, { optionalConfig: true }), /not valid JSON/);
    writeFileSync(path, '{"defaultCwd": 3}');
    assert.throws(() => loadConfig(path, { optionalConfig: true }), ConfigError);
    rmSync(path);
    mkdirSync(path);
    assert.throws(() => loadConfig(path, { optionalConfig: true }), /cannot read the config file .* \(EISDIR\)/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a machine name is 1 to 64 characters, and a longer one says what the rule is and how long it was', () => {
  assert.equal(parseConfig({ machine: 'm'.repeat(64) }).machine, 'm'.repeat(64));
  assert.throws(
    () => parseConfig({ machine: 'm'.repeat(65) }),
    /machine must be a name of 1 to 64 characters: .*\(65 characters\)/,
  );
});

test('autoUpdate defaults to incompatible, takes the three modes and refuses anything else', () => {
  assert.equal(parseConfig(valid).autoUpdate, 'incompatible');
  for (const mode of ['incompatible', 'always', 'never'])
    assert.equal(parseConfig({ ...valid, autoUpdate: mode }).autoUpdate, mode);
  for (const bad of ['sometimes', true, null, 1])
    assert.throws(
      () => parseConfig({ ...valid, autoUpdate: bad }),
      /config: autoUpdate must be one of incompatible, always, never/,
    );
});

test('dirs is undefined without the key, and an empty object is a list that allows nothing', () => {
  assert.equal(parseConfig(valid).dirs, undefined);
  assert.equal('dirs' in parseConfig(valid), false);
  assert.deepEqual(parseConfig({ ...valid, dirs: {} }).dirs, []);
});

test('dirs keys are expanded and normalised, in config order', () => {
  const config = parseConfig({ ...valid, dirs: { '~/work': {}, '/srv/a/': {}, '/srv/b/../c': {} } });
  assert.deepEqual(config.dirs, [{ path: `${homedir()}/work` }, { path: '/srv/a' }, { path: '/srv/c' }]);
});

test('a bad dirs entry is refused with a pointed message', () => {
  const cases: [unknown, RegExp][] = [
    [[], /dirs must be an object/],
    ['/srv', /dirs must be an object/],
    [{ '/srv': true }, /dirs\["\/srv"\] must be an object/],
    [{ '/srv': [] }, /must be an object/],
    [{ '/srv': null }, /must be an object/],
    [{ relative: {} }, /absolute path/],
    [{ '/a\nb': {} }, /absolute path/],
    [{ ['/' + 'x'.repeat(4100)]: {} }, /absolute path/],
    [{ '/srv': { mode: 'rw' } }, /no setting "mode"/],
    [{ '/srv': {}, '/srv/': {} }, /the same directory/],
    [{ [`${homedir()}/w`]: {}, '~/w': {} }, /the same directory/],
  ];
  for (const [dirs, message] of cases)
    assert.throws(
      () => parseConfig({ ...valid, dirs }),
      (error) => error instanceof ConfigError && message.test(error.message),
      JSON.stringify(dirs).slice(0, 60),
    );
});

test('a dirs entry takes repo, default and lane, and its label comes from the board, never from the file', () => {
  const config = parseConfig(
    {
      ...valid,
      dirs: {
        '/srv/a': { label: '  Board  ', repo: 'acme/board', default: true, lane: 'reviews' },
        '/srv/b': { label: 'Other' },
        '/srv/c': {},
      },
    },
    board({
      lanes: { reviews: { slots: 1 }, general: { slots: 1, default: true } },
      labels: { '/srv/a': 'Board label', '/srv/c': 'C' },
    }),
  );
  assert.deepEqual(config.dirs, [
    { path: '/srv/a', label: 'Board label', repo: 'acme/board', default: true, lane: 'reviews' },
    { path: '/srv/b' },
    { path: '/srv/c', label: 'C' },
  ]);
});

test('a dirs setting is folded into repos, defaultCwd and the lane directory, and wins over the old key', () => {
  const lanes = { reviews: { slots: 1 }, general: { slots: 1, default: true as const } };
  const config = parseConfig(
    {
      ...valid,
      defaultCwd: '/old/default',
      repos: { 'acme/board': '/old/board', 'acme/other': '/srv/other' },
      dirs: { '/srv/a': { repo: 'acme/board', default: true, lane: 'reviews' } },
    },
    board({ lanes }),
  );
  assert.deepEqual(config.repos, { 'acme/board': '/srv/a', 'acme/other': '/srv/other' });
  assert.equal(config.defaultCwd, '/srv/a');
  assert.deepEqual(
    config.lanes.map(({ name, cwd }) => [name, cwd]),
    [
      ['reviews', '/srv/a'],
      ['general', undefined],
    ],
  );
  const without = parseConfig({ ...valid, defaultCwd: '/old/default', dirs: { '/srv/a': {} } }, board({ lanes }));
  assert.equal(without.defaultCwd, '/old/default');
  assert.equal(without.lanes[0]?.cwd, undefined);
});

test('a directory whose lane the board lacks is a warning and routes nothing; the lane may be any name', () => {
  const raw = { ...valid, dirs: { '/srv/a': { lane: 'gone' }, '/srv/b': { lane: 'reviews' } } };
  const settings = board({ lanes: { reviews: { slots: 1, default: true } } });
  const config = parseConfig(raw, settings);
  assert.deepEqual(
    config.lanes.map(({ cwd }) => cwd),
    ['/srv/b'],
  );
  assert.deepEqual(configWarnings(raw, settings.settings), [MISSING_LANE('/srv/a', 'gone')]);
  assert.equal(isMissingLaneWarning(MISSING_LANE('/srv/a', 'gone')), true);
  assert.deepEqual(configWarnings(raw), [], 'without the board lanes there is nothing to judge by');
  assert.throws(() => parseConfig({ dirs: { '/a': { lane: 'bad name' } } }), /\.lane must be a lane name/);
});

test('a bad dirs setting is refused, pointing at the entry and the setting', () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ '/a': { repo: 'board' } }, /\.repo must look like owner\/name/],
    [{ '/a': { repo: 'a/b/c' } }, /\.repo must look like owner\/name/],
    [{ '/a': { repo: 3 } }, /\.repo must look like owner\/name/],
    [{ '/a': { default: false } }, /\.default must be true \(leave the key out/],
    [{ '/a': { default: 'true' } }, /\.default must be true/],
    [{ '/a': { lane: 4 } }, /\.lane must be a lane name/],
    [{ '/a': { claudeAiConnectors: 'true' } }, /\.claudeAiConnectors must be true or false/],
    [{ '/a': { claudeAiConnectors: null } }, /\.claudeAiConnectors must be true or false/],
    [{ '/a': { cwd: '/x' } }, /no setting "cwd" \(it takes label, repo, default, lane, ciIgnore, claudeAiConnectors\)/],
    [{ '/a': { repo: 'o/n' }, '/b': { repo: 'o/n' } }, /both set repo "o\/n"/],
    [
      { '/a': { default: true }, '/b': { default: true } },
      /dirs\["\/a"\] and dirs\["\/b"\] are both the default directory/,
    ],
    [{ '/a': { lane: 'reviews' }, '/b': { lane: 'reviews' } }, /both set lane "reviews"/],
  ];
  for (const [dirs, message] of cases)
    assert.throws(
      () => parseConfig({ ...valid, dirs }),
      (error) => error instanceof ConfigError && message.test(error.message),
      JSON.stringify(dirs),
    );
  assert.doesNotThrow(() => parseConfig({ ...valid, dirs: { '/a': { lane: 'reviews' }, '/b': { lane: 'other' } } }));
});

test('a label left in a dirs entry is not checked, since it is ignored', () => {
  for (const label of ['', '   ', 'x'.repeat(65), 'a\nb', 1])
    assert.doesNotThrow(() => parseConfig({ ...valid, dirs: { '/a': { label } } }), JSON.stringify(label));
});

test('a dirs setting over a different old path is a warning; the same path is none', () => {
  const raw = {
    repos: { 'acme/board': '/old/board', 'acme/same': '~/same' },
    defaultCwd: '/old/default',
    dirs: {
      '/srv/a': { repo: 'acme/board', default: true },
      [`${homedir()}/same`]: { repo: 'acme/same' },
    },
  };
  assert.deepEqual(configWarnings(raw), [
    'repos.acme/board is overridden by dirs["/srv/a"].repo',
    'defaultCwd is overridden by dirs["/srv/a"].default',
  ]);
  assert.deepEqual(configWarnings({ ...raw, repos: {}, defaultCwd: undefined }), []);
  assert.equal(isOverrideWarning('repos.a/b is overridden by dirs["/x"].repo'), true);
  assert.equal(isOverrideWarning('unknown key "x", ignored'), false);
});

test('dirs holds at most 200 entries', () => {
  const dirs = (count: number): Record<string, object> =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`/srv/d${index}`, {}]));
  assert.equal(parseConfig({ ...valid, dirs: dirs(200) }).dirs?.length, 200);
  assert.throws(() => parseConfig({ ...valid, dirs: dirs(201) }), /more than 200/);
});

test('a misspelt key at any level is a warning naming the nearest known key, not an error', () => {
  const raw = { ...valid, inactivityMinuts: 60, lane: { reviews: { default: true } }, autoUpdat: 'never' };
  assert.doesNotThrow(() => parseConfig(raw));
  assert.deepEqual(configWarnings(raw), [
    'unknown key "inactivityMinuts", ignored; did you mean "inactivityMinutes"?',
    'unknown key "lane", ignored; did you mean "lanes"?',
    'unknown key "autoUpdat", ignored; did you mean "autoUpdate"?',
  ]);
});

test('an unknown key close to no known one lists the keys of its level', () => {
  assert.deepEqual(configWarnings({ backend: { command: ['/x'] } }), [
    'unknown key "backend", ignored; known here: machine, lanes, defaultCwd, pauseAfterMinutes, inactivityMinutes, maxRunHours, autoUpdate, claudeAiConnectors, agents, repos, dirs, usageLimits, titlePrompt, intakeScripts',
  ]);
});

test('a config with only known keys, or no object at all, has no warnings', () => {
  assert.deepEqual(configWarnings(valid), []);
  assert.deepEqual(configWarnings({ dirs: { '/srv/a': {} } }), []);
  for (const raw of [undefined, null, [], 'x']) assert.deepEqual(configWarnings(raw), []);
});

test('loadConfigWarnings reads the file and is quiet when it is missing or broken', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-warn-'));
  try {
    const path = join(dir, 'config.json');
    assert.deepEqual(loadConfigWarnings(path), []);
    writeFileSync(path, '{ nope');
    assert.deepEqual(loadConfigWarnings(path), []);
    writeFileSync(path, '{"autoUpdat": "never"}');
    assert.deepEqual(loadConfigWarnings(path), ['unknown key "autoUpdat", ignored; did you mean "autoUpdate"?']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

const REVIEWER = {
  description: 'Reviews a PR.',
  prompt: 'You review.',
  tools: ['Read', 'Bash'],
  allowedTools: ['Bash(gh pr view *)'],
  disallowedTools: ['Bash(git push *)'],
  mcpServers: ['shortcut'],
  env: ['CIRCLECI_TOKEN'],
  model: 'opus',
};

test('a config without agents has none', () => {
  assert.deepEqual(parseConfig({}).agents, {});
});

test('an agent is read with every key it takes', () => {
  assert.deepEqual(parseConfig({ agents: { reviewer: REVIEWER } }).agents, { reviewer: REVIEWER });
});

test('an agent needs only a description and tools, and the rest is empty', () => {
  assert.deepEqual(parseConfig({ agents: { 'a-1': { description: 'd', tools: ['Read'] } } }).agents, {
    'a-1': { description: 'd', tools: ['Read'], allowedTools: [], disallowedTools: [], env: [], mcpServers: [] },
  });
});

// What parseConfig says about the agents it could not read.
const failing = (make: () => ReturnType<typeof parseConfig>, expected: RegExp, message?: string): void =>
  assert.match(Object.values(make().agentErrors).join('\n'), expected, message);

test('one agent that cannot be read does not stop the config: the others and the rest load, and the reason is kept by name', () => {
  const config = parseConfig({
    repos: { 'a/b': '/x' },
    agents: { good: REVIEWER, broken: { ...REVIEWER, disallowedTool: [] }, Bad: REVIEWER },
  });
  assert.deepEqual(Object.keys(config.agents), ['good']);
  assert.deepEqual(Object.keys(config.agentErrors), ['broken', 'Bad']);
  assert.match(config.agentErrors['broken'] ?? '', /agents\.broken has no key "disallowedTool"/);
  assert.deepEqual(Object.keys(config.repos), ['a/b']);
  assert.throws(() => parseConfig({ agents: { a: REVIEWER }, defaultCwd: 'rel' }), /defaultCwd/);
});

test('agents is an object of objects named by lowercase names of at most 32 characters', () => {
  const agent = { description: 'd', tools: ['Read'] };
  for (const bad of [[], 'x', null]) assert.throws(() => parseConfig({ agents: bad }), /agents must be an object/);
  for (const name of ['Reviewer', '-a', 'a_b', 'a b', '', 'a'.repeat(33), 'ü'])
    failing(() => parseConfig({ agents: { [name]: agent } }), /agent name .* must be lowercase letters/, name);
  assert.deepEqual(
    parseConfig({ agents: { ['a'.repeat(32)]: agent, '0': agent, constructor: agent } }).agentErrors,
    {},
  );
  failing(() => parseConfig({ agents: { a: 'x' } }), /agents\.a must be an object/);
});

test('an unknown key in an agent is an error, with the nearest known key', () => {
  failing(
    () => parseConfig({ agents: { a: { ...REVIEWER, disallowedTool: ['Bash(rm *)'] } } }),
    /agents\.a has no key "disallowedTool"; did you mean "disallowedTools"\?/,
  );
  failing(
    () => parseConfig({ agents: { a: { ...REVIEWER, zzzzzzzz: 1 } } }),
    /no key "zzzzzzzz"; it takes description/,
  );
});

test('an agent needs a description and a non-empty tools list of plain tool names', () => {
  const { description: _d, ...noDescription } = REVIEWER;
  const { tools: _t, ...noTools } = REVIEWER;
  failing(() => parseConfig({ agents: { a: noDescription } }), /agents\.a\.description must be a non-empty string/);
  failing(() => parseConfig({ agents: { a: { ...REVIEWER, description: ' ' } } }), /description/);
  failing(() => parseConfig({ agents: { a: noTools } }), /agents\.a\.tools must be a non-empty list of tool names/);
  failing(() => parseConfig({ agents: { a: { ...REVIEWER, tools: [] } } }), /non-empty list of tool names/);
  failing(() => parseConfig({ agents: { a: { ...REVIEWER, tools: ['Read', 5] } } }), /tools must be a list of strings/);
  failing(
    () => parseConfig({ agents: { a: { ...REVIEWER, tools: ['Bash(git status)'] } } }),
    /tools names "Bash\(git status\)", which is not a tool name; rules with arguments belong in allowedTools/,
  );
  failing(() => parseConfig({ agents: { a: { ...REVIEWER, tools: ['-x'] } } }), /not a tool name/);
  assert.deepEqual(
    parseConfig({ agents: { a: { ...REVIEWER, tools: ['mcp__shortcut__get_story', 'Edit'] } } }).agentErrors,
    {},
  );
});

test("an agent's other keys are type-checked", () => {
  const bad = (override: Record<string, unknown>) => parseConfig({ agents: { a: { ...REVIEWER, ...override } } });
  failing(() => bad({ prompt: 3 }), /agents\.a\.prompt must be a string/);
  failing(() => bad({ model: 'bad model!' }), /agents\.a\.model must be a model name/);
  failing(() => bad({ model: 3 }), /model name/);
  failing(() => bad({ allowedTools: 'Bash' }), /agents\.a\.allowedTools must be a list of strings/);
  failing(() => bad({ disallowedTools: [1] }), /agents\.a\.disallowedTools must be a list of strings/);
  failing(() => bad({ allowedTools: ['--debug'] }), /take tool rules, not "--debug"/);
  failing(() => bad({ disallowedTools: [' '] }), /take tool rules/);
  failing(() => bad({ mcpServers: 'shortcut' }), /agents\.a\.mcpServers must be a list of strings/);
  failing(() => bad({ mcpServers: [''] }), /mcpServers must name servers/);
  failing(() => bad({ env: ['1BAD'] }), /agents\.a\.env names "1BAD", which is not a variable name/);
  failing(() => bad({ env: 'X' }), /agents\.a\.env must be a list of strings/);
});

test('agents is a known top-level key, so it draws no warning', () => {
  assert.deepEqual(configWarnings({ agents: {} }), []);
});

test('an intake key is ignored with a warning that names the replacement, whatever it holds', () => {
  for (const intake of [{}, { agent: 'reviewer', prompt: 'no url' }, { priority: 'asap' }, 'nope']) {
    const raw = { ...valid, intake };
    assert.doesNotThrow(() => parseConfig(raw), 'a config error would stop dispatch on a machine that has the old key');
    assert.deepEqual(configWarnings(raw), [REMOVED_INTAKE]);
  }
  assert.match(REMOVED_INTAKE, /board example github-reviews.*agents\.<name>/);
  assert.equal('intake' in parseConfig({ ...valid, intake: {} }), false);
});

test('the tuning of the board is what the config applies: lanes, limits and usage limits', () => {
  assert.equal(parseConfig(valid).usageLimits, undefined);
  assert.equal('usageLimits' in parseConfig(valid), false);
  const config = parseConfig(
    valid,
    board({
      lanes: { reviews: { slots: 2 }, general: { slots: 3, default: true } },
      pauseAfterMinutes: 7,
      inactivityMinutes: 20,
      maxRunHours: 9,
      usageLimits: { fiveHour: 80 },
    }),
  );
  assert.deepEqual(config.lanes, [
    { name: 'reviews', slots: 2, default: false },
    { name: 'general', slots: 3, default: true },
  ]);
  assert.deepEqual([config.pauseAfterMinutes, config.inactivityMinutes, config.maxRunHours], [7, 20, 9]);
  assert.deepEqual(config.usageLimits, { fiveHour: 80, priority: 'urgent' });
  assert.deepEqual(config.boardSettings, { version: 3 });
  assert.deepEqual(parseConfig(valid).boardSettings, { version: null }, 'no settings applied yet: the defaults');
  assert.deepEqual(parseConfig(valid, { ...board(), problem: 'refused' }).boardSettings, {
    version: 3,
    problem: 'refused',
  });
});

test('without a lane marked default the first lane is the default', () => {
  const marks = (lanes: MachineSettings['lanes']) => parseConfig({}, board({ lanes })).lanes.map(({ default: d }) => d);
  assert.deepEqual(marks({ general: { slots: 2 } }), [true]);
  assert.deepEqual(marks({ a: { slots: 1 }, b: { slots: 1 } }), [true, false]);
  assert.deepEqual(marks({ a: { slots: 1 }, b: { slots: 1, default: true } }), [false, true]);
  assert.equal(
    defaultLane(parseConfig({}, board({ lanes: { a: { slots: 1 }, b: { slots: 1, default: true } } })).lanes).name,
    'b',
  );
});

test('a tuning key left in config.json is ignored with a warning, and so is a label', () => {
  const raw = {
    ...valid,
    lanes: { reviews: { slots: 9, cwd: '/x' } },
    maxRunHours: 99,
    pauseAfterMinutes: 1,
    inactivityMinutes: 1,
    usageLimits: { fiveHour: 1 },
    dirs: { '/srv/a': { label: 'A' } },
  };
  const config = parseConfig(raw);
  assert.deepEqual(config.lanes, [{ name: 'general', slots: 3, default: true }]);
  assert.equal(config.maxRunHours, 6);
  assert.equal(config.usageLimits, undefined);
  assert.equal(config.dirs?.[0]?.label, undefined);
  const warnings = configWarnings(raw);
  assert.deepEqual(warnings, [
    IGNORED_BOARD_KEY('lanes'),
    IGNORED_BOARD_KEY('pauseAfterMinutes'),
    IGNORED_BOARD_KEY('inactivityMinutes'),
    IGNORED_BOARD_KEY('maxRunHours'),
    IGNORED_BOARD_KEY('usageLimits'),
    IGNORED_DIR_LABEL('/srv/a'),
  ]);
  assert.ok(warnings.every((warning) => isIgnoredBoardKeyWarning(warning)));
  assert.equal(isIgnoredBoardKeyWarning('unknown key "x", ignored'), false);
  assert.match(IGNORED_BOARD_KEY('maxRunHours'), /lives in the settings the board holds for this machine/);
});

test('a dirs entry takes ciIgnore, a list of 1 to 20 valid check-name patterns', () => {
  const config = parseConfig({ ...valid, dirs: { '/a': { ciIgnore: ['policy-bot*', 'hold *'] }, '/b': {} } });
  assert.deepEqual(config.dirs, [{ path: '/a', ciIgnore: ['policy-bot*', 'hold *'] }, { path: '/b' }]);
  const twenty = Array.from({ length: 20 }, (_, index) => `c${index}`);
  assert.equal(parseConfig({ ...valid, dirs: { '/a': { ciIgnore: twenty } } }).dirs?.[0]?.ciIgnore?.length, 20);
  for (const ciIgnore of ['policy-bot*', [], [''], [1], ['a\nb'], ['x'.repeat(101)], [...twenty, 'one-more']])
    assert.throws(
      () => parseConfig({ ...valid, dirs: { '/a': { ciIgnore } } }),
      /dirs\["\/a"\]\.ciIgnore must be a list of 1 to 20 check names/,
      JSON.stringify(ciIgnore).slice(0, 40),
    );
});

const SCRIPT = { command: ['/opt/gr.sh', 'acme/app=/work/app'], mode: 'batch', every: '10m', dir: '/work/app' };

test('intakeScripts is undefined without the key, and a script is read with its defaults', () => {
  assert.equal(parseConfig(valid).intakeScripts, undefined);
  const config = parseConfig({
    ...valid,
    intakeScripts: { 'github-reviews': SCRIPT, inbox: { command: ['x'], mode: 'stream', dir: '~/work' } },
  });
  assert.deepEqual(config.intakeScripts, {
    'github-reviews': {
      command: ['/opt/gr.sh', 'acme/app=/work/app'],
      mode: 'batch',
      everyMs: 600_000,
      timeoutMs: 300_000,
      dir: '/work/app',
      close: 'todo',
    },
    inbox: { command: ['x'], mode: 'stream', dir: `${homedir()}/work`, close: 'todo' },
  });
});

test('close takes true (the same as "todo"), false, "todo" and "open"', () => {
  const closeOf = (close: unknown): unknown =>
    parseConfig({ intakeScripts: { a: { ...SCRIPT, close } } }).intakeScripts?.['a']?.close;
  assert.deepEqual([true, false, 'todo', 'open', null].map(closeOf), ['todo', false, 'todo', 'open', 'todo']);
});

test('a batch script takes its own timeout and close:false; durations read as the flags do', () => {
  const config = parseConfig({
    ...valid,
    intakeScripts: { a: { ...SCRIPT, every: '1h30m', timeout: '2h', close: false } },
  });
  assert.deepEqual(
    [config.intakeScripts?.['a']?.everyMs, config.intakeScripts?.['a']?.timeoutMs, config.intakeScripts?.['a']?.close],
    [90 * 60_000, 120 * 60_000, false],
  );
});

test('a bad intakeScripts entry is refused with a pointed message', () => {
  const refused = (intakeScripts: unknown, message: RegExp): void =>
    assert.throws(() => parseConfig({ ...valid, intakeScripts }), message, JSON.stringify(intakeScripts));
  refused([], /intakeScripts must be an object keyed by script name/);
  refused({ 'Bad Name': SCRIPT }, /intakeScripts name "Bad Name" must be lowercase letters, digits and hyphens/);
  refused({ '-a': SCRIPT }, /must be lowercase letters/);
  refused({ ['a'.repeat(41)]: SCRIPT }, /must be lowercase letters/);
  refused({ a: 'x' }, /intakeScripts\.a must be an object/);
  refused(
    { a: { ...SCRIPT, extra: 1 } },
    /intakeScripts\.a has no setting "extra" \(it takes command, mode, every, timeout, dir, close\)/,
  );
  refused({ a: { ...SCRIPT, mode: 'sometimes' } }, /a\.mode must be "batch" or "stream"/);
  refused({ a: { ...SCRIPT, command: 'run.sh' } }, /a\.command must be a list of 1 to 100 strings/);
  refused({ a: { ...SCRIPT, command: [] } }, /a\.command must be a list/);
  refused({ a: { ...SCRIPT, command: ['x', 3] } }, /a\.command must be a list/);
  refused({ a: { ...SCRIPT, command: ['x\0y'] } }, /a\.command must be a list/);
  refused({ a: { ...SCRIPT, command: ['x'.repeat(5000)] } }, /a\.command must be a list/);
  refused({ a: { ...SCRIPT, command: [''] } }, /a\.command must start with the program to run/);
  refused({ a: { ...SCRIPT, dir: 'relative/dir' } }, /a\.dir must be an absolute path/);
  refused({ a: { ...SCRIPT, dir: undefined } }, /a\.dir must be an absolute path/);
  refused({ a: { ...SCRIPT, every: undefined } }, /a\.every is required for a batch script/);
  refused({ a: { ...SCRIPT, every: '30s' } }, /a\.every: "30s" is not a duration/);
  refused({ a: { ...SCRIPT, every: 10 } }, /a\.every must be a duration such as "10m"/);
  refused({ a: { ...SCRIPT, every: '0m' } }, /a\.every: a duration must be longer than zero/);
  refused({ a: { ...SCRIPT, timeout: 'soon' } }, /a\.timeout: "soon" is not a duration/);
  refused({ a: { ...SCRIPT, close: 'yes' } }, /a\.close must be true, false, "todo" or "open"/);
  refused({ a: { command: ['x'], mode: 'stream', dir: '/w', every: '10m' } }, /a\.every belongs to a batch script/);
  refused({ a: { command: ['x'], mode: 'stream', dir: '/w', timeout: '10m' } }, /a\.timeout belongs to a batch script/);
  refused(
    Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`s${index}`, SCRIPT])),
    /lists more than 50 scripts/,
  );
});

test('intakeScripts is a known key, and the removed intake key stays a warning of its own', () => {
  assert.deepEqual(configWarnings({ ...valid, intakeScripts: { a: SCRIPT } }), []);
  assert.deepEqual(configWarnings({ ...valid, intake: {} }), [REMOVED_INTAKE]);
});

test('claudeAiConnectors is off by default, takes true and false, and refuses anything else', () => {
  assert.equal(parseConfig(valid).claudeAiConnectors, false);
  assert.equal(parseConfig({ ...valid, claudeAiConnectors: true }).claudeAiConnectors, true);
  assert.equal(parseConfig({ ...valid, claudeAiConnectors: false }).claudeAiConnectors, false);
  for (const bad of ['true', 1, null, []])
    assert.throws(
      () => parseConfig({ ...valid, claudeAiConnectors: bad }),
      /config: claudeAiConnectors must be true or false/,
    );
});

test('a dirs entry keeps its claudeAiConnectors, true or false, and leaves it out otherwise', () => {
  const { dirs } = parseConfig({
    ...valid,
    dirs: { '/a': { claudeAiConnectors: true }, '/b': { claudeAiConnectors: false }, '/c': {} },
  });
  assert.deepEqual(dirs, [
    { path: '/a', claudeAiConnectors: true },
    { path: '/b', claudeAiConnectors: false },
    { path: '/c' },
  ]);
});
