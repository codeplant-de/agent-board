import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { tasks } from './db/schema';
import { buildServer } from './server';
import { plainMachine, plainUi, type MachineAnswer } from './test/client';
import { caller, question, SEALED, SESSION, testConfig, useTestDb } from './test/helpers';

const { db, admin } = useTestDb();

async function setup() {
  const app = await buildServer(testConfig, db);
  const { token } = await caller(db).machines.issue({ name: 'laptop' });
  const raw = async (command: string, body: Record<string, unknown> = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/machine/${command}`,
      headers: { authorization: `Bearer ${token}` },
      payload: body,
    });
    return { status: res.statusCode, json: res.json() as MachineAnswer['json'] };
  };
  return { call: plainMachine(raw), raw, ui: plainUi(db) };
}

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  ctx = await setup();
});

const row = async (id: string) => (await admin.select().from(tasks).where(eq(tasks.id, id)))[0]!;

async function created() {
  const { json } = await ctx.call('add-task', { body: { title: 't', input: 'do it', head: 'sha1' } });
  return json.result.task.id as string;
}

async function running() {
  const id = await created();
  await ctx.call('claim-task', { id, machine: 'laptop' });
  await ctx.call('update-task', { id, body: { sessionId: SESSION } });
  await ctx.call('run-inbox', { id });
  return id;
}

const close = (id: string, expect: string) => ctx.call('close-task', { id, body: { expect } });

describe('close-task', () => {
  it('moves a task in Todo to Done at once, moved by the machine', async () => {
    const id = await created();
    const answer = await close(id, 'todo');
    expect(answer.status).toBe(200);
    expect(answer.json.result).toMatchObject({ status: 'done' });
    expect(await row(id)).toMatchObject({ status: 'done', movedBy: 'machine' });
  });

  it('moves a paused task waiting to resume in Todo to Done, with the pause dropped', async () => {
    const id = await running();
    await ctx.call('pause', { id, body: 'Pausing.' });
    expect(await row(id)).toMatchObject({ status: 'todo', next: 'resume' });
    await close(id, 'todo');
    expect(await row(id)).toMatchObject({ status: 'done', pausedAt: null });
  });

  it('moves a waiting task to Done and cancels its wait and watches', async () => {
    const id = await running();
    await ctx.call('wait', {
      id,
      body: { text: 'CI.', wakeAt: new Date(Date.now() + 60_000).toISOString(), check: true },
    });
    await admin
      .update(tasks)
      .set({ watches: SEALED, watchStops: ['0123456789abcdef'] })
      .where(eq(tasks.id, id));
    await close(id, 'waiting');
    expect(await row(id)).toMatchObject({
      status: 'done',
      wakeAt: null,
      waitCheck: false,
      watches: null,
      watchStops: [],
    });
  });

  it('moves a task in Needs me to Done and drops its open question', async () => {
    const id = await running();
    await ctx.call('ask', { id, body: { questions: [question] } });
    expect((await row(id)).openQuestionNoteId).not.toBeNull();
    await close(id, 'needs-me');
    expect(await row(id)).toMatchObject({ status: 'done', openQuestionNoteId: null });
  });

  it('asks a running task to stop, marks it closing and leaves it Running', async () => {
    const id = await running();
    const answer = await close(id, 'running');
    expect(answer.json.result).toMatchObject({ status: 'running', stopRequested: true });
    expect(await row(id)).toMatchObject({ closeOnStop: true, requeueOnStop: false });
    const { json } = await ctx.call('run-inbox', { id });
    expect(json.result).toMatchObject({ stop: true, messages: [] });
    expect(json.result).toMatchObject({ closing: true });
    expect(json.result).not.toHaveProperty('superseded');
    const asked = (await row(id)).stopRequestedAt;
    await close(id, 'running');
    expect((await row(id)).stopRequestedAt).toEqual(asked);
    await ctx.call('ack-messages', { id, body: { ids: [], stop: true } });
    expect((await ctx.call('run-inbox', { id })).json.result).toMatchObject({ stop: false, closing: true });
  });

  it("turns the user's pending Stop & send into a plain stop", async () => {
    const id = await running();
    await ctx.ui.tasks.stop({ id, message: 'stop and look at this' });
    await close(id, 'running');
    expect(await row(id)).toMatchObject({ stopMessageId: null, closeOnStop: true });
  });

  it('sends the task to Done when the worker ends the run, and clears the mark', async () => {
    const id = await running();
    await close(id, 'running');
    await ctx.call('ack-messages', { id, body: { ids: [], stop: true } });
    const stopped = await ctx.call('stopped', { id, body: 'Stopped by you.' });
    expect(stopped.json.result).toMatchObject({ status: 'done', stopRequested: false });
    expect(await row(id)).toMatchObject({ status: 'done', closeOnStop: false, movedBy: 'machine', runId: null });
  });

  it('does the same however else the run leaves Running, never via Needs me or Todo', async () => {
    const quiet = async (id: string) =>
      admin
        .update(tasks)
        .set({ lastActiveAt: new Date(Date.now() - 3_600_000) })
        .where(eq(tasks.id, id));
    const exits: [string, (id: string) => Promise<unknown>][] = [
      ['update-task to needs-me', (id) => ctx.call('update-task', { id, body: { status: 'needs-me' } })],
      ['update-task to done', (id) => ctx.call('update-task', { id, body: { status: 'done' } })],
      ['ask', (id) => ctx.call('ask', { id, body: { questions: [question] } })],
      ['pause', (id) => ctx.call('pause', { id, body: 'Pausing.' })],
      [
        'wait',
        (id) => ctx.call('wait', { id, body: { text: 'CI.', wakeAt: new Date(Date.now() + 60_000).toISOString() } }),
      ],
      ['fail', (id) => ctx.call('fail', { id, body: 'It failed.' })],
      ['take back', async (id) => (await quiet(id), ctx.ui.tasks.takeBack({ id }))],
    ];
    for (const [name, leave] of exits) {
      const id = await running();
      await close(id, 'running');
      await leave(id);
      expect(await row(id), name).toMatchObject({
        status: 'done',
        closeOnStop: false,
        openQuestionNoteId: null,
        wakeAt: null,
        waitCheck: false,
        pausedAt: null,
        stopRequestedAt: null,
      });
    }
  });

  it('goes to Done, not back to Todo, when the user had sent a message the agent never saw', async () => {
    const id = await running();
    await ctx.ui.tasks.send({ id, message: 'one more thing' });
    await close(id, 'running');
    await ctx.call('stopped', { id, body: 'Stopped by you.' });
    expect(await row(id)).toMatchObject({ status: 'done', next: 'fresh' });
    const { thread } = await ctx.ui.tasks.get({ id });
    expect(thread.some((note) => /never saw/i.test(note.text))).toBe(false);
  });

  it('lets the user move a closing run to Backlog, and the mark is gone', async () => {
    const id = await running();
    await close(id, 'running');
    await ctx.call('update-task', { id, body: { status: 'backlog' } });
    expect(await row(id)).toMatchObject({ status: 'backlog', closeOnStop: false });
  });

  it('is replaced by a supersede of the same task: supersede wins and the task starts again', async () => {
    const id = await running();
    await close(id, 'running');
    await ctx.call('supersede-task', { id, body: { head: 'sha2', expect: 'running' } });
    expect((await ctx.call('run-inbox', { id })).json.result).toMatchObject({ superseded: true });
    expect((await ctx.call('run-inbox', { id })).json.result).not.toHaveProperty('closing');
    await ctx.call('ack-messages', { id, body: { ids: [], stop: true } });
    await ctx.call('stopped', { id, body: 'Stopped.' });
    expect(await row(id)).toMatchObject({ status: 'todo', next: 'fresh', closeOnStop: false, requeueOnStop: false });
  });

  it('leaves a superseded run alone: a close after the supersede changes nothing', async () => {
    const id = await running();
    await ctx.call('supersede-task', { id, body: { head: 'sha2', expect: 'running' } });
    const answer = await close(id, 'running');
    expect(answer.status).toBe(200);
    expect(await row(id)).toMatchObject({ closeOnStop: false, requeueOnStop: true });
    expect((await ctx.call('run-inbox', { id })).json.result).not.toHaveProperty('closing');
    await ctx.call('stopped', { id, body: 'Stopped.' });
    expect(await row(id)).toMatchObject({ status: 'todo', next: 'fresh' });
  });

  it('answers a Done or closed task unchanged', async () => {
    const id = await created();
    await close(id, 'todo');
    const again = await close(id, 'done');
    expect(again.status).toBe(200);
    expect(again.json.result).toMatchObject({ status: 'done' });
    const other = await created();
    await ctx.ui.tasks.setClosed({ id: other, closed: true });
    expect((await close(other, 'todo')).json.result).toMatchObject({ status: 'todo' });
    expect((await row(other)).status).toBe('todo');
  });

  it('refuses Backlog and a status the caller did not see with 409, writing nothing', async () => {
    const id = await created();
    expect((await close(id, 'running')).status).toBe(409);
    expect((await row(id)).status).toBe('todo');
    await ctx.call('update-task', { id, body: { status: 'backlog' } });
    expect((await close(id, 'backlog')).status).toBe(409);
    expect((await row(id)).status).toBe('backlog');
  });

  it('refuses an unknown key, a missing expect and an unknown task', async () => {
    const id = await created();
    expect((await close(id, 'nope')).status).toBe(400);
    expect((await ctx.call('close-task', { id, body: {} })).status).toBe(400);
    expect((await ctx.call('close-task', { id, body: { expect: 'todo', extra: 1 } })).status).toBe(400);
    expect((await close('nosuchid', 'todo')).status).toBe(404);
  });

  it('the mark is gone when the task is claimed again', async () => {
    const id = await running();
    await close(id, 'running');
    await ctx.call('update-task', { id, body: { status: 'backlog' } });
    await ctx.call('update-task', { id, body: { status: 'todo' } });
    await ctx.call('claim-task', { id, machine: 'laptop' });
    expect(await row(id)).toMatchObject({ status: 'running', closeOnStop: false, stopRequestedAt: null });
  });
});
