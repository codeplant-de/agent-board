import { chmodSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  ContractError,
  MACHINE_SETTINGS,
  childKeys,
  isBoardKey,
  isNamedEntry,
  isRecord,
  limitsOf,
  parseMachineSettings,
  settingOfKey,
} from '@agent-board/shared';
import type { Backend, MachineSetting, MachineSettings } from '@agent-board/shared';
import { UsageError } from '../cli.mts';
import { readBoardSettingsState } from '../config/board-settings.mts';
import type { BoardSettingsState } from '../config/board-settings.mts';
import {
  ConfigError,
  TOP_KEYS,
  configWarnings,
  isMissingLaneWarning,
  nearestKey,
  parseConfig,
} from '../config/config.mts';
import type { Config } from '../config/config.mts';
import { configTarget, readConfigFile, readConfigText, writeConfigFile } from '../config/config-file.mts';
import { UNCOVERED_HINT, isAllowedDir, isDirectory, routedDirs } from '../config/dirs.mts';
import { SCHEMA_REF, configSchema, configSchemaText, schemaFileOf } from '../config/schema.mts';
import { plainLine } from '../output/terminal.mts';
import { errorText } from '../output/text.mts';
import { reportDirsSync } from './dirs.mts';
import { currentBoardSettings, saveBoardSettings } from './settings-write.mts';
import type { SettingsWriteDeps } from './settings-write.mts';

export interface ConfigDeps {
  configFile: string;
  dryRun: boolean;
  print: (line: string) => void;
  // JSON on stdout alone, for `show --json`.
  printJson: (value: unknown) => void;
  // A change to `dirs` is sent to the board like `board dirs` does; the tuning keys are read from and saved to the board.
  backend: Pick<
    Backend,
    'checkDirs' | 'setDirs' | 'machineSettingsVersion' | 'getMachineSettings' | 'setMachineSettings'
  >;
  // $VISUAL, else $EDITOR: the command line of the editor, read by the shell, or undefined when neither is set.
  editor: string | undefined;
  // Whether stdin is a terminal, which an editor needs.
  interactive: boolean;
  // Runs the editor with the terminal and returns its exit status; undefined when it could not be started.
  runEditor: (argv: string[]) => number | undefined;
}

// The settings of the file with a default of their own, which `get` answers for when the file leaves them out.
const DEFAULTED = ['machine', 'defaultCwd', 'autoUpdate'] as const;
type Defaulted = (typeof DEFAULTED)[number];
const isDefaulted = (key: string): key is Defaulted => DEFAULTED.some((name) => name === key);

const DIRS_POINTER =
  'the entries of dirs are changed with "board dirs" (add, rm, set, unset), a label too (it lives on the board); "board config set dirs <json>" replaces the whole list';

const shown = (text: string): string => plainLine(text).slice(0, 80);
const compact = (value: unknown): string => plainLine(JSON.stringify(value) ?? 'undefined');

function warn(deps: Pick<ConfigDeps, 'print'>, line: string): void {
  deps.print(`warning: ${plainLine(line)}`);
}

const boardOf = (deps: Pick<ConfigDeps, 'configFile'>): BoardSettingsState => readBoardSettingsState(deps.configFile);

// What a typed key means as a path into the document. A name that holds dots (a lane, a `dirs` path, `owner/name.js` under
// `repos`) is told from the dots between names by what the document has: the longest key that fits wins.
function pathOf(raw: Record<string, unknown>, key: string): string[] {
  const path: string[] = [];
  let node: unknown = raw;
  let rest = key;
  while (rest !== '') {
    const own = isRecord(node)
      ? Object.keys(node)
          .filter((name) => rest === name || rest.startsWith(`${name}.`))
          .sort((a, b) => b.length - a.length)[0]
      : undefined;
    const wholeKey = path.length === 1 && path[0] === 'repos';
    const segment = wholeKey ? rest : (own ?? rest.split('.')[0] ?? rest);
    path.push(segment);
    rest = rest.slice(segment.length + 1);
    node = isRecord(node) && Object.hasOwn(node, segment) ? node[segment] : undefined;
  }
  return path;
}

function checkedPath(raw: Record<string, unknown>, key: string): string[] {
  const path = pathOf(raw, key);
  if (path.length === 0 || path.some((segment) => segment === '' || segment === '__proto__'))
    throw new UsageError(
      `"${shown(key)}" is not a key of config.json: use names joined by dots, such as lanes.reviews.slots`,
    );
  return path;
}

