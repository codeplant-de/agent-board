// One run of an intake script: starts the program, feeds its stdout lines to a pipeline and its stderr to the log, enforces the
// batch time limit and reports how it ended. The unit and `board intake run` both use it; `tick` is called by whoever owns the clock.
import { plainLine } from '../output/terminal.mts';
import type { IntakeScript } from '../config/config.mts';
import type { RunCounts } from './files.mts';
import { createLineReader } from './lines.mts';
import type { IntakePipeline } from './pipeline.mts';
import type { ScriptExit, ScriptHandle, ScriptStarter } from './spawn.mts';

export const KILL_GRACE_MS = 10_000;
// A script that outruns the board by this many lines is paused until the board catches up.
const BACKLOG_PAUSE = 200;

export type StopReason = 'timeout' | 'removed' | 'changed' | 'shutdown' | 'interrupt';

export interface RunResult extends ScriptExit {
  startedAt: Date;
  endedAt: Date;
  timedOut: boolean;
  // Set when the run was stopped from outside.
  stopped?: StopReason;
  counts: RunCounts;
}

export interface RunDeps {
  name: string;
  script: IntakeScript;
  pipeline: IntakePipeline;
  starter: ScriptStarter;
  now: () => Date;
  env: Record<string, string | undefined>;
  log: (line: string) => void;
  killGraceMs?: number;
}

export interface ActiveRun {
  // Applies the time limit and the escalation to SIGKILL; call it every few seconds.
  tick: () => void;
  // Ends the script: SIGTERM now, SIGKILL after the grace.
  stop: (reason: StopReason) => void;
  done: Promise<RunResult>;
  startedAt: Date;
}

export function startRun(deps: RunDeps): ActiveRun {
  const { name, script, pipeline, now, log } = deps;
  const grace = deps.killGraceMs ?? KILL_GRACE_MS;
  const startedAt = now();
  let stopping: StopReason | undefined;
  let signalledAt = 0;
  let killed = false;
  let exited = false;
  const channel: { handle?: ScriptHandle } = {};
  let resolveDone: (result: RunResult) => void = () => undefined;
  const done = new Promise<RunResult>((resolve) => (resolveDone = resolve));

  const stdout = createLineReader((event) => {
    if ('line' in event) pipeline.line(event.line);
    else pipeline.tooLong();
  });
  const stderr = createLineReader((event) =>
    log(`stderr: ${'line' in event ? plainLine(event.line).slice(0, 1000) : '(a line over 64 KiB left out)'}`),
  );

  const exit = (result: ScriptExit): void => {
    exited = true;
    stdout.end();
    stderr.end();
    const timedOut = stopping === 'timeout';
    void pipeline
      .finish({
        // Output that was cut off leaves lines unread: the run is incomplete, whatever the exit code was.
        exitCode: result.truncated === true ? null : result.exitCode,
        timedOut,
        aborted: stopping !== undefined && stopping !== 'timeout',
      })
      .then((counts) =>
        resolveDone({
          ...result,
          ...(result.truncated === true && result.error === undefined
            ? { error: 'the output was cut off before the script finished it' }
            : {}),
          startedAt,
          endedAt: now(),
          timedOut,
          counts,
          ...(stopping === undefined ? {} : { stopped: stopping }),
        }),
      );
  };

  channel.handle = deps.starter(
    { command: script.command, cwd: script.dir, env: { ...deps.env, BOARD_INTAKE_NAME: name } },
    {
      stdout(chunk) {
        stdout.push(chunk);
        if (pipeline.backlog() > BACKLOG_PAUSE) {
          channel.handle?.pause();
          void pipeline.idle().then(() => channel.handle?.resume());
        }
      },
      stderr: (chunk) => stderr.push(chunk),
      exit,
    },
  );

  const signal = (reason: StopReason): void => {
    stopping = reason;
    signalledAt = now().getTime();
    channel.handle?.kill('SIGTERM');
  };

  return {
    startedAt,
    done,
    stop(reason) {
      if (exited || stopping !== undefined) return;
      if (reason !== 'timeout') pipeline.abandon();
      signal(reason);
    },
    tick() {
      if (exited) return;
      const at = now().getTime();
      if (stopping === undefined) {
        if (script.mode === 'batch' && script.timeoutMs !== undefined && at - startedAt.getTime() >= script.timeoutMs) {
          log(`timed out after ${Math.round(script.timeoutMs / 1000)} s: sent SIGTERM`);
          signal('timeout');
        }
        return;
      }
      if (!killed && at - signalledAt >= grace) {
        killed = true;
        log('still running after the grace: sent SIGKILL');
        channel.handle?.kill('SIGKILL');
      }
    },
  };
}
