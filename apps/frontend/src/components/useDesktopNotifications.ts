import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  idsNeedingMe,
  isNotificationSupported,
  newlyNeedingMe,
  notificationWorker,
  readDesktopNotificationsPreference,
  showNotification,
  subscribeToDesktopNotificationsPreference,
  subscribeToNotificationClicks,
} from '../lib/desktopNotifications';
import { useKeys } from '../crypto/KeyContext';
import { POLL_MS, useTRPC, type ListedTask } from '../lib/trpc';
import { isPushSupported, syncPushSubscription } from '../lib/webPush';
import { usePushApi, usePushPublicKey } from './usePushApi';

/** The user is looking at the board, which already shows what needs them. */
const isWatchingBoard = (): boolean => document.visibilityState === 'visible' && document.hasFocus();

const canNotify = (): boolean => isNotificationSupported() && Notification.permission === 'granted';

/**
 * Keeps this browser subscribed to the server's pushes while the setting is on. Without a push subscription it shows an
 * OS notification for each task that newly needs the user, while a board tab is open.
 */
export function useDesktopNotifications(): void {
  const trpc = useTRPC();
  const navigate = useNavigate();
  const enabled = useSyncExternalStore(subscribeToDesktopNotificationsPreference, readDesktopNotificationsPreference);
  // React Query pauses interval polling in hidden tabs, which is when the user needs the notification. Only a tab that can
  // show one keeps polling there.
  const tasks = useQuery({
    ...trpc.tasks.list.queryOptions(),
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: enabled && canNotify(),
  });
  const remembered = useRef<Set<string> | null>(null);
  const pushApi = usePushApi();
  const publicKey = usePushPublicKey();
  const username = useKeys()?.owner;
  // The server's push already notifies this browser, so the polling path stays quiet to not show a task twice. It counts only
  // once this session synced the subscription with the server.
  const pushed = useRef(false);

  useEffect(() => subscribeToNotificationClicks((path) => void navigate(path)), [navigate]);

  useEffect(() => {
    if (enabled && canNotify()) void notificationWorker();
  }, [enabled]);

  useEffect(() => {
    let current = true;
    pushed.current = false;
    void (async () => {
      if (!enabled || !canNotify() || !isPushSupported() || username === undefined) return;
      const synced = await syncPushSubscription(publicKey, pushApi, username).catch(() => false);
      if (current) pushed.current = synced;
    })();
    return () => {
      current = false;
    };
  }, [enabled, publicKey, pushApi, username]);

  useEffect(() => {
    if (!tasks.data) return;
    const previous = remembered.current;
    remembered.current = idsNeedingMe(tasks.data);
    if (!enabled || !canNotify() || pushed.current || isWatchingBoard()) return;
    newlyNeedingMe(previous, tasks.data).forEach((task) => notify(task, (path) => void navigate(path)));
  }, [tasks.data, enabled, navigate]);
}

function notify({ id, title, openQuestion }: ListedTask, open: (path: string) => void): void {
  void showNotification(title, {
    body: openQuestion ? 'Asked you a question' : 'Needs you',
    tag: id,
    path: `/t/${id}`,
    open,
  });
}
