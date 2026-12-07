import { desc, eq, inArray, sql } from 'drizzle-orm';
import type { DbOrTx } from '../../db/client';
import { pushSubscriptions } from '../../db/schema';
import { AppError } from '../errors';
import { isAllowedPushEndpoint, isPushAuthSecret, isPushPublicKey } from './endpoint';

export const MAX_PUSH_SUBSCRIPTIONS = 20;

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Stores a browser's subscription, replacing the keys of one with the same endpoint; the 21st subscription drops the one subscribed longest ago. */
export async function subscribePush(db: DbOrTx, { endpoint, keys }: PushSubscriptionInput): Promise<void> {
  if (!isAllowedPushEndpoint(endpoint)) throw new AppError('BAD_REQUEST', 'That is not the address of a push service.');
  if (!isPushPublicKey(keys.p256dh) || !isPushAuthSecret(keys.auth))
    throw new AppError('BAD_REQUEST', 'The subscription keys are malformed.');
  await db
    .insert(pushSubscriptions)
    .values({ endpoint, p256dh: keys.p256dh, auth: keys.auth })
    .onConflictDoUpdate({
      target: [pushSubscriptions.owner, pushSubscriptions.endpoint],
      set: { p256dh: keys.p256dh, auth: keys.auth, createdAt: new Date() },
    });
  const newestFirst = await db
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .orderBy(desc(pushSubscriptions.createdAt), desc(pushSubscriptions.id));
  const surplus = newestFirst.slice(MAX_PUSH_SUBSCRIPTIONS).map(({ id }) => id);
  await deletePushSubscriptions(db, surplus);
}

export async function unsubscribePush(db: DbOrTx, endpoint: string): Promise<void> {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}

export async function deletePushSubscriptions(db: DbOrTx, ids: string[]): Promise<void> {
  if (ids.length > 0) await db.delete(pushSubscriptions).where(inArray(pushSubscriptions.id, ids));
}

export async function markPushSent(db: DbOrTx, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.update(pushSubscriptions).set({ lastSentAt: new Date() }).where(inArray(pushSubscriptions.id, ids));
}

export const STALE_SUBSCRIPTION_DAYS = 60;

/**
 * Deletes subscriptions that neither took a push nor were sent again by their browser (it does so on every app open)
 * for 60 days. Returns how many went.
 */
export async function deleteStalePushSubscriptions(db: DbOrTx, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_SUBSCRIPTION_DAYS * 24 * 3600_000);
  const stale = await db
    .delete(pushSubscriptions)
    .where(
      sql`greatest(${pushSubscriptions.createdAt}, coalesce(${pushSubscriptions.lastSentAt}, ${pushSubscriptions.createdAt})) < ${cutoff.toISOString()}::timestamptz`,
    )
    .returning({ id: pushSubscriptions.id });
  return stale.length;
}
