import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { test } from 'node:test';
import {
  MACHINE_DEFAULTS,
  MACHINE_SETTINGS,
  MAX_DIRS,
  MAX_IGNORE_CHARS,
  MAX_IGNORE_PATTERNS,
  MAX_INTAKE_ARG_CHARS,
  MAX_INTAKE_ARGS,
  MAX_INTAKE_SCRIPTS,
  MAX_METADATA_CHARS,
  MAX_TITLE_PROMPT_CHARS,
  childKeys,
  isAgentName,
  isModelName,
  isSafeMachineName,
  machineSetting,
  MAX_LANES,
  parseBoardLanes,
  parseBoardUsageLimits,
  parseDuration,
  parseMachineSettings,
} from '@agent-board/shared';
import { schemaProblems } from '../__tests__/helpers/json-schema.mts';
import {
  AGENT_KEYS,
  AUTO_UPDATES,
  DEFAULT_INTAKE_TIMEOUT_MS,
  DIR_SETTINGS,
  INTAKE_SETTINGS,
  REPO_PATTERN,
  TOP_KEYS,
  configWarnings,
  isIntakeName,
  parseConfig,
} from './config.mts';
import { configSchema } from './schema.mts';

const schema = configSchema();
const AGENT = { description: 'Reviews', tools: ['Read'] };
const SCRIPT = { command: ['x'], mode: 'stream', dir: '/srv/a' };

test('the known-key lists of the parser are the keys of the registry, in its order', () => {
  assert.deepEqual([...TOP_KEYS], childKeys(''));
  assert.deepEqual([...DIR_SETTINGS], childKeys('dirs.<path>'));
  assert.deepEqual([...AGENT_KEYS], childKeys('agents.<name>'));
  assert.deepEqual([...INTAKE_SETTINGS], childKeys('intakeScripts.<name>'));
});

test('a config that leaves keys out reads as the registry defaults', () => {
  const config = parseConfig({ machine: 'box' });
  const { defaultLane } = MACHINE_DEFAULTS;
  assert.equal(config.pauseAfterMinutes, machineSetting('pauseAfterMinutes')?.default);
  assert.equal(config.inactivityMinutes, machineSetting('inactivityMinutes')?.default);
  assert.equal(config.maxRunHours, machineSetting('maxRunHours')?.default);
  assert.equal(config.autoUpdate, machineSetting('autoUpdate')?.default);
  assert.equal(config.defaultCwd, homedir());
  assert.equal(machineSetting('defaultCwd')?.default, '~');
  assert.deepEqual(config.lanes, [defaultLane]);
  assert.deepEqual(machineSetting('lanes')?.default, { general: { slots: 3, default: true } });
  assert.equal(parseBoardLanes({ a: {} })['a']?.slots, machineSetting('lanes.<name>.slots')?.default);
  assert.equal(parseBoardUsageLimits({}).priority, machineSetting('usageLimits.priority')?.default);
  const script = parseConfig({ intakeScripts: { a: { ...SCRIPT, mode: 'batch', every: '10m' } } }).intakeScripts?.['a'];
  assert.equal(script?.timeoutMs, parseDuration(String(machineSetting('intakeScripts.<name>.timeout')?.default)));
  assert.equal(DEFAULT_INTAKE_TIMEOUT_MS, 5 * 60_000);
  assert.equal(script?.close, machineSetting('intakeScripts.<name>.close')?.default);
});

test('the enum lists of the registry are the ones the parser takes', () => {
  assert.deepEqual(machineSetting('autoUpdate')?.enum, AUTO_UPDATES);
  for (const mode of AUTO_UPDATES) assert.equal(parseConfig({ autoUpdate: mode }).autoUpdate, mode);
  assert.throws(() => parseConfig({ autoUpdate: 'sometimes' }), /autoUpdate must be one of/);
  for (const priority of machineSetting('usageLimits.priority')?.enum ?? [])
    assert.equal(parseBoardUsageLimits({ priority }).priority, priority);
  assert.throws(() => parseBoardUsageLimits({ priority: 'low' }), /must not be low/);
  assert.deepEqual(machineSetting('intakeScripts.<name>.mode')?.enum, ['batch', 'stream']);
});

interface Boundary {
  name: string;
  config: (value: number) => Record<string, unknown>;
  // The value the registry limit allows at most / at the least, and the one past it.
  inside: number;
  outside: number;
  // The parser trims the value, so the schema leaves its text unchecked.
  trimmed?: true;
}

const text = (length: number): string => 'a'.repeat(length);
const dirs = (count: number): Record<string, object> =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`/srv/d${index}`, {}]));
const scripts = (count: number): Record<string, object> =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`s${index}`, SCRIPT]));

