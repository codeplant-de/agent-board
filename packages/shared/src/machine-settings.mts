import { MACHINE_NAME_PATTERN, PRIORITIES } from './contract.mts';
import type { Priority } from './contract.mts';

// The settings of a machine, described once: the CLI reads its defaults and limits from here, and the JSON Schema of config.json,
// the tables of docs/setup.md and `board config describe` are generated from it. A setting has a scope: `local` keys live in the
// machine's config.json, `board` keys (the tuning of the machine) live in the document the board holds for it, see
// machine-settings-document.mts. The parsers (apps/cli/src/config/config.mts, machine-settings-document.mts) decide what each
// may hold; their tests hold this registry to the same values.

export type SettingType = 'string' | 'integer' | 'boolean' | 'object' | 'array';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Where a setting lives: in the machine's config.json, or in the settings document the board holds for the machine. */
export type SettingScope = 'board' | 'local';

export interface MachineSetting {
  /** The dotted path. `<name>` stands for a key the user chooses (a lane, an agent, a directory); the root is `''`. */
  path: string;
  scope: SettingScope;
  type: SettingType;
  /** Other types the key takes besides `type`. */
  alsoTypes?: readonly SettingType[];
  description: string;
  /** The section of docs/ that explains it, when a narrower one than the Config section does. `href` is `<file>.md#<anchor>`. */
  docs?: { href: string; label: string };
  default?: JsonValue;
  /** What the default is in words, where the value alone says too little (a host name, the default lane). */
  defaultText?: string;
  /** The config is refused without it. */
  required?: boolean;
  /** The parser reads the key with `??`, so `null` counts as absent. */
  nullable?: boolean;
  enum?: readonly (string | boolean)[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  /** A regular expression the whole string matches. */
  pattern?: string;
  /** The parser trims the value before it checks it, so a limit on the text as written would refuse what it accepts. */
  trimmed?: boolean;
  minItems?: number;
  maxItems?: number;
  /** Each item of a list. */
  items?: { pattern?: string; minLength?: number; maxLength?: number };
  minProperties?: number;
  maxProperties?: number;
  /** For an object keyed by names the user chooses: what a key looks like. */
  keyPattern?: string;
  /** For an object with settings of its own: whether another key is an error or only warned about and ignored. */
  unknownKeys?: 'error' | 'ignored';
}

// The values the parser falls back to. Code that needs one imports it from here instead of repeating the number.
export const MACHINE_DEFAULTS = {
  defaultCwd: '~',
  pauseAfterMinutes: 5,
  inactivityMinutes: 15,
  maxRunHours: 6,
  autoUpdate: 'incompatible',
  laneSlots: 1,
  usagePriority: 'urgent',
  intakeTimeout: '5m',
  intakeClose: 'todo',
  defaultLane: { name: 'general', slots: 3, default: true },
  handoverAfterMinutes: 50,
  handoverMinContextTokens: 40_000,
} as const;

// What closing a key does to its task: `todo` moves one that waits in Todo for a fresh start to Done, `open` closes whatever it
// is doing (except Backlog), `false` closes nothing. The config also takes `true` for `todo`.
export const INTAKE_CLOSE_MODES = ['todo', 'open'] as const;
export type IntakeClose = false | (typeof INTAKE_CLOSE_MODES)[number];

// What a machine does when its CLI is behind the board: "incompatible" updates when the board refuses this CLI,
// "always" also when a newer release exists and no worker runs, "never" leaves it to the user.
export const AUTO_UPDATES = ['incompatible', 'always', 'never'] as const;
export type AutoUpdate = (typeof AUTO_UPDATES)[number];

// `low` is the lowest priority, so holding everything below it would hold nothing.
export const USAGE_HOLD_PRIORITIES: readonly Priority[] = PRIORITIES.filter((priority) => priority !== 'low');

// A hand-over run starts at the earliest this long after the session's last request, and at the latest before
// HANDOVER_LATEST_MINUTES (55, handover.mts), so the window is never empty.
export const MIN_HANDOVER_AFTER_MINUTES = 5;
export const MAX_HANDOVER_AFTER_MINUTES = 54;
export const MAX_HANDOVER_CONTEXT_TOKENS = 2_000_000;

export const MIN_USAGE_PERCENT = 1;
export const MAX_USAGE_PERCENT = 100;
export const MAX_DIRS = 200;
// The catalogue a machine sends names its lanes, and takes no more.
export const MAX_LANES = 20;
export const MAX_IGNORE_PATTERNS = 20;
export const MAX_IGNORE_CHARS = 100;
// The instructions for a title travel in the prompt of a short, cheap call.
export const MAX_TITLE_PROMPT_CHARS = 2000;
export const MAX_INTAKE_SCRIPTS = 50;
export const MAX_INTAKE_ARGS = 100;
export const MAX_INTAKE_ARG_CHARS = 4096;
export const MAX_METADATA_CHARS = 2000;

// The shapes below repeat what the parser checks with code (apps/cli/src/config/config.mts, contract.mts); the registry tests
// compare each with its check.
const ABSOLUTE_PATH = '^(/|~/|~$)';
const REPO_NAME = '^[^/\\s]+/[^/\\s]+$';
const AGENT_NAME_PATTERN = '^[a-z0-9][a-z0-9-]{0,31}$';
const INTAKE_NAME_PATTERN = '^[a-z0-9][a-z0-9-]{0,39}$';
const TOOL_NAME_PATTERN = '^[A-Za-z][A-Za-z0-9_:.*-]*$';
const ENV_NAME_PATTERN = '^[A-Za-z_][A-Za-z0-9_]*$';
const MODEL_NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._\\-\\[\\]]{0,63}$';
const ONE_LINE_PATTERN = '^[^\\u0000-\\u001f\\u007f]*$';