type Found = { found: true; value: unknown } | { found: false };

function valueAt(raw: Record<string, unknown>, path: string[]): Found {
  let node: unknown = raw;
  for (const segment of path) {
    if (Array.isArray(node) && /^\d+$/.test(segment) && Number(segment) < node.length) node = node[Number(segment)];
    else if (isRecord(node) && Object.hasOwn(node, segment)) node = node[segment];
    else return { found: false };
  }
  return { found: true, value: node };
}

const bare = (value: unknown): string => (typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? ''));

// What the typed value is: JSON when it parses, else the text itself.
function parseValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** What is wrong with each route of `config` (a directory work is sent to), by the route's label and path. */
function routeProblems(config: Config): Map<string, string> {
  const problems = new Map<string, string>();
  for (const { label, path } of routedDirs(config)) {
    const where = `${label} ${plainLine(path)}`;
    if (!isDirectory(path))
      problems.set(`${label} ${path}`, `${where} is not an existing directory: tasks routed there stop in Needs me`);
    else if (!isAllowedDir(config.dirs, path))
      problems.set(`${label} ${path}`, `${where} is in no listed directory: ${UNCOVERED_HINT}`);
  }
  return problems;
}

/** The problems of the routes of `config` that `known` did not have already. */
function brokenRoutes(config: Config, known: Config | undefined): string[] {
  const knownKeys = known === undefined ? new Map<string, string>() : routeProblems(known);
  return [...routeProblems(config)].filter(([key]) => !knownKeys.has(key)).map(([, problem]) => problem);
}

/**
 * What stops `after` from replacing `before`, or undefined. The whole document is checked, since a value that is fine alone can
 * break another part (a lane the `dirs` list names). A misspelt key is refused because the CLI would ignore it and keep the
 * default, an agent that would not load is refused because a task naming it would fail closed, and a route that was fine and
 * now is not a directory or not in the `dirs` list is refused because the work sent there would stop in Needs me.
 */
function refusal(
  before: Config,
  beforeRaw: unknown,
  after: Record<string, unknown>,
  board: BoardSettingsState,
): string | undefined {
  let config: Config;
  try {
    config = parseConfig(after, board);
  } catch (error) {
    if (error instanceof ConfigError) return error.message;
    throw error;
  }
  const brokenAgent = Object.keys(config.agentErrors).find((name) => !(name in before.agentErrors));
  if (brokenAgent !== undefined) return config.agentErrors[brokenAgent];
  const known = configWarnings(beforeRaw, board.settings);
  const unknown = configWarnings(after, board.settings).find(
    (warning) => warning.startsWith('unknown key') && !known.includes(warning),
  );
  return unknown ?? brokenRoutes(config, before)[0];
}

function refuse(reason: string): never {
  throw new UsageError(`${plainLine(reason)}; nothing was written`);
}

// The limits the dispatcher's sweep reads from the file on every tick, so they reach runs that are already going.
const LIMITS = [
  { key: 'maxRunHours', effect: 'a run past it is stopped then' },
  { key: 'inactivityMinutes', effect: 'a run quiet for longer is stopped then' },
  { key: 'pauseAfterMinutes', effect: 'a borrowed run past it can be paused then' },
] as const;

function noteChange(deps: ConfigDeps, before: Config | undefined, after: Config): void {
  if (before !== undefined && before.machine !== after.machine)
    warn(
      deps,
      `this machine's name changed from "${shown(before.machine)}" to "${shown(after.machine)}". The board names a machine by its token, not by this file: claims for "${shown(after.machine)}" are refused until the token was issued for that name, and a task whose session lives under "${shown(before.machine)}" will not resume here`,
    );
  if (before?.dirs !== undefined && after.dirs === undefined)
    deps.print('the dirs list is gone: workers on this machine may run in any directory again');
  const moved = LIMITS.filter(({ key }) => before !== undefined && before[key] !== after[key]);
  if (moved.length > 0)
    deps.print(
      `the dispatcher applies the new ${moved.map(({ key, effect }) => `${key} (${effect})`).join(' and ')} to runs that are already going from its next tick`,
    );
  deps.print(
    'takes effect at the next dispatch tick; a run that is already going keeps the other settings it started with',
  );
  const dropped = (before?.dirs ?? []).filter(({ path }) => !after.dirs?.some((entry) => entry.path === path));
  if (after.dirs !== undefined && dropped.length > 0)
    warn(
      deps,
      `dirs no longer lists ${dropped.map(({ path }) => plainLine(path)).join(', ')}: work still pinned to it will stop in Needs me ("board dirs rm" checks for that)`,
    );
}

