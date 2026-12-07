import { lt, sql } from 'drizzle-orm';
import type { Db, DbOrTx } from '../../db/client';
import { pushOutbox, pushSubscriptions } from '../../db/schema';
import { withOwner } from '../../db/scope';
import { isAllowedPushEndpoint } from './endpoint';
import { isSubscriptionGone, PUSH_TTL_SECONDS, type PushSender, type PushTarget } from './sender';
import { deletePushSubscriptions, markPushSent } from './subscriptions';

export interface PushLog {
  warn(context: { err: unknown }, message: string): void;
  error(context: { err: unknown }, message: string): void;
}

export type PushKind = 'question' | 'needs-me';

/** What the service worker gets: ids and kinds only, because the server cannot read a task's title. */
const taskPayload = (taskId: string, kind: PushKind): string => JSON.stringify({ v: 1, task: taskId, kind });
const TEST_PAYLOAD = JSON.stringify({ v: 1, kind: 'test' });

const TOPIC = /^[A-Za-z0-9_-]{1,32}$/;

interface Delivery {
  payload: string;
  topic?: string;
}

interface Subscription extends PushTarget {
  id: string;
}

/** Writes in the transaction of the move that puts a task in Needs me, so the push commits and rolls back with it. */
export async function enqueuePush(tx: DbOrTx, taskId: string, kind: PushKind): Promise<void> {
  await tx.insert(pushOutbox).values({ taskId, kind });
}

/**
 * Drops outbox rows older than the push TTL. Nothing drains the outbox on a server without VAPID keys, and a row that old
 * would not be sent anyway. Returns how many went.
 */
export async function deleteStaleOutbox(tx: DbOrTx, now: Date): Promise<number> {
  const stale = await tx
    .delete(pushOutbox)
    .where(lt(pushOutbox.createdAt, new Date(now.getTime() - PUSH_TTL_SECONDS * 1000)))
    .returning({ id: pushOutbox.id });
  return stale.length;
}

export interface Pusher {
  publicKey: string;
  /** Call after a write has committed: drains the owner's outbox in the background; failures are logged. */
  notify(owner: string): void;
  /** Sends what the owner's outbox holds to every subscription of theirs. */
  drain(owner: string): Promise<void>;
  /** Drains every owner's outbox, for pushes whose own drain never ran. */
  sweep(): Promise<void>;
  /** Sends a test push to the owner's subscriptions; returns how many accepted it. */
  test(owner: string): Promise<number>;
}

type Outcome = 'sent' | 'gone' | 'failed';

export function createPusher(db: Db, publicKey: string, send: PushSender, log: PushLog): Pusher {
  async function deliver(subscription: Subscription, delivery: Delivery): Promise<Outcome> {
    if (!isAllowedPushEndpoint(subscription.endpoint)) return 'gone';
    try {
      await send(subscription, delivery.payload, delivery.topic === undefined ? {} : { topic: delivery.topic });
      return 'sent';
    } catch (err) {
      if (isSubscriptionGone(err)) return 'gone';
      // Not the payload or the endpoint: neither says anything the log needs.
      log.warn({ err }, 'sending a push failed');
      return 'failed';
    }
  }

  /**
   * Every delivery to every subscription, in parallel and outside a transaction; then one short one deletes the
   * subscriptions that are gone and stamps the ones that took a push. A failure is not retried. Returns the successes.
   */
  async function sendAll(owner: string, subscriptions: Subscription[], deliveries: Delivery[]): Promise<number> {
    const results = await Promise.all(
      subscriptions.map(async (subscription) => ({
        subscription,
        outcomes: await Promise.all(deliveries.map((delivery) => deliver(subscription, delivery))),
      })),
    );
    const gone = results.filter(({ outcomes }) => outcomes.includes('gone')).map(({ subscription }) => subscription.id);
    const sent = results.filter(({ outcomes }) => outcomes.includes('sent')).map(({ subscription }) => subscription.id);
    await withOwner(db, owner, async (tx) => {
      await deletePushSubscriptions(tx, gone);
      await markPushSent(tx, sent);
    });
    return results.flatMap(({ outcomes }) => outcomes).filter((outcome) => outcome === 'sent').length;
  }

  const listSubscriptions = (tx: DbOrTx): Promise<Subscription[]> =>
    tx
      .select({
        id: pushSubscriptions.id,
        endpoint: pushSubscriptions.endpoint,
        p256dh: pushSubscriptions.p256dh,
        auth: pushSubscriptions.auth,
      })
      .from(pushSubscriptions);

  async function drain(owner: string): Promise<void> {
    const { rows, subscriptions } = await withOwner(db, owner, async (tx) => {
      const rows = await tx.delete(pushOutbox).returning();
      return { rows, subscriptions: rows.length === 0 ? [] : await listSubscriptions(tx) };
    });
    const oldest = Date.now() - PUSH_TTL_SECONDS * 1000;
    const deliveries = rows
      .filter((row) => row.createdAt.getTime() >= oldest)
      .map((row) => ({
        payload: taskPayload(row.taskId, row.kind as PushKind),
        ...(TOPIC.test(row.taskId) ? { topic: row.taskId } : {}),
      }));
    if (deliveries.length > 0 && subscriptions.length > 0) await sendAll(owner, subscriptions, deliveries);
  }

  return {
    publicKey,
    notify(owner) {
      drain(owner).catch((err: unknown) => log.error({ err }, 'draining the push outbox failed'));
    },
    drain,
    async sweep() {
      const { rows } = await db.execute<{ username: string }>(sql`select username from board_owners()`);
      for (const { username } of rows) {
        await drain(username).catch((err: unknown) => log.error({ err }, 'draining the push outbox failed'));
      }
    },
    async test(owner) {
      const subscriptions = await withOwner(db, owner, listSubscriptions);
      return sendAll(owner, subscriptions, [{ payload: TEST_PAYLOAD }]);
    },
  };
}
