// The intake unit (`board internal intake-scripts`): one long-running process per machine that runs the intake scripts of
// config.json. It rescans the config every few seconds, runs each batch script when it is due and keeps each stream script
// running. A script never overlaps itself (a lock file per script, shared with `board intake run`), a batch run that outlasts its
// timeout is killed, and a stream that exits is started again with a growing pause. What a run did is in the script's log, status
// and key files (see files.mts); the unit touches a heartbeat on every scan, which `board doctor` reads.
import { buildContext, print } from '../cli.mts';
import { getPaths, loadConfig } from '../config/config.mts';
import type { Config, IntakeScript } from '../config/config.mts';
import { isAllowedDir } from '../config/dirs.mts';
import { isProcessAlive } from '../worker/process.mts';
import { errorText } from '../output/text.mts';
import { sleep } from '../watch/unit.mts';
import type { Backend } from '@agent-board/shared';
import { startRun } from './execute.mts';
import type { ActiveRun, RunResult } from './execute.mts';
import { createIntakeFiles, createIntakeLog } from './files.mts';
import type { IntakeFiles, IntakeLog, RunStatus } from './files.mts';
import { createPipeline } from './pipeline.mts';
import { startScript } from './spawn.mts';
import type { ScriptStarter } from './spawn.mts';

export const SCAN_MS = 3000;
// A script that is registered when the unit starts runs this long after the start, not at once.
export const FIRST_RUN_DELAY_MS = 5000;
export const BACKOFF_START_MS = 5000;
export const BACKOFF_MAX_MS = 5 * 60_000;
// A stream that ran this long starts again with the first pause.
export const BACKOFF_RESET_MS = 10 * 60_000;
// The status file of a running script is rewritten at most this often.
const STATUS_EVERY_MS = 10_000;
// A batch script that finds its lock held is asked again after this long, at the latest.
const LOCKED_RETRY_MS = 60_000;

export interface UnitDeps {
  // The config as it is now; throws what loadConfig throws.
  loadConfig: () => Config;
  files: IntakeFiles;
  logs: IntakeLog;
  backend: Backend;
  starter: ScriptStarter;
  now: () => Date;
  pid: number;
  isAlive: (pid: number) => boolean;
  // The environment the scripts inherit.
  env: Record<string, string | undefined>;
  // The unit's own log: its journal.
  log: (line: string) => void;
  killGraceMs?: number;
  // Whether workers may run in a directory; the listed-directory rule of `board dirs`.
  isAllowed?: (dirs: Config['dirs'], path: string) => boolean;
}

export interface IntakeUnit {
  // One pass: touches the heartbeat, follows the config and starts what is due. Board calls and scripts run on.
  scan: () => void;
  // Resolves when every run that ended has been written down.
  settled: () => Promise<void>;
  // Stops every script and writes nothing more for the runs in flight.
  stop: () => void;
}

interface Slot {
  name: string;
  script: IntakeScript;
  fingerprint: string;
  // Batch: when the next run is due. Stream: when it is started (again).
  dueAt: number;
  run?: ActiveRun;
  // How many times a stream was started again since the unit started.
  restarts: number;
  // The pause before the next start of a stream that keeps exiting.
  backoffMs: number;
  statusAt: number;
  removed: boolean;
}

const summarize = (result: RunResult): string => {
  const { counts } = result;
  const how = result.error
    ? `could not be started: ${result.error}`
    : result.timedOut
      ? 'timed out'
      : result.stopped !== undefined
        ? `stopped (${result.stopped})`
        : result.signal !== undefined
          ? `killed by ${result.signal}`
          : `exit ${result.exitCode}`;
  const parts = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([what, count]) => `${count} ${what}`);
  return `${how}${parts.length === 0 ? '' : `; ${parts.join(', ')}`}`;
};