async function afterChange(
  deps: ConfigDeps,
  before: { raw: Record<string, unknown>; config: Config } | undefined,
  after: { raw: Record<string, unknown>; config: Config },
): Promise<void> {
  if (deps.dryRun) return;
  noteChange(deps, before?.config, after.config);
  if (!isDeepStrictEqual(before?.raw['dirs'], after.raw['dirs'])) await reportDirsSync(deps);
}

const label = (name: string): string => name.padEnd(19);

// Where a key's value comes from: the board's settings (at the version applied), the file, or the default.
const boardSource = (board: BoardSettingsState): string =>
  board.version === null ? '(default)' : `(board v${board.version})`;

function lineOf(config: Config, raw: Record<string, unknown>, key: Defaulted): string {
  const value = config[key];
  const fromDirs = key === 'defaultCwd' && config.dirs?.some((entry) => entry.default === true) === true;
  const origin = key in raw ? '  (local)' : fromDirs ? '  (from dirs)' : '  (default)';
  return `${label(key)}${plainLine(String(value))}${origin}`;
}

/** The settings the board holds for this machine as the file's own keys write them: the tuning keys, without the labels. */
function boardDocument(settings: MachineSettings): Record<string, unknown> {
  const { labels: _labels, usageLimits, handover, ...rest } = settings;
  return {
    ...rest,
    ...(usageLimits === undefined ? {} : { usageLimits }),
    ...(handover === undefined ? {} : { handover }),
  };
}

export function configShow(deps: ConfigDeps, flags: { json?: boolean } = {}): void {
  const { raw } = readConfigFile(deps.configFile);
  const board = boardOf(deps);
  if (flags.json) {
    const local = Object.fromEntries(Object.entries(raw).filter(([key]) => !isBoardKey(key)));
    deps.printJson({ ...local, ...boardDocument(board.settings) });
    return;
  }
  const config = parseConfig(raw, board);
  const source = boardSource(board);
  deps.print(plainLine(deps.configFile));
  deps.print(lineOf(config, raw, 'machine'));
  deps.print(lineOf(config, raw, 'defaultCwd'));
  for (const key of ['pauseAfterMinutes', 'inactivityMinutes', 'maxRunHours'] as const)
    deps.print(`${label(key)}${config[key]}  ${source}`);
  deps.print(lineOf(config, raw, 'autoUpdate'));
  deps.print(`${label('lanes')}${source}`);
  for (const lane of config.lanes)
    deps.print(
      `  ${plainLine(lane.name)}  slots ${lane.slots}${lane.default ? '  default' : ''}${lane.cwd === undefined ? '' : `  dir ${plainLine(lane.cwd)}`}`,
    );
  const limits = config.usageLimits;
  deps.print(
    `${label('usageLimits')}${
      limits === undefined
        ? `none  ${source}`
        : `${[
            limits.fiveHour === undefined ? undefined : `5-hour ${limits.fiveHour}%`,
            limits.sevenDay === undefined ? undefined : `7-day ${limits.sevenDay}%`,
            `holds below ${limits.priority}`,
          ]
            .filter((part) => part !== undefined)
            .join(', ')}  ${source}`
    }`,
  );
  const { handover } = config;
  deps.print(
    `${label('handover')}${
      handover === undefined
        ? `off  ${source}`
        : `after ${handover.afterMinutes} min, from ${handover.minContextTokens} tokens of context  ${source}`
    }`,
  );
  const repos = Object.entries(config.repos);
  deps.print(`${label('repos')}${repos.length === 0 ? 'none' : ''}`.trimEnd());
  for (const [repo, dir] of repos) deps.print(`  ${plainLine(repo)}  ${plainLine(dir)}`);
  const rawAgents = isRecord(raw['agents']) ? Object.keys(raw['agents']) : [];
  deps.print(`${label('agents')}${rawAgents.length === 0 ? 'none' : ''}`.trimEnd());
  for (const name of rawAgents) {
    const problem = config.agentErrors[name];
    deps.print(`  ${plainLine(name)}${problem === undefined ? '' : `  broken: ${plainLine(problem)}`}`);
  }
  deps.print(
    `${label('dirs')}${config.dirs === undefined ? 'not set: workers on this machine may run in any directory' : `${config.dirs.length} listed, enforced: workers run only in them`}  ("board dirs" shows and changes them)`,
  );
  if (board.version === null)
    deps.print(
      'no settings from the board are applied yet: the defaults apply until the next dispatch tick imports the tuning keys of config.json',
    );
  if (board.problem !== undefined) warn(deps, `the board's newer settings are not applied: ${board.problem}`);
  for (const warning of configWarnings(raw, board.settings)) warn(deps, warning);
}