const BOUNDARIES: Boundary[] = [
  {
    name: 'dirs',
    config: (count) => ({ dirs: dirs(count) }),
    inside: machineSetting('dirs')?.maxProperties ?? NaN,
    outside: MAX_DIRS + 1,
  },
  {
    name: 'intakeScripts',
    config: (count) => ({ intakeScripts: scripts(count) }),
    inside: MAX_INTAKE_SCRIPTS,
    outside: MAX_INTAKE_SCRIPTS + 1,
  },
  {
    name: 'titlePrompt',
    config: (length) => ({ titlePrompt: text(length) }),
    inside: machineSetting('titlePrompt')?.maxLength ?? NaN,
    outside: MAX_TITLE_PROMPT_CHARS + 1,
  },
  {
    name: 'dirs.<path>.ciIgnore (items)',
    config: (count) => ({ dirs: { '/srv/a': { ciIgnore: Array.from({ length: count }, (_, index) => `c${index}`) } } }),
    inside: machineSetting('dirs.<path>.ciIgnore')?.maxItems ?? NaN,
    outside: MAX_IGNORE_PATTERNS + 1,
  },
  {
    name: 'dirs.<path>.ciIgnore (characters)',
    config: (length) => ({ dirs: { '/srv/a': { ciIgnore: [text(length)] } } }),
    inside: machineSetting('dirs.<path>.ciIgnore')?.items?.maxLength ?? NaN,
    outside: MAX_IGNORE_CHARS + 1,
  },
  {
    name: 'intakeScripts.<name>.command (items)',
    config: (count) => ({ intakeScripts: { a: { ...SCRIPT, command: Array.from({ length: count }, () => 'x') } } }),
    inside: machineSetting('intakeScripts.<name>.command')?.maxItems ?? NaN,
    outside: MAX_INTAKE_ARGS + 1,
  },
  {
    name: 'intakeScripts.<name>.command (characters)',
    config: (length) => ({ intakeScripts: { a: { ...SCRIPT, command: [text(length)] } } }),
    inside: machineSetting('intakeScripts.<name>.command')?.items?.maxLength ?? NaN,
    outside: MAX_INTAKE_ARG_CHARS + 1,
  },
  ...(['version', 'source'] as const).map((key) => ({
    name: `agents.<name>.${key}`,
    config: (length: number) => ({ agents: { a: { ...AGENT, [key]: text(length) } } }),
    inside: machineSetting(`agents.<name>.${key}`)?.maxLength ?? NaN,
    outside: MAX_METADATA_CHARS + 1,
  })),
];

// The tuning keys live on the board: the same limits, drawn by the checks of the settings document. Their registry entries are
// not in the schema of config.json.
const BOARD_BOUNDARIES: Boundary[] = [
  ...(['maxRunHours', 'inactivityMinutes', 'pauseAfterMinutes'] as const).map((key) => ({
    name: key,
    config: (value: number) => ({ [key]: value }),
    inside: machineSetting(key)?.minimum ?? NaN,
    outside: (machineSetting(key)?.minimum ?? NaN) - 1,
  })),
  {
    name: 'lanes.<name>.slots',
    config: (value) => ({ lanes: { a: { slots: value } } }),
    inside: machineSetting('lanes.<name>.slots')?.minimum ?? NaN,
    outside: 0,
  },
  {
    name: 'lanes',
    config: (count) => ({ lanes: Object.fromEntries(Array.from({ length: count }, (_, index) => [`l${index}`, {}])) }),
    inside: machineSetting('lanes')?.maxProperties ?? NaN,
    outside: MAX_LANES + 1,
  },
  ...(['fiveHour', 'sevenDay'] as const).flatMap((key) => {
    const setting = machineSetting(`usageLimits.${key}`);
    const config = (value: number): Record<string, unknown> => ({ usageLimits: { [key]: value } });
    return [
      { name: `usageLimits.${key} (low end)`, config, inside: setting?.minimum ?? NaN, outside: 0 },
      { name: `usageLimits.${key} (high end)`, config, inside: setting?.maximum ?? NaN, outside: 101 },
    ];
  }),
  {
    name: 'dirs.<path>.label',
    config: (length) => ({ labels: { '/srv/a': text(length) } }),
    inside: machineSetting('dirs.<path>.label')?.maxLength ?? NaN,
    outside: 65,
  },
];

function accepted(settings: Record<string, unknown>): boolean {
  try {
    parseMachineSettings(settings);
    return true;
  } catch {
    return false;
  }
}

