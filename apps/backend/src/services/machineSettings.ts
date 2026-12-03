/**
 * The tuning settings of a machine: one sealed document per machine, which the server cannot read. A save is compare-and-set on
 * the clear version, so the browser, the CLI and the import cannot overwrite each other unseen. Who may reach which machine's
 * document is decided by the caller: the machine API passes the token's own machine, the browser any machine of the user.
 */
import type { WireSetMachineSettings } from '@agent-board/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import { machines, machineSettings } from '../db/schema';
import { AppError } from './errors';

export interface StoredMachineSettings {
  version: number;
  document: string;
  updatedAt: Date;
}

/** The sealed document of `machine` with its version and when it was saved, or null when none was saved. */
export async function getMachineSettings(db: DbOrTx, machine: string): Promise<StoredMachineSettings | null> {
  const [row] = await db
    .select({
      version: machineSettings.version,
      document: machineSettings.document,
      updatedAt: machineSettings.updatedAt,
    })
    .from(machineSettings)
    .where(eq(machineSettings.machine, machine));
  return row ?? null;
}

/** The version of the document of `machine`, or null when it has none; what the `version` answer carries on every tick. */
export async function machineSettingsVersion(db: DbOrTx, machine: string): Promise<number | null> {
  const [row] = await db
    .select({ version: machineSettings.version })
    .from(machineSettings)
    .where(eq(machineSettings.machine, machine));
  return row?.version ?? null;
}

/**
 * Stores the next version of the document of `machine` while the stored one is still `expectedVersion` (0: none is stored); a
 * conflict when another save came first. The input check has seen that `version` is `expectedVersion + 1`.
 */
export async function setMachineSettings(
  db: DbOrTx,
  machine: string,
  { document, version, expectedVersion }: WireSetMachineSettings,
): Promise<void> {
  const [known] = await db.select({ name: machines.name }).from(machines).where(eq(machines.name, machine));
  if (known === undefined) throw new AppError('NOT_FOUND', `no machine named ${machine.slice(0, 64)}`);
  const written =
    expectedVersion === 0
      ? await db
          .insert(machineSettings)
          .values({ machine, version, document })
          .onConflictDoNothing()
          .returning({ version: machineSettings.version })
      : await db
          .update(machineSettings)
          .set({ version, document, updatedAt: sql`now()` })
          .where(and(eq(machineSettings.machine, machine), eq(machineSettings.version, expectedVersion)))
          .returning({ version: machineSettings.version });
  if (written.length === 0) {
    const current = await machineSettingsVersion(db, machine);
    throw new AppError(
      'CONFLICT',
      `the board holds version ${current ?? 'none'} of the settings of ${machine}, not ${expectedVersion === 0 ? 'none' : expectedVersion}; reload them`,
    );
  }
}
