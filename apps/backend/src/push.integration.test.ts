import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateVAPIDKeys } from 'web-push';
import { cleanupAllBoards } from './cleanup';
import { pushOutbox, pushSubscriptions, tasks } from './db/schema';
import { withOwner } from './db/scope';
import { buildServer } from './server';
import { createPusher, deleteStaleOutbox, type Pusher } from './services/push/pusher';
import { PushRejected, type PushSender, type PushTarget } from './services/push/sender';
import { deleteStalePushSubscriptions, MAX_PUSH_SUBSCRIPTIONS } from './services/push/subscriptions';
import { appRouter } from './trpc/router';
import { plainMachine, plainUi } from './test/client';
import { asOwner, question, SEALED, testConfig, testContext, useTestDb } from './test/helpers';

const { db, admin } = useTestDb();

const PUBLIC_KEY = generateVAPIDKeys().publicKey;
const endpointOf = (n: number) => `https://fcm.googleapis.com/fcm/send/device-${n}`;
const subscription = (n: number, endpoint = endpointOf(n)) => ({
  endpoint,
  keys: { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') },
});

interface Sent {
  endpoint: string;
  payload: string;
  topic: string | undefined;
}

/** A sender that records what it was asked to send; `fail` decides per endpoint how the push service answers. */
function fakeSender(fail: (target: PushTarget) => number | undefined = () => undefined) {
  const sent: Sent[] = [];
  const send: PushSender = async (target, payload, { topic }) => {
    const status = fail(target);
    if (status !== undefined) throw new PushRejected(status);
    sent.push({ endpoint: target.endpoint, payload, topic });
  };
  return { sent, send };
}

const log = { warn: () => undefined, error: () => undefined };
const pusherWith = (send: PushSender): Pusher => createPusher(db, PUBLIC_KEY, send, log);
const as = (pusher: Pusher | null, username = 'jascha') =>
  appRouter.createCaller(testContext(db, username, { push: pusher }));

const subscriptionRow = (n: number) => {
  const { endpoint, keys } = subscription(n);
  return { endpoint, p256dh: keys.p256dh, auth: keys.auth };
};

const outbox = () => admin.select().from(pushOutbox);
const subscriptions = () => admin.select().from(pushSubscriptions);

describe('push.config, subscribe, unsubscribe', () => {
  it('reports the public key, or null without push keys', async () => {
    expect(await as(null).push.config()).toBeNull();
    expect(await as(pusherWith(fakeSender().send)).push.config()).toEqual({ publicKey: PUBLIC_KEY });
  });

  it('stores a subscription, replaces the keys of the same endpoint, and forgets it on unsubscribe', async () => {
    const board = as(pusherWith(fakeSender().send));
    const first = subscription(1);
    expect(await board.push.subscribe(first)).toEqual({ ok: true });
    const again = { endpoint: first.endpoint, keys: subscription(1).keys };
    expect(await board.push.subscribe(again)).toEqual({ ok: true });
    expect(await subscriptions()).toMatchObject([
      { owner: 'jascha', endpoint: first.endpoint, p256dh: again.keys.p256dh },
    ]);
    expect(await board.push.unsubscribe({ endpoint: first.endpoint })).toEqual({ ok: true });
    expect(await subscriptions()).toEqual([]);
    expect(await board.push.unsubscribe({ endpoint: first.endpoint })).toEqual({ ok: true });
  });

  it('refuses an endpoint that is not a push service and keys of the wrong shape', async () => {
    const board = as(pusherWith(fakeSender().send));
    await expect(board.push.subscribe(subscription(1, 'https://example.com/push'))).rejects.toThrow('push service');
    await expect(
      board.push.subscribe({ endpoint: endpointOf(1), keys: { p256dh: 'abc', auth: subscription(1).keys.auth } }),
    ).rejects.toThrow('keys');
    await expect(
      board.push.subscribe({ endpoint: endpointOf(1), keys: { p256dh: subscription(1).keys.p256dh, auth: 'abc' } }),
    ).rejects.toThrow('keys');
    expect(await subscriptions()).toEqual([]);
  });

  it('keeps at most 20 subscriptions per user, dropping the one subscribed longest ago, and leaves others alone', async () => {
    const board = as(pusherWith(fakeSender().send));
    await as(null, 'bob').push.subscribe(subscription(100));
    for (let n = 1; n <= MAX_PUSH_SUBSCRIPTIONS + 1; n += 1) {
      await board.push.subscribe(subscription(n));
    }
    const mine = (await subscriptions()).filter((row) => row.owner === 'jascha').map((row) => row.endpoint);
    expect(mine).toHaveLength(MAX_PUSH_SUBSCRIPTIONS);
    expect(mine).not.toContain(endpointOf(1));
    expect(mine).toContain(endpointOf(MAX_PUSH_SUBSCRIPTIONS + 1));
    expect((await subscriptions()).filter((row) => row.owner === 'bob')).toHaveLength(1);
  });

  it('lets another user keep the same endpoint', async () => {
    const shared = subscription(1);
    await as(null).push.subscribe(shared);
    await as(null, 'bob').push.subscribe(shared);
    expect(await subscriptions()).toHaveLength(2);
  });
});

describe('what puts a task in the outbox', () => {
  let app: Awaited<ReturnType<typeof buildServer>>;
  beforeEach(async () => {
    app = await buildServer(testConfig, db);
  });

  async function setup() {
    const ui = plainUi(db);
    const { token } = await ui.machines.issue({ name: 'laptop' });
    const raw = async (command: string, body: Record<string, unknown> = {}) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/machine/${command}`,
        headers: { authorization: `Bearer ${token}` },
        payload: body,
      });
      return { status: res.statusCode, json: res.json() as { result?: any; error?: string } };
    };
    return { ui, call: plainMachine(raw) };
  }

  it('is a run that ends in Needs me, as a plain move when no question is open', async () => {
    const { ui, call } = await setup();
    const { id } = await ui.tasks.create({ input: 'work' });
    await call('claim-task', { id, machine: 'laptop' });
    expect((await call('update-task', { id, body: { status: 'needs-me' } })).status).toBe(200);
    expect(await outbox()).toMatchObject([{ owner: 'jascha', taskId: id, kind: 'needs-me' }]);
  });

  it('is a failed run', async () => {
    const { ui, call } = await setup();
    const { id } = await ui.tasks.create({ input: 'work' });
    await call('claim-task', { id, machine: 'laptop' });
    expect((await call('fail', { id, body: 'It failed.' })).status).toBe(200);
    expect(await outbox()).toMatchObject([{ taskId: id, kind: 'needs-me' }]);
  });

  it('is not the user’s own move into Needs me', async () => {
    const { ui, call } = await setup();
    const dragged = await ui.tasks.create({ input: 'work' });
    await ui.tasks.move({ id: dragged.id, status: 'needs-me' });
    await ui.tasks.create({ input: 'held', when: 'hold' });

    const quiet = await ui.tasks.create({ input: 'quiet' });
    await call('claim-task', { id: quiet.id, machine: 'laptop' });
    await admin
      .update(tasks)
      .set({ lastActiveAt: new Date(Date.now() - 3_600_000) })
      .where(eq(tasks.id, quiet.id));
    await ui.tasks.takeBack({ id: quiet.id });

    const stopped = await ui.tasks.create({ input: 'stopped' });
    await call('claim-task', { id: stopped.id, machine: 'laptop' });
    await ui.tasks.stop({ id: stopped.id });
    expect((await call('stopped', { id: stopped.id, body: 'Stopped by you.' })).status).toBe(200);

    expect(await outbox()).toEqual([]);
  });

  it('is a question when the move comes with one', async () => {
    const { ui, call } = await setup();
    const { id } = await ui.tasks.create({ input: 'work' });
    await call('claim-task', { id, machine: 'laptop' });
    expect(await outbox()).toEqual([]);
    expect((await call('ask', { id, body: { questions: [question] } })).status).toBe(200);
    expect(await outbox()).toMatchObject([{ taskId: id, kind: 'question' }]);
  });

  it('is not a task that stays in Needs me, however it is touched', async () => {
    const { ui, call } = await setup();
    const { id } = await ui.tasks.create({ input: 'work' });
    await call('claim-task', { id, machine: 'laptop' });
    await call('update-task', { id, body: { status: 'needs-me' } });
    await admin.delete(pushOutbox);
    await ui.tasks.move({ id, status: 'needs-me' });
    await ui.tasks.setClosed({ id, closed: true });
    await ui.tasks.setClosed({ id, closed: false });
    expect(await outbox()).toEqual([]);
  });

  it('is not a move that rolls back', async () => {
    const { ui } = await setup();
    const { id } = await ui.tasks.create({ input: 'work' });
    await ui.tasks.move({ id, status: 'done' });
    await expect(ui.tasks.move({ id, status: 'running' })).rejects.toThrow();
    expect(await outbox()).toEqual([]);
  });

  it('goes with its task', async () => {
    const { ui, call } = await setup();
    const { id } = await ui.tasks.create({ input: 'work' });
    await call('claim-task', { id, machine: 'laptop' });
    await call('update-task', { id, body: { status: 'needs-me' } });
    await admin.execute(sql`delete from task where id = ${id}`);
    expect(await outbox()).toEqual([]);
  });
});

describe('draining the outbox', () => {
  const enqueue = (owner: string, taskId: string, kind: 'question' | 'needs-me', createdAt?: Date) =>
    asOwner(db, owner, async (tx) => {
      await tx.execute(sql`insert into task (id, title, input, position) values (${taskId}, ${SEALED}, ${SEALED}, 1)`);
      await tx.insert(pushOutbox).values({ taskId, kind, ...(createdAt ? { createdAt } : {}) });
    });
  const subscribe = (owner: string, n: number) =>
    asOwner(db, owner, (tx) => tx.insert(pushSubscriptions).values(subscriptionRow(n)));

  it('sends the task id and the kind to every subscription, with the task id as the topic, and empties the outbox', async () => {
    const { sent, send } = fakeSender();
    await enqueue('jascha', 'task0000001', 'question');
    await subscribe('jascha', 1);
    await subscribe('jascha', 2);
    await pusherWith(send).drain('jascha');
    expect(sent.map((s) => s.endpoint).sort()).toEqual([endpointOf(1), endpointOf(2)]);
    for (const s of sent) {
      expect(JSON.parse(s.payload)).toEqual({ v: 1, task: 'task0000001', kind: 'question' });
      expect(s.topic).toBe('task0000001');
    }
    expect(await outbox()).toEqual([]);
    expect((await subscriptions()).every((row) => row.lastSentAt !== null)).toBe(true);
  });

  it('sends no topic for an id that is not 32 characters of the base64url alphabet', async () => {
    const { sent, send } = fakeSender();
    await enqueue('jascha', 'a.b', 'needs-me');
    await enqueue('jascha', 'x'.repeat(33), 'needs-me');
    await subscribe('jascha', 1);
    await pusherWith(send).drain('jascha');
    expect(sent).toHaveLength(2);
    expect(sent.map((s) => s.topic)).toEqual([undefined, undefined]);
  });

  it('deletes a subscription the push service reports gone, and keeps the one that failed otherwise', async () => {
    const { sent, send } = fakeSender((target) =>
      target.endpoint === endpointOf(1)
        ? 410
        : target.endpoint === endpointOf(2)
          ? 404
          : target.endpoint === endpointOf(3)
            ? 500
            : undefined,
    );
    await enqueue('jascha', 'task0000001', 'needs-me');
    for (const n of [1, 2, 3, 4]) await subscribe('jascha', n);
    await pusherWith(send).drain('jascha');
    expect(sent.map((s) => s.endpoint)).toEqual([endpointOf(4)]);
    expect((await subscriptions()).map((row) => row.endpoint).sort()).toEqual([endpointOf(3), endpointOf(4)]);
    expect((await subscriptions()).find((row) => row.endpoint === endpointOf(3))!.lastSentAt).toBeNull();
    expect(await outbox()).toEqual([]);
  });

  it('does not retry a failed push', async () => {
    let attempts = 0;
    const send: PushSender = async () => {
      attempts += 1;
      throw new PushRejected(503);
    };
    await enqueue('jascha', 'task0000001', 'needs-me');
    await subscribe('jascha', 1);
    const pusher = pusherWith(send);
    await pusher.drain('jascha');
    await pusher.drain('jascha');
    expect(attempts).toBe(1);
  });

  it('drops a row older than the 12 hours the push service would keep it', async () => {
    const { sent, send } = fakeSender();
    await enqueue('jascha', 'task0000001', 'needs-me', new Date(Date.now() - 13 * 3600_000));
    await enqueue('jascha', 'task0000002', 'needs-me', new Date(Date.now() - 11 * 3600_000));
    await subscribe('jascha', 1);
    await pusherWith(send).drain('jascha');
    expect(sent.map((s) => JSON.parse(s.payload).task)).toEqual(['task0000002']);
    expect(await outbox()).toEqual([]);
  });

  it('leaves the hourly cleanup only the rows past the TTL, for a server that never drains', async () => {
    await enqueue('jascha', 'task0000001', 'needs-me', new Date(Date.now() - 13 * 3600_000));
    await enqueue('jascha', 'task0000002', 'needs-me', new Date(Date.now() - 11 * 3600_000));
    expect(await asOwner(db, 'jascha', (tx) => deleteStaleOutbox(tx, new Date()))).toBe(1);
    expect((await outbox()).map((row) => row.taskId)).toEqual(['task0000002']);
  });

  it('refuses to send to an endpoint that fails the allowlist, whatever the table holds', async () => {
    const { sent, send } = fakeSender();
    await enqueue('jascha', 'task0000001', 'needs-me');
    await asOwner(db, 'jascha', (tx) =>
      tx.insert(pushSubscriptions).values({ ...subscriptionRow(1), endpoint: 'https://169.254.169.254/latest' }),
    );
    await pusherWith(send).drain('jascha');
    expect(sent).toEqual([]);
    expect(await subscriptions()).toEqual([]);
  });

  it('only touches the owner it was asked to drain', async () => {
    const { sent, send } = fakeSender();
    await enqueue('jascha', 'task0000001', 'needs-me');
    await enqueue('bob', 'task0000002', 'needs-me');
    await subscribe('jascha', 1);
    await subscribe('bob', 2);
    await pusherWith(send).drain('jascha');
    expect(sent.map((s) => s.endpoint)).toEqual([endpointOf(1)]);
    expect(await outbox()).toMatchObject([{ owner: 'bob', taskId: 'task0000002' }]);
    expect(await withOwner(db, 'bob', (tx) => tx.select().from(pushSubscriptions))).toHaveLength(1);
  });

  it('sweeps every owner', async () => {
    const { sent, send } = fakeSender();
    await enqueue('jascha', 'task0000001', 'needs-me');
    await enqueue('bob', 'task0000002', 'question');
    await subscribe('jascha', 1);
    await subscribe('bob', 2);
    await pusherWith(send).sweep();
    expect(sent).toHaveLength(2);
    expect(await outbox()).toEqual([]);
  });

  it('keeps a failing owner from stopping the sweep', async () => {
    const { sent, send } = fakeSender();
    await enqueue('jascha', 'task0000001', 'needs-me');
    await enqueue('bob', 'task0000002', 'needs-me');
    await subscribe('jascha', 1);
    await subscribe('bob', 2);
    const throwing: PushSender = (target, payload, options) =>
      target.endpoint === endpointOf(1) ? Promise.reject(new Error('network down')) : send(target, payload, options);
    await pusherWith(throwing).sweep();
    expect(sent.map((s) => s.endpoint)).toEqual([endpointOf(2)]);
  });
});

describe('deleting idle subscriptions', () => {
  const DAY = 24 * 3600_000;
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  it('deletes the ones neither registered nor sent to for 60 days, in the hourly cleanup', async () => {
    await asOwner(db, 'jascha', (tx) =>
      tx.insert(pushSubscriptions).values([
        { ...subscriptionRow(1), createdAt: ago(61) },
        { ...subscriptionRow(2), createdAt: ago(61), lastSentAt: ago(59) },
        { ...subscriptionRow(3), createdAt: ago(59) },
        { ...subscriptionRow(4), createdAt: ago(61), lastSentAt: ago(61) },
        { ...subscriptionRow(5), createdAt: ago(70), lastSentAt: ago(10) },
      ]),
    );
    expect(await asOwner(db, 'jascha', (tx) => deleteStalePushSubscriptions(tx, new Date()))).toBe(2);
    expect((await subscriptions()).map((row) => row.endpoint).sort()).toEqual([
      endpointOf(2),
      endpointOf(3),
      endpointOf(5),
    ]);
  });

  it('is part of the cleanup of every board', async () => {
    await asOwner(db, 'jascha', (tx) =>
      tx.insert(pushSubscriptions).values({ ...subscriptionRow(1), createdAt: ago(61) }),
    );
    await cleanupAllBoards(db, { info: () => undefined, error: () => undefined });
    expect(await subscriptions()).toEqual([]);
  });

  it('keeps a subscription its browser sends again', async () => {
    const board = as(pusherWith(fakeSender().send));
    const first = subscription(1);
    await board.push.subscribe(first);
    await admin.update(pushSubscriptions).set({ createdAt: ago(61) });
    await board.push.subscribe(first);
    expect(await asOwner(db, 'jascha', (tx) => deleteStalePushSubscriptions(tx, new Date()))).toBe(0);
  });
});

describe('push.test', () => {
  it('refuses when push is not configured', async () => {
    await expect(as(null).push.test()).rejects.toThrow('no push keys');
  });

  it('sends the test payload to the caller’s subscriptions and counts the ones that took it', async () => {
    const { sent, send } = fakeSender((target) => (target.endpoint === endpointOf(2) ? 410 : undefined));
    const board = as(pusherWith(send));
    await board.push.subscribe(subscription(1));
    await board.push.subscribe(subscription(2));
    await as(null, 'bob').push.subscribe(subscription(3));
    expect(await board.push.test()).toEqual({ sent: 1 });
    expect(sent.map((s) => [s.endpoint, JSON.parse(s.payload), s.topic])).toEqual([
      [endpointOf(1), { v: 1, kind: 'test' }, undefined],
    ]);
    expect((await subscriptions()).map((row) => row.endpoint).sort()).toEqual([endpointOf(1), endpointOf(3)]);
  });
});

describe('a mutation sends what it queued', () => {
  it('drains after the commit, through the server', async () => {
    const { sent, send } = fakeSender();
    const app = await buildServer(
      { ...testConfig, push: { publicKey: PUBLIC_KEY, privateKey: 'unused', subject: 'mailto:ops@example.com' } },
      db,
      { pushSender: send },
    );
    const ui = plainUi(db);
    await asOwner(db, 'jascha', (tx) => tx.insert(pushSubscriptions).values(subscriptionRow(1)));
    const { token } = await ui.machines.issue({ name: 'laptop' });
    const { id } = await ui.tasks.create({ input: 'work' });
    const call = plainMachine(async (command, body = {}) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/machine/${command}`,
        headers: { authorization: `Bearer ${token}` },
        payload: body,
      });
      return { status: res.statusCode, json: res.json() };
    });
    await call('claim-task', { id, machine: 'laptop' });
    await call('ask', { id, body: { questions: [question] } });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(JSON.parse(sent[0]!.payload)).toEqual({ v: 1, task: id, kind: 'question' });
    await app.close();
  });
});
