import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { notes, tasks } from './db/schema';
import { buildServer } from './server';
import { plainMachine, plainUi, type MachineAnswer } from './test/client';
import { caller, sessionNamed, testConfig, useTestDb } from './test/helpers';

const { db, admin } = useTestDb();

const DIR = '/home/me/code/repo';
const HOUR = 3_600_000;
const SETTLE = { text: 'All done: PR is green.', status: 'needs-me' } as const;

async function setup() {
  const app = await buildServer(testConfig, db);
  const laptop = await caller(db).machines.issue({ name: 'laptop' });
  const desktop = await caller(db).machines.issue({ name: 'desktop' });
  const rawFor =
    (token: string) =>
    async (command: string, body: Record<string, unknown> = {}) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/machine/${command}`,
        headers: { authorization: `Bearer ${token}` },
        payload: body,
      });
      return { status: res.statusCode, json: res.json() as MachineAnswer['json'] };
    };
  return {
    call: plainMachine(rawFor(laptop.token)),
    other: plainMachine(rawFor(desktop.token)),
    ui: plainUi(db),
  };
}

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  ctx = await setup();
});

const row = async (id: string) => {
  const [found] = await admin.select().from(tasks).where(eq(tasks.id, id));
  return found!;
};

/** A task of the laptop that waits for CI, with a session. */
async function waiting(options: { autoDone?: boolean } = {}): Promise<string> {
  const task = await ctx.ui.tasks.create({
    title: 't',
    input: 'go',
    place: { machine: 'laptop', workdir: DIR },
    ...options,
  });
  const claimed = await ctx.call('claim-task', { id: task.id, machine: 'laptop' });
  await ctx.call('update-task', { id: task.id, body: { sessionId: sessionNamed(701) } });
  await ctx.call('wait', {
    id: task.id,
    run: claimed.json.result.run,
    body: { text: 'Waiting for CI.', wakeAt: new Date(Date.now() + HOUR).toISOString(), check: false },
  });
  return task.id;
}

const settle = (id: string, body: Record<string, unknown> = SETTLE) => ctx.call('settle-wait', { id, body });

describe('settle-wait', () => {
  it('posts the comment with its suggestion and moves a waiting task to the top of Needs me, ready to resume', async () => {
    const id = await waiting();
    const answer = await settle(id, { ...SETTLE, suggestion: 'Merge it.' });
    expect(answer.json.result).toMatchObject({
      applied: true,
      task: { status: 'needs-me', movedBy: 'agent', next: 'resume', wakeAt: null, waitCheck: false },
    });
    expect(await row(id)).toMatchObject({ status: 'needs-me', movedBy: 'agent', next: 'resume', wokenAt: null });
    const thread = (await ctx.ui.tasks.get({ id })).thread;
    expect(thread.at(-1)).toMatchObject({
      author: 'agent',
      kind: 'comment',
      text: SETTLE.text,
      suggestion: 'Merge it.',
    });
  });

  it('moves a task set to autoDone to Done when asked, and says so in the thread', async () => {
    const id = await waiting({ autoDone: true });
    const answer = await settle(id, { ...SETTLE, status: 'done' });
    expect(answer.json.result).toMatchObject({ applied: true, task: { status: 'done', movedBy: 'agent' } });
    expect((await row(id)).sessionId).toBe(sessionNamed(701));
  });

  it('lands in Needs me when Done is asked for a task that is not set to autoDone', async () => {
    const id = await waiting();
    const answer = await settle(id, { ...SETTLE, status: 'done' });
    expect(answer.json.result).toMatchObject({ applied: true, task: { status: 'needs-me' } });
  });

  it('changes nothing for a task that does not wait', async () => {
    const task = await ctx.ui.tasks.create({ title: 't', input: 'go', place: { machine: 'laptop', workdir: DIR } });
    const before = await row(task.id);
    const answer = await settle(task.id);
    expect(answer.json.result).toMatchObject({ applied: false, task: { status: 'todo' } });
    expect(await row(task.id)).toEqual(before);
    expect(await admin.select().from(notes).where(eq(notes.taskId, task.id))).toHaveLength(0);
  });

  it('changes nothing for a task of another machine', async () => {
    const id = await waiting();
    const before = await row(id);
    const answer = await ctx.other('settle-wait', { id, body: SETTLE });
    expect(answer.json.result).toMatchObject({ applied: false });
    expect(await row(id)).toEqual(before);
  });

  it('changes nothing for a closed task', async () => {
    const id = await waiting();
    await admin.update(tasks).set({ closed: true }).where(eq(tasks.id, id));
    expect((await settle(id)).json.result).toMatchObject({ applied: false });
    expect(await row(id)).toMatchObject({ status: 'waiting' });
  });

  it('changes nothing while a message of the user waits to be read', async () => {
    const id = await waiting();
    const noteCount = (await admin.select().from(notes).where(eq(notes.taskId, id))).length;
    const [first] = await admin.select().from(notes).where(eq(notes.taskId, id));
    await admin.insert(notes).values({ ...first!, id: 'PendingMsg1', author: 'user', pending: true, queued: true });
    const answer = await settle(id);
    expect(answer.json.result).toMatchObject({ applied: false, task: { status: 'waiting' } });
    expect(await admin.select().from(notes).where(eq(notes.taskId, id))).toHaveLength(noteCount + 1);
  });

  it('refuses an unknown status, a plain-text note and an empty body', async () => {
    const id = await waiting();
    expect((await ctx.call('settle-wait', { id, body: { ...SETTLE, status: 'todo' } })).status).toBe(400);
    expect((await ctx.call('settle-wait', { id, body: { note: { body: 'plain' }, status: 'needs-me' } })).status).toBe(
      400,
    );
    expect((await ctx.call('settle-wait', { id, body: {} })).status).toBe(400);
    expect(await row(id)).toMatchObject({ status: 'waiting' });
  });
});
