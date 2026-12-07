// A CI watch that carries the agent's final summary (`board watch --ci --on-pass`) ends a passing wait without a resume: the board
// posts the summary as the agent's comment and moves the task to Needs me (or Done), and the session is never started to read a
// green CI. Anything that is not a clean pass of a task nobody is running ends the watch as any other: an event, a note, a wake.
import type { Backend, SettleStatus } from '@agent-board/shared';
import { errorText } from '../output/text.mts';
import type { CiPass } from './ci.mts';
import { finishWatch, note } from './finish.mts';
import type { FinishDeps } from './finish.mts';
import { publishWatches } from './publish.mts';
import type { OnPass, WatchDef, WatchEvent, WatchStore } from './store.mts';
import { isRunLive } from './wake.mts';

export interface SettleDeps extends FinishDeps {
  backend: Pick<Backend, 'addNote' | 'settleWait' | 'setWatches'>;
  isAlive: (pid: number) => boolean;
}

export interface WatchReport {
  kind: WatchEvent['kind'];
  text: string;
  // Set when a ci watch ended because its checks passed.
  passed?: CiPass;
}

export interface Finished {
  event: WatchEvent;
  // The board posted the summary and moved the task: nothing is left to deliver, and nothing wakes it.
  settled: boolean;
}

const plural = (count: number): string => `${count} check${count === 1 ? '' : 's'}`;

/** The agent's summary, then the line that says who posted it and why. */
export function settleComment(def: Pick<WatchDef, 'name'>, onPass: OnPass, passed: CiPass): string {
  return `${onPass.text.trimEnd()}\n\n— posted by watch "${def.name}" when CI passed at ${passed.sha} (${plural(passed.checks)}).`;
}

function onPassOf(def: WatchDef): OnPass | undefined {
  return def.source.kind === 'ci' ? def.source.onPass : undefined;
}

/**
 * Whether nothing else wants the task: no run, no other open or unreadable watch, no event in the spool. Then a pass is the end of
 * everything the agent waited for. (The board refuses on its side when the task no longer waits here or the user wrote meanwhile.)
 */
function isAlone(deps: SettleDeps, def: WatchDef): boolean {
  if (isRunLive(deps.store, def.task, deps.isAlive)) return false;
  const { defs, unreadable } = deps.store.list(def.task);
  return unreadable.length === 0 && defs.every(({ id }) => id === def.id) && deps.store.events(def.task).length === 0;
}

function storedEvent(store: WatchStore, event: WatchEvent): { file: string; event: WatchEvent } | undefined {
  return store.events(event.task).find((stored) => stored.event.id === event.id);
}

/**
 * Ends `def` as `finishWatch` does, except that a ci watch with `onPass` whose checks passed, with no run, other watch or other
 * event for its task, is settled: the event goes into the spool marked as settled (it wakes nothing), the watches are published,
 * and the board posts the summary and moves the task. When the board does not apply it (the task does not wait here, the user
 * wrote, it is closed) or cannot be reached, the event becomes an ordinary one, the usual note is left, and the caller wakes the
 * task as for any event. Undefined when someone else finished or removed the watch first.
 */
export async function finishWatchSettling(
  deps: SettleDeps,
  def: WatchDef,
  report: WatchReport,
): Promise<Finished | undefined> {
  const onPass = onPassOf(def);
  const { passed } = report;
  if (onPass === undefined || passed === undefined || report.kind !== 'event' || !isAlone(deps, def)) {
    const event = await finishWatch(deps, def, report);
    return event === undefined ? undefined : { event, settled: false };
  }
  const event = await finishWatch(deps, def, report, { status: onPass.move });
  if (event === undefined) return undefined;
  deps.log(`EVENT ${event.task} ${event.name} ${event.kind} at=${event.at} settling`);
  await publishWatches(deps, event.task);
  const landed = await settle(deps, def, event, onPass, passed);
  const stored = storedEvent(deps.store, event);
  if (landed === undefined) {
    // Nothing is lost: the event is delivered like any other, and the thread gets the usual note.
    const { settled: _settled, ...ordinary } = event;
    if (stored !== undefined) deps.store.updateEvent(event.task, { ...stored, event: ordinary });
    await note(deps, ordinary);
    return { event: ordinary, settled: false };
  }
  const result: WatchEvent = { ...event, settled: { status: landed } };
  if (stored !== undefined && landed !== onPass.move) deps.store.updateEvent(event.task, { ...stored, event: result });
  return { event: result, settled: true };
}

// The status the task landed in, or undefined when the board did not settle it.
async function settle(
  deps: SettleDeps,
  def: WatchDef,
  event: WatchEvent,
  onPass: OnPass,
  passed: CiPass,
): Promise<SettleStatus | undefined> {
  try {
    const { applied, task } = await deps.backend.settleWait(
      event.task,
      {
        text: settleComment(def, onPass, passed),
        ...(onPass.suggest === undefined ? {} : { suggestion: onPass.suggest }),
      },
      onPass.move,
    );
    deps.log(`SETTLE ${event.task} ${event.name} applied=${applied}${applied ? ` status=${task.status}` : ''}`);
    if (!applied) return undefined;
    return task.status === 'done' ? 'done' : 'needs-me';
  } catch (error) {
    deps.log(`WARN settling ${event.task} for watch ${event.name} failed: ${errorText(error)}`);
    return undefined;
  }
}