// A setting as it is written below: its scope follows from its path (see BOARD_KEYS).
type Entry = Omit<MachineSetting, 'scope'>;

const SETUP = 'setup.md';
const LANES = { href: 'workers.md#lanes', label: 'Lanes' };
const USAGE = { href: 'workers.md#usage-limits', label: 'Usage limits' };
const HANDOVER = { href: 'workers.md#hand-over-before-the-cache-expires', label: 'Hand-over' };
const AGENTS = { href: 'workers.md#agents', label: 'Agents' };
const DIRS = { href: `${SETUP}#dirs`, label: 'dirs' };
const INTAKE = { href: 'usage.md#intake-scripts', label: 'Intake scripts' };

const stringList = (description: string, extra: Partial<Entry> = {}): Omit<Entry, 'path'> => ({
  type: 'array',
  description,
  docs: AGENTS,
  items: {},
  ...extra,
});

const agentSettings: readonly Entry[] = [
  {
    path: 'agents.<name>.description',
    type: 'string',
    required: true,
    minLength: 1,
    description: 'What the agent is for. Claude Code requires one.',
    docs: AGENTS,
  },
  {
    path: 'agents.<name>.prompt',
    type: 'string',
    description: "The agent's system prompt.",
    docs: AGENTS,
  },
  {
    path: 'agents.<name>.tools',
    ...stringList(
      'Tool names only, such as `Read`, `Bash` or `mcp__shortcut__get_story`. A pattern such as `Bash(git status)` belongs in `allowedTools`.',
      { required: true, minItems: 1, items: { pattern: TOOL_NAME_PATTERN } },
    ),
  },
  {
    path: 'agents.<name>.allowedTools',
    nullable: true,
    ...stringList('The allow rules. In `dontAsk` mode, whatever they do not allow is refused.', { default: [] }),
  },
  {
    path: 'agents.<name>.disallowedTools',
    nullable: true,
    ...stringList('Deny rules on top of the allow rules.', { default: [] }),
  },
  {
    path: 'agents.<name>.mcpServers',
    nullable: true,
    ...stringList("Names of servers the worker copies from the working directory's `.mcp.json`.", { default: [] }),
  },
  {
    path: 'agents.<name>.env',
    nullable: true,
    ...stringList(
      "Names of variables the worker copies from the working directory's `.claude/settings.json` and `.claude/settings.local.json`.",
      { default: [], items: { pattern: ENV_NAME_PATTERN } },
    ),
  },
  {
    path: 'agents.<name>.model',
    type: 'string',
    pattern: MODEL_NAME_PATTERN,
    description: 'The model the agent runs on, an alias such as `opus` or a full model id.',
    docs: AGENTS,
  },
  {
    path: 'agents.<name>.version',
    type: 'string',
    maxLength: MAX_METADATA_CHARS,
    pattern: ONE_LINE_PATTERN,
    description:
      'The version of a shared definition, one line. It describes the definition and changes nothing about a run.',
    docs: AGENTS,
  },
  {
    path: 'agents.<name>.source',
    type: 'string',
    maxLength: MAX_METADATA_CHARS,
    pattern: ONE_LINE_PATTERN,
    description: 'Where `board agents add` got the definition, one line. It changes nothing about a run.',
    docs: AGENTS,
  },
];

