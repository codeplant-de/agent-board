import { and, asc, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import { tasks, type TaskRow } from '../db/schema';
import { heldTaskIds } from './schedules';

/** Where a task waits in Todo: for a free slot of its schedule, for a member of its concurrency group (`by`), or both. */
export interface Hold {
  by?: string;
}

/**
 * A member that keeps its group busy: Running, or Waiting, or in Needs me with a question nobody answered yet, or in Todo
 * waiting to resume its session (answered, replied to, paused or woken). The agent's worktree is mid-edit in all of them.
 * Finished work in Needs me, Done, Backlog and a fresh Todo task do not hold the group, and a closed task never does.
 * Members waiting to resume do not hold against each other, or none of them could ever be claimed: `resuming` leaves them out.
 */
const busyMember = (resuming: boolean) =>
  or(
    eq(tasks.status, 'running'),
    and(
      eq(tasks.closed, false),
      or(
        eq(tasks.status, 'waiting'),
        and(eq(tasks.status, 'needs-me'), isNotNull(tasks.openQuestionNoteId)),
        resuming ? undefined : and(eq(tasks.status, 'todo'), eq(tasks.next, 'resume')),
      ),
    ),
  );

/** Whether the task itself keeps its group busy, by the same rule as `busyMember`. */
export const holdsGroup = (task: Pick<TaskRow, 'status' | 'closed' | 'openQuestionNoteId' | 'next'>): boolean =>
  task.status === 'running' ||
  (!task.closed &&
    (task.status === 'waiting' ||
      (task.status === 'needs-me' && task.openQuestionNoteId !== null) ||
      (task.status === 'todo' && task.next === 'resume')));

const isResuming = (task: Pick<TaskRow, 'status' | 'next'>): boolean =>
  task.status === 'todo' && task.next === 'resume';

/**
 * Whether a member other than `task` keeps its group busy, so a claim of `task` must be refused. Takes a lock on the group
 * first, so two claims of members count one after the other. Call it after the task's row lock and before the schedule's lock.
 */
export async function isGroupBusy(
  tx: DbOrTx,
  task: Pick<TaskRow, 'id' | 'groupIndex' | 'status' | 'next'>,
): Promise<boolean> {
  if (task.groupIndex === null) return false;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(concat(current_setting('app.owner', true), ${task.groupIndex}::text), 0))`,
  );
  const [busy] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.groupIndex, task.groupIndex), ne(tasks.id, task.id), busyMember(isResuming(task))))
    .limit(1);
  return busy !== undefined;
}

/** For each task of `rows` that waits in Todo for a member of its group, the oldest other member that keeps the group busy. */
async function groupHolders(
  db: DbOrTx,
  rows: readonly Pick<TaskRow, 'id' | 'status' | 'closed' | 'groupIndex' | 'next'>[],
): Promise<Map<string, string>> {
  const waiting = rows.flatMap((row) =>
    row.status === 'todo' && !row.closed && row.groupIndex !== null
      ? [{ id: row.id, groupIndex: row.groupIndex, resuming: isResuming(row) }]
      : [],
  );
  if (waiting.length === 0) return new Map();
  const busy = await db
    .select({ id: tasks.id, groupIndex: tasks.groupIndex, status: tasks.status, next: tasks.next })
    .from(tasks)
    .where(and(inArray(tasks.groupIndex, [...new Set(waiting.map(({ groupIndex }) => groupIndex))]), busyMember(false)))
    .orderBy(asc(tasks.createdAt), asc(tasks.id));
  return new Map(
    waiting.flatMap(({ id, groupIndex, resuming }) => {
      const holder = busy.find(
        (member) => member.groupIndex === groupIndex && member.id !== id && !(resuming && isResuming(member)),
      );
      return holder === undefined ? [] : [[id, holder.id] as const];
    }),
  );
}

/** The tasks of `rows` that wait in Todo and cannot be claimed, with what they wait for: two queries for the whole list. */
export async function heldTasks(
  db: DbOrTx,
  rows: readonly Pick<TaskRow, 'id' | 'status' | 'closed' | 'scheduleId' | 'groupIndex' | 'next'>[],
): Promise<Map<string, Hold>> {
  const [atLimit, holders] = await Promise.all([heldTaskIds(db, rows), groupHolders(db, rows)]);
  const held = new Map<string, Hold>([...atLimit].map((id) => [id, {}]));
  for (const [id, by] of holders) held.set(id, { by });
  return held;
}