export function createIntakeUnit(deps: UnitDeps): IntakeUnit {
  const { files, logs, now, log } = deps;
  const isAllowed = deps.isAllowed ?? isAllowedDir;
  const startedAt = now().getTime();
  const slots = new Map<string, Slot>();
  const flights = new Set<Promise<void>>();
  // The scripts with a run that has not been written down yet: a script that was removed and added again waits for it.
  const active = new Set<string>();
  let config: Config | undefined;
  let lastProblem: string | undefined;
  let stopped = false;

  const nextDelay = (slot: Slot, ranMs: number): number => {
    slot.backoffMs =
      ranMs >= BACKOFF_RESET_MS
        ? BACKOFF_START_MS
        : Math.min(Math.max(slot.backoffMs * 2, BACKOFF_START_MS), BACKOFF_MAX_MS);
    return slot.backoffMs;
  };

  const statusOf = (
    slot: Slot,
    run: Pick<RunStatus, 'startedAt' | 'running' | 'counts'> & Partial<RunStatus>,
  ): RunStatus => ({
    mode: slot.script.mode,
    exitCode: null,
    timedOut: false,
    restarts: slot.restarts,
    ...run,
  });

  const begin = (slot: Slot): void => {
    const { name, script } = slot;
    const current = config;
    if (current === undefined || active.has(name)) return;
    const retry = (ms: number): void => void (slot.dueAt = now().getTime() + ms);
    if (!isAllowed(current.dirs, script.dir)) {
      logs.write(name, `not started: ${script.dir} is not a listed directory on ${current.machine} (board dirs add)`);
      return retry(
        script.mode === 'batch' ? Math.min(script.everyMs ?? LOCKED_RETRY_MS, LOCKED_RETRY_MS) : BACKOFF_MAX_MS,
      );
    }
    const lock = files.acquireLock(name, deps.pid, deps.isAlive);
    if (!lock.ok) {
      logs.write(
        name,
        `not started: another run holds the lock (pid ${lock.pid}); board intake run, or a unit that did not stop`,
      );
      return retry(Math.min(script.everyMs ?? LOCKED_RETRY_MS, LOCKED_RETRY_MS));
    }
    const write = (line: string): void => logs.write(name, line);
    const pipeline = createPipeline({
      name,
      script,
      config: () => config ?? current,
      backend: deps.backend,
      files,
      now,
      log: write,
      isAllowed,
      progress: (counts) => {
        if (slot.removed || now().getTime() - slot.statusAt < STATUS_EVERY_MS) return;
        slot.statusAt = now().getTime();
        files.writeStatus(name, statusOf(slot, { startedAt: run.startedAt.toISOString(), running: true, counts }));
      },
    });
    const run = startRun({
      name,
      script,
      pipeline,
      starter: deps.starter,
      now,
      env: deps.env,
      log: write,
      ...(deps.killGraceMs === undefined ? {} : { killGraceMs: deps.killGraceMs }),
    });
    slot.run = run;
    active.add(name);
    slot.statusAt = now().getTime();
    write(`started ${script.command[0] ?? ''}`);
    files.writeStatus(
      name,
      statusOf(slot, { startedAt: run.startedAt.toISOString(), running: true, counts: pipeline.counts() }),
    );
    const flight = run.done
      .then((result) => end(slot, result))
      .catch((error: unknown) => log(`WARN intake ${name}: ${errorText(error)}`))
      .finally(() => flights.delete(flight));
    flights.add(flight);
  };

  const end = (slot: Slot, result: RunResult): void => {
    const { name, script } = slot;
    slot.run = undefined;
    files.releaseLock(name, deps.pid);
    active.delete(name);
    if (slot.removed && result.stopped === 'removed') return;
    const at = result.endedAt.getTime();
    let status: Partial<RunStatus> = {};
    if (!stopped && result.stopped !== 'shutdown') {
      if (result.stopped === 'changed') slot.dueAt = at;
      else if (script.mode === 'batch') slot.dueAt = Math.max(at, result.startedAt.getTime() + (script.everyMs ?? 0));
      else {
        slot.restarts += 1;
        const delay = nextDelay(slot, at - result.startedAt.getTime());
        slot.dueAt = at + delay;
        logs.write(name, `starting again in ${delay / 1000} s`);
      }
      status = {
        nextRunAt: new Date(slot.dueAt).toISOString(),
        ...(script.mode === 'stream' ? { backoff: true } : {}),
      };
    }
    logs.write(name, summarize(result));
    log(`intake ${name}: ${summarize(result)}`);
    files.writeStatus(
      name,
      statusOf(slot, {
        startedAt: result.startedAt.toISOString(),
        endedAt: result.endedAt.toISOString(),
        running: false,
        exitCode: result.exitCode,
        ...(result.signal === undefined ? {} : { signal: result.signal }),
        timedOut: result.timedOut,
        ...(result.error === undefined ? {} : { error: result.error }),
        counts: result.counts,
        ...status,
      }),
    );
  };

  const follow = (current: Config): void => {
    const scripts = current.intakeScripts ?? {};
    for (const [name, slot] of slots) {
      if (Object.hasOwn(scripts, name)) continue;
      slot.removed = true;
      slot.run?.stop('removed');
      slots.delete(name);
      log(`intake ${name}: removed from config.json`);
    }
    for (const [name, script] of Object.entries(scripts)) {
      const fingerprint = JSON.stringify(script);
      const slot = slots.get(name);
      if (slot === undefined) {
        slots.set(name, {
          name,
          script,
          fingerprint,
          dueAt: Math.max(now().getTime(), startedAt + FIRST_RUN_DELAY_MS),
          restarts: 0,
          backoffMs: 0,
          statusAt: 0,
          removed: false,
        });
        log(`intake ${name}: registered (${script.mode})`);
      } else if (slot.fingerprint !== fingerprint) {
        slot.script = script;
        slot.fingerprint = fingerprint;
        slot.backoffMs = 0;
        slot.dueAt = now().getTime();
        slot.run?.stop('changed');
        log(`intake ${name}: changed in config.json`);
      }
    }
  };

  const reload = (): void => {
    try {
      config = deps.loadConfig();
      lastProblem = undefined;
      follow(config);
    } catch (error) {
      const message = errorText(error);
      if (message !== lastProblem) log(`WARN config.json is not usable, the scripts go on as they are: ${message}`);
      lastProblem = message;
    }
  };

  return {
    scan() {
      files.touchHeartbeat(now());
      if (!stopped) reload();
      for (const slot of slots.values()) {
        if (slot.run !== undefined) {
          files.refreshLock(slot.name, deps.pid);
          slot.run.tick();
        } else if (!stopped && now().getTime() >= slot.dueAt) begin(slot);
      }
    },
    async settled() {
      while (flights.size > 0) await Promise.all([...flights]);
    },
    stop() {
      stopped = true;
      for (const slot of slots.values()) slot.run?.stop('shutdown');
    },
  };
}