export function configGet(deps: ConfigDeps, key: string): void {
  const { raw: file } = readConfigFile(deps.configFile);
  const board = boardOf(deps);
  const [first] = key.split('.');
  const onBoard = first !== undefined && isBoardKey(first);
  // A tuning key is read from the settings this machine applied, not from the file, which no longer holds it.
  const raw = onBoard ? boardDocument(board.settings) : file;
  const path = checkedPath(raw, key);
  const found = valueAt(raw, path);
  if (found.found) {
    deps.print(bare(found.value));
    return;
  }
  const [top] = path;
  if (path.length === 1 && top !== undefined && isDefaulted(top)) {
    deps.print(bare(parseConfig(raw, board)[top]));
    return;
  }
  throw new UsageError(
    onBoard
      ? `${shown(key)} is not set in the board's settings of this machine`
      : `${shown(key)} is not set in ${plainLine(deps.configFile)}`,
  );
}

function guardWrite(path: string[]): void {
  if (path[0] === 'dirs' && path.length > 1) throw new UsageError(DIRS_POINTER);
}

const kind = (value: unknown): string =>
  Array.isArray(value) ? 'a list' : value === null ? 'null' : `a ${typeof value}`;

// A copy of `raw` with the value at `path` set, the objects on the way created.
function withValue(raw: Record<string, unknown>, path: string[], value: unknown): Record<string, unknown> {
  const next = structuredClone(raw);
  let node = next;
  path.slice(0, -1).forEach((segment, index) => {
    const child = Object.hasOwn(node, segment) ? node[segment] : undefined;
    if (child === undefined) {
      const created: Record<string, unknown> = {};
      node[segment] = created;
      node = created;
    } else if (isRecord(child)) node = child;
    else
      throw new UsageError(
        `${shown(path.slice(0, index + 1).join('.'))} is ${kind(child)}, not an object: set it as a whole instead`,
      );
  });
  node[path[path.length - 1] ?? ''] = value;
  return next;
}

// A copy of `raw` without the value at `path`.
function withoutValue(raw: Record<string, unknown>, path: string[]): Record<string, unknown> {
  const next = structuredClone(raw);
  let node: unknown = next;
  for (const segment of path.slice(0, -1)) node = isRecord(node) ? node[segment] : undefined;
  if (!isRecord(node))
    throw new UsageError(`${shown(path.join('.'))} is inside a list: set the list as a whole instead`);
  delete node[path[path.length - 1] ?? ''];
  return next;
}

function write(deps: ConfigDeps, line: string, next: Record<string, unknown>, mode: number): void {
  if (deps.dryRun) deps.print(`DRY ${line} (in ${plainLine(deps.configFile)})`);
  else writeConfigFile(deps.configFile, next, mode);
}

const isTuningKey = (key: string): boolean => {
  const [first] = key.split('.');
  return first !== undefined && isBoardKey(first);
};

function settingsDeps(deps: ConfigDeps, config: Config): SettingsWriteDeps {
  return {
    backend: deps.backend,
    machine: config.machine,
    configFile: deps.configFile,
    dryRun: deps.dryRun,
    print: deps.print,
  };
}

/** What stops `next` from replacing the board's settings, or undefined: the whole document is checked, the labels it keeps included. */
function settingsRefusal(current: MachineSettings, next: Record<string, unknown>): string | undefined {
  try {
    parseMachineSettings({ ...next, labels: current.labels });
    return undefined;
  } catch (error) {
    if (error instanceof ContractError) return error.message;
    throw error;
  }
}

const settingsOf = (current: MachineSettings, next: Record<string, unknown>): MachineSettings =>
  parseMachineSettings({ ...next, labels: current.labels });

