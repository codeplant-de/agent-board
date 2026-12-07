// The one-time import of a machine's tuning keys into the settings the board holds for it. The first dispatch tick of a CLI
// that has them (or the first `board config set` of a tuning key) finds the board without a document for this machine, builds
// one from config.json (its tuning keys, the labels of its directories, the defaults for the rest), saves it as version 1 and
// takes those keys out of config.json, keeping a copy as config.json.pre-settings. A lane's `cwd` has no place on the board:
// it becomes the `lane` setting of a listed directory, or is dropped and noted for `board doctor`. See "Machine settings" in
// docs/setup.md.
import { chmodSync, copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BOARD_KEYS,
  ContractError,
  isRecord,
  isSafeDirLabel,
  MACHINE_DEFAULTS,
  MAX_DIRS,
  parseBoardHandover,
  parseBoardLanes,
  parseBoardUsageLimits,
  parseMachineSettings,
  parsePositiveInt,
} from '@agent-board/shared';
import type { Backend, BoardLane, MachineSettings } from '@agent-board/shared';
import { BackendError } from '../backend/backend.mts';
import { errorText } from '../output/text.mts';
import {
  readBoardSettingsState,
  recordSettingsProblem,
  syncMachineSettings,
  writeBoardSettingsState,
} from './board-settings.mts';
import type { SettingsSync, SettingsSyncDeps } from './board-settings.mts';
import { ConfigError } from './config-error.mts';
import { readConfigFile, writeConfigFile } from './config-file.mts';
import { dirKeyPath } from './config.mts';
import { coveringDir, isAllowedDir, tryRealpath } from './dirs.mts';
import type { DirEntry } from './config.mts';

export const BACKUP_FILE = 'config.json.pre-settings';
export const IMPORT_NOTES_FILE = 'settings.import-notes.json';

export const backupOf = (configFile: string): string => join(dirname(configFile), BACKUP_FILE);
export const importNotesOf = (configFile: string): string => join(dirname(configFile), IMPORT_NOTES_FILE);

/** A lane's `cwd` the import could not keep. */
export interface DroppedCwd {
  lane: string;
  cwd: string;
  reason: string;
}

export interface FromConfig {
  settings: MachineSettings;
  // The `cwd` of each lane that had one, as written.
  cwds: { lane: string; cwd: string }[];
}

const KNOWN_USAGE = ['fiveHour', 'sevenDay', 'priority'] as const;

function checked<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof ContractError) throw new ConfigError(`config: ${error.message}`);
    throw error;
  }
}

/**
 * The settings config.json holds, as the board's document keeps them. The old file was read leniently (a lane's `skills`, an
 * unknown key under `usageLimits`, a null priority), so the import is too; a value out of its limits is refused, since
 * importing a default for it would change what the machine does.
 */