/** Scans every `scanMs` until `signal` aborts, then stops the scripts and waits for their runs to be written down. */
export async function runIntakeUnit(
  deps: UnitDeps,
  signal: AbortSignal,
  {
    scanMs = SCAN_MS,
    wait = sleep,
  }: { scanMs?: number; wait?: (ms: number, signal: AbortSignal) => Promise<void> } = {},
): Promise<void> {
  const unit = createIntakeUnit(deps);
  deps.log('intake unit started');
  while (!signal.aborted) {
    try {
      unit.scan();
    } catch (error) {
      deps.log(`WARN scan failed: ${errorText(error)}`);
    }
    await wait(scanMs, signal);
  }
  unit.stop();
  // Scanning goes on, so a script that ignores SIGTERM is killed after the grace.
  const pause = new AbortController().signal;
  while (!(await Promise.race([unit.settled().then(() => true), wait(1000, pause).then(() => false)]))) unit.scan();
  deps.log('intake unit stopped');
}

export async function intakeUnitMain(): Promise<void> {
  const { backend } = buildContext(false);
  const { configFile } = getPaths();
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT'] as const) process.once(name, () => stop.abort());
  await runIntakeUnit(
    {
      loadConfig: () => loadConfig(configFile),
      files: createIntakeFiles(),
      logs: createIntakeLog(),
      backend,
      starter: startScript,
      now: () => new Date(),
      pid: process.pid,
      isAlive: isProcessAlive,
      env: process.env,
      log: print,
    },
    stop.signal,
  );
}
