// Changing the settings the board holds for this machine from the CLI (`board config set`, `board dirs set label`): read the
// board's current document, make the change, check the whole result, and save it as the next version, compare-and-set on the
// version that was read. These commands are not available inside a run (the callers refuse), so an agent cannot reach them.
import { defaultMachineSettings } from '@agent-board/shared';
import type { Backend, MachineSettings } from '@agent-board/shared';
import { UsageError } from '../cli.mts';
import { BackendError } from '../backend/backend.mts';
import { readBoardSettingsState, writeBoardSettingsState } from '../config/board-settings.mts';
import { syncOrImportSettings } from '../config/settings-import.mts';
import { plainLine } from '../output/terminal.mts';

export interface SettingsWriteDeps {
  backend: Pick<Backend, 'machineSettingsVersion' | 'getMachineSettings' | 'setMachineSettings'>;
  // This machine's name: the document is sealed for it.
  machine: string;
  configFile: string;
  dryRun: boolean;
  print: (line: string) => void;
}

export interface CurrentSettings {
  // 0 when the board holds none.
  version: number;
  // The version to save when it is not `version + 1`: a board that lost its document gets this machine's copy above the
  // version it applied.
  nextVersion?: number;
  settings: MachineSettings;
}

/**
 * The board's settings of this machine as they are now. A board that holds none gets config.json imported first, the same way
 * the dispatch tick does, so a first change on the board never starts from the defaults and loses what the file had.
 */
export async function currentBoardSettings(deps: SettingsWriteDeps): Promise<CurrentSettings> {
  const log = (line: string): void => deps.print(plainLine(line));
  try {
    await syncOrImportSettings({
      backend: deps.backend,
      machine: deps.machine,
      configFile: deps.configFile,
      dryRun: deps.dryRun,
      log,
    });
    const held = await deps.backend.getMachineSettings(deps.machine);
    if (held === null) {
      // A board that lost its document: this machine's own copy is saved again, above the version it applied (explicit
      // commands only; the unattended tick never does it).
      const { version: applied, settings } = readBoardSettingsState(deps.configFile);
      return applied === null
        ? { version: 0, settings: defaultMachineSettings() }
        : { version: 0, settings, nextVersion: applied + 1 };
    }
    const doesNotOpen = (why: string): UsageError =>
      new UsageError(
        `the board's settings v${held.version} for this machine do not open here (${plainLine(why)}); nothing was written. Update the CLI (board self-update) and run it again`,
      );
    if ('unreadable' in held) throw doesNotOpen(held.problem);
    // Saving would drop what a newer CLI wrote and this one does not know.
    if (held.ignored !== undefined && held.ignored.length > 0) throw doesNotOpen(held.ignored.join('; '));
    const { version, ...settings } = held.document;
    return { version, settings };
  } catch (error) {
    if (error instanceof BackendError)
      throw new UsageError(`could not reach the board's settings of this machine: ${plainLine(error.message)}`);
    throw error;
  }
}

/** Saves `next` as the version after `current`; the board's 409 means another save came first, and nothing was written. */
export async function saveBoardSettings(
  deps: SettingsWriteDeps,
  current: CurrentSettings,
  next: MachineSettings,
): Promise<number> {
  const version = current.nextVersion ?? current.version + 1;
  try {
    await deps.backend.setMachineSettings(deps.machine, { version, ...next }, current.version);
  } catch (error) {
    if (error instanceof BackendError && error.status === 409)
      throw new UsageError(
        'the settings on the board changed while this ran (another command, or the browser); nothing was written. Run the command again',
      );
    throw error;
  }
  // The board took it, so this machine applies it now: `show` and the next command read it, and the tick finds it current.
  if (!deps.dryRun) writeBoardSettingsState(deps.configFile, { version, settings: next });
  return version;
}
