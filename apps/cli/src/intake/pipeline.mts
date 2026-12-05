// What becomes of the lines of one run of an intake script: each schedule line goes through the code path of
// `board schedule --key`, `keep` and `close` lines manage the keys, and a finished batch run closes the tasks of the keys it no
// longer listed. The unit and `board intake run` both feed one pipeline per run.
import type { Backend, Status, Task } from '@agent-board/shared';
import { BackendError } from '../backend/backend.mts';
import { requireLocalAgent } from '../commands/board.mts';
import { schedule } from '../commands/schedule.mts';
import { UsageError } from '../cli.mts';
import { dirKeyPath } from '../config/config.mts';
import type { Config, IntakeScript } from '../config/config.mts';
import { isAllowedDir } from '../config/dirs.mts';
import { plainLine } from '../output/terminal.mts';
import { errorText } from '../output/text.mts';
import { NO_COUNTS, scriptIdentity } from './files.mts';
import type { IntakeFiles, KeyEntry, RunCounts } from './files.mts';
import { parseLine } from './lines.mts';
import type { Line } from './lines.mts';

export interface PipelineDeps {
  name: string;
  script: IntakeScript;
  // Read for every line, so a unit that runs for days sees the directory list and the agents as they are now.
  config: () => Pick<Config, 'machine' | 'dirs' | 'agents' | 'agentErrors'>;
  backend: Backend;
  files: Pick<IntakeFiles, 'readKeys' | 'writeKeys'>;
  now: () => Date;
  // One line per result, rejection and failure.
  log: (line: string) => void;
  // A dry run writes no key state; the backend itself prints what it would write.
  dryRun?: boolean;
  isAllowed?: (dirs: Config['dirs'], path: string) => boolean;
  // Called after every line that was handled, with the counts so far.
  progress?: (counts: RunCounts) => void;
}

export interface RunEnd {
  exitCode: number | null;
  timedOut: boolean;
  // The run was stopped from outside (unit stop, registration removed or changed): nothing is closed, nothing more is written.
  aborted?: boolean;
}

export interface IntakePipeline {
  // Queues one line of stdout; the lines are handled one at a time, in order.
  line: (text: string) => void;
  // Queues the rejection of a line that was longer than the limit.
  tooLong: () => void;
  counts: () => RunCounts;
  // How many lines wait for the board.
  backlog: () => number;
  // Resolves when every line queued so far was handled.
  idle: () => Promise<void>;
  // Handles what is queued, then closes what the run no longer listed.
  finish: (end: RunEnd) => Promise<RunCounts>;
  // Drops what is queued and writes nothing more.
  abandon: () => void;
}

// The statuses closing mode "open" closes: everything but Backlog (the user's hold) and Done.
const CLOSEABLE: readonly Status[] = ['todo', 'running', 'waiting', 'needs-me'];

// The key as it is shown in a log: one line, cut.
const keyText = (key: string): string => JSON.stringify(plainLine(key).slice(0, 200));

