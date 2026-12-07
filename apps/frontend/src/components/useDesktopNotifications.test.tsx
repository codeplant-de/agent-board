import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeDesktopNotificationsPreference } from '../lib/desktopNotifications';
import { useDesktopNotifications } from './useDesktopNotifications';

const state = vi.hoisted(() => ({
  tasks: [] as { id: string; title: string; status: string; closed: boolean; openQuestion: boolean }[],
  key: 'key' as string | null,
}));
const showNotification = vi.hoisted(() => vi.fn(async () => undefined));
const pushApi = vi.hoisted(() => ({}));
const syncPushSubscription = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true));

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../lib/trpc', () => ({
  POLL_MS: 5_000,
  useTRPC: () => ({
    tasks: { list: { queryOptions: () => ({ queryKey: ['tasks'], queryFn: async () => state.tasks }) } },
  }),
}));
vi.mock('../crypto/KeyContext', () => ({ useKeys: () => ({ owner: 'jascha' }) }));
vi.mock('./usePushApi', () => ({ usePushApi: () => pushApi, usePushPublicKey: () => state.key }));
vi.mock('../lib/webPush', () => ({
  isPushSupported: () => true,
  syncPushSubscription,
}));
vi.mock('../lib/desktopNotifications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/desktopNotifications')>()),
  notificationWorker: async () => null,
  showNotification,
}));

const task = (status: string) => ({ id: 'a', title: 'Fix it', status, closed: false, openQuestion: false });

function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  renderHook(() => useDesktopNotifications(), { wrapper });
  return queryClient;
}

describe('useDesktopNotifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.stubGlobal('Notification', Object.assign(vi.fn(), { permission: 'granted' }));
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    writeDesktopNotificationsPreference(true);
    state.tasks = [task('todo')];
    state.key = 'key';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function arrive() {
    const queryClient = mount();
    await waitFor(() => expect(syncPushSubscription).toHaveBeenCalled());
    await waitFor(() => expect(queryClient.getQueryData(['tasks'])).toBeDefined());
    state.tasks = [task('needs-me')];
    await queryClient.refetchQueries({ queryKey: ['tasks'] });
  }

  it('syncs the push subscription with the server key while the setting is on', async () => {
    syncPushSubscription.mockResolvedValue(true);
    await arrive();
    expect(syncPushSubscription).toHaveBeenCalledWith('key', {}, 'jascha');
  });

  it('notifies from polling when the sync with the server fails', async () => {
    syncPushSubscription.mockRejectedValue(new Error('refused'));
    await arrive();
    await waitFor(() => expect(showNotification).toHaveBeenCalledOnce());
  });

  it('notifies from polling when the server sends no push key', async () => {
    state.key = null;
    syncPushSubscription.mockResolvedValue(false);
    await arrive();
    await waitFor(() => expect(showNotification).toHaveBeenCalledOnce());
  });

  it('stays quiet once the subscription is synced with the server', async () => {
    syncPushSubscription.mockResolvedValue(true);
    await arrive();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(showNotification).not.toHaveBeenCalled();
  });
});
