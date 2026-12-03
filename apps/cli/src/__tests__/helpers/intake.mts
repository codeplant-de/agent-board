import { BackendError } from '../../backend/backend.mts';
import type { IntakeFiles, KeyState, RunStatus } from '../../intake/files.mts';
import type { ScriptHandle, ScriptJob, ScriptSink, ScriptStarter } from '../../intake/spawn.mts';
import { fakeBackend, task } from './fakes.mts';
import type { FakeBackend } from './fakes.mts';
import type { Task } from '@agent-board/shared';

export interface MemoryFiles extends IntakeFiles {
  keys: Map<string, KeyState>;
  // The identity the keys were written for; keys set directly by a test have none and match any.
  identities: Map<string, string>;
  refreshes: number;
  statuses: Map<string, RunStatus>;
  locks: Map<string, number>;
  beat: Date | undefined;
  keyWrites: number;
}

export function memoryFiles(): MemoryFiles {
  const files: MemoryFiles = {
    keys: new Map(),
    identities: new Map(),
    refreshes: 0,
    statuses: new Map(),
    locks: new Map(),
    beat: undefined,
    keyWrites: 0,
    readKeys(name, identity) {
      const stored = files.identities.get(name);
      return stored !== undefined && stored !== identity ? {} : structuredClone(files.keys.get(name) ?? {});
    },
    writeKeys(name, identity, keys) {
      files.keyWrites += 1;
      files.identities.set(name, identity);
      files.keys.set(name, structuredClone(keys));
    },
    readStatus: (name) => structuredClone(files.statuses.get(name)),
    writeStatus: (name, status) => void files.statuses.set(name, structuredClone(status)),
    removeScript(name) {
      files.keys.delete(name);
      files.statuses.delete(name);
    },
    acquireLock(name, pid, isAlive) {
      const holder = files.locks.get(name);
      if (holder !== undefined && holder !== pid && isAlive(holder)) return { ok: false, pid: holder };
      files.locks.set(name, pid);
      return { ok: true };
    },
    releaseLock(name, pid) {
      if (files.locks.get(name) === pid) files.locks.delete(name);
    },
    refreshLock: () => void (files.refreshes += 1),
    touchHeartbeat: (at) => void (files.beat = at),
    heartbeatAt: () => files.beat,
  };
  return files;
}

export interface KeyedBackend extends FakeBackend {
  // The task each key made, by key.
  byKey: Map<string, Task>;
  // Calls that fail, by method name, with the error they throw.
  failing: Map<string, Error>;
  calls: string[];
}

// A fake board that dedupes by key like the real one: the first call of a key creates a task `t1`, `t2`, ...; a call that
// finds one answers `created: false`.
export function keyedBackend(tasks: Task[] = []): KeyedBackend {
  const backend = fakeBackend(tasks) as KeyedBackend;
  backend.byKey = new Map();
  backend.failing = new Map();
  backend.calls = [];
  const { updateTask, getTask, listTasks } = backend;
  const guarded =
    <A extends unknown[], R>(name: string, call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      backend.calls.push(name);
      const failure = backend.failing.get(name);
      if (failure !== undefined) throw failure;
      return call(...args);
    };
  backend.addTask = guarded('addTask', async (draft) => {
    const key = draft.dedupeKey ?? '';
    const found = backend.byKey.get(key);
    if (found !== undefined) return { task: { ...found }, created: false };
    const made = task({
      id: `t${backend.byKey.size + 1}`,
      title: draft.title,
      input: draft.input,
      status: draft.status ?? 'todo',
      head: draft.head === undefined ? null : `h:${draft.head}`,
      agent: draft.agent ?? null,
      machine: draft.machine ?? null,
      workdir: draft.workdir ?? null,
    });
    backend.byKey.set(key, made);
    backend.tasks.push(made);
    backend.writes.push(`create ${made.id} ${key} ${draft.workdir ?? ''}`);
    return { task: { ...made }, created: true };
  });
  backend.indexHead = async (sha) => `h:${sha}`;
  backend.updateTask = guarded('updateTask', updateTask);
  backend.getTask = guarded('getTask', getTask);
  backend.listTasks = guarded('listTasks', listTasks);
  return backend;
}

export const boardDown = (): Error => new BackendError('the board cannot be reached', undefined);

export interface FakeScript {
  job: ScriptJob;
  sink: ScriptSink;
  kills: ('SIGTERM' | 'SIGKILL')[];
  paused: number;
  // What the program prints, and how it ends.
  out: (text: string) => void;
  err: (text: string) => void;
  exit: (code: number | null, signal?: string) => void;
}

// A script starter that starts nothing: the test plays the program through the returned objects.
export function fakeStarter(): { starter: ScriptStarter; started: FakeScript[] } {
  const started: FakeScript[] = [];
  const starter: ScriptStarter = (job, sink) => {
    const script: FakeScript = {
      job,
      sink,
      kills: [],
      paused: 0,
      out: (text) => sink.stdout(Buffer.from(text)),
      err: (text) => sink.stderr(Buffer.from(text)),
      exit: (code, signal) => sink.exit({ exitCode: code, ...(signal === undefined ? {} : { signal }) }),
    };
    started.push(script);
    const handle: ScriptHandle = {
      kill: (signal) => script.kills.push(signal),
      pause: () => void (script.paused += 1),
      resume: () => undefined,
    };
    return handle;
  };
  return { starter, started };
}
