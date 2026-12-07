import { parseWireTask } from '@agent-board/shared';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { tasks } from './db/schema';
import { buildServer } from './server';
import { plainMachine, plainUi, type MachineAnswer } from './test/client';
import { caller, sessionNamed, testConfig, useTestDb } from './test/helpers';

const { db, admin } = useTestDb();

const OLD = '/home/me/code/old';
const NEW = '/home/me/code/new';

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
  return { call: plainMachine(raw), raw, ui: plainUi(db), rawUi: caller(db) };
}

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  ctx = await setup();
});

const row = async (id: string) => (await admin.select().from(tasks).where(eq(tasks.id, id)))[0]!;

let sessions = 0;
/** A task pinned to the laptop and OLD that ran once and waits in Needs me with its session. */
async function parked(): Promise<string> {
  const task = await ctx.ui.tasks.create({ title: 't', input: 'go', place: { machine: 'laptop', workdir: OLD } });
  await ctx.call('claim-task', { id: task.id, machine: 'laptop' });
  await ctx.call('update-task', { id: task.id, body: { sessionId: sessionNamed((sessions += 1)) } });
  await ctx.call('update-task', { id: task.id, body: { status: 'needs-me' } });
  return task.id;
}

describe('the continueFrom override of a task', () => {
  it('is set and unset by the browser, in any status with a session', async () => {
    const id = await parked();
    expect(await ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: 'handover' })).toMatchObject({
      continueFrom: 'handover',
      status: 'needs-me',
    });
    expect((await row(id)).continueFrom).toBe('handover');
    expect((await ctx.rawUi.tasks.list()).find((task) => task.id === id)).toMatchObject({ continueFrom: 'handover' });
    expect(await ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: 'session' })).toMatchObject({
      continueFrom: 'session',
    });
    const reset = await ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: null });
    expect(reset).not.toHaveProperty('continueFrom');
    expect((await row(id)).continueFrom).toBeNull();
  });

  it('is refused for a value that is not a way, for a task without a session and for a closed one', async () => {
    const id = await parked();
    await expect(ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: 'other' as 'session' })).rejects.toThrow();
    const fresh = await ctx.ui.tasks.create({ title: 'n', input: 'x' });
    await expect(ctx.rawUi.tasks.setContinueFrom({ id: fresh.id, continueFrom: 'handover' })).rejects.toThrow(
      /no session/,
    );
    await ctx.rawUi.tasks.setClosed({ id, closed: true });
    await expect(ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: 'handover' })).rejects.toThrow(/closed/);
    expect((await row(id)).continueFrom).toBeNull();
  });

  it('is sent on the machine API task when set, left out when null, and parsed by the shared parser', async () => {
    const id = await parked();
    const plain = (await ctx.call('get-task', { id })).json.result;
    expect(plain).not.toHaveProperty('continueFrom');
    expect(parseWireTask(plain).continueFrom).toBeUndefined();
    await ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: 'handover' });
    const set = (await ctx.call('get-task', { id })).json.result;
    expect(set.continueFrom).toBe('handover');
    expect(parseWireTask(set).continueFrom).toBe('handover');
    const listed = (await ctx.call('list-tasks', {})).json.result.find((task: { id: string }) => task.id === id);
    expect(listed.continueFrom).toBe('handover');
  });

  it('survives the claim, so the worker reads it, and is cleared when the worker sets next back to fresh', async () => {
    const id = await parked();
    await ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: 'session' });
    await ctx.rawUi.tasks.move({ id, status: 'todo' });
    const claimed = await ctx.call('claim-task', { id, machine: 'laptop' });
    expect(claimed.status).toBe(200);
    expect(claimed.json.result.continueFrom).toBe('session');
    expect((await ctx.call('get-task', { id })).json.result.continueFrom).toBe('session');
    await ctx.call('update-task', { id, body: { next: 'fresh' } });
    expect((await row(id)).continueFrom).toBeNull();
  });

  it('is cleared by Re-run fresh', async () => {
    const id = await parked();
    await ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: 'handover' });
    await ctx.ui.tasks.rerun({ id });
    expect(await row(id)).toMatchObject({ continueFrom: null, sessionId: null });
  });

  it('is cleared by a change of the task directory, which drops the session', async () => {
    const id = await parked();
    await ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: 'handover' });
    await ctx.ui.tasks.configure({ id, place: { machine: 'laptop', workdir: NEW } });
    expect(await row(id)).toMatchObject({ continueFrom: null, sessionId: null });
  });

  it('survives a change of the model, which keeps the session', async () => {
    const id = await parked();
    await ctx.rawUi.tasks.setContinueFrom({ id, continueFrom: 'handover' });
    await ctx.ui.tasks.configure({ id, model: 'opus' });
    expect((await row(id)).continueFrom).toBe('handover');
  });
});
