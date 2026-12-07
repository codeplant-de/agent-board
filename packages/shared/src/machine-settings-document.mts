// The tuning settings of one machine (`machine.settings`): one sealed document per machine, `{"version":n,"lanes":{…},
// "pauseAfterMinutes":n,"inactivityMinutes":n,"maxRunHours":n,"usageLimits":{…},"handover":{…},"labels":{"<path>":"<label>"}}`, bound to the
// machine's name and to its version. The browser, the user's CLI outside a run and the one-time import of config.json seal it;
// the machine opens it under the version the board reports and applies it. The checks are here, with no `node:` import, so the
// browser runs the same ones before it seals. A document that fails them is unreadable, and the machine keeps its last version.
import {
  ContractError,
  DIR_LABEL_RULE,
  isMachineSettingsVersion,
  isPriority,
  isSafeDirLabel,
  isSafeMachineName,
  isSafeWorkdir,
  MACHINE_NAME_RULE,
  MAX_INT32,
} from './contract.mts';
import type { Priority } from './contract.mts';
import { isRecord } from './guards.mts';
import {
  MACHINE_DEFAULTS,
  MAX_DIRS,
  MAX_HANDOVER_AFTER_MINUTES,
  MAX_HANDOVER_CONTEXT_TOKENS,
  MIN_HANDOVER_AFTER_MINUTES,
  MAX_LANES,
  MAX_USAGE_PERCENT,
  MIN_USAGE_PERCENT,
  USAGE_HOLD_PRIORITIES,
} from './machine-settings.mts';
import type { Binding, Opener, Sealer } from './sealing.mts';
import { sealChecked } from './sealing.mts';

export interface BoardLane {
  slots: number;
  /** `true` on the one lane that owns the tasks naming no lane; left out elsewhere. */
  default?: true;
}

export interface BoardUsageLimits {
  fiveHour?: number;
  sevenDay?: number;
  priority?: Priority;
}

/** The hand-over before a session's prompt cache expires, with its defaults filled in (see handover.mts). */
export interface BoardHandover {
  afterMinutes: number;
  minContextTokens: number;
}

/** What the board keeps of a machine's tuning, without its version. */
export interface MachineSettings {
  /** In the order the document lists them; at most one is marked default (none marked: the first is). */
  lanes: Record<string, BoardLane>;
  pauseAfterMinutes: number;
  inactivityMinutes: number;
  maxRunHours: number;
  /** Absent: nothing is held back for usage. */
  usageLimits?: BoardUsageLimits;
  /** Absent: no hand-overs, and every run that has a session to resume resumes it. */
  handover?: BoardHandover;
  /** The label of a listed directory, by its absolute path; display text only. */
  labels: Record<string, string>;
}

export interface MachineSettingsDocument extends MachineSettings {
  version: number;
}

/** The binding of the document of `machine` at `version`: it never opens as another machine's or another version. */
export function machineSettingsBinding(machine: string, version: number): Binding {
  if (!isSafeMachineName(machine)) throw new ContractError(`a machine name is ${MACHINE_NAME_RULE}`);
  if (!isMachineSettingsVersion(version))
    throw new ContractError('the version of the machine settings must be a positive integer');
  return { field: 'machine.settings', context: `machine:${machine}:settings:v${version}` };
}

const LANE_KEYS = ['slots', 'default'];
const USAGE_KEYS = ['fiveHour', 'sevenDay', 'priority'];
const HANDOVER_KEYS = ['afterMinutes', 'minContextTokens'];
const DOCUMENT_KEYS = [
  'version',
  'lanes',
  'pauseAfterMinutes',
  'inactivityMinutes',
  'maxRunHours',
  'usageLimits',
  'handover',
  'labels',
];

const isWhole = (value: unknown, minimum: number, maximum = MAX_INT32): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;

/** Where the keys a reader does not know are noted instead of refused: a document of a newer CLI may hold more. */
type Ignored = string[] | undefined;