// What saving new settings means for this machine: the limits reach runs that are going, the rest counts from the next claim.
function noteSettingsChange(deps: ConfigDeps, before: MachineSettings, after: MachineSettings, version: number): void {
  const moved = LIMITS.filter(({ key }) => before[key] !== after[key]);
  deps.print(
    `saved settings v${version} on the board; this machine applies them from its next dispatch tick, as every other machine of the board does`,
  );
  if (moved.length > 0)
    deps.print(
      `the dispatcher applies the new ${moved.map(({ key, effect }) => `${key} (${effect})`).join(' and ')} to runs that are already going from its next tick`,
    );
  deps.print(
    'the lanes and slots count from the next claim; a run that is already going keeps the other settings it started with',
  );
}

function warnMissingLanes(deps: ConfigDeps, raw: Record<string, unknown>, after: MachineSettings): void {
  for (const warning of configWarnings(raw, after).filter(isMissingLaneWarning)) warn(deps, warning);
}

async function setOnBoard(deps: ConfigDeps, key: string, change: { text: string } | { unset: true }): Promise<void> {
  const { raw: file } = readConfigFile(deps.configFile);
  const board = boardOf(deps);
  const config = parseConfig(file, board);
  const write = settingsDeps(deps, config);
  const current = await currentBoardSettings(write);
  const document = boardDocument(current.settings);
  const path = checkedPath(document, key);
  const name = shown(path.join('.'));
  let next: Record<string, unknown>;
  if ('unset' in change) {
    if (!valueAt(document, path).found) {
      deps.print(`${name} is not set`);
      return;
    }
    next = withoutValue(document, path);
  } else {
    const value = parseValue(change.text);
    const held = valueAt(document, path);
    if (held.found && isDeepStrictEqual(held.value, value)) {
      deps.print(`${name} is already ${compact(value)}`);
      return;
    }
    next = withValue(document, path, value);
  }
  const problem = settingsRefusal(current.settings, next);
  const verb =
    'unset' in change
      ? `${name} cannot be removed`
      : `${name} cannot be ${compact(parseValue(change.text)).slice(0, 80)}`;
  if (problem !== undefined) refuse(`${verb}: ${problem}`);
  const after = settingsOf(current.settings, next);
  if (isDeepStrictEqual(after, current.settings)) {
    deps.print(`${name} is already ${'unset' in change ? 'at its default' : 'that'}`);
    return;
  }
  const version = await saveBoardSettings(write, current, after);
  if (deps.dryRun) return;
  deps.print(
    'unset' in change
      ? `unset ${name}; the default applies again`
      : `set ${name} to ${compact(parseValue(change.text))}`,
  );
  noteSettingsChange(deps, current.settings, after, version);
  warnMissingLanes(deps, file, after);
}

export async function configSet(deps: ConfigDeps, key: string, text: string): Promise<void> {
  if (isTuningKey(key)) return setOnBoard(deps, key, { text });
  const { raw: file, mode } = readConfigFile(deps.configFile);
  const board = boardOf(deps);
  const before = parseConfig(file, board);
  // Writing one lane into a file without lanes would leave that lane alone, so the default lane is written out first.
  const path = checkedPath(file, key);
  guardWrite(path);
  const value = parseValue(text);
  const current = valueAt(file, path);
  const name = shown(path.join('.'));
  if (current.found && isDeepStrictEqual(current.value, value)) {
    deps.print(`${name} is already ${compact(value)}`);
    return;
  }
  const next = withValue(file, path, value);
  const problem = refusal(before, file, next, board);
  if (problem !== undefined) refuse(`${name} cannot be ${compact(value).slice(0, 80)}: ${problem}`);
  write(deps, `set ${name} to ${compact(value)}`, next, mode);
  if (!deps.dryRun) deps.print(`set ${name} to ${compact(value)}`);
  await afterChange(deps, { raw: file, config: before }, { raw: next, config: parseConfig(next, board) });
}

