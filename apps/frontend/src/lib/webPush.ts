import { notificationWorker } from './desktopNotifications';
import type { RawClient } from './plainTrpc';

/** The two server calls the subscription needs, so the helpers run without tRPC. */
export interface PushApi {
  subscribe: (input: { endpoint: string; keys: { p256dh: string; auth: string } }) => Promise<unknown>;
  unsubscribe: (input: { endpoint: string }) => Promise<unknown>;
}

export const createPushApi = (client: RawClient): PushApi => ({
  subscribe: (input) => client.push.subscribe.mutate(input),
  unsubscribe: (input) => client.push.unsubscribe.mutate(input),
});

export const isPushSupported = (): boolean =>
  typeof navigator !== 'undefined' &&
  'serviceWorker' in navigator &&
  typeof PushManager !== 'undefined' &&
  typeof Notification !== 'undefined';

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** The user the subscription was registered for: it belongs to the browser, which another user may sign in to. */
const PUSH_USER_KEY = 'agent-board:push-user';

const readPushUser = (): string | null => {
  try {
    return localStorage.getItem(PUSH_USER_KEY);
  } catch {
    return null;
  }
};

function writePushUser(username: string | null): void {
  try {
    if (username === null) localStorage.removeItem(PUSH_USER_KEY);
    else localStorage.setItem(PUSH_USER_KEY, username);
  } catch {
    // Storage is blocked: the next sync starts over with a new subscription.
  }
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await notificationWorker();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

async function sendSubscription(subscription: PushSubscription, api: PushApi): Promise<void> {
  const { endpoint, keys } = subscription.toJSON();
  if (endpoint === undefined || keys?.p256dh === undefined || keys.auth === undefined) {
    throw new Error('The browser returned an incomplete push subscription.');
  }
  await api.subscribe({ endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } });
}

/** Subscribes this browser to the server's pushes. Throws when the browser refuses or the server does not take it. */
export async function subscribePush(publicKey: string, api: PushApi, username: string): Promise<void> {
  const registration = await notificationWorker();
  if (!registration) throw new Error('The service worker is not available.');
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: decodeBase64Url(publicKey),
  });
  try {
    await sendSubscription(subscription, api);
  } catch (err) {
    await subscription.unsubscribe().catch(() => undefined);
    throw err;
  }
  writePushUser(username);
}

/** Stops the pushes to this browser. A server that cannot be reached is ignored: it drops the subscription at its next failed push. */
export async function unsubscribePush(api: PushApi): Promise<void> {
  writePushUser(null);
  const subscription = await registeredSubscription();
  if (!subscription) return;
  await api.unsubscribe({ endpoint: subscription.endpoint }).catch(() => undefined);
  await subscription.unsubscribe();
}

/** The subscription of a worker that is already registered; unlike `currentSubscription` it never registers one. */
async function registeredSubscription(): Promise<PushSubscription | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/**
 * Brings this browser's subscription in line with the server and the signed-in user: subscribes when there is none, starts
 * over when the server's key changed or another user registered it, and otherwise sends the subscription again, which the
 * server takes as an upsert. The other user's server row stays: the session cannot delete it, and it dies with the endpoint.
 * Returns whether the server has the subscription now.
 */
export async function syncPushSubscription(publicKey: string | null, api: PushApi, username: string): Promise<boolean> {
  if (publicKey === null) return false;
  const subscription = await currentSubscription();
  if (!subscription) {
    await subscribePush(publicKey, api, username);
    return true;
  }
  const { applicationServerKey } = subscription.options;
  if (applicationServerKey === null || !sameBytes(new Uint8Array(applicationServerKey), decodeBase64Url(publicKey))) {
    await unsubscribePush(api);
    await subscribePush(publicKey, api, username);
    return true;
  }
  if (readPushUser() !== username) {
    await subscription.unsubscribe();
    await subscribePush(publicKey, api, username);
    return true;
  }
  await sendSubscription(subscription, api);
  return true;
}