function rejectUnknown(
  entry: Record<string, unknown>,
  known: readonly string[],
  where: string,
  ignored?: Ignored,
): void {
  const unknown = Object.keys(entry).find((key) => !known.includes(key));
  if (unknown === undefined) return;
  if (ignored !== undefined) {
    ignored.push(`${where} has the setting ${JSON.stringify(unknown.slice(0, 40))}, which this CLI does not know`);
    return;
  }
  const shown = JSON.stringify(unknown.slice(0, 40));
  throw new ContractError(
    unknown === 'cwd' && where.startsWith('lanes.')
      ? `${where} has no setting "cwd": a lane's directory is the \`lane\` setting of a directory (board dirs set <path> lane <name>)`
      : `${where} has no setting ${shown} (it takes ${known.join(', ')})`,
  );
}

/** A time limit or slot count as a whole number of 1 or more; the error names `where`. */
export function parsePositiveInt(value: unknown, where: string): number {
  if (!isWhole(value, 1)) throw new ContractError(`${where} must be a positive integer`);
  return value;
}

/** The lanes of a document: names, slots, and at most one default. A lane name is a machine name. */
export function parseBoardLanes(raw: unknown, ignored?: Ignored): Record<string, BoardLane> {
  if (!isRecord(raw) || Object.keys(raw).length === 0)
    throw new ContractError('lanes must be an object with at least one lane');
  if (Object.keys(raw).length > MAX_LANES) throw new ContractError(`lanes has more than ${MAX_LANES} lanes`);
  const lanes: Record<string, BoardLane> = {};
  for (const [name, entry] of Object.entries(raw)) {
    if (!isSafeMachineName(name))
      throw new ContractError(`lane name ${JSON.stringify(name.slice(0, 40))} must be ${MACHINE_NAME_RULE}`);
    const where = `lanes.${name}`;
    if (!isRecord(entry)) throw new ContractError(`${where} must be an object`);
    rejectUnknown(entry, LANE_KEYS, where, ignored);
    if ('default' in entry && typeof entry['default'] !== 'boolean')
      throw new ContractError(`${where}.default must be true or false`);
    const slots = 'slots' in entry ? parsePositiveInt(entry['slots'], `${where}.slots`) : MACHINE_DEFAULTS.laneSlots;
    lanes[name] = entry['default'] === true ? { slots, default: true } : { slots };
  }
  const marked = Object.keys(lanes).filter((name) => lanes[name]?.default === true);
  if (marked.length > 1)
    throw new ContractError(`lanes ${marked.join(', ')} are all marked default; exactly one lane is`);
  return lanes;
}

/** The usage limits of a document: whole percents and the lowest priority that still starts. */
export function parseBoardUsageLimits(raw: unknown, ignored?: Ignored): BoardUsageLimits {
  if (!isRecord(raw)) throw new ContractError('usageLimits must be an object');
  rejectUnknown(raw, USAGE_KEYS, 'usageLimits', ignored);
  const percent = (key: 'fiveHour' | 'sevenDay'): number | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (!isWhole(value, MIN_USAGE_PERCENT, MAX_USAGE_PERCENT))
      throw new ContractError(
        `usageLimits.${key} must be a whole percent from ${MIN_USAGE_PERCENT} to ${MAX_USAGE_PERCENT}`,
      );
    return value;
  };
  const priority = raw['priority'] ?? MACHINE_DEFAULTS.usagePriority;
  if (priority === 'low')
    throw new ContractError(
      'usageLimits.priority must not be low: low is the lowest priority, so nothing would be held. Use urgent, high or normal',
    );
  if (typeof priority !== 'string' || !isPriority(priority) || !USAGE_HOLD_PRIORITIES.includes(priority))
    throw new ContractError(`usageLimits.priority must be one of ${USAGE_HOLD_PRIORITIES.join(', ')}`);
  const fiveHour = percent('fiveHour');
  const sevenDay = percent('sevenDay');
  return {
    ...(fiveHour === undefined ? {} : { fiveHour }),
    ...(sevenDay === undefined ? {} : { sevenDay }),
    priority,
  };
}

