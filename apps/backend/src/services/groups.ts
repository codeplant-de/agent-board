import { and, asc, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client';
import { tasks, type TaskRow } from '../db/schema';
import { heldTaskIds } from './schedules';

/** Where a task waits in Todo: for a free slot of its schedule, for a member of its concurrency group (`by`), or both. */
export interface Hold {
  by?: string;
}

/**
 * A member that keeps its group busy: Running, or Waiting, or in Needs me with a question nobody answered yet. The agent's
 * worktree is mid-edit in all three. Finished work in Needs me, Done, Backlog and Todo do not hold the group, and a closed
 * task never does.
 */
const busyMember = or(
  eq(tasks.status, 'running'),
  and(
    eq(tasks.closed, false),
    or(eq(tasks.status, 'waiting'), and(eq(tasks.status, 'needs-me'), isNotNull(tasks.openQuestionNoteId))),
  ),
);

/**
 * Whether a member other than `task` keeps its group busy, so a claim of `task` must be refused. Takes a lock on the group
 * first, so two claims of members count one after the other. Call it before taking any other lock a claim needs.
 */
export async function isGroupBusy(tx: DbOrTx, task: Pick<TaskRow, 'id' | 'groupIndex'>): Promise<boolean> {
  if (task.groupIndex === null) return false;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(concat(current_setting('app.owner', true), ${task.groupIndex}::text), 0))`,
  );
  const [busy] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.groupIndex, task.groupIndex), ne(tasks.id, task.id), busyMember))
    .limit(1);
  return busy !== undefined;
}

/** For each task of `rows` that waits in Todo for a member of its group, the oldest member that keeps the group busy. */
async function groupHolders(
  db: DbOrTx,
  rows: readonly Pick<TaskRow, 'id' | 'status' | 'closed' | 'groupIndex'>[],
): Promise<Map<string, string>> {
  const waiting = rows.flatMap(({ id, status, closed, groupIndex }) =>
    status === 'todo' && !closed && groupIndex !== null ? [{ id, groupIndex }] : [],
  );
  if (waiting.length === 0) return new Map();
  const busy = await db
    .select({ id: tasks.id, groupIndex: tasks.groupIndex })
    .from(tasks)
    .where(and(inArray(tasks.groupIndex, [...new Set(waiting.map(({ groupIndex }) => groupIndex))]), busyMember))
    .orderBy(asc(tasks.createdAt), asc(tasks.id));
  const holderOf = new Map<string, string>();
  for (const { id, groupIndex } of busy)
    if (groupIndex !== null && !holderOf.has(groupIndex)) holderOf.set(groupIndex, id);
  return new Map(
    waiting.flatMap(({ id, groupIndex }) => (holderOf.has(groupIndex) ? [[id, holderOf.get(groupIndex)!]] : [])),
  );
}

/** The tasks of `rows` that wait in Todo and cannot be claimed, with what they wait for: two queries for the whole list. */
export async function heldTasks(
  db: DbOrTx,
  rows: readonly Pick<TaskRow, 'id' | 'status' | 'closed' | 'scheduleId' | 'groupIndex'>[],
): Promise<Map<string, Hold>> {
  const [atLimit, holders] = await Promise.all([heldTaskIds(db, rows), groupHolders(db, rows)]);
  const held = new Map<string, Hold>([...atLimit].map((id) => [id, {}]));
  for (const [id, by] of holders) held.set(id, { by });
  return held;
}