export async function configUnset(deps: ConfigDeps, key: string): Promise<void> {
  if (isTuningKey(key)) return setOnBoard(deps, key, { unset: true });
  const { raw, mode } = readConfigFile(deps.configFile);
  const board = boardOf(deps);
  const before = parseConfig(raw, board);
  const path = checkedPath(raw, key);
  guardWrite(path);
  const name = shown(path.join('.'));
  if (!valueAt(raw, path).found) {
    deps.print(`${name} is not set`);
    return;
  }
  const next = withoutValue(raw, path);
  const problem = refusal(before, raw, next, board);
  if (problem !== undefined) refuse(`${name} cannot be removed: ${problem}`);
  write(deps, `unset ${name}`, next, mode);
  if (!deps.dryRun) deps.print(`unset ${name}; the default applies again`);
  await afterChange(deps, { raw, config: before }, { raw: next, config: parseConfig(next, board) });
}

export function configPath(deps: Pick<ConfigDeps, 'configFile' | 'print'>): void {
  deps.print(plainLine(deps.configFile));
}

// The text a hand-edited config.json would have to be, or why it is not.
function editedConfig(text: string, board: BoardSettingsState): { raw: Record<string, unknown>; config: Config } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`it is not valid JSON (${errorText(error).slice(0, 120)})`);
  }
  if (!isRecord(raw)) throw new ConfigError('its top level must be an object');
  return { raw, config: parseConfig(raw, board) };
}

function readableBefore(configFile: string): { raw: Record<string, unknown>; config: Config } | undefined {
  try {
    const { raw } = readConfigFile(configFile);
    return { raw, config: parseConfig(raw, readBoardSettingsState(configFile)) };
  } catch (error) {
    if (error instanceof ConfigError) return undefined;
    throw error;
  }
}

export async function configEdit(deps: ConfigDeps): Promise<void> {
  if (deps.dryRun)
    throw new UsageError('--dry-run does not apply to edit: nothing is written until the editor is closed');
  const command = deps.editor?.trim() ?? '';
  const [program] = command.split(/\s+/);
  if (command === '' || program === undefined)
    throw new UsageError('no editor: set $VISUAL or $EDITOR (board config edit does not guess one)');
  if (!deps.interactive) throw new UsageError('board config edit needs a terminal');
  const target = configTarget(deps.configFile);
  const { text, mode } = readConfigText(target);
  const before = readableBefore(deps.configFile);
  const copy = `${target}.edit-${process.pid}.json`;
  rmSync(copy, { force: true });
  writeFileSync(copy, text, { mode: 0o600, flag: 'wx' });
  chmodSync(copy, 0o600);
  let keep = false;
  try {
    // The way git runs its editor: the shell reads the command line, so quotes and arguments work.
    const status = deps.runEditor(['/bin/sh', '-c', `${command} "$@"`, 'editor', copy]);
    if (status === undefined) throw new UsageError(`could not start the editor "${shown(program)}"`);
    if (status !== 0)
      throw new UsageError(`the editor ended with status ${status}; ${plainLine(deps.configFile)} is unchanged`);
    const edited = readFileSync(copy, 'utf8');
    if (edited === text) {
      deps.print('unchanged');
      return;
    }
    keep = true;
    let after: { raw: Record<string, unknown>; config: Config };
    try {
      after = editedConfig(edited, boardOf(deps));
    } catch (error) {
      throw new UsageError(
        `${plainLine(deps.configFile)} is unchanged: ${plainLine(errorText(error))}. Your edits are kept in ${plainLine(copy)}`,
      );
    }
    if (readConfigText(target).text !== text)
      throw new UsageError(
        `${plainLine(deps.configFile)} changed while the editor was open and was left as it is. Your edits are kept in ${plainLine(copy)}`,
      );
    chmodSync(copy, mode);
    renameSync(copy, target);
    keep = false;
    deps.print(`edited ${plainLine(deps.configFile)}`);
    for (const warning of configWarnings(after.raw, boardOf(deps).settings)) warn(deps, warning);
    for (const [name, problem] of Object.entries(after.config.agentErrors))
      warn(deps, `agents.${shown(name)} cannot be used, tasks that name it will fail: ${problem}`);
    for (const route of brokenRoutes(after.config, before?.config)) warn(deps, route);
    await afterChange(deps, before, after);
  } finally {
    if (!keep) rmSync(copy, { force: true });
  }
}

/**
 * Opens the board's settings of this machine as JSON in the editor and saves the result as the next version, after the same
 * checks as `set`. The directory labels are not in the text (`board dirs set label` changes them) and neither is the version. A
 * save from the browser while the editor was open wins: the edit is refused and its copy kept.
 */
