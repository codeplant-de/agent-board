// Starts the program of an intake script: its argv directly (no shell), in a process group of its own, with the registration's
// directory as its working directory and nothing on stdin.
import { spawn } from 'node:child_process';
import { errorText } from '../output/text.mts';

export interface ScriptJob {
  command: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

export interface ScriptExit {
  // null: killed by a signal, or never started.
  exitCode: number | null;
  signal?: string;
  // Why the program could not be started.
  error?: string;
}

export interface ScriptSink {
  stdout: (chunk: Buffer) => void;
  stderr: (chunk: Buffer) => void;
  // Once, when the program and its output are over.
  exit: (result: ScriptExit) => void;
}

export interface ScriptHandle {
  // Signals the whole process group; a group that is gone is no error.
  kill: (signal: 'SIGTERM' | 'SIGKILL') => void;
  pause: () => void;
  resume: () => void;
}

// Starts the program and feeds the sink; injected so tests start no process.
export type ScriptStarter = (job: ScriptJob, sink: ScriptSink) => ScriptHandle;

// How long the output pipes may stay open after the program exited (a child that kept them) before they are cut.
const DRAIN_MS = 2000;

export const startScript: ScriptStarter = (job, sink) => {
  const [program, ...args] = job.command;
  let over = false;
  const exit = (result: ScriptExit): void => {
    if (over) return;
    over = true;
    sink.exit(result);
  };
  if (program === undefined) {
    exit({ exitCode: null, error: 'the command is empty' });
    return { kill: () => undefined, pause: () => undefined, resume: () => undefined };
  }
  let child;
  try {
    child = spawn(program, args, { cwd: job.cwd, env: job.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  } catch (error) {
    exit({ exitCode: null, error: errorText(error) });
    return { kill: () => undefined, pause: () => undefined, resume: () => undefined };
  }
  const started = child;
  const signalGroup = (signal: 'SIGTERM' | 'SIGKILL'): void => {
    try {
      if (started.pid !== undefined) process.kill(-started.pid, signal);
    } catch {
      // Gone already.
    }
  };
  started.stdout.on('data', (chunk: Buffer) => sink.stdout(chunk));
  started.stderr.on('data', (chunk: Buffer) => sink.stderr(chunk));
  started.on('error', (error) => exit({ exitCode: null, error: error.message }));
  let ended: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const finish = (): void => {
    if (ended === undefined) return;
    exit({ exitCode: ended.code, ...(ended.signal === null ? {} : { signal: ended.signal }) });
  };
  started.on('exit', (code, signal) => {
    ended = { code, signal };
    const timer = setTimeout(() => {
      started.stdout.destroy();
      started.stderr.destroy();
      signalGroup('SIGKILL');
      finish();
    }, DRAIN_MS);
    timer.unref();
  });
  started.on('close', finish);
  return {
    kill: signalGroup,
    pause: () => void started.stdout.pause(),
    resume: () => void started.stdout.resume(),
  };
};
