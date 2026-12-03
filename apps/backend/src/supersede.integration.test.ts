import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { tasks } from './db/schema';
import { buildServer } from './server';
import { plainMachine, plainUi, type MachineAnswer } from './test/client';
import { caller, question, SEALED, SESSION, testConfig, useTestDb } from './test/helpers';
import { sealed } from './test/sealed';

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
const head = (sha: string) => sealed.headIndex(sha);

async function created(sha = 'sha1') {
  const { json } = await ctx.call('add-task', { body: { title: 't', input: 'do it', head: sha } });
  return json.result.task.id as string;
}

async function running(sha = 'sha1') {
  const id = await created(sha);
  await ctx.call('claim-task', { id, machine: 'laptop' });
  await ctx.call('update-task', { id, body: { sessionId: SESSION } });
  await ctx.call('run-inbox', { id });
  return id;
}

const supersede = (id: string, expect: string, sha = 'sha2', extra: Record<string, unknown> = {}) =>
  ctx.call('supersede-task', { id, body: { head: sha, expect, ...extra } });

describe('supersede-task', () => {
  it('keeps a task in Todo that has not started there with the new head', async () => {
    const id = await created();
    const answer = await supersede(id, 'todo');
    expect(answer.status).toBe(200);
    expect(answer.json.result).toMatchObject({ status: 'todo', next: 'fresh' });
    expect((await row(id)).head).toBe(await head('sha2'));
  });

  it('sends a paused task in Todo back to a fresh start, with its pause and wake dropped', async () => {
    const id = await running();
    await ctx.call('pause', { id, body: 'Pausing.' });
    expect(await row(id)).toMatchObject({ status: 'todo', next: 'resume' });
    expect((await row(id)).pausedAt).not.toBeNull();
    const answer = await supersede(id, 'todo', 'sha2', { notBefore: '2099-01-01T10:00:00Z' });
    expect(answer.json.result).toMatchObject({ status: 'todo', next: 'fresh' });
    expect(await row(id)).toMatchObject({
      head: await head('sha2'),
      pausedAt: null,
      wokenAt: null,
      notBefore: new Date('2099-01-01T10:00:00Z'),
    });
  });

  it('moves a waiting task to Todo fresh, drops its wait and watches, and is not a wake', async () => {
    const id = await running();
    await ctx.call('wait', {
      id,
      body: { text: 'CI.', wakeAt: new Date(Date.now() + 60_000).toISOString(), check: true },
    });
    await admin
      .update(tasks)
      .set({ watches: SEALED, watchStops: ['0123456789abcdef'] })
      .where(eq(tasks.id, id));
    const answer = await supersede(id, 'waiting');
    expect(answer.json.result).toMatchObject({ status: 'todo', next: 'fresh', waitCheck: false });
    expect(await row(id)).toMatchObject({
      head: await head('sha2'),
      wakeAt: null,
      wokenAt: null,
      watches: null,
      watchStops: [],
    });
  });

  it('asks a running task to stop and takes the head at once, and a third version only changes the head', async () => {
    const id = await running();
    const answer = await supersede(id, 'running');
    expect(answer.json.result).toMatchObject({ status: 'running', stopRequested: true });
    expect(await row(id)).toMatchObject({ head: await head('sha2'), requeueOnStop: true });
    const { json } = await ctx.call('run-inbox', { id });
    expect(json.result).toMatchObject({ stop: true, superseded: true, messages: [] });
    const asked = (await row(id)).stopRequestedAt;
    await supersede(id, 'running', 'sha3');
    expect(await row(id)).toMatchObject({ head: await head('sha3'), requeueOnStop: true, stopRequestedAt: asked });
    expect((await supersede(id, 'running', 'sha3')).status).toBe(409);
  });

  it('keeps superseded in the run inbox after the stop is acknowledged, until the run ends', async () => {
    const id = await running();
    await supersede(id, 'running');
    await ctx.call('ack-messages', { id, body: { ids: [], stop: true } });
    expect((await ctx.call('run-inbox', { id })).json.result).toMatchObject({ stop: false, superseded: true });
  });

  it("leaves superseded out of the user's own stop", async () => {
    const id = await running();
    await ctx.ui.tasks.stop({ id });
    const { json } = await ctx.call('run-inbox', { id });
    expect(json.result).toMatchObject({ stop: true });
    expect(json.result).not.toHaveProperty('superseded');
  });

  it("turns the user's pending Stop & send into a plain stop, so the stale run ends", async () => {
    const id = await running();
    await ctx.ui.tasks.stop({ id, message: 'stop and look at this' });
    expect((await row(id)).stopMessageId).not.toBeNull();
    await supersede(id, 'running');
    expect(await row(id)).toMatchObject({ stopMessageId: null, requeueOnStop: true });
    const { json } = await ctx.call('run-inbox', { id });
    expect(json.result).not.toHaveProperty('stopMessage');
    expect(json.result).toMatchObject({ stop: true });
  });

  it('sends the task to Todo fresh when the worker ends the run, and clears the flag', async () => {
    const id = await running();
    await supersede(id, 'running');
    await ctx.call('ack-messages', { id, body: { ids: [], stop: true } });
    const stopped = await ctx.call('stopped', { id, body: 'Stopped by you.' });
    expect(stopped.json.result).toMatchObject({ status: 'todo', next: 'fresh', stopRequested: false });
    expect(await row(id)).toMatchObject({
      head: await head('sha2'),
      requeueOnStop: false,
      requeueNotBefore: null,
      openQuestionNoteId: null,
      runId: null,
    });
    expect((await ctx.call('stopped', { id, body: 'again' })).status).toBe(409);
  });

  it('does the same however else the run leaves Running', async () => {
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
      await supersede(id, 'running');
      await leave(id);
      expect(await row(id), name).toMatchObject({
        status: 'todo',
        next: 'fresh',
        head: await head('sha2'),
        requeueOnStop: false,
        openQuestionNoteId: null,
        wakeAt: null,
        waitCheck: false,
        pausedAt: null,
        stopRequestedAt: null,
      });
    }
  });

  it('applies the start time of the call once the run has ended, and sends no late-message event', async () => {
    const id = await running();
    await ctx.ui.tasks.send({ id, message: 'one more thing' });
    await supersede(id, 'running', 'sha2', { notBefore: '2099-01-01T10:00:00Z' });
    expect((await row(id)).requeueNotBefore).toEqual(new Date('2099-01-01T10:00:00Z'));
    await ctx.call('stopped', { id, body: 'Stopped by you.' });
    expect(await row(id)).toMatchObject({ status: 'todo', next: 'fresh', notBefore: new Date('2099-01-01T10:00:00Z') });
    const { thread } = await ctx.ui.tasks.get({ id });
    expect(thread.some((note) => /never saw/i.test(note.text))).toBe(false);
    expect(thread.find((note) => note.text === 'one more thing')?.pending).toBeUndefined();
  });

  it('is refused with 409 when the task is not in the expected status, is closed, or has the head already', async () => {
    const id = await created();
    expect((await supersede(id, 'running')).status).toBe(409);
    expect((await supersede(id, 'todo', 'sha1')).status).toBe(409);
    expect((await row(id)).head).toBe(await head('sha1'));
    await ctx.call('update-task', { id, body: { status: 'needs-me' } });
    expect((await supersede(id, 'needs-me')).status).toBe(409);
    await ctx.call('update-task', { id, body: { status: 'backlog' } });
    expect((await supersede(id, 'backlog')).status).toBe(409);
    await ctx.call('update-task', { id, body: { status: 'todo' } });
    await ctx.ui.tasks.setClosed({ id, closed: true });
    expect((await supersede(id, 'todo')).status).toBe(409);
    expect((await row(id)).head).toBe(await head('sha1'));
  });

  it('refuses a plain sha, an unknown key and a missing expect', async () => {
    const id = await created();
    expect((await ctx.raw('supersede-task', { id, body: { head: 'abc1234', expect: 'todo' } })).status).toBe(400);
    expect((await supersede(id, 'nope')).status).toBe(400);
    expect((await supersede(id, 'todo', 'sha2', { extra: 1 })).status).toBe(400);
    expect((await ctx.call('supersede-task', { id, body: { head: 'sha2' } })).status).toBe(400);
    expect((await supersede('nosuchid', 'todo')).status).toBe(404);
  });

  it('the flag is gone when the task is claimed again, so the next run is not stopped', async () => {
    const id = await running();
    await supersede(id, 'running');
    await ctx.call('stopped', { id, body: 'Stopped by you.' });
    await ctx.call('claim-task', { id, machine: 'laptop' });
    expect(await row(id)).toMatchObject({ status: 'running', requeueOnStop: false, stopRequestedAt: null });
    await ctx.call('update-task', { id, body: { status: 'needs-me' } });
    expect((await row(id)).status).toBe('needs-me');
  });
});