export async function configEditBoard(deps: ConfigDeps): Promise<void> {
  if (deps.dryRun)
    throw new UsageError('--dry-run does not apply to edit: nothing is saved until the editor is closed');
  const command = deps.editor?.trim() ?? '';
  const [program] = command.split(/\s+/);
  if (command === '' || program === undefined)
    throw new UsageError('no editor: set $VISUAL or $EDITOR (board config edit does not guess one)');
  if (!deps.interactive) throw new UsageError('board config edit needs a terminal');
  const { raw: file } = readConfigFile(deps.configFile);
  const config = parseConfig(file, boardOf(deps));
  const write = settingsDeps(deps, config);
  const current = await currentBoardSettings(write);
  const text = `${JSON.stringify(boardDocument(current.settings), null, 2)}\n`;
  const copy = `${configTarget(deps.configFile)}.edit-board-${process.pid}.json`;
  rmSync(copy, { force: true });
  writeFileSync(copy, text, { mode: 0o600, flag: 'wx' });
  chmodSync(copy, 0o600);
  let keep = false;
  try {
    const status = deps.runEditor(['/bin/sh', '-c', `${command} "$@"`, 'editor', copy]);
    if (status === undefined) throw new UsageError(`could not start the editor "${shown(program)}"`);
    if (status !== 0)
      throw new UsageError(`the editor ended with status ${status}; the settings on the board are unchanged`);
    const edited = readFileSync(copy, 'utf8');
    if (edited === text) {
      deps.print('unchanged');
      return;
    }
    keep = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(edited);
    } catch (error) {
      throw new UsageError(
        `the settings on the board are unchanged: it is not valid JSON (${plainLine(errorText(error)).slice(0, 120)}). Your edits are kept in ${plainLine(copy)}`,
      );
    }
    const problem = isRecord(parsed) ? settingsRefusal(current.settings, parsed) : 'its top level must be an object';
    if (problem !== undefined || !isRecord(parsed))
      throw new UsageError(
        `the settings on the board are unchanged: ${plainLine(problem ?? '')}. Your edits are kept in ${plainLine(copy)}`,
      );
    const after = settingsOf(current.settings, parsed);
    try {
      const version = await saveBoardSettings(write, current, after);
      keep = false;
      deps.print('edited the settings on the board');
      noteSettingsChange(deps, current.settings, after, version);
      warnMissingLanes(deps, file, after);
    } catch (error) {
      if (error instanceof UsageError)
        throw new UsageError(`${error.message}. Your edits are kept in ${plainLine(copy)}`);
      throw error;
    }
  } finally {
    if (!keep) rmSync(copy, { force: true });
  }
}

/**
 * Prints the JSON Schema of config.json. With `write` it also saves it as config.schema.json beside config.json and names it
 * in config.json's `$schema`, which is what an editor reads to complete the keys.
 */
export function configSchemaCommand(deps: ConfigDeps, flags: { write?: boolean } = {}): void {
  if (flags.write !== true) {
    deps.printJson(configSchema());
    return;
  }
  const file = schemaFileOf(deps.configFile);
  // config.json is checked before either file is touched, so a config that does not load changes nothing.
  let named: { next: Record<string, unknown>; mode: number } | undefined;
  if (existsSync(deps.configFile)) {
    const { raw, mode } = readConfigFile(deps.configFile);
    const board = boardOf(deps);
    const before = parseConfig(raw, board);
    const current = raw['$schema'];
    if (current === undefined) {
      const next = { $schema: SCHEMA_REF, ...raw };
      const problem = refusal(before, raw, next, board);
      if (problem !== undefined) refuse(`$schema cannot be added: ${problem}`);
      named = { next, mode };
    } else if (current !== SCHEMA_REF)
      deps.print(
        `the $schema of ${plainLine(deps.configFile)} is ${compact(current)}, not ${SCHEMA_REF}: left as it is`,
      );
  }
  const existing = statSync(file, { throwIfNoEntry: false });
  const upToDate = existing !== undefined && readFileSync(file, 'utf8') === configSchemaText();
  if (deps.dryRun) {
    if (!upToDate) deps.print(`DRY write ${plainLine(file)}`);
    if (named !== undefined) deps.print(`DRY add "$schema" to ${plainLine(deps.configFile)}`);
    return;
  }
  if (upToDate) deps.print(`${plainLine(file)} is up to date`);
  else {
    writeConfigFile(file, configSchema(), (existing?.mode ?? 0o644) & 0o777);
    deps.print(`wrote ${plainLine(file)}`);
  }
  if (named !== undefined) {
    writeConfigFile(deps.configFile, named.next, named.mode);
    deps.print(`added "$schema": "${SCHEMA_REF}" to ${plainLine(deps.configFile)}`);
  }
  if (!existsSync(deps.configFile))
    deps.print(`there is no ${plainLine(deps.configFile)} to name it in; "board init" writes one with the schema`);
}