test('the limits of the registry are where the checks of the settings document draw them', () => {
  for (const { name, config, inside, outside } of BOARD_BOUNDARIES) {
    assert.ok(Number.isFinite(inside), `${name}: the registry has the limit`);
    assert.ok(accepted(config(inside)), `${name}: ${inside} is accepted`);
    assert.ok(!accepted(config(outside)), `${name}: ${outside} is refused`);
  }
});

// Whether the CLI takes the config: a bad agent does not stop the load, but it is lost, which is a refusal here.
function parses(config: Record<string, unknown>): boolean {
  try {
    return Object.keys(parseConfig(config).agentErrors).length === 0;
  } catch {
    return false;
  }
}

test('the limits of the registry are where the parser draws them, and the schema draws them there too', () => {
  for (const { name, config, inside, outside, trimmed } of BOUNDARIES) {
    assert.ok(Number.isFinite(inside), `${name}: the registry has the limit`);
    assert.ok(parses(config(inside)), `${name}: ${inside} is accepted`);
    assert.ok(!parses(config(outside)), `${name}: ${outside} is refused`);
    assert.deepEqual(schemaProblems(schema, config(inside)), [], `${name}: the schema takes ${inside}`);
    if (trimmed !== true)
      assert.notDeepEqual(schemaProblems(schema, config(outside)), [], `${name}: the schema refuses ${outside}`);
  }
});

test('the registry knows what each pattern of the parser accepts', () => {
  const names = (pattern: string | undefined, samples: [string, boolean][], check: (text: string) => boolean): void =>
    samples.forEach(([sample, expected]) => {
      assert.equal(check(sample), expected, `parser: ${sample}`);
      assert.equal(new RegExp(pattern ?? '', 'u').test(sample), expected, `registry: ${sample}`);
    });
  names(
    machineSetting('machine')?.pattern,
    [
      ['box-1', true],
      ['a'.repeat(64), true],
      ['a'.repeat(65), false],
      ['-x', false],
      ['a b', false],
      ['', false],
    ],
    isSafeMachineName,
  );
  names(
    machineSetting('agents')?.keyPattern,
    [
      ['reviewer', true],
      ['a'.repeat(32), true],
      ['a'.repeat(33), false],
      ['Reviewer', false],
      ['a_b', false],
    ],
    isAgentName,
  );
  names(
    machineSetting('intakeScripts')?.keyPattern,
    [
      ['github-reviews', true],
      ['a'.repeat(40), true],
      ['a'.repeat(41), false],
      ['-a', false],
      ['A', false],
    ],
    isIntakeName,
  );
  names(
    machineSetting('repos')?.keyPattern,
    [
      ['acme/app.js', true],
      ['acme', false],
      ['a/b/c', false],
      ['a b/c', false],
    ],
    (sample) => REPO_PATTERN.test(sample),
  );
  names(
    machineSetting('agents.<name>.model')?.pattern,
    [
      ['opus', true],
      ['claude-sonnet-5-5[1m]', true],
      ['a'.repeat(65), false],
      ['-a', false],
      ['a b', false],
    ],
    isModelName,
  );
});

test('a key the registry marks required is one the parser requires', () => {
  const requiredOf = (parent: string): string[] =>
    MACHINE_SETTINGS.filter((setting) => setting.required === true && setting.path.startsWith(`${parent}.`)).map(
      (setting) => setting.path.slice(parent.length + 1),
    );
  assert.deepEqual(requiredOf('agents.<name>'), ['description', 'tools']);
  for (const key of requiredOf('agents.<name>')) {
    const { [key as 'tools']: _left, ...rest } = AGENT;
    assert.ok(Object.keys(parseConfig({ agents: { a: rest } }).agentErrors).length > 0, key);
  }
  assert.deepEqual(requiredOf('intakeScripts.<name>'), ['command', 'mode', 'dir']);
  for (const key of requiredOf('intakeScripts.<name>')) {
    const { [key as 'dir']: _left, ...rest } = SCRIPT;
    assert.throws(() => parseConfig({ intakeScripts: { a: rest } }), new RegExp(key));
  }
});

const FULL = {
  $schema: './config.schema.json',
  machine: 'laptop',
  defaultCwd: '~/work/app',
  autoUpdate: 'always',
  agents: {
    reviewer: {
      description: 'Reviews a PR',
      prompt: 'You review.',
      tools: ['Read', 'Bash', 'mcp__shortcut__get_story'],
      allowedTools: ['Bash(gh pr view *)'],
      disallowedTools: ['Bash(git push *)'],
      mcpServers: ['shortcut'],
      env: ['SHORTCUT_API_TOKEN'],
      model: 'opus',
      version: '3',
      source: 'https://example.com/reviewer.yaml',
    },
  },
  repos: { 'acme/app': '~/work/app' },
  dirs: {
    '~/work/app': { repo: 'acme/app', default: true, lane: 'reviews', ciIgnore: ['policy-bot*'] },
    '/srv/other': {},
  },
  titlePrompt: 'Write a title.',
  intakeScripts: {
    'github-reviews': {
      command: ['/bin/x', 'a'],
      mode: 'batch',
      every: '10m',
      timeout: '2m',
      dir: '/srv/other',
      close: false,
    },
    feed: { command: ['/bin/y'], mode: 'stream', dir: '~/work/app' },
  },
};