const dirSettings: readonly Entry[] = [
  {
    path: 'dirs.<path>.label',
    type: 'string',
    trimmed: true,
    minLength: 1,
    maxLength: 64,
    description:
      'A short name the New task form shows with the path. 1 to 64 characters, no control characters, no space around it. It lives in the settings the board holds for the machine, not in config.json.',
    docs: DIRS,
  },
  {
    path: 'dirs.<path>.repo',
    type: 'string',
    trimmed: true,
    pattern: REPO_NAME,
    description:
      "`owner/name`. The directory is that repository's checkout, like a `repos` entry. Never sent to the board.",
    docs: DIRS,
  },
  {
    path: 'dirs.<path>.default',
    type: 'boolean',
    enum: [true],
    description: 'Only `true`. Tasks without a directory run here, like `defaultCwd`. At most one entry.',
    docs: DIRS,
  },
  {
    path: 'dirs.<path>.lane',
    type: 'string',
    trimmed: true,
    description:
      "A lane of the machine's settings on the board. That lane's tasks without a directory run here. At most one entry per lane. A lane the board does not have is ignored with a warning.",
    docs: DIRS,
  },
  {
    path: 'dirs.<path>.ciIgnore',
    type: 'array',
    minItems: 1,
    maxItems: MAX_IGNORE_PATTERNS,
    items: { minLength: 1, maxLength: MAX_IGNORE_CHARS },
    description:
      'Check names that `board watch --ci` leaves out when started in this directory or below. Stays on this machine: the board is never sent it.',
    docs: { href: `${SETUP}#ciignore`, label: 'ciIgnore' },
  },
];

const intakeSettings: readonly Entry[] = [
  {
    path: 'intakeScripts.<name>.command',
    type: 'array',
    required: true,
    minItems: 1,
    maxItems: MAX_INTAKE_ARGS,
    items: { maxLength: MAX_INTAKE_ARG_CHARS },
    description:
      "The program and its arguments, as a list. It runs without a shell, so quoting and `~` are the caller's business.",
    docs: INTAKE,
  },
  {
    path: 'intakeScripts.<name>.mode',
    type: 'string',
    required: true,
    enum: ['batch', 'stream'],
    description: '`batch`: runs every `every` and ends. `stream`: kept running, and started again when it exits.',
    docs: INTAKE,
  },
  {
    path: 'intakeScripts.<name>.every',
    type: 'string',
    description:
      'Batch only, required: how often it runs, counted from the start of the previous run (`10m`, `1h30m`; 1 minute at the least).',
    docs: INTAKE,
  },
  {
    path: 'intakeScripts.<name>.timeout',
    type: 'string',
    default: MACHINE_DEFAULTS.intakeTimeout,
    description: 'Batch only: a run that takes longer is killed (1 minute at the least).',
    docs: INTAKE,
  },
  {
    path: 'intakeScripts.<name>.dir',
    type: 'string',
    required: true,
    pattern: ABSOLUTE_PATH,
    description:
      'An absolute path: where the script runs, and the directory its tasks are bound to unless a line names another. It must be a directory `board dirs` lists.',
    docs: INTAKE,
  },
  {
    path: 'intakeScripts.<name>.close',
    nullable: true,
    type: 'string',
    alsoTypes: ['boolean'],
    enum: ['todo', 'open', true, false],
    default: MACHINE_DEFAULTS.intakeClose,
    description:
      'What happens to the task of an item that goes away. `"todo"` (or `true`) moves a task waiting in Todo for a fresh start to Done. `"open"` also stops and closes a task that runs, waits, or sits in Needs me. `false` leaves the task open.',
    docs: INTAKE,
  },
];

