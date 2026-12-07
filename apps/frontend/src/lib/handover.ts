import { isHandoverNote, nextContinuation, type Continuation } from '@agent-board/shared';
import type { BoardTask, LastNote, ListedTask, ThreadNote } from './trpc';

type DatedNote = Omit<ThreadNote, 'createdAt'> & { createdAt: Date };

const withDate = (note: ThreadNote): DatedNote => ({ ...note, createdAt: new Date(note.createdAt) });

/** Whether a thread note is a hand-over: the summary the agent left for its successor while the session's cache was warm. */
export const isHandover = (note: ThreadNote): boolean => isHandoverNote(withDate(note));

/** How the next run of the task continues, as the thread tells it; undefined when it has no session or no hand-over. */
export function continuationOf({
  task,
  thread,
  now,
}: {
  task: Pick<BoardTask, 'sessionId' | 'continueFrom' | 'closed' | 'status'>;
  thread: ThreadNote[];
  now: Date;
}): Continuation<DatedNote> | undefined {
  if (task.closed || task.status === 'done' || task.status === 'running') return undefined;
  return nextContinuation({ task, notes: thread.map(withDate), now });
}

/** Whether a card has a hand-over to show: its latest note is one, and the task is parked with its session. */
export function hasHandover(
  task: Pick<ListedTask, 'status' | 'closed' | 'sessionId'> & { lastNote: LastNote | null },
): boolean {
  const { lastNote } = task;
  return (
    lastNote !== null &&
    !task.closed &&
    task.sessionId !== null &&
    (task.status === 'needs-me' || task.status === 'waiting' || task.status === 'todo') &&
    isHandoverNote({ ...lastNote, createdAt: new Date(lastNote.createdAt) })
  );
}
