// The dispatcher's part of the hand-over: which parked tasks get a run that asks their agent for a hand-over while the prompt
// cache of its session is warm, and starting it. The run itself is the worker's (worker/handover-run.mts).
import { HANDOVER_LATEST_MINUTES } from '@agent-board/shared';
import type { BoardHandover, Task } from '@agent-board/shared';
import { errorText } from '../output/text.mts';
import type { HandoverRecord, HandoverStore } from '../worker/handover.mts';
import type { SessionStore } from '../worker/sessions.mts';
import type { DispatchDeps } from './dispatch.mts';
import { planStarts } from './decide.mts';
import type { LaneRun } from './decide.mts';

export type HandoverDecision =
  // Nothing to do for this task.
  | { kind: 'none' }
  // Not yet: the window opens at `at`.
  | { kind: 'later'; at: Date }
  | { kind: 'due' }
  // The window is over without a hand-over: the session's cache is cold, and a summary of it costs what the resume does.
  | { kind: 'missed'; why: string };

/**
 * Whether the hand-over run of a parked task starts now. `record` is this machine's record of the task's session and `ownSession`
 * whether this machine started that session for the task. The conditions that depend on the tick (a free slot, no worker for
 * the task, usage limits) are the caller's.
 */
export function decideHandover(input: {
  task: Pick<Task, 'status' | 'closed' | 'machine' | 'sessionId'>;
  machine: string;
  record: HandoverRecord | undefined;
  ownSession: boolean;
  settings: BoardHandover;
  now: Date;
}): HandoverDecision {
  const { task, record, settings } = input;
  if (task.status !== 'needs-me' && task.status !== 'waiting') return { kind: 'none' };
  if (task.closed || task.machine !== input.machine || task.sessionId === null || record === undefined)
    return { kind: 'none' };
  if (record.sessionId !== task.sessionId.toLowerCase() || !input.ownSession) return { kind: 'none' };
  if (record.handover !== undefined || record.skipped !== undefined) return { kind: 'none' };
  if (record.contextTokens < settings.minContextTokens) return { kind: 'none' };
  const last = record.lastRequestAt.getTime();
  const opens = new Date(last + settings.afterMinutes * 60_000);
  if (input.now < opens) return { kind: 'later', at: opens };
  if (input.now.getTime() >= last + HANDOVER_LATEST_MINUTES * 60_000)
    return {
      kind: 'missed',
      why: `window missed: its last request was at ${record.lastRequestAt.toISOString()}, over ${HANDOVER_LATEST_MINUTES} minutes ago`,
    };
  return { kind: 'due' };
}

export type HandoverTickDeps = Pick<
  DispatchDeps,
  'config' | 'system' | 'files' | 'now' | 'print' | 'dryRun' | 'backend'
> & { handover: { records: HandoverStore; sessions: SessionStore } };

/**
 * Starts the hand-over runs that are due, after the tick's regular starts: each takes a free slot of its task's own lane, else
 * one it may borrow. Returns when the tasks that are not due yet will be, so that a tick is there on time, and how many it started.
 */
export async function startHandovers(
  deps: HandoverTickDeps,
  input: {
    tasks: Task[];
    runs: LaneRun[];
    activeWorkers: string[];
    isHeld: (task: Task) => boolean;
    ownLaneOf: (task: Task) => string;
  },
): Promise<{ nextDue: Date[]; started: number }> {
  const { config, system, files, print: log, dryRun, handover } = deps;
  const settings = config.handover;
  if (settings === undefined) return { nextDue: [], started: 0 };
  const now = deps.now();
  const later: Date[] = [];
  const due: { task: Task; lastRequestAt: Date }[] = [];
  for (const task of input.tasks) {
    const record = handover.records.read(task.id);
    const decision = decideHandover({
      task,
      machine: config.machine,
      record,
      ownSession: task.sessionId !== null && handover.sessions.has(task.id, task.sessionId),
      settings,
      now,
    });
    if (decision.kind === 'later') later.push(decision.at);
    else if (decision.kind === 'missed' && record !== undefined) {
      log(`HANDOVER-SKIP ${task.id} ${decision.why}`);
      if (!dryRun) handover.records.write(task.id, { ...record, skipped: 'window missed' });
    } else if (decision.kind === 'due' && record !== undefined) {
      if (input.activeWorkers.includes(task.id) || input.isHeld(task)) continue;
      due.push({ task, lastRequestAt: record.lastRequestAt });
    }
  }
  due.sort((a, b) => a.lastRequestAt.getTime() - b.lastRequestAt.getTime());
  let started = 0;
  const starts = planStarts({
    lanes: config.lanes,
    running: input.runs,
    candidates: due.map(({ task }) => task),
    ownLaneOf: input.ownLaneOf,
  });
  for (const start of starts) {
    if (dryRun) {
      log(`DRY handover ${start.taskId}`);
      continue;
    }
    // Written before the unit starts, like a regular start's: the worker reads its mode and the next tick the lane from it.
    files.clear(start.taskId);
    files.writeRun(start.taskId, { lane: start.lane, borrowed: start.borrowed, startedAt: now, kind: 'handover' });
    try {
      await system.startWorker(start.taskId);
    } catch (error) {
      log(`START-FAILED ${start.taskId} ${errorText(error)}`);
      files.clear(start.taskId);
      break;
    }
    started += 1;
    input.runs.push({
      taskId: start.taskId,
      lane: start.lane,
      borrowed: start.borrowed,
      startedAt: now,
      pauseRequested: false,
      handover: true,
    });
    log(`HANDOVER ${start.taskId} lane=${start.lane}`);
  }
  return { nextDue: later, started };
}

// Whether a worker that is alive for a task that no longer runs is one the dispatcher should look at again soon. A hand-over run
// is not, unless the user sent the task back to Todo meanwhile and it waits for the slot.
export const isLingering = (input: { handover: boolean; status: Task['status'] | undefined }): boolean =>
  input.handover ? input.status === 'todo' : input.status !== 'running';