const docsLink = (setting: MachineSetting): string => `docs/${setting.docs?.href ?? 'setup.md#config'}`;

// The setting a typed key stands for. A lane or agent named `x.slotz` would read as one name with a dot, so a last part that
// is a near miss of one of its settings is taken for a typo first.
function describedSetting(key: string): MachineSetting | undefined {
  const setting = settingOfKey(key);
  if (setting === undefined || !isNamedEntry(setting.path)) return setting;
  const dot = key.lastIndexOf('.');
  const parent = dot < 0 ? undefined : settingOfKey(key.slice(0, dot));
  if (parent === undefined || nearestKey(key.slice(dot + 1), childKeys(parent.path)) === undefined) return setting;
  return undefined;
}

// What a mistyped key most likely meant: a top-level key, or a setting under a key that exists.
function nearestSetting(key: string): string | undefined {
  const first = key.split('.')[0] ?? key;
  if (!TOP_KEYS.includes(first)) {
    const near = nearestKey(first, TOP_KEYS);
    return near === undefined ? undefined : `${near}${key.slice(first.length)}`;
  }
  const dot = key.lastIndexOf('.');
  const parent = dot < 0 ? undefined : settingOfKey(key.slice(0, dot));
  const near = parent === undefined ? undefined : nearestKey(key.slice(dot + 1), childKeys(parent.path));
  return near === undefined ? undefined : `${key.slice(0, dot)}.${near}`;
}

function describedFields(setting: MachineSetting): Record<string, unknown> {
  const { path, docs: _docs, ...rest } = setting;
  return { key: path, ...rest, docs: docsLink(setting) };
}

function whereText(setting: MachineSetting): string {
  if (setting.scope === 'local')
    return 'this machine\'s config.json ("board config set", "board config edit", or the file)';
  return setting.path.startsWith('dirs.')
    ? 'the settings the board holds for this machine ("board dirs set <path> label <text>")'
    : 'the settings the board holds for this machine ("board config set", "board config edit --board")';
}

function describeLines(setting: MachineSetting): string[] {
  const limits = limitsOf(setting);
  const fallback = setting.default === undefined ? 'none' : compact(setting.default);
  return [
    setting.path,
    `  ${setting.description}`,
    `  where    ${whereText(setting)}`,
    `  type     ${[setting.type, ...(setting.alsoTypes ?? [])].join(' or ')}${setting.required === true ? ' (required)' : ''}`,
    `  default  ${setting.defaultText ?? fallback}`,
    ...(limits.length === 0 ? [] : [`  limits   ${limits.join('; ')}`]),
    `  docs     ${docsLink(setting)}`,
  ];
}

/** Prints what one key of config.json means (its type, default, limits and docs link), or every key. */
export function configDescribe(
  deps: Pick<ConfigDeps, 'print' | 'printJson'>,
  key: string | undefined,
  flags: { json?: boolean } = {},
): void {
  const all = MACHINE_SETTINGS.filter((setting) => setting.path !== '');
  const found = key === undefined ? undefined : describedSetting(key);
  if (key !== undefined && found === undefined) {
    const near = nearestSetting(key);
    throw new UsageError(
      `"${shown(key)}" is not a key of config.json${near === undefined ? '' : `; did you mean "${shown(near)}"?`} ("board config describe" lists them)`,
    );
  }
  if (flags.json) deps.printJson(found === undefined ? all.map(describedFields) : describedFields(found));
  else if (found !== undefined) for (const line of describeLines(found)) deps.print(line);
  else {
    const width = Math.max(...all.map((setting) => setting.path.length));
    for (const setting of all)
      deps.print(`${setting.path.padEnd(width)}  ${setting.scope.padEnd(5)}  ${setting.description}`);
    deps.print('"board config describe <key>" shows the type, default, limits and the docs link of one');
  }
}
