// The tuning settings the board holds for this machine (`machine.settings`), as this machine applied them: the dispatch tick
// fetches a newer version and writes it to settings.board.json beside config.json, and every command reads that file, so a
// board that cannot be reached changes nothing. The file holds the version and the settings; a version that is not newer than
// the one applied is never applied, and a document that does not open or pass the checks changes nothing but the recorded
// problem. Without the file the machine runs on the defaults. See "Machine settings" in docs/setup.md.
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  cleanCatalogText,
  ContractError,
  defaultMachineSettings,
  isMachineSettingsVersion,
  isRecord,
  MAX_CATALOG_ERROR_CHARS,
  parseMachineSettings,
} from '@agent-board/shared';
import type { Backend, MachineSettings } from '@agent-board/shared';

export const SETTINGS_CACHE_FILE = 'settings.board.json';

export const settingsCacheOf = (configFile: string): string => join(dirname(configFile), SETTINGS_CACHE_FILE);

export interface BoardSettingsState {
  // The version applied; null when none was: the machine runs on the defaults.
  version: number | null;
  settings: MachineSettings;
  // Why the last look at the board changed nothing although it held a newer version; absent once one applies.
  problem?: string;
}

export const defaultBoardSettingsState = (): BoardSettingsState => ({
  version: null,
  settings: defaultMachineSettings(),
});

/** The state a settings.board.json holds; a missing file is the state of a machine that applied nothing, a damaged one too. */
export function parseBoardSettingsState(text: string | undefined): BoardSettingsState {
  if (text === undefined) return defaultBoardSettingsState();
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw)) throw new ContractError('not an object');
    const { version, problem } = raw;
    const note = typeof problem === 'string' ? { problem } : {};
    if (version === null || version === undefined) return { ...defaultBoardSettingsState(), ...note };
    if (!isMachineSettingsVersion(version)) throw new ContractError('not a version');
    return { version, settings: parseMachineSettings(raw['settings']), ...note };
  } catch {
    return { ...defaultBoardSettingsState(), problem: `${SETTINGS_CACHE_FILE} is damaged and was ignored` };
  }
}

export function readBoardSettingsState(configFile: string): BoardSettingsState {
  try {
    return parseBoardSettingsState(readFileSync(settingsCacheOf(configFile), 'utf8'));
  } catch {
    return defaultBoardSettingsState();
  }
}

/** Writes the state beside config.json (mode 600) through a temp file, so no reader sees half of it. */
export function writeBoardSettingsState(configFile: string, state: BoardSettingsState): void {
  const target = settingsCacheOf(configFile);
  const temp = `${target}.tmp-${process.pid}`;
  const text = JSON.stringify(
    {
      version: state.version,
      ...(state.version === null ? {} : { settings: state.settings }),
      ...(state.problem === undefined ? {} : { problem: state.problem }),
    },
    null,
    2,
  );
  try {
    rmSync(temp, { force: true });
    writeFileSync(temp, `${text}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(temp, 0o600);
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Records why the last look at the board changed nothing, for doctor and the catalogue; the applied version stays. */
export function recordSettingsProblem(configFile: string, problem: string | undefined): void {
  const state = readBoardSettingsState(configFile);
  if (state.problem === problem) return;
  const { problem: _old, ...rest } = state;
  if (state.version === null && problem === undefined) return;
  writeBoardSettingsState(configFile, problem === undefined ? rest : { ...rest, problem });
}

export interface SettingsSyncDeps {
  backend: Pick<Backend, 'machineSettingsVersion' | 'getMachineSettings'>;
  // This machine's name: the document is sealed for it.
  machine: string;
  configFile: string;
  dryRun?: boolean;
  log: (line: string) => void;
}

export type SettingsSync = 'unsupported' | 'none' | 'current' | 'applied' | 'kept';

/**
 * The tick's look at the board's settings: nothing when the `version` answer names no newer version than the one applied,
 * else fetch, open under that machine and version, check and apply. A document that does not open, fails the checks or is
 * not newer than the applied one changes nothing: the machine keeps what it has, logs a warning and records it for doctor.
 * `none` is a board that holds no document for this machine, which the caller answers with the import of config.json.
 */
export async function syncMachineSettings(deps: SettingsSyncDeps): Promise<SettingsSync> {
  const onBoard = await deps.backend.machineSettingsVersion();
  if (onBoard === 'unsupported') return 'unsupported';
  if (onBoard === null) return 'none';
  const state = readBoardSettingsState(deps.configFile);
  const applied = state.version;
  if (applied !== null && onBoard <= applied) {
    if (onBoard < applied)
      deps.log(`WARN the board names settings v${onBoard}, older than v${applied} applied here; keeping v${applied}`);
    else if (state.problem !== undefined && !deps.dryRun) recordSettingsProblem(deps.configFile, undefined);
    return 'current';
  }
  const kept = applied === null ? 'the defaults' : `settings v${applied}`;
  const keep = (problem: string): SettingsSync => {
    deps.log(`WARN ${problem}; keeping ${kept}`);
    if (!deps.dryRun) recordSettingsProblem(deps.configFile, problem);
    return 'kept';
  };
  const fetched = await deps.backend.getMachineSettings(deps.machine);
  if (fetched === null) return keep(`the board names settings v${onBoard} but serves none`);
  if ('unreadable' in fetched) return keep(`the board's settings v${fetched.version} are refused: ${fetched.problem}`);
  if (applied !== null && fetched.version <= applied)
    return keep(`the board serves settings v${fetched.version}, not newer than v${applied} applied here`);
  const { version, ...settings } = fetched.document;
  for (const note of fetched.ignored ?? []) deps.log(`WARN settings v${version}: ${note}; ignored`);
  if (deps.dryRun) {
    deps.log(`DRY apply settings v${version}`);
    return 'applied';
  }
  writeBoardSettingsState(deps.configFile, { version, settings });
  deps.log(`APPLIED settings v${version}`);
  return 'applied';
}

/** What the catalogue tells the board about this machine's settings: the version applied and why a newer one is not. */
export function catalogSettingsOf({ version, problem }: BoardSettingsState): {
  applied: number | null;
  error?: string;
} {
  const error = problem === undefined ? '' : cleanCatalogText(problem, MAX_CATALOG_ERROR_CHARS);
  return { applied: version, ...(error === '' ? {} : { error }) };
}

export const catalogSettings = (configFile: string): ReturnType<typeof catalogSettingsOf> =>
  catalogSettingsOf(readBoardSettingsState(configFile));