/** The hand-over setting of a document, with the defaults of the keys it leaves out. */
export function parseBoardHandover(raw: unknown, ignored?: Ignored): BoardHandover {
  if (!isRecord(raw)) throw new ContractError('handover must be an object');
  rejectUnknown(raw, HANDOVER_KEYS, 'handover', ignored);
  const afterMinutes = raw['afterMinutes'] ?? MACHINE_DEFAULTS.handoverAfterMinutes;
  if (!isWhole(afterMinutes, MIN_HANDOVER_AFTER_MINUTES, MAX_HANDOVER_AFTER_MINUTES))
    throw new ContractError(
      `handover.afterMinutes must be a whole number of minutes from ${MIN_HANDOVER_AFTER_MINUTES} to ${MAX_HANDOVER_AFTER_MINUTES}`,
    );
  const minContextTokens = raw['minContextTokens'] ?? MACHINE_DEFAULTS.handoverMinContextTokens;
  if (!isWhole(minContextTokens, 0, MAX_HANDOVER_CONTEXT_TOKENS))
    throw new ContractError(
      `handover.minContextTokens must be a whole number from 0 to ${MAX_HANDOVER_CONTEXT_TOKENS}`,
    );
  return { afterMinutes, minContextTokens };
}

/** The labels of a document: an absolute path to a safe label. */
export function parseBoardLabels(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) throw new ContractError('labels must be an object keyed by directory path');
  if (Object.keys(raw).length > MAX_DIRS) throw new ContractError(`labels has more than ${MAX_DIRS} entries`);
  const labels: Record<string, string> = {};
  for (const [path, label] of Object.entries(raw)) {
    const shown = JSON.stringify(path.slice(0, 100));
    if (!isSafeWorkdir(path)) throw new ContractError(`labels key ${shown} must be an absolute path`);
    if (typeof label !== 'string' || !isSafeDirLabel(label))
      throw new ContractError(`labels[${shown}] must be a label of ${DIR_LABEL_RULE}`);
    labels[path] = label;
  }
  return labels;
}

/** The settings a machine has before the board holds a document for it. */
export function defaultMachineSettings(): MachineSettings {
  const { name, ...lane } = MACHINE_DEFAULTS.defaultLane;
  return {
    lanes: { [name]: { slots: lane.slots, default: true } },
    pauseAfterMinutes: MACHINE_DEFAULTS.pauseAfterMinutes,
    inactivityMinutes: MACHINE_DEFAULTS.inactivityMinutes,
    maxRunHours: MACHINE_DEFAULTS.maxRunHours,
    labels: {},
  };
}

/**
 * The settings in a decoded document, without its version. A key left out takes its default; any other key, or a value out of
 * its limits, throws a `ContractError` that names it.
 */
export function parseMachineSettings(json: unknown, ignored?: Ignored): MachineSettings {
  if (!isRecord(json)) throw new ContractError('the settings must be an object');
  rejectUnknown(json, DOCUMENT_KEYS, 'the settings', ignored);
  const defaults = defaultMachineSettings();
  return {
    lanes: json['lanes'] === undefined ? defaults.lanes : parseBoardLanes(json['lanes'], ignored),
    pauseAfterMinutes:
      json['pauseAfterMinutes'] === undefined
        ? defaults.pauseAfterMinutes
        : parsePositiveInt(json['pauseAfterMinutes'], 'pauseAfterMinutes'),
    inactivityMinutes:
      json['inactivityMinutes'] === undefined
        ? defaults.inactivityMinutes
        : parsePositiveInt(json['inactivityMinutes'], 'inactivityMinutes'),
    maxRunHours:
      json['maxRunHours'] === undefined ? defaults.maxRunHours : parsePositiveInt(json['maxRunHours'], 'maxRunHours'),
    ...(json['usageLimits'] === undefined ? {} : { usageLimits: parseBoardUsageLimits(json['usageLimits'], ignored) }),
    ...(json['handover'] === undefined ? {} : { handover: parseBoardHandover(json['handover'], ignored) }),
    labels: json['labels'] === undefined ? {} : parseBoardLabels(json['labels']),
  };
}

