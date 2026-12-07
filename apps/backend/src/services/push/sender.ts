import { Agent } from 'node:https';
import { sendNotification, WebPushError } from 'web-push';
import type { PushConfig } from '../../config';

/** What the push service may hold an undelivered push for: the longest a "needs you" is still news. */
export const PUSH_TTL_SECONDS = 12 * 60 * 60;
const PUSH_TIMEOUT_MS = 10_000;

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** The push service answered with a status other than success. 404 and 410 mean the subscription is gone. */
export class PushRejected extends Error {
  constructor(readonly statusCode: number) {
    super(`the push service answered ${statusCode}`);
  }
}

export const isSubscriptionGone = (error: unknown): boolean =>
  error instanceof PushRejected && (error.statusCode === 404 || error.statusCode === 410);

export type PushSender = (target: PushTarget, payload: string, options: { topic?: string }) => Promise<void>;

/** Its own agent keeps a proxy configured for the process out of the way: the push services are reached directly. */
const agent = new Agent();

/** RFC 8291 encryption and VAPID signing by web-push, over `https.request`, which does not follow redirects. */
export function createWebPushSender({ publicKey, privateKey, subject }: PushConfig): PushSender {
  return async ({ endpoint, p256dh, auth }, payload, { topic }) => {
    try {
      await sendNotification({ endpoint, keys: { p256dh, auth } }, payload, {
        vapidDetails: { subject, publicKey, privateKey },
        TTL: PUSH_TTL_SECONDS,
        urgency: 'high',
        timeout: PUSH_TIMEOUT_MS,
        agent,
        ...(topic === undefined ? {} : { topic }),
      });
    } catch (error) {
      throw error instanceof WebPushError ? new PushRejected(error.statusCode) : error;
    }
  };
}
