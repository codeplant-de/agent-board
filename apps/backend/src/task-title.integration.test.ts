import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { tasks } from './db/schema';
import { buildServer } from './server';
import { plainMachine, plainUi, type MachineAnswer } from './test/client';
import { caller, testConfig, useTestDb } from './test/helpers';

const { db, admin } = useTestDb();
const HOUR = 3_600_000;

async function setup() {
  const app = await buildServer(testConfig, db);
  const { token } = await caller(db).machines.issue({ name: 'laptop' });
  const other = (await caller(db).machines.issue({ name: 'desktop' })).token;
  const through =
    (bearer: string) =>
    async (command: string, body: Record<string, unknown> = {}) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/machine/${command}`,
        headers: { authorization: `Bearer ${bearer}`, 'x-board-features': 'schedule.after' },
        payload: body,
      });
      return { status: res.statusCode, json: res.json() as MachineAnswer['json'] };
    };
  const raw = through(token);
  return { raw, call: plainMachine(raw), ui: plainUi(db), callAsDesktop: plainMachine(through(other)) };
}

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  ctx = await setup();
});

const row = async (id: string) => (await admin.select().from(tasks).where(eq(tasks.id, id)))[0]!;
const threadOf = async (id: string) => (await ctx.ui.tasks.get({ id })).thread.map((note) => note.text);
const claim = async (id: string) => (await ctx.call('claim-task', { id, machine: 'laptop' })).json.result.run as string;
const rename = (id: string, title = 'My title', body: Record<string, unknown> = {}) =>
  ctx.call('rename-task', { id, body: { title, ...body } });
const setTitle = (id: string, title = 'Written by the agent', run?: string) =>
  ctx.call('set-title', { id, body: { title }, ...(run === undefined ? {} : { run }) });
const unset = (when: 'now' | 'backlog' = 'now') =>
  ctx.ui.tasks.create({ input: 'Find out why X is slow', when, titleSet: false });

describe('titleSet on creation', () => {
  it('counts a title the user gave as set, and so does a create that does not say', async () => {
    const task = await ctx.ui.tasks.create({ title: 'Mine', input: 'x' });
    expect(task).toMatchObject({ title: 'Mine', titleSet: true, titleBy: 'user' });
    expect((await row(task.id)).titleSet).toBe(true);
  });

  it('keeps a task without a title unset, showing the prompt’s first line', async () => {
    const task = await unset();
    expect(task).toMatchObject({ title: 'Find out why X is slow', titleSet: false, titleBy: 'default' });
    expect(await row(task.id)).toMatchObject({ titleSet: false, agentTitle: null });
  });

  it('takes titleSet from a machine’s add-task, and defaults to set', async () => {
    const added = await ctx.call('add-task', { body: { title: 'a', input: 'x', titleSet: false } });
    expect(added.json.result.task).toMatchObject({ titleSet: false, titleBy: 'default' });
    const plain = await ctx.call('add-task', { body: { title: 'b', input: 'x' } });
    expect(plain.json.result.task).toMatchObject({ titleSet: true });
  });

  it('gives every card of a schedule a set title', async () => {
    const card = await ctx.ui.tasks.create({ title: 'Sweep', input: 'x', when: { every: HOUR } });
    expect(card).toMatchObject({ titleSet: true });
  });

  it('marks tasks of before the column as set: the column defaults to true', async () => {
    const { rows } = await admin.execute(
      sql`select column_default from information_schema.columns where table_name = 'task' and column_name = 'title_set'`,
    );
    expect(rows).toEqual([{ column_default: 'true' }]);
  });

  it('forks with an unset title too', async () => {
    const parent = await ctx.ui.tasks.create({
      title: 'p',
      input: 'x',
      place: { machine: 'laptop', workdir: '/home/me/app' },
    });
    await claim(parent.id);
    await ctx.call('update-task', { id: parent.id, body: { sessionId: '591d2ec1-d4ab-4e26-ac04-ed303f8fa44a' } });
    await ctx.call('update-task', { id: parent.id, body: { status: 'needs-me' } });
    const fork = await ctx.ui.tasks.fork({
      parentId: parent.id,
      title: 'side work',
      input: 'side work',
      titleSet: false,
    });
    expect(fork).toMatchObject({ titleSet: false, titleBy: 'default' });
  });
});

describe('rename-task', () => {
  it.each(['now', 'backlog'] as const)(
    'renames a task in %s and keeps the old title in a note of the user’s',
    async (when) => {
      const task = await ctx.ui.tasks.create({ title: 'Old title', input: 'The prompt', when });
      const { status, json } = await rename(task.id, 'New title');
      expect(status).toBe(200);
      expect(json.result).toMatchObject({ title: 'New title', titleSet: true, titleBy: 'user', input: 'The prompt' });
      const { thread } = await ctx.ui.tasks.get({ id: task.id });
      expect(thread.map((note) => note.text)).toEqual(['Title before renaming\n\nOld title']);
      expect(thread[0]).toMatchObject({ author: 'user', kind: 'event' });
    },
  );

  it('renames a running task and a waiting one, without touching the prompt or the run', async () => {
    const task = await ctx.ui.tasks.create({ title: 'Old', input: 'The prompt' });
    const run = await claim(task.id);
    expect((await rename(task.id, 'During the run')).json.result).toMatchObject({
      title: 'During the run',
      status: 'running',
      run,
    });
    await ctx.call('wait', { id: task.id, body: { text: 'CI', wakeAt: new Date(Date.now() + HOUR).toISOString() } });
    expect((await rename(task.id, 'While waiting')).json.result).toMatchObject({
      title: 'While waiting',
      status: 'waiting',
      input: 'The prompt',
    });
    expect(await threadOf(task.id)).toContain('Title before renaming\n\nDuring the run');
  });

  it('renames a task in Needs me, in Done and a closed one', async () => {
    const task = await ctx.ui.tasks.create({ title: 'Old', input: 'The prompt' });
    await claim(task.id);
    await ctx.call('update-task', { id: task.id, body: { status: 'needs-me' } });
    expect((await rename(task.id, 'In needs me')).json.result).toMatchObject({
      title: 'In needs me',
      status: 'needs-me',
    });
    await ctx.ui.tasks.done({ id: task.id });
    expect((await rename(task.id, 'In done')).json.result).toMatchObject({ title: 'In done', status: 'done' });
    await ctx.ui.tasks.setClosed({ id: task.id, closed: true });
    expect((await rename(task.id, 'Closed')).json.result).toMatchObject({ title: 'Closed', closed: true });
    expect((await row(task.id)).input).toBe((await ctx.ui.raw.tasks.get({ id: task.id })).task.input);
  });

  it('renames a task the agent created and a proposal, and the card of a schedule', async () => {
    const proposal = (await ctx.call('add-task', { body: { title: 'idea', input: 'do Y', createdBy: 'agent' } })).json
      .result.task;
    expect((await rename(proposal.id, 'Better idea')).json.result).toMatchObject({
      title: 'Better idea',
      createdBy: 'agent',
    });
    const card = await ctx.ui.tasks.create({ title: 'Sweep', input: 'x', when: { every: HOUR } });
    expect((await rename(card.id, 'Today’s sweep')).json.result).toMatchObject({ title: 'Today’s sweep' });
    expect((await ctx.ui.schedules.list())[0]).toMatchObject({ title: 'Sweep' });
  });

  it('clears the agent’s title and sets the flag as asked: a rename makes the title the user’s', async () => {
    const task = await unset();
    await claim(task.id);
    expect((await setTitle(task.id)).status).toBe(200);
    expect((await ctx.ui.tasks.get({ id: task.id })).task).toMatchObject({
      title: 'Written by the agent',
      titleBy: 'agent',
      agentTitle: 'Written by the agent',
    });
    const renamed = (await rename(task.id, 'Mine')).json.result;
    expect(renamed).toMatchObject({ title: 'Mine', titleSet: true, titleBy: 'user' });
    expect(await row(task.id)).toMatchObject({ titleSet: true, agentTitle: null });
  });

  it('gives the naming back to the agent with titleSet false, and lets it write one again', async () => {
    const task = await ctx.ui.tasks.create({ title: 'Mine', input: 'Find out why X is slow' });
    await claim(task.id);
    const cleared = await rename(task.id, 'Find out why X is slow', { titleSet: false });
    expect(cleared.json.result).toMatchObject({ title: 'Find out why X is slow', titleSet: false, titleBy: 'default' });
    expect((await setTitle(task.id)).status).toBe(200);
    // Handing it back once more drops the title the agent wrote, and the agent may write another.
    await rename(task.id, 'Find out why X is slow', { titleSet: false });
    expect(await row(task.id)).toMatchObject({ titleSet: false, agentTitle: null });
    expect((await setTitle(task.id, 'A second try')).status).toBe(200);
  });

  it('refuses to hand a scheduled card back to the agent, which does not name it', async () => {
    const card = await ctx.ui.tasks.create({ title: 'Sweep', input: 'x', when: { every: HOUR } });
    const answer = await rename(card.id, 'x', { titleSet: false });
    expect(answer.status).toBe(409);
    expect(await threadOf(card.id)).toEqual([]);
  });

  it('refuses a title that is not sealed or a body of the wrong shape, writing nothing', async () => {
    const task = await ctx.ui.tasks.create({ title: 'Old', input: 'x' });
    await rename(task.id, 'New');
    const { thread } = await ctx.ui.raw.tasks.get({ id: task.id });
    const sealed = { title: (await row(task.id)).title, titleSet: true, note: { body: thread[0]!.body } };
    expect((await ctx.raw('rename-task', { id: task.id, body: sealed })).status).toBe(200);
    for (const bad of [{ title: 'plain' }, { note: { body: 'plain' } }, { titleSet: 'yes' }, { extra: 1 }]) {
      expect((await ctx.raw('rename-task', { id: task.id, body: { ...sealed, ...bad } })).status).toBe(400);
    }
    expect((await ctx.raw('rename-task', { id: task.id, body: { ...sealed, note: undefined } })).status).toBe(400);
    expect(await threadOf(task.id)).toHaveLength(2);
  });

  it('says not found for a task that does not exist', async () => {
    const task = await ctx.ui.tasks.create({ title: 't', input: 'x' });
    const stored = await row(task.id);
    const body = { title: stored.title, titleSet: true, note: { body: stored.input } };
    expect((await ctx.raw('rename-task', { id: 'nothere1', body })).status).toBe(404);
  });

  it('renames through the browser’s call too', async () => {
    const task = await unset('backlog');
    const renamed = await ctx.ui.tasks.rename({ id: task.id, title: 'From the browser' });
    expect(renamed).toMatchObject({ title: 'From the browser', titleSet: true });
    expect(await threadOf(task.id)).toEqual(['Title before renaming\n\nFind out why X is slow']);
    expect(await ctx.ui.tasks.rename({ id: task.id, title: task.title, titleSet: false })).toMatchObject({
      titleSet: false,
      titleBy: 'default',
    });
  });
});

describe('set-title', () => {
  it('stores the agent’s title on a task whose user left it unset; the title shown is the agent’s, the stored one is the first line', async () => {
    const task = await unset();
    const run = await claim(task.id);
    const answer = await setTitle(task.id, 'Why X is slow', run);
    expect(answer.status).toBe(200);
    const shown = (await ctx.ui.tasks.get({ id: task.id })).task;
    expect(shown).toMatchObject({
      title: 'Why X is slow',
      titleSet: false,
      titleBy: 'agent',
      agentTitle: 'Why X is slow',
    });
    expect((await ctx.call('get-task', { id: task.id })).json.result).toMatchObject({
      title: 'Why X is slow',
      titleBy: 'agent',
    });
    const stored = await ctx.ui.raw.tasks.get({ id: task.id });
    expect(stored.task.titleSet).toBe(false);
    expect(stored.task.agentTitle).not.toBeNull();
  });

  it('accepts a title only once', async () => {
    const task = await unset();
    const run = await claim(task.id);
    expect((await setTitle(task.id, 'First', run)).status).toBe(200);
    const second = await setTitle(task.id, 'Second', run);
    expect(second.status).toBe(409);
    expect(second.json.error).toContain('already');
    expect((await ctx.ui.tasks.get({ id: task.id })).task.title).toBe('First');
  });

  it('refuses a task whose title the user set', async () => {
    const task = await ctx.ui.tasks.create({ title: 'Mine', input: 'x' });
    const run = await claim(task.id);
    const answer = await setTitle(task.id, 'Theirs', run);
    expect(answer.status).toBe(409);
    expect(answer.json.error).toContain('user’s own');
    expect((await row(task.id)).agentTitle).toBeNull();
  });

  it('refuses another run of the task while it runs, and accepts the right one', async () => {
    const task = await unset();
    const run = await claim(task.id);
    const stale = await setTitle(task.id, 'Old run', 'AAAAAAAAAAAAAAAAAAAAAA');
    expect(stale.status).toBe(409);
    expect(stale.json.error).toContain('later run');
    expect((await row(task.id)).agentTitle).toBeNull();
    expect((await setTitle(task.id, 'Right run', run)).status).toBe(200);
  });

  it('still accepts the title after the run reported its end, since the agent often ends the task before its first turn is over', async () => {
    const task = await unset();
    const run = await claim(task.id);
    await ctx.call('update-task', { id: task.id, body: { status: 'needs-me' }, run });
    expect((await setTitle(task.id, 'After the end', run)).status).toBe(200);
  });

  it('refuses another machine’s call, a task that never ran and a title that is not sealed', async () => {
    const task = await unset();
    expect((await setTitle(task.id)).status).toBe(409);
    await claim(task.id);
    const foreign = await ctx.callAsDesktop('set-title', { id: task.id, body: { title: 'Intruder' } });
    expect(foreign.status).toBe(409);
    expect((await ctx.raw('set-title', { id: task.id, body: { title: 'plain' } })).status).toBe(400);
    expect(
      (await ctx.raw('set-title', { id: task.id, body: { title: (await row(task.id)).title, x: 1 } })).status,
    ).toBe(400);
    expect((await row(task.id)).agentTitle).toBeNull();
  });

  it('seals under the agent’s binding: a title the user sealed does not open as the agent’s and falls back to the stored one', async () => {
    const task = await unset();
    await claim(task.id);
    await admin
      .update(tasks)
      .set({ agentTitle: (await row(task.id)).title })
      .where(eq(tasks.id, task.id));
    expect((await ctx.ui.tasks.get({ id: task.id })).task).toMatchObject({
      title: 'Find out why X is slow',
      titleBy: 'default',
    });
  });
});

describe('editing the prompt and applying a polish', () => {
  it('keeps the flag the client sends on an edit, and counts an edit of an old client as set', async () => {
    const task = await unset('backlog');
    await ctx.ui.tasks.edit({
      id: task.id,
      title: 'Find out why Y is slow',
      titleSet: false,
      input: 'Find out why Y is slow',
      previous: 'p',
    });
    expect(await row(task.id)).toMatchObject({ titleSet: false });
    await ctx.ui.tasks.edit({ id: task.id, title: 'Typed', input: 'Find out why Y is slow', previous: 'p' });
    expect(await row(task.id)).toMatchObject({ titleSet: true });
    const viaMachine = await unset('backlog');
    await ctx.call('edit-prompt', { id: viaMachine.id, body: { title: 'a', input: 'b', previous: 'p' } });
    expect(await row(viaMachine.id)).toMatchObject({ titleSet: true });
  });
});
