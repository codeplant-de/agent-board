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
  const tokens = {
    laptop: (await caller(db).machines.issue({ name: 'laptop' })).token,
    desktop: (await caller(db).machines.issue({ name: 'desktop' })).token,
  };
  const raw =
    (machine: 'laptop' | 'desktop') =>
    async (command: string, body: Record<string, unknown> = {}) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/machine/${command}`,
        headers: { authorization: `Bearer ${tokens[machine]}` },
        payload: body,
      });
      return { status: res.statusCode, json: res.json() as MachineAnswer['json'] };
    };
  return {
    laptop: plainMachine(raw('laptop')),
    desktop: plainMachine(raw('desktop')),
    raw: raw('laptop'),
    ui: plainUi(db),
  };
}

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  ctx = await setup();
});

const PR = 'pr:https://github.com/o/r/pull/1';
const row = async (id: string) => (await admin.select().from(tasks).where(eq(tasks.id, id)))[0]!;

async function add(group: string | undefined, extra: Record<string, unknown> = {}): Promise<string> {
  const { json } = await ctx.laptop('add-task', {
    body: { title: 't', input: 'do it', ...(group === undefined ? {} : { group }), ...extra },
  });
  return json.result.task.id as string;
}

const claim = (id: string, machine: 'laptop' | 'desktop' = 'laptop') => ctx[machine]('claim-task', { id, machine });
const get = async (id: string) => (await ctx.laptop('get-task', { id })).json.result;
const move = (id: string, status: string) => ctx.laptop('update-task', { id, body: { status } });

/** A task of the group that runs, and has a session, so that it can ask. */
async function running(group = PR): Promise<string> {
  const id = await add(group);
  expect((await claim(id)).status).toBe(200);
  await ctx.laptop('update-task', { id, body: { sessionId: SESSION } });
  return id;
}

describe('concurrency groups', () => {
  it('stores the blind index of the group and never the name', async () => {
    const id = await add(PR);
    const stored = (await row(id)).groupIndex;
    expect(stored).toBe(await sealed.groupIndex(PR));
    expect(JSON.stringify(await row(id))).not.toContain('github.com');
    expect((await get(id)).group).toBe(stored);
    expect(await get(await add(undefined))).not.toHaveProperty('group');
  });

  it('refuses a claim of a member while another is running, and marks it held with the holder', async () => {
    const first = await running();
    const second = await add(PR);
    expect((await claim(second)).status).toBe(409);
    expect(await row(second)).toMatchObject({ status: 'todo' });
    expect(await get(second)).toMatchObject({ status: 'todo', held: true, heldBy: first });
    const listed = (await ctx.laptop('list-tasks')).json.result as { id: string; held?: true; heldBy?: string }[];
    expect(listed.find(({ id }) => id === second)).toMatchObject({ held: true, heldBy: first });
    expect(listed.find(({ id }) => id === first)).not.toHaveProperty('held');
    const board = await ctx.ui.tasks.get({ id: second });
    expect(board.task).toMatchObject({ held: true, heldBy: first });
  });

  it('holds the group while a member waits', async () => {
    const first = await running();
    await ctx.laptop('wait', {
      id: first,
      body: { text: 'CI', wakeAt: new Date(Date.now() + 3_600_000).toISOString(), check: false },
    });
    expect(await row(first)).toMatchObject({ status: 'waiting' });
    const second = await add(PR);
    expect((await claim(second)).status).toBe(409);
    expect(await get(second)).toMatchObject({ held: true, heldBy: first });
  });

  it('holds the group while a member asks a question, and frees it when the question is answered', async () => {
    const first = await running();
    await ctx.laptop('ask', { id: first, body: { questions: [question] } });
    expect(await row(first)).toMatchObject({ status: 'needs-me' });
    const second = await add(PR);
    expect(await get(second)).toMatchObject({ held: true, heldBy: first });
    expect((await claim(second)).status).toBe(409);

    const questionId = (await ctx.ui.tasks.get({ id: first })).thread.find((note) => note.kind === 'question')!.id;
    await ctx.ui.tasks.dismissQuestion({ id: first, questionNoteId: questionId });
    expect(await get(second)).not.toHaveProperty('held');
    expect((await claim(second)).status).toBe(200);
  });

  it.each(['needs-me', 'done', 'backlog'])(
    'is not held by a member that is in %s as finished or parked work',
    async (to) => {
      const first = await running();
      expect((await move(first, to)).status).toBe(200);
      const second = await add(PR);
      expect(await get(second)).not.toHaveProperty('held');
      expect((await claim(second)).status).toBe(200);
    },
  );

  it('holds the group while a member waits in Todo to resume, and that member can still claim itself', async () => {
    const first = await running();
    await ctx.laptop('ask', { id: first, body: { questions: [question] } });
    const questionId = (await ctx.ui.tasks.get({ id: first })).thread.find((note) => note.kind === 'question')!.id;
    const other = await add(PR);
    await ctx.ui.tasks.answer({ id: first, questionNoteId: questionId, answers: [{ selected: ['Yes'] }] });
    expect(await row(first)).toMatchObject({ status: 'todo', next: 'resume' });
    expect(await get(other)).toMatchObject({ held: true, heldBy: first });
    expect(await get(first)).not.toHaveProperty('held');
    expect((await claim(other, 'desktop')).status).toBe(409);
    expect((await claim(first)).status).toBe(200);
  });

  it('holds the group for a paused task, and two tasks waiting to resume do not hold each other', async () => {
    const a = await running();
    const b = await running('pr:other');
    await admin
      .update(tasks)
      .set({ groupIndex: await sealed.groupIndex(PR) })
      .where(eq(tasks.id, b));
    await ctx.laptop('pause', { id: a, body: 'Pausing.' });
    await ctx.laptop('pause', { id: b, body: 'Pausing.' });
    const fresh = await add(PR);
    expect(await get(fresh)).toMatchObject({ held: true });
    expect(await get(a)).not.toHaveProperty('held');
    expect(await get(b)).not.toHaveProperty('held');
    expect((await claim(a)).status).toBe(200);
    expect((await claim(b)).status).toBe(409);
  });

  it('is not held by a member in Todo', async () => {
    await add(PR);
    const second = await add(PR);
    expect((await claim(second)).status).toBe(200);
  });

  it('is not held by a closed member that waits', async () => {
    const first = await running();
    await ctx.laptop('wait', {
      id: first,
      body: { text: 'CI', wakeAt: new Date(Date.now() + 3_600_000).toISOString(), check: false },
    });
    await admin.update(tasks).set({ closed: true }).where(eq(tasks.id, first));
    expect((await claim(await add(PR))).status).toBe(200);
  });

  it('lets a task claim itself again when it is the only member under way', async () => {
    const first = await running();
    await ctx.laptop('pause', { id: first, body: 'Pausing.' });
    expect((await claim(first)).status).toBe(200);
  });

  it('lets only one of two members claimed at the same moment from two machines run', async () => {
    const a = await add(PR);
    const b = await add(PR);
    const results = await Promise.all([claim(a, 'laptop'), claim(b, 'desktop')]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    const running = [await row(a), await row(b)].filter(({ status }) => status === 'running');
    expect(running).toHaveLength(1);
  });

  it('lets many members claim at once and starts exactly one', async () => {
    const ids = await Promise.all(Array.from({ length: 6 }, () => add(PR)));
    const results = await Promise.all(ids.map((id, index) => claim(id, index % 2 === 0 ? 'laptop' : 'desktop')));
    expect(results.filter(({ status }) => status === 200)).toHaveLength(1);
  });

  it('starts the next member once the group is free, whichever is claimed first', async () => {
    const first = await running();
    const low = await add(PR, { priority: 'low' });
    const urgent = await add(PR, { priority: 'urgent' });
    expect(await get(low)).toMatchObject({ held: true });
    expect(await get(urgent)).toMatchObject({ held: true });
    await move(first, 'needs-me');
    expect(await get(low)).not.toHaveProperty('held');
    expect(await get(urgent)).not.toHaveProperty('held');
    expect((await claim(urgent)).status).toBe(200);
    expect(await get(low)).toMatchObject({ held: true, heldBy: urgent });
    expect((await claim(low)).status).toBe(409);
  });

  it('keeps different groups, and tasks without a group, apart', async () => {
    await running(PR);
    expect((await claim(await add('pr:other'))).status).toBe(200);
    expect((await claim(await add(undefined))).status).toBe(200);
  });

  it('moves a task into a group with an update, and holds it there', async () => {
    const first = await running();
    const loose = await add(undefined);
    expect(await get(loose)).not.toHaveProperty('held');
    const patched = await ctx.laptop('update-task', { id: loose, body: { group: PR } });
    expect(patched.json.result).toMatchObject({ group: await sealed.groupIndex(PR), held: true, heldBy: first });
    expect((await claim(loose)).status).toBe(409);
  });

  it('refuses a group change while the task holds its group, and allows it once it does not', async () => {
    const first = await running();
    const moved = await ctx.laptop('update-task', { id: first, body: { group: 'pr:other' } });
    expect(moved.status).toBe(409);
    expect((await row(first)).groupIndex).toBe(await sealed.groupIndex(PR));
    expect((await ctx.laptop('update-task', { id: first, body: { group: PR } })).status).toBe(200);
    await ctx.laptop('pause', { id: first, body: 'Pausing.' });
    expect((await ctx.laptop('update-task', { id: first, body: { group: 'pr:other' } })).status).toBe(409);
    await move(first, 'needs-me');
    expect((await ctx.laptop('update-task', { id: first, body: { group: 'pr:other' } })).status).toBe(200);
    expect((await row(first)).groupIndex).toBe(await sealed.groupIndex('pr:other'));
  });

  it('refuses a group that is not a blind index', async () => {
    const { status } = await ctx.raw('add-task', {
      body: { id: 'zzzzzzzz', title: SEALED, input: SEALED, group: 'plain' },
    });
    expect(status).toBe(400);
  });
});

describe('concurrency groups of two users', () => {
  it('do not hold each other, even under the same name', async () => {
    const bob = plainUi(db, 'bob');
    const bobToken = (await bob.machines.issue({ name: 'laptop' })).token;
    const app = await buildServer(testConfig, db);
    const bobCall = plainMachine(async (command, body = {}) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/machine/${command}`,
        headers: { authorization: `Bearer ${bobToken}` },
        payload: body,
      });
      return { status: res.statusCode, json: res.json() as MachineAnswer['json'] };
    }, 'bob');
    await running();
    const { json } = await bobCall('add-task', { body: { title: 't', input: 'do it', group: PR } });
    const theirs = json.result.task.id as string;
    expect(json.result.task).not.toHaveProperty('held');
    expect((await bobCall('claim-task', { id: theirs, machine: 'laptop' })).status).toBe(200);
    expect((await claim(await add(PR))).status).toBe(409);
  });
});