test('a config with every key validates, and so does what the CLI only warns about', () => {
  assert.deepEqual(schemaProblems(schema, FULL), []);
  assert.deepEqual(configWarnings(FULL), []);
  assert.ok(parses({ ...FULL, dirs: { '/srv/other': {} }, repos: {} }));
  const lenient = { ...FULL, backend: 1, intake: { x: 1 }, lanes: { general: { slots: 3 } }, maxRunHours: 4 };
  assert.ok(configWarnings(lenient).length > 0);
  assert.deepEqual(schemaProblems(schema, lenient), []);
});

test('the schema flags what the CLI refuses', () => {
  const flagged = (config: Record<string, unknown>): string[] => schemaProblems(schema, config);
  assert.match(flagged({ agents: { a: { ...AGENT, tool: ['Read'] } } }).join(), /has no key tool/);
  assert.match(flagged({ agents: { a: { description: 'x' } } }).join(), /lacks tools/);
  assert.match(flagged({ agents: { a: { ...AGENT, tools: ['Bash(git status)'] } } }).join(), /does not match/);
  assert.match(flagged({ dirs: { '/srv/a': { cwd: '/x' } } }).join(), /has no key cwd/);
  assert.match(flagged({ dirs: { relative: {} } }).join(), /does not match/);
  assert.match(flagged({ intakeScripts: { a: { ...SCRIPT, extra: 1 } } }).join(), /has no key extra/);
  assert.match(flagged({ autoUpdate: 'sometimes' }).join(), /not an allowed value/);
  assert.deepEqual(
    flagged({ lanes: {}, maxRunHours: 0 }),
    [],
    "a tuning key is not the file's, so the schema leaves it to the warning",
  );
  assert.match(flagged({ dirs: { '/srv/a': { label: 'A' } } }).join(), /has no key label/);
  assert.match(flagged({ defaultCwd: 'work' }).join(), /does not match/);
  assert.match(flagged({ repos: { 'acme-app': '/x' } }).join(), /does not match/);
});

test('the schema never refuses what the CLI takes: values the parser trims are left unchecked', () => {
  for (const dirs of [{ '/srv/a': { repo: ' acme/app ' } }, { '/srv/a': { lane: ' reviews ' } }]) {
    const config = { dirs };
    assert.ok(parses(config), JSON.stringify(dirs));
    assert.deepEqual(schemaProblems(schema, config), [], JSON.stringify(dirs));
  }
});

test('the schema never refuses what the CLI takes: null stands for a key left out where the parser reads it with ??', () => {
  const nullable = MACHINE_SETTINGS.filter((setting) => setting.nullable === true).map((setting) => setting.path);
  assert.deepEqual(nullable.toSorted(), [
    'agents.<name>.allowedTools',
    'agents.<name>.disallowedTools',
    'agents.<name>.env',
    'agents.<name>.mcpServers',
    'defaultCwd',
    'intakeScripts.<name>.close',
    'machine',
    'repos',
    'usageLimits.priority',
  ]);
  const intake = { command: ['./run.sh'], mode: 'stream', dir: '/srv/a', close: null };
  for (const config of [
    { machine: null },
    { defaultCwd: null },
    { repos: null },
    { intakeScripts: { feed: intake } },
    { agents: { reviewer: { ...AGENT, allowedTools: null, disallowedTools: null, mcpServers: null, env: null } } },
  ]) {
    assert.ok(parses(config), JSON.stringify(config));
    assert.deepEqual(schemaProblems(schema, config), [], JSON.stringify(config));
  }
  assert.equal(parseBoardUsageLimits({ priority: null }).priority, 'urgent');
});

test('the committed example configs validate', () => {
  for (const file of ['../../config.example.json', '../../examples/config.reviews.json'])
    assert.deepEqual(
      schemaProblems(schema, JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))),
      [],
      file,
    );
});

test('a $schema key is not an unknown key', () => {
  assert.deepEqual(configWarnings({ machine: 'box', $schema: './config.schema.json' }), []);
  assert.equal(parseConfig({ $schema: './config.schema.json' }).machine.length > 0, true);
});