export function settingsFromConfig(raw: Record<string, unknown>): FromConfig {
  const cwds: FromConfig['cwds'] = [];
  const rawLanes = raw['lanes'];
  let lanes: Record<string, BoardLane>;
  if (rawLanes === undefined)
    lanes = parseBoardLanes({ [MACHINE_DEFAULTS.defaultLane.name]: { slots: 3, default: true } });
  else {
    if (!isRecord(rawLanes)) throw new ConfigError('config: lanes must be an object with at least one lane');
    const names = Object.keys(rawLanes);
    const entries = names.map((name): [string, Record<string, unknown>] => {
      const entry = rawLanes[name];
      if (!isRecord(entry)) throw new ConfigError(`config: lanes.${name} must be an object`);
      return [name, entry];
    });
    const marked = entries.filter(([, entry]) => entry['default'] === true).map(([name]) => name);
    const wildcard = entries
      .filter(([, entry]) => Array.isArray(entry['skills']) && entry['skills'].includes('*'))
      .map(([name]) => name);
    if (marked.length > 1)
      throw new ConfigError(`config: lanes ${marked.join(', ')} are all marked default; exactly one lane is`);
    if (marked.length === 0 && wildcard.length > 1)
      throw new ConfigError(`config: "*" is in lanes ${wildcard.join(', ')}; mark exactly one lane default instead`);
    const defaultName = marked[0] ?? wildcard[0] ?? names[0];
    lanes = checked(() =>
      parseBoardLanes(
        Object.fromEntries(
          entries.map(([name, entry]) => {
            const { slots, default: wasDefault } = entry;
            if (wasDefault !== undefined && typeof wasDefault !== 'boolean')
              throw new ConfigError(`config: lanes.${name}.default must be true or false`);
            const cwd = entry['cwd'];
            if (typeof cwd === 'string') cwds.push({ lane: name, cwd });
            return [
              name,
              { ...(slots === undefined ? {} : { slots }), ...(name === defaultName ? { default: true } : {}) },
            ];
          }),
        ),
      ),
    );
  }
  const times = Object.fromEntries(
    (['pauseAfterMinutes', 'inactivityMinutes', 'maxRunHours'] as const).map((key) => [
      key,
      key in raw ? checked(() => parsePositiveInt(raw[key], key)) : MACHINE_DEFAULTS[key],
    ]),
  );
  const rawUsage = raw['usageLimits'];
  const usageLimits =
    rawUsage === undefined
      ? undefined
      : checked(() =>
          parseBoardUsageLimits(
            isRecord(rawUsage)
              ? Object.fromEntries(KNOWN_USAGE.flatMap((key) => (key in rawUsage ? [[key, rawUsage[key]]] : [])))
              : rawUsage,
          ),
        );
  const rawHandover = raw['handover'];
  const handover = rawHandover === undefined ? undefined : checked(() => parseBoardHandover(rawHandover));
  const labels: Record<string, string> = {};
  const rawDirs = raw['dirs'];
  if (isRecord(rawDirs))
    for (const [key, entry] of Object.entries(rawDirs)) {
      const label = isRecord(entry) ? entry['label'] : undefined;
      if (label === undefined) continue;
      const path = dirKeyPath(key);
      const text = typeof label === 'string' ? label.trim() : undefined;
      if (path === undefined || text === undefined || !isSafeDirLabel(text))
        throw new ConfigError(
          `config: dirs[${JSON.stringify(key.slice(0, 100))}].label must be a label the board takes`,
        );
      labels[path] = text;
    }
  const settings = checked(() =>
    parseMachineSettings({
      lanes,
      ...times,
      ...(usageLimits === undefined ? {} : { usageLimits }),
      ...(handover === undefined ? {} : { handover }),
      labels,
    }),
  );
  return { settings, cwds };
}

interface DirRecord {
  key: string;
  path: string | undefined;
  settings: Record<string, unknown>;
}

export interface Converted {
  // The `dirs` value to write, or undefined when the file has none.
  dirs: Record<string, unknown> | undefined;
  routed: { lane: string; path: string; how: 'set' | 'added' | 'kept' }[];
  dropped: DroppedCwd[];
}

/**
 * Where each lane's `cwd` goes: a listed directory of exactly that path takes the lane as its `lane` setting; a path below a
 * listed directory gets an entry of its own, which allows nothing the parent did not; any other path is dropped, and so is one
 * for a lane the board's settings lack. Never adds a `dirs` key where there is none, since that would start to enforce it.
 */
export function convertLaneCwds(
  rawDirs: unknown,
  cwds: FromConfig['cwds'],
  lanes: readonly string[],
  realpath: (path: string) => string | undefined = tryRealpath,
): Converted {
  const result: Converted = { dirs: isRecord(rawDirs) ? { ...rawDirs } : undefined, routed: [], dropped: [] };
  const drop = (lane: string, cwd: string, reason: string): void => void result.dropped.push({ lane, cwd, reason });
  for (const { lane, cwd } of cwds) {
    const path = dirKeyPath(cwd);
    if (path === undefined) drop(lane, cwd, 'it is not an absolute path');
    else if (result.dirs === undefined) drop(lane, cwd, 'config.json has no dirs list to put it in');
    else if (!lanes.includes(lane)) drop(lane, cwd, 'the board has no such lane');
    else {
      const records: DirRecord[] = Object.entries(result.dirs).map(([key, settings]) => ({
        key,
        path: dirKeyPath(key),
        settings: isRecord(settings) ? settings : {},
      }));
      const listed = records.filter((entry): entry is DirRecord & { path: string } => entry.path !== undefined);
      const entries: DirEntry[] = listed.map((entry) => {
        const ignore = entry.settings['ciIgnore'];
        return Array.isArray(ignore) ? { path: entry.path, ciIgnore: ignore.map(String) } : { path: entry.path };
      });
      const holder = listed.find((entry) => entry.settings['lane'] === lane);
      const real = realpath(path);
      const exact = listed.find(
        (entry) => entry.path === path || (real !== undefined && realpath(entry.path) === real),
      );
      if (holder !== undefined) result.routed.push({ lane, path: holder.path, how: 'kept' });
      else if (exact !== undefined) {
        const taken = exact.settings['lane'];
        if (taken !== undefined)
          drop(lane, cwd, `${exact.path} already routes the lane "${String(taken).slice(0, 40)}"`);
        else {
          result.dirs[exact.key] = { ...exact.settings, lane };
          result.routed.push({ lane, path: exact.path, how: 'set' });
        }
      } else if (coveringDir(entries, path) !== undefined || isAllowedDir(entries, path, realpath)) {
        if (listed.length >= MAX_DIRS) drop(lane, cwd, `the dirs list already has ${MAX_DIRS} directories`);
        else {
          // `board watch --ci` takes the patterns of the most specific entry only, so the new entry keeps the parent's.
          const ciIgnore = coveringDir(entries, path)?.ciIgnore;
          result.dirs[cwd] = { lane, ...(ciIgnore === undefined ? {} : { ciIgnore }) };
          result.routed.push({ lane, path, how: 'added' });
        }
      } else drop(lane, cwd, 'no listed directory covers it');
    }
  }
  return result;
}

