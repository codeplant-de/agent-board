import {
  defaultMachineSettings,
  DIR_LABEL_RULE,
  isSafeDirLabel,
  isSafeMachineName,
  limitsOf,
  MACHINE_DEFAULTS,
  MACHINE_NAME_RULE,
  machineSetting,
  machineSettingsProblem,
  MAX_LANES,
  type BoardHandover,
  type BoardUsageLimits,
  type MachineSettings,
  type Priority,
} from '@agent-board/shared';

export interface LaneDraft {
  /** Stable while the lane is edited, so a renamed lane keeps its row. */
  key: string;
  name: string;
  slots: string;
}

/** What the form holds: the settings as text, so a half-typed number is not lost. */
export interface SettingsDraft {
  lanes: LaneDraft[];
  /** The key of the one default lane. */
  defaultLane: string;
  pauseAfterMinutes: string;
  inactivityMinutes: string;
  maxRunHours: string;
  limited: boolean;
  fiveHour: string;
  sevenDay: string;
  priority: Priority;
  handover: boolean;
  handoverAfterMinutes: string;
  handoverMinContextTokens: string;
  /** By directory path; an empty text is no label. */
  labels: Record<string, string>;
}

export interface DraftProblems {
  /** By lane key. */
  lanes: Record<string, { name?: string; slots?: string }>;
  pauseAfterMinutes?: string;
  inactivityMinutes?: string;
  maxRunHours?: string;
  fiveHour?: string;
  sevenDay?: string;
  handoverAfterMinutes?: string;
  handoverMinContextTokens?: string;
  /** By directory path. */
  labels: Record<string, string>;
  /** The shared check refused what the field checks let through. */
  other?: string;
}

const laneKey = (name: string): string => `saved-${name}`;

/** The form for `settings`: a document without a marked default lane has its first lane as the default. */
export function draftFrom(settings: MachineSettings): SettingsDraft {
  const names = Object.keys(settings.lanes);
  const marked = names.find((name) => settings.lanes[name]?.default === true) ?? names[0] ?? '';
  const { usageLimits, handover } = settings;
  return {
    lanes: names.map((name) => ({ key: laneKey(name), name, slots: String(settings.lanes[name]?.slots ?? '') })),
    defaultLane: laneKey(marked),
    pauseAfterMinutes: String(settings.pauseAfterMinutes),
    inactivityMinutes: String(settings.inactivityMinutes),
    maxRunHours: String(settings.maxRunHours),
    limited: usageLimits !== undefined,
    fiveHour: usageLimits?.fiveHour === undefined ? '' : String(usageLimits.fiveHour),
    sevenDay: usageLimits?.sevenDay === undefined ? '' : String(usageLimits.sevenDay),
    priority: usageLimits?.priority ?? MACHINE_DEFAULTS.usagePriority,
    handover: handover !== undefined,
    handoverAfterMinutes: String(handover?.afterMinutes ?? MACHINE_DEFAULTS.handoverAfterMinutes),
    handoverMinContextTokens: String(handover?.minContextTokens ?? MACHINE_DEFAULTS.handoverMinContextTokens),
    labels: { ...settings.labels },
  };
}

export const defaultDraft = (): SettingsDraft => draftFrom(defaultMachineSettings());

const MINUTES = ['pauseAfterMinutes', 'inactivityMinutes', 'maxRunHours'] as const;

function wholeNumber(text: string, path: string): { value: number } | { problem: string } {
  const setting = machineSetting(path);
  if (setting === undefined) throw new Error(`${path} is not in the settings registry`);
  const value = Number(text.trim());
  const ok =
    /^\d+$/.test(text.trim()) &&
    value >= (setting.minimum ?? 1) &&
    value <= (setting.maximum ?? Number.MAX_SAFE_INTEGER);
  return ok ? { value } : { problem: `A whole number, ${limitsOf(setting).join(', ')}` };
}

const labelOf = (draft: SettingsDraft, path: string): string => (draft.labels[path] ?? '').trim();