/** The document as text: every key, in a fixed order, so the same settings always make the same bytes. */
export function machineSettingsJson(document: MachineSettingsDocument): string {
  const { usageLimits, handover } = document;
  return JSON.stringify({
    version: document.version,
    lanes: Object.fromEntries(
      Object.entries(document.lanes).map(([name, { slots, default: isDefault }]) => [
        name,
        isDefault === true ? { slots, default: true } : { slots },
      ]),
    ),
    pauseAfterMinutes: document.pauseAfterMinutes,
    inactivityMinutes: document.inactivityMinutes,
    maxRunHours: document.maxRunHours,
    ...(usageLimits === undefined
      ? {}
      : {
          usageLimits: {
            ...(usageLimits.fiveHour === undefined ? {} : { fiveHour: usageLimits.fiveHour }),
            ...(usageLimits.sevenDay === undefined ? {} : { sevenDay: usageLimits.sevenDay }),
            ...(usageLimits.priority === undefined ? {} : { priority: usageLimits.priority }),
          },
        }),
    ...(handover === undefined
      ? {}
      : { handover: { afterMinutes: handover.afterMinutes, minContextTokens: handover.minContextTokens } }),
    labels: Object.fromEntries(Object.keys(document.labels).map((path) => [path, document.labels[path]])),
  });
}

/** What is wrong with a document the board would not take, or undefined; the sender checks before it seals. */
export function machineSettingsProblem(document: MachineSettingsDocument): string | undefined {
  if (!isMachineSettingsVersion(document.version)) return 'a version that is not a positive integer';
  try {
    parseMachineSettings(JSON.parse(machineSettingsJson(document)));
  } catch (error) {
    if (error instanceof ContractError) return error.message;
    throw error;
  }
  return undefined;
}

/** Seals the document of `machine` under its own version; refuses one that does not pass the checks. */
export async function sealMachineSettings(
  seal: Sealer,
  machine: string,
  document: MachineSettingsDocument,
): Promise<string> {
  const problem = machineSettingsProblem(document);
  if (problem !== undefined) throw new ContractError(`the machine settings have ${problem}`);
  return sealChecked(
    seal,
    machineSettingsBinding(machine, document.version),
    machineSettingsJson(document),
    'the machine settings',
  );
}

export type OpenedMachineSettings = { document: MachineSettingsDocument; ignored: string[] } | { problem: string };

/**
 * The document the board holds for `machine` as version `version`, or why it is unreadable: it does not open under exactly that
 * machine and version, says another version inside, or fails the checks of the settings.
 */
export async function openMachineSettings(
  open: Opener,
  machine: string,
  version: number,
  wire: string,
): Promise<OpenedMachineSettings> {
  if (!isMachineSettingsVersion(version) || !isSafeMachineName(machine))
    return { problem: 'the version or the machine name is not valid' };
  const text = await open(machineSettingsBinding(machine, version), wire);
  if (text === undefined) return { problem: `it does not open under machine ${machine}, version ${version}` };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { problem: 'it is not JSON' };
  }
  if (!isRecord(json) || json['version'] !== version) return { problem: `it does not say version ${version} inside` };
  try {
    const ignored: string[] = [];
    return { document: { version, ...parseMachineSettings(json, ignored) }, ignored };
  } catch (error) {
    if (error instanceof ContractError) return { problem: error.message };
    throw error;
  }
}