/** config.json without the tuning keys and the labels of its directories, in its own key order, with `dirs` replaced. */
export function withoutTuning(
  raw: Record<string, unknown>,
  dirs: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const kept = Object.entries(raw).flatMap(([key, value]): [string, unknown][] => {
    if ((BOARD_KEYS as readonly string[]).includes(key)) return [];
    if (key !== 'dirs' || dirs === undefined) return [[key, value]];
    return [
      [
        key,
        Object.fromEntries(
          Object.entries(dirs).map(([path, entry]) => {
            if (!isRecord(entry)) return [path, entry];
            const { label: _label, ...rest } = entry;
            return [path, rest];
          }),
        ),
      ],
    ];
  });
  return Object.fromEntries(kept);
}

export interface ImportDeps extends SettingsSyncDeps {
  backend: Pick<Backend, 'machineSettingsVersion' | 'getMachineSettings' | 'setMachineSettings'>;
  print?: (line: string) => void;
}

export type ImportResult = 'imported' | 'adopted' | 'kept' | 'skipped';

function writeNotes(configFile: string, dropped: DroppedCwd[]): void {
  const file = importNotesOf(configFile);
  if (dropped.length === 0) return;
  writeFileSync(file, `${JSON.stringify({ droppedLaneCwds: dropped }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** The lane directories an import dropped and noted, for `board doctor`; none without the notes file. */
export function readImportNotes(text: string | undefined): DroppedCwd[] {
  if (text === undefined) return [];
  try {
    const raw: unknown = JSON.parse(text);
    const list = isRecord(raw) ? raw['droppedLaneCwds'] : undefined;
    if (!Array.isArray(list)) return [];
    const entries: unknown[] = list;
    return entries.flatMap((entry) =>
      isRecord(entry) &&
      typeof entry['lane'] === 'string' &&
      typeof entry['cwd'] === 'string' &&
      typeof entry['reason'] === 'string'
        ? [{ lane: entry['lane'], cwd: entry['cwd'], reason: entry['reason'] }]
        : [],
    );
  } catch {
    return [];
  }
}

/** The `cwd` of each lane of a config.json, as written; a value of the wrong shape is none. */
function laneCwdsOf(raw: Record<string, unknown>): FromConfig['cwds'] {
  const lanes = raw['lanes'];
  if (!isRecord(lanes)) return [];
  return Object.entries(lanes).flatMap(([lane, entry]) =>
    isRecord(entry) && typeof entry['cwd'] === 'string' ? [{ lane, cwd: entry['cwd'] }] : [],
  );
}

const hasLabel = (dirs: unknown): boolean =>
  isRecord(dirs) && Object.values(dirs).some((entry) => isRecord(entry) && 'label' in entry);

/**
 * The local half of the import: when config.json still holds a tuning key or the label of a directory, they leave it (after a copy
 * to config.json.pre-settings that is never overwritten) and a lane's `cwd` becomes a `lane` setting, judged by `applied`, the
 * lanes this machine applies. It runs whenever the board has a document, not only in the import that saved it, so a lost response
 * or a crash before the file was rewritten is finished by the next tick. The file is read again here, right before the rewrite, so
 * a change made meanwhile (`board dirs add`, `board config set`) is kept.
 */
export function settleConfigFile(
  deps: Pick<ImportDeps, 'configFile' | 'dryRun' | 'log'>,
  applied: MachineSettings,
): void {
  const { configFile, log } = deps;
  let file: ReturnType<typeof readConfigFile>;
  try {
    if (!existsSync(configFile)) return;
    file = readConfigFile(configFile);
  } catch {
    return;
  }
  if (!BOARD_KEYS.some((key) => key in file.raw) && !hasLabel(file.raw['dirs'])) return;
  const converted = convertLaneCwds(file.raw['dirs'], laneCwdsOf(file.raw), Object.keys(applied.lanes));
  const next = withoutTuning(file.raw, converted.dirs);
  if (deps.dryRun) {
    log(`DRY move the tuning keys out of ${configFile}, keeping ${backupOf(configFile)}`);
    return;
  }
  const backup = backupOf(configFile);
  if (!existsSync(backup)) {
    copyFileSync(configFile, backup);
    chmodSync(backup, 0o600);
  }
  writeConfigFile(configFile, next, file.mode);
  for (const { lane, path, how } of converted.routed)
    log(
      `ROUTED lane ${lane}: the lane's cwd became the lane setting of ${path} (${how === 'added' ? 'a new entry below a listed directory' : how === 'set' ? 'a listed directory' : 'it had it already'})`,
    );
  for (const { lane, cwd, reason } of converted.dropped)
    log(`WARN lane ${lane}: its cwd ${cwd} was dropped: ${reason}`);
  writeNotes(configFile, converted.dropped);
}