const settings: readonly Entry[] = [
  {
    path: '',
    type: 'object',
    unknownKeys: 'ignored',
    description: "This machine's config.json.",
  },
  {
    path: 'machine',
    nullable: true,
    type: 'string',
    pattern: `^${MACHINE_NAME_PATTERN}$`,
    defaultText: 'The host name up to the first dot.',
    description: "This machine's name on the board. It must match the name of its token.",
    docs: { href: `${SETUP}#machine-names`, label: 'Machine names' },
  },
  {
    path: 'lanes',
    type: 'object',
    minProperties: 1,
    keyPattern: `^${MACHINE_NAME_PATTERN}$`,
    default: { [MACHINE_DEFAULTS.defaultLane.name]: { slots: 3, default: true } },
    defaultText: '`general`, 3 slots, the default.',
    maxProperties: MAX_LANES,
    description:
      'Lane name to `{ "slots": n, "default": true }`. At most one lane is marked `default` (without a mark, the first lane is). A lane\'s directory is the `lane` setting of a `dirs` entry.',
    docs: LANES,
  },
  {
    path: 'lanes.<name>',
    type: 'object',
    unknownKeys: 'ignored',
    description: 'One lane: the slots for one kind of work.',
    docs: LANES,
  },
  {
    path: 'lanes.<name>.slots',
    type: 'integer',
    minimum: 1,
    default: MACHINE_DEFAULTS.laneSlots,
    description: 'How many runs the lane has at once.',
    docs: LANES,
  },
  {
    path: 'lanes.<name>.default',
    type: 'boolean',
    description: 'Marks the lane that owns the tasks naming no lane. At most one lane is marked.',
    docs: LANES,
  },
  {
    path: 'defaultCwd',
    nullable: true,
    type: 'string',
    pattern: ABSOLUTE_PATH,
    default: MACHINE_DEFAULTS.defaultCwd,
    description: 'Where a task without a directory of its own runs. An absolute path (or `~/...`).',
  },
  {
    path: 'pauseAfterMinutes',
    type: 'integer',
    minimum: 1,
    default: MACHINE_DEFAULTS.pauseAfterMinutes,
    description: "A borrowed run is paused for its lane's own work only after this long.",
  },
  {
    path: 'inactivityMinutes',
    type: 'integer',
    minimum: 1,
    default: MACHINE_DEFAULTS.inactivityMinutes,
    description: 'A run with no tool call for this long is stopped.',
  },
  {
    path: 'maxRunHours',
    type: 'integer',
    minimum: 1,
    default: MACHINE_DEFAULTS.maxRunHours,
    description: 'A run is stopped after this long, however busy.',
  },
  {
    path: 'autoUpdate',
    type: 'string',
    enum: AUTO_UPDATES,
    default: MACHINE_DEFAULTS.autoUpdate,
    description: 'What the dispatcher does when this CLI is behind the board.',
    docs: { href: `${SETUP}#autoupdate`, label: '`autoUpdate`' },
  },
  {
    path: 'agents',
    type: 'object',
    keyPattern: AGENT_NAME_PATTERN,
    description: 'Named agents a task can run as.',
    docs: { href: `${SETUP}#agents`, label: 'agents' },
  },
  {
    path: 'agents.<name>',
    type: 'object',
    unknownKeys: 'error',
    description:
      'A task that runs as this agent has only its tools, and only what its lists allow. An unknown key makes the agent unusable: a misspelt deny list must not fail open.',
    docs: AGENTS,
  },
  ...agentSettings,
  {
    path: 'repos',
    nullable: true,
    type: 'object',
    keyPattern: REPO_NAME,
    description: '`owner/name` to local checkout. A task whose prompt names a PR of that repository runs there.',
    defaultText: 'None.',
  },
  {
    path: 'repos.<owner/name>',
    type: 'string',
    minLength: 1,
    description: 'The local checkout of the repository. An absolute path (or `~/...`).',
  },
  {
    path: 'dirs',
    type: 'object',
    maxProperties: MAX_DIRS,
    keyPattern: ABSOLUTE_PATH,
    description:
      'The directories workers may run in, keyed by path (`~/` works), each with its settings or `{}`. With the key, workers run only in a listed directory or below one.',
    docs: DIRS,
  },
  {
    path: 'dirs.<path>',
    type: 'object',
    unknownKeys: 'error',
    description: 'One directory workers may run in, with its optional settings.',
    docs: DIRS,
  },
  ...dirSettings,
  {
    path: 'usageLimits',
    type: 'object',
    unknownKeys: 'ignored',
    description: 'Holds Todo tasks back while Claude usage is high.',
    docs: { href: `${SETUP}#usagelimits`, label: 'usageLimits' },
  },
  {
    path: 'usageLimits.fiveHour',
    type: 'integer',
    minimum: MIN_USAGE_PERCENT,
    maximum: MAX_USAGE_PERCENT,
    description:
      'The percent of the 5-hour usage at which Todo tasks below `priority` are not started. A window without a number is not limited.',
    docs: USAGE,
  },
  {
    path: 'usageLimits.sevenDay',
    type: 'integer',
    minimum: MIN_USAGE_PERCENT,
    maximum: MAX_USAGE_PERCENT,
    description:
      'The percent of the 7-day usage at which Todo tasks below `priority` are not started. A window without a number is not limited.',
    docs: USAGE,
  },
  {
    path: 'usageLimits.priority',
    nullable: true,
    type: 'string',
    enum: USAGE_HOLD_PRIORITIES,
    default: MACHINE_DEFAULTS.usagePriority,
    description:
      'The lowest priority that still starts while a threshold is reached. `low` is refused, since it would hold nothing.',
    docs: USAGE,
  },
  {
    path: 'handover',
    type: 'object',
    unknownKeys: 'ignored',
    description:
      "Writes a hand-over of a parked task's Claude session shortly before its prompt cache expires, and starts the next run fresh from it once the cache has expired. Present (even `{}`): on.",
    docs: { href: `${SETUP}#handover`, label: 'handover' },
  },
  {
    path: 'handover.afterMinutes',
    type: 'integer',
    minimum: MIN_HANDOVER_AFTER_MINUTES,
    maximum: MAX_HANDOVER_AFTER_MINUTES,
    default: MACHINE_DEFAULTS.handoverAfterMinutes,
    description:
      "How many minutes after the session's last request the hand-over run may start. It is skipped when no slot is free before minute 55.",
    docs: HANDOVER,
  },
  {
    path: 'handover.minContextTokens',
    type: 'integer',
    minimum: 0,
    maximum: MAX_HANDOVER_CONTEXT_TOKENS,
    default: MACHINE_DEFAULTS.handoverMinContextTokens,
    description: 'A session whose context was smaller than this many tokens at its last request gets no hand-over.',
    docs: HANDOVER,
  },
  {
    path: 'titlePrompt',
    type: 'string',
    minLength: 1,
    maxLength: MAX_TITLE_PROMPT_CHARS,
    defaultText: 'Name the subject and the goal, at most 8 words, no quotes (see below).',
    description:
      'The instructions for the title the agent writes after the first turn of a task you left unnamed. Text of 1 to 2000 characters.',
    docs: { href: 'workers.md#titles-the-agent-writes', label: 'Titles' },
  },
  {
    path: 'intakeScripts',
    type: 'object',
    maxProperties: MAX_INTAKE_SCRIPTS,
    keyPattern: INTAKE_NAME_PATTERN,
    description: 'Scripts that print lines to schedule, run by the intake unit.',
    docs: { href: `${SETUP}#intakescripts`, label: 'intakeScripts' },
  },
  {
    path: 'intakeScripts.<name>',
    type: 'object',
    unknownKeys: 'error',
    description: 'One script: a program that prints one JSON line per item to schedule.',
    docs: INTAKE,
  },
  ...intakeSettings,
];