export function createPipeline(deps: PipelineDeps): IntakePipeline {
  const { name, script, backend, files, now, log } = deps;
  const isAllowed = deps.isAllowed ?? isAllowedDir;
  const counts: RunCounts = { ...NO_COUNTS };
  // A Map: a key is the script's text, and `__proto__` or `constructor` must be keys like any other.
  const identity = scriptIdentity(script);
  const keys = new Map<string, KeyEntry>(Object.entries(script.close ? files.readKeys(name, identity) : {}));
  // The keys this run scheduled, kept or failed to schedule: the snapshot does not close them.
  const seen = new Set<string>();
  let queue: Promise<void> = Promise.resolve();
  let waiting = 0;
  let lineNo = 0;
  let abandoned = false;
  let dirty = false;
  // The server lacks `task.close`: closing falls back to the tasks waiting in Todo for the rest of the run.
  let closeUnsupported = false;

  const persist = (): void => {
    if (!dirty || abandoned || deps.dryRun === true) return;
    dirty = false;
    files.writeKeys(name, identity, Object.fromEntries(keys));
  };

  const reject = (number: number, reason: string): void => {
    counts.rejected += 1;
    log(`rejected line ${number}: ${plainLine(reason)}`);
  };

  const remember = (key: string, id: string): void => {
    if (!script.close) return;
    keys.set(key, { id, lastSeen: now().toISOString() });
    dirty = true;
  };

  const forget = (key: string): void => {
    keys.delete(key);
    dirty = true;
  };

  const note = async (id: string, key: string): Promise<void> => {
    try {
      await backend.addNote(id, `Closed: no longer listed by intake ${name}.`, { author: 'system' });
    } catch (error) {
      counts.failed += 1;
      log(`failed to note the closing of ${id} ${keyText(key)}: ${plainLine(errorText(error)).slice(0, 300)}`);
    }
  };

  // Closing mode "open": the board closes the task whatever it is doing. Returns false when the server cannot, and the
  // caller closes the way mode "todo" does. A running task is stopped; its key stays until it is Done.
  const closeAnything = async (key: string, id: string, task: Task): Promise<boolean> => {
    const entry = keys.get(key);
    let answer: Task;
    try {
      answer = await backend.closeTask(id, { expect: task.status });
    } catch (error) {
      if (error instanceof BackendError && error.missingFeature === 'task.close') {
        closeUnsupported = true;
        log('the board server cannot close a task whatever it is doing yet: only tasks waiting in Todo are closed');
        return false;
      }
      if (error instanceof BackendError && error.status === 409) {
        log(`not closed ${id} ${keyText(key)}: it changed since the listing; the key stays for the next run`);
        return true;
      }
      counts.failed += 1;
      log(`failed to close ${id} ${keyText(key)}: ${plainLine(errorText(error)).slice(0, 300)}`);
      return true;
    }
    if (entry?.closing !== true) await note(id, key);
    if (answer.status === 'running' && script.mode === 'stream') {
      // A stream never closes by snapshot, so nothing would ever see the task is Done: the board finishes the close alone.
      forget(key);
      log(`closing ${id} ${keyText(key)} (stopping the run)`);
      return true;
    }
    if (answer.status === 'running') {
      keys.set(key, { id, lastSeen: entry?.lastSeen ?? now().toISOString(), closing: true });
      dirty = true;
      log(`closing ${id} ${keyText(key)} (stopping the run)`);
      return true;
    }
    counts.closed += 1;
    forget(key);
    log(`closed ${id} ${keyText(key)}`);
    return true;
  };

  // Moves the task of `key` to Done when it waits in Todo for a fresh run (mode "open": whatever it is doing, except in Backlog);
  // otherwise the key is forgotten.
  const closeTask = async (key: string, id: string, task: Task | undefined): Promise<void> => {
    if (script.close === 'open' && !closeUnsupported && task !== undefined && !task.closed) {
      if (task.status === 'done' && keys.get(key)?.closing === true) {
        counts.closed += 1;
        forget(key);
        log(`closed ${id} ${keyText(key)} (the run ended)`);
        return;
      }
      if (CLOSEABLE.includes(task.status) && (await closeAnything(key, id, task))) return;
    }
    if (task === undefined || task.closed || task.status !== 'todo' || task.next === 'resume') {
      const what =
        task === undefined
          ? 'it is gone'
          : task.status === 'todo' && !task.closed
            ? 'it was answered or woken and waits to resume'
            : `it is ${task.closed ? 'closed' : task.status}`;
      forget(key);
      log(`not closed ${id} ${keyText(key)}: ${what}; the key is forgotten`);
      return;
    }
    try {
      await backend.updateTask(id, { status: 'done', expect: 'todo' });
    } catch (error) {
      if (error instanceof BackendError && error.status === 409) {
        forget(key);
        log(`not closed ${id} ${keyText(key)}: it left Todo since the listing; the key is forgotten`);
        return;
      }
      counts.failed += 1;
      log(`failed to close ${id} ${keyText(key)}: ${plainLine(errorText(error)).slice(0, 300)}`);
      return;
    }
    counts.closed += 1;
    forget(key);
    log(`closed ${id} ${keyText(key)}`);
  };

  const closeNow = async (key: string): Promise<void> => {
    if (!script.close) {
      log(`close ${keyText(key)} ignored: close is off for this script`);
      return;
    }
    const entry = keys.get(key);
    if (entry === undefined) {
      log(`close ${keyText(key)} ignored: no task of this script has that key`);
      return;
    }
    let task: Task | undefined;
    try {
      task = await backend.getTask(entry.id);
    } catch (error) {
      if (!(error instanceof BackendError && error.status === 404)) {
        counts.failed += 1;
        log(`failed to read ${entry.id} ${keyText(key)}: ${plainLine(errorText(error)).slice(0, 300)}`);
        return;
      }
    }
    await closeTask(key, entry.id, task);
  };

  const scheduleLine = async (line: Extract<Line, { kind: 'schedule' }>, number: number): Promise<void> => {
    const { key, args } = line;
    seen.add(key);
    const config = deps.config();
    const workdir = line.dir === undefined ? script.dir : dirKeyPath(line.dir);
    if (workdir === undefined) return reject(number, '"dir" must be an absolute path (or ~/...)');
    if (!isAllowed(config.dirs, workdir))
      return reject(
        number,
        `"dir" ${plainLine(workdir).slice(0, 200)} is not a listed directory on ${config.machine} (board dirs add)`,
      );
    try {
      if (args.agent !== undefined) requireLocalAgent(config, args.agent);
    } catch (error) {
      if (error instanceof UsageError) return reject(number, error.message.slice(0, 300));
      throw error;
    }
    let scheduled;
    try {
      scheduled = await schedule(
        {
          backend,
          machine: config.machine,
          workdir,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          print: () => undefined,
          confirm: () => undefined,
          link: (id) => id,
          check: async () => undefined,
          choose: undefined,
        },
        args,
      );
    } catch (error) {
      counts.failed += 1;
      log(`failed ${keyText(key)}: ${plainLine(errorText(error)).slice(0, 300)}`);
      return;
    }
    if (scheduled?.keyed === undefined) return;
    const { task, keyed } = scheduled;
    counts[keyed.result] += 1;
    remember(key, task.id);
    log(`${keyed.result} ${task.id} ${keyText(key)}${keyed.result === 'exists' ? ` (${keyed.reason})` : ''}`);
  };

  const handle = async (text: string, number: number): Promise<void> => {
    const parsed = parseLine(text, now());
    if (!parsed.ok) {
      if (parsed.key !== undefined) seen.add(parsed.key);
      return reject(number, parsed.reason);
    }
    const { line } = parsed;
    if (line.kind === 'schedule') return scheduleLine(line, number);
    if (line.kind === 'keep') {
      seen.add(line.key);
      counts.kept += 1;
      const entry = keys.get(line.key);
      if (entry !== undefined) remember(line.key, entry.id);
      log(`kept ${keyText(line.key)}`);
      return;
    }
    await closeNow(line.key);
  };

  const enqueue = (work: () => Promise<void>): void => {
    waiting += 1;
    queue = queue.then(async () => {
      try {
        if (!abandoned) await work();
        persist();
        deps.progress?.({ ...counts });
      } catch (error) {
        counts.failed += 1;
        log(`failed: ${plainLine(errorText(error)).slice(0, 300)}`);
      } finally {
        waiting -= 1;
      }
    });
  };

  const snapshot = async (end: RunEnd): Promise<void> => {
    if (!script.close || script.mode === 'stream' || end.aborted === true) return;
    const unclosable =
      end.exitCode !== 0
        ? `the script ended with ${end.exitCode === null ? 'no exit code' : `exit code ${end.exitCode}`}`
        : end.timedOut
          ? 'the script timed out'
          : counts.rejected > 0
            ? `${counts.rejected} line${counts.rejected === 1 ? ' was' : 's were'} rejected`
            : undefined;
    const candidates = [...keys].filter(([key]) => !seen.has(key));
    if (unclosable !== undefined) {
      if (candidates.length > 0) log(`nothing closed: ${unclosable}`);
      return;
    }
    if (candidates.length === 0) return;
    let todo: Task[];
    try {
      todo = await backend.listTasks();
    } catch (error) {
      counts.failed += 1;
      log(`cannot list the tasks, nothing closed: ${plainLine(errorText(error)).slice(0, 300)}`);
      return;
    }
    const byId = new Map(todo.map((task) => [task.id, task]));
    for (const [key, { id }] of candidates) {
      if (abandoned) return;
      await closeTask(key, id, byId.get(id));
    }
    persist();
  };

  return {
    line(text) {
      lineNo += 1;
      const number = lineNo;
      enqueue(() => handle(text, number));
    },
    tooLong() {
      lineNo += 1;
      const number = lineNo;
      enqueue(async () => reject(number, 'longer than 64 KiB'));
    },
    counts: () => ({ ...counts }),
    backlog: () => waiting,
    idle: () => queue,
    async finish(end) {
      await queue;
      try {
        await snapshot(end);
      } catch (error) {
        counts.failed += 1;
        log(`failed: ${plainLine(errorText(error)).slice(0, 300)}`);
      }
      return { ...counts };
    },
    abandon() {
      abandoned = true;
    },
  };
}