/** The settings the form says, or what is wrong with it; a field that is fine has no entry. */
export function settingsFromDraft(
  draft: SettingsDraft,
): { settings: MachineSettings; problems?: undefined } | { settings?: undefined; problems: DraftProblems } {
  const problems: DraftProblems = { labels: {}, lanes: {} };
  const lanes: MachineSettings['lanes'] = {};

  const seen = new Set<string>();
  for (const { key, name, slots } of draft.lanes) {
    const lane: { name?: string; slots?: string } = {};
    if (name === '') lane.name = 'Enter a name';
    else if (!isSafeMachineName(name)) lane.name = `Use ${MACHINE_NAME_RULE}`;
    else if (seen.has(name)) lane.name = 'Another lane has this name';
    seen.add(name);
    const parsed = wholeNumber(slots, 'lanes.<name>.slots');
    if ('problem' in parsed) lane.slots = parsed.problem;
    else if (lane.name === undefined)
      lanes[name] = draft.defaultLane === key ? { slots: parsed.value, default: true } : { slots: parsed.value };
    if (lane.name !== undefined || lane.slots !== undefined) problems.lanes[key] = lane;
  }

  const numbers = Object.fromEntries(
    MINUTES.map((path) => {
      const parsed = wholeNumber(draft[path], path);
      if ('problem' in parsed) problems[path] = parsed.problem;
      return [path, 'value' in parsed ? parsed.value : MACHINE_DEFAULTS[path]];
    }),
  ) as Record<(typeof MINUTES)[number], number>;

  const usage: BoardUsageLimits = { priority: draft.priority };
  for (const window of ['fiveHour', 'sevenDay'] as const) {
    if (!draft.limited || draft[window].trim() === '') continue;
    const parsed = wholeNumber(draft[window], `usageLimits.${window}`);
    if ('problem' in parsed) problems[window] = parsed.problem;
    else usage[window] = parsed.value;
  }

  const handover: BoardHandover = {
    afterMinutes: MACHINE_DEFAULTS.handoverAfterMinutes,
    minContextTokens: MACHINE_DEFAULTS.handoverMinContextTokens,
  };
  if (draft.handover) {
    const after = wholeNumber(draft.handoverAfterMinutes, 'handover.afterMinutes');
    if ('problem' in after) problems.handoverAfterMinutes = after.problem;
    else handover.afterMinutes = after.value;
    const tokens = wholeNumber(draft.handoverMinContextTokens, 'handover.minContextTokens');
    if ('problem' in tokens) problems.handoverMinContextTokens = tokens.problem;
    else handover.minContextTokens = tokens.value;
  }

  const labels: Record<string, string> = {};
  for (const path of Object.keys(draft.labels)) {
    const label = labelOf(draft, path);
    if (label === '') continue;
    if (isSafeDirLabel(label)) labels[path] = label;
    else problems.labels[path] = `Use ${DIR_LABEL_RULE}`;
  }

  const fieldProblem =
    Object.keys(problems.lanes).length > 0 ||
    Object.keys(problems.labels).length > 0 ||
    MINUTES.some((path) => problems[path] !== undefined) ||
    problems.fiveHour !== undefined ||
    problems.sevenDay !== undefined ||
    problems.handoverAfterMinutes !== undefined ||
    problems.handoverMinContextTokens !== undefined;
  if (fieldProblem) return { problems };

  const settings: MachineSettings = {
    lanes,
    ...numbers,
    ...(draft.limited ? { usageLimits: usage } : {}),
    ...(draft.handover ? { handover } : {}),
    labels,
  };
  const other = machineSettingsProblem({ version: 1, ...settings });
  return other === undefined ? { settings } : { problems: { ...problems, other } };
}

export const canAddLane = (draft: SettingsDraft): boolean => draft.lanes.length < MAX_LANES;

/** What the form can be compared by, one entry per part that is saved or lost together: the lanes, each number, the limits, each label. */
export function sectionsOf(draft: SettingsDraft): Record<string, string> {
  return {
    lanes: JSON.stringify(draft.lanes.map(({ key, name, slots }) => [name, slots.trim(), key === draft.defaultLane])),
    pauseAfterMinutes: draft.pauseAfterMinutes.trim(),
    inactivityMinutes: draft.inactivityMinutes.trim(),
    maxRunHours: draft.maxRunHours.trim(),
    usageLimits: draft.limited
      ? JSON.stringify([draft.fiveHour.trim(), draft.sevenDay.trim(), draft.priority])
      : 'none',
    handover: draft.handover
      ? JSON.stringify([draft.handoverAfterMinutes.trim(), draft.handoverMinContextTokens.trim()])
      : 'none',
    ...Object.fromEntries(
      Object.keys(draft.labels)
        .filter((path) => labelOf(draft, path) !== '')
        .map((path) => [`label ${path}`, labelOf(draft, path)]),
    ),
  };
}

/** The parts in which two forms differ, in the order they are shown. */
export function changedSections(before: SettingsDraft, after: SettingsDraft): string[] {
  const [left, right] = [sectionsOf(before), sectionsOf(after)];
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter((id) => left[id] !== right[id]);
}

function takeSection(into: SettingsDraft, from: SettingsDraft, id: string): SettingsDraft {
  if (id === 'lanes') return { ...into, lanes: from.lanes, defaultLane: from.defaultLane };
  if (id === 'usageLimits')
    return {
      ...into,
      limited: from.limited,
      fiveHour: from.fiveHour,
      sevenDay: from.sevenDay,
      priority: from.priority,
    };
  if (id === 'handover')
    return {
      ...into,
      handover: from.handover,
      handoverAfterMinutes: from.handoverAfterMinutes,
      handoverMinContextTokens: from.handoverMinContextTokens,
    };
  if (id.startsWith('label ')) {
    const path = id.slice('label '.length);
    const { [path]: _dropped, ...rest } = into.labels;
    return { ...into, labels: from.labels[path] === undefined ? rest : { ...rest, [path]: from.labels[path] } };
  }
  return { ...into, [id]: from[id as (typeof MINUTES)[number]] };
}

/** The board's newer settings with every part the user changed since `origin` put back over them. */
export function mergeDrafts(origin: SettingsDraft, mine: SettingsDraft, theirs: SettingsDraft): SettingsDraft {
  return changedSections(origin, mine).reduce((merged, id) => takeSection(merged, mine, id), theirs);
}

const SECTION_NAMES: Record<string, string> = {
  lanes: 'lanes',
  pauseAfterMinutes: 'pause after',
  inactivityMinutes: 'inactivity',
  maxRunHours: 'maximum run time',
  usageLimits: 'usage limits',
  handover: 'hand-over',
};

/** A part of the form in words, for the notice that tells what changed. */
export const sectionName = (id: string): string =>
  id.startsWith('label ') ? `label of ${id.slice('label '.length)}` : (SECTION_NAMES[id] ?? id);

/** Drops `key` and, when it was the default, makes the first remaining lane the default. */
export function withoutLane(draft: SettingsDraft, key: string): SettingsDraft {
  const lanes = draft.lanes.filter((lane) => lane.key !== key);
  return {
    ...draft,
    lanes,
    defaultLane: draft.defaultLane === key ? (lanes[0]?.key ?? '') : draft.defaultLane,
  };
}