/**
 * The tuning keys that live on the board, as paths. Everything below one (and the label of a directory) is the board's too.
 * Everything else stays in config.json: `repo` and `ciIgnore` never leave the machine.
 */
export const BOARD_KEYS = [
  'lanes',
  'pauseAfterMinutes',
  'inactivityMinutes',
  'maxRunHours',
  'usageLimits',
  'handover',
] as const;
export type BoardKey = (typeof BOARD_KEYS)[number];

const BOARD_PATHS: readonly string[] = [...BOARD_KEYS, 'dirs.<path>.label'];

/** Where the setting at `path` lives. */
export const scopeOf = (path: string): SettingScope =>
  BOARD_PATHS.some((board) => path === board || path.startsWith(`${board}.`)) ? 'board' : 'local';

export const MACHINE_SETTINGS: readonly MachineSetting[] = settings.map((setting) => ({
  ...setting,
  scope: scopeOf(setting.path),
}));

export const isBoardKey = (key: string): key is BoardKey => BOARD_KEYS.some((board) => board === key);

const placeholder = /^<[^>]*>$/;
const segmentsOf = (path: string): string[] => (path === '' ? [] : path.split('.'));
const parentOf = (path: string): string => segmentsOf(path).slice(0, -1).join('.');
const lastSegment = (path: string): string => segmentsOf(path).at(-1) ?? '';

