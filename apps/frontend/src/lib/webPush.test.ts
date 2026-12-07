import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetNotificationWorkerForTests } from './desktopNotifications';
import { subscribePush, syncPushSubscription, unsubscribePush, type PushApi } from './webPush';

// base64url of the bytes 1, 2, 3, 250, 251: it has no padding and uses the url alphabet.
const KEY = 'AQID-vs';
const KEY_BYTES = [1, 2, 3, 250, 251];
const OTHER_KEY = 'BAUG-vs';

const fakeSubscription = (endpoint: string, applicationServerKey: number[] | null) => ({
  endpoint,
  options: { applicationServerKey: applicationServerKey && new Uint8Array(applicationServerKey).buffer },
  toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
  unsubscribe: vi.fn(async () => true),
});

const USER = 'jascha';
const PUSH_USER_KEY = 'agent-board:push-user';

function setup(existing: ReturnType<typeof fakeSubscription> | null, registered = true) {
  const created = fakeSubscription('https://push.example/new', KEY_BYTES);
  const pushManager = {
    getSubscription: vi.fn(async () => existing),
    subscribe: vi.fn(async () => created),
  };
  vi.stubGlobal('navigator', {
    serviceWorker: {
      register: vi.fn(async () => ({})),
      ready: Promise.resolve({ pushManager }),
      getRegistration: vi.fn(async () => (registered ? { pushManager } : undefined)),
    },
  });
  const api = { subscribe: vi.fn(async () => undefined), unsubscribe: vi.fn(async () => undefined) } satisfies PushApi;
  return { pushManager, api, created };
}

describe('web push', () => {
  beforeEach(() => {
    resetNotificationWorkerForTests();
    localStorage.clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('subscribes with the server key and sends the endpoint and keys', async () => {
    const { pushManager, api } = setup(null);
    await subscribePush(KEY, api, USER);
    const [{ userVisibleOnly, applicationServerKey }] = pushManager.subscribe.mock.calls[0] as unknown as [
      { userVisibleOnly: boolean; applicationServerKey: Uint8Array },
    ];
    expect(userVisibleOnly).toBe(true);
    expect([...applicationServerKey]).toEqual(KEY_BYTES);
    expect(api.subscribe).toHaveBeenCalledWith({
      endpoint: 'https://push.example/new',
      keys: { p256dh: 'p', auth: 'a' },
    });
  });

  it('syncs by subscribing when there is no subscription', async () => {
    const { pushManager, api } = setup(null);
    await syncPushSubscription(KEY, api, USER);
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
    expect(api.subscribe).toHaveBeenCalledOnce();
  });

  it('syncs by starting over when the server key changed', async () => {
    const old = fakeSubscription('https://push.example/old', [9, 9, 9]);
    const { pushManager, api } = setup(old);
    await syncPushSubscription(KEY, api, USER);
    expect(api.unsubscribe).toHaveBeenCalledWith({ endpoint: 'https://push.example/old' });
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
    expect(api.subscribe).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'https://push.example/new' }));
  });

  it('syncs by sending the subscription again when the key matches', async () => {
    const current = fakeSubscription('https://push.example/old', KEY_BYTES);
    const { pushManager, api } = setup(current);
    localStorage.setItem(PUSH_USER_KEY, USER);
    expect(await syncPushSubscription(KEY, api, USER)).toBe(true);
    expect(pushManager.subscribe).not.toHaveBeenCalled();
    expect(current.unsubscribe).not.toHaveBeenCalled();
    expect(api.subscribe).toHaveBeenCalledWith({
      endpoint: 'https://push.example/old',
      keys: { p256dh: 'p', auth: 'a' },
    });
  });

  it('does nothing in sync without a server key', async () => {
    const { pushManager, api } = setup(null);
    await syncPushSubscription(null, api, USER);
    expect(pushManager.getSubscription).not.toHaveBeenCalled();
    expect(api.subscribe).not.toHaveBeenCalled();
  });

  it('treats a different key as a change', async () => {
    const { pushManager, api } = setup(fakeSubscription('https://push.example/old', KEY_BYTES));
    await syncPushSubscription(OTHER_KEY, api, USER);
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
  });

  it('unsubscribes the browser even when the server call fails', async () => {
    const current = fakeSubscription('https://push.example/old', KEY_BYTES);
    const { api } = setup(current);
    api.unsubscribe.mockRejectedValue(new Error('offline'));
    await unsubscribePush(api);
    expect(current.unsubscribe).toHaveBeenCalledOnce();
  });

  it('does nothing to unsubscribe without a subscription', async () => {
    const { api } = setup(null);
    await unsubscribePush(api);
    expect(api.unsubscribe).not.toHaveBeenCalled();
  });

  it('reports no sync without a server key', async () => {
    const { api } = setup(null);
    expect(await syncPushSubscription(null, api, USER)).toBe(false);
  });

  it('drops the browser subscription when the server does not take it', async () => {
    const { api, created } = setup(null);
    api.subscribe.mockRejectedValue(new Error('refused'));
    await expect(subscribePush(KEY, api, USER)).rejects.toThrow('refused');
    expect(created.unsubscribe).toHaveBeenCalledOnce();
    expect(localStorage.getItem(PUSH_USER_KEY)).toBeNull();
  });

  it('remembers the user a subscription was registered for, and forgets it on unsubscribe', async () => {
    const { api } = setup(fakeSubscription('https://push.example/old', KEY_BYTES));
    await subscribePush(KEY, api, USER);
    expect(localStorage.getItem(PUSH_USER_KEY)).toBe(USER);
    await unsubscribePush(api);
    expect(localStorage.getItem(PUSH_USER_KEY)).toBeNull();
  });

  it('starts over with a new endpoint when another user signed in, without deleting the old server row', async () => {
    const old = fakeSubscription('https://push.example/old', KEY_BYTES);
    const { pushManager, api } = setup(old);
    localStorage.setItem(PUSH_USER_KEY, 'bob');
    expect(await syncPushSubscription(KEY, api, USER)).toBe(true);
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(api.unsubscribe).not.toHaveBeenCalled();
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
    expect(api.subscribe).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'https://push.example/new' }));
    expect(localStorage.getItem(PUSH_USER_KEY)).toBe(USER);
  });

  it('starts over for a subscription with no remembered user', async () => {
    const old = fakeSubscription('https://push.example/old', KEY_BYTES);
    const { pushManager, api } = setup(old);
    await syncPushSubscription(KEY, api, USER);
    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
  });

  it('does not register the service worker to unsubscribe', async () => {
    const { api } = setup(null, false);
    await unsubscribePush(api);
    expect(navigator.serviceWorker.register).not.toHaveBeenCalled();
    expect(api.unsubscribe).not.toHaveBeenCalled();
  });
});