/**
 * Imports config.json into a board that holds no settings for this machine. The document is saved with `expectedVersion` 0; if
 * another save came first the board's document is taken instead. config.json then loses its tuning keys (see `settleConfigFile`).
 * A config.json that does not read or whose tuning keys are out of their limits is left alone and the machine runs on the
 * defaults until it is fixed; the board is not touched either. A machine that applied a version before and finds the board
 * without a document does not save anything unattended: it keeps its copy and records the problem for `board doctor`; an explicit
 * `board config set` or `edit --board` saves the copy again.
 */
export async function importMachineSettings(deps: ImportDeps): Promise<ImportResult> {
  const { configFile, backend, machine, log } = deps;
  const cached = readBoardSettingsState(configFile);
  if (cached.version !== null) {
    const problem = `the board holds no settings for this machine, but v${cached.version} was applied here; "board config edit --board" saves them again`;
    log(`WARN ${problem}`);
    if (!deps.dryRun) recordSettingsProblem(configFile, problem);
    return 'kept';
  }
  let imported: FromConfig;
  try {
    imported = settingsFromConfig(existsSync(configFile) ? readConfigFile(configFile).raw : {});
  } catch (error) {
    log(`WARN settings not imported: ${errorText(error)}; fix config.json or remove the key`);
    return 'skipped';
  }
  const settings = imported.settings;
  let applied: MachineSettings = settings;
  let result: ImportResult = 'imported';
  if (deps.dryRun) {
    await backend.setMachineSettings(machine, { version: 1, ...settings }, 0);
  } else
    try {
      await backend.setMachineSettings(machine, { version: 1, ...settings }, 0);
      writeBoardSettingsState(configFile, { version: 1, settings });
      log('IMPORTED config.json tuning keys as settings v1');
    } catch (error) {
      if (!(error instanceof BackendError) || error.status !== 409) throw error;
      const theirs = await backend.getMachineSettings(machine);
      if (theirs === null || 'unreadable' in theirs) {
        log('WARN the board holds settings for this machine that this CLI cannot read; config.json is left as it is');
        return 'kept';
      }
      const { version, ...taken } = theirs.document;
      writeBoardSettingsState(configFile, { version, settings: taken });
      log(`ADOPTED the board's settings v${version}; config.json's tuning keys are moved out, not imported`);
      applied = taken;
      result = 'adopted';
    }
  settleConfigFile(deps, applied);
  return result;
}

/** Applies the board's newer settings, or imports config.json when the board holds none for this machine. */
export async function syncOrImportSettings(deps: ImportDeps): Promise<SettingsSync | ImportResult> {
  const synced = await syncMachineSettings(deps);
  if (synced === 'none') return importMachineSettings(deps);
  if (synced === 'current' || synced === 'applied')
    settleConfigFile(deps, readBoardSettingsState(deps.configFile).settings);
  return synced;
}