/** Whether a path's last segment is a name the user chooses. */
export const isNamedEntry = (path: string): boolean => placeholder.test(lastSegment(path));

const byPath = new Map(MACHINE_SETTINGS.map((setting) => [setting.path, setting]));

export function machineSetting(path: string): MachineSetting | undefined {
  return byPath.get(path);
}

/** The settings directly below `path`: a named entry (`lanes.<name>`) is one child of `lanes`. */
export function childSettings(path: string): MachineSetting[] {
  return MACHINE_SETTINGS.filter((setting) => setting.path !== '' && parentOf(setting.path) === path);
}

/** The names of the fixed keys below `path`, in the order of the registry. */
export function childKeys(path: string): string[] {
  return childSettings(path)
    .filter((setting) => !isNamedEntry(setting.path))
    .map((setting) => lastSegment(setting.path));
}

/** The keys of config.json the CLI reads, in the order the registry lists them. */
export const TOP_LEVEL_KEYS: readonly string[] = childKeys('');

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `lanes.reviews.slots` matches `lanes.<name>.slots`. A name may hold dots (`~/a.b`, `acme/app.js`), so a `<name>` takes any
// text, and the longest registry path that fits is the one meant.
function matcherOf(path: string): RegExp {
  const source = segmentsOf(path)
    .map((segment) => (placeholder.test(segment) ? '.+' : escaped(segment)))
    .join('\\.');
  return new RegExp(`^${source}$`);
}

const matchers = MACHINE_SETTINGS.filter((setting) => setting.path !== '').map(
  (setting) => [setting, matcherOf(setting.path)] as const,
);

/** The setting a typed key such as `lanes.reviews.slots` stands for, or undefined when it is none. */
export function settingOfKey(key: string): MachineSetting | undefined {
  const exact = byPath.get(key);
  if (exact !== undefined) return exact;
  return matchers
    .filter(([, matcher]) => matcher.test(key))
    .map(([setting]) => setting)
    .sort((a, b) => b.path.length - a.path.length)[0];
}

/** What limits a setting has, as short phrases. */
export function limitsOf(setting: MachineSetting): string[] {
  const phrases: string[] = [];
  const range = (low: number | undefined, high: number | undefined, unit: string): void => {
    if (low !== undefined && high !== undefined) phrases.push(`${low} to ${high} ${unit}`);
    else if (low !== undefined) phrases.push(`at least ${low} ${unit}`);
    else if (high !== undefined) phrases.push(`at most ${high} ${unit}`);
  };
  if (setting.enum !== undefined) phrases.push(`one of ${setting.enum.map(String).join(', ')}`);
  if (setting.type === 'integer') range(setting.minimum, setting.maximum, '');
  if (setting.type === 'string') range(setting.minLength, setting.maxLength, 'characters');
  if (setting.type === 'array') {
    range(setting.minItems, setting.maxItems, 'items');
    if (setting.items?.maxLength !== undefined) phrases.push(`each at most ${setting.items.maxLength} characters`);
  }
  if (setting.maxProperties !== undefined) phrases.push(`at most ${setting.maxProperties} entries`);
  return phrases.map((phrase) => phrase.trim());
}
