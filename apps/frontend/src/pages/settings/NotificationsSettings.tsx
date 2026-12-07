import { Button, Group, Paper, Stack, Switch, Text, Title } from '@mantine/core';
import { useState, useSyncExternalStore } from 'react';
import {
  isNotificationSupported,
  notificationWorker,
  readDesktopNotificationsPreference,
  showNotification,
  subscribeToDesktopNotificationsPreference,
  writeDesktopNotificationsPreference,
} from '../../lib/desktopNotifications';
import { useKeys } from '../../crypto/KeyContext';
import { errorMessage, useRawTRPCClient } from '../../lib/trpc';
import { isPushSupported, subscribePush, unsubscribePush } from '../../lib/webPush';
import { usePushApi, usePushPublicKey } from '../../components/usePushApi';

export function NotificationsSettings() {
  const on = useSyncExternalStore(subscribeToDesktopNotificationsPreference, readDesktopNotificationsPreference);
  const supported = isNotificationSupported();
  const [permission, setPermission] = useState(() => (supported ? Notification.permission : 'denied'));
  const blocked = supported && permission === 'denied';
  const client = useRawTRPCClient();
  const pushApi = usePushApi();
  const publicKey = usePushPublicKey();
  const username = useKeys()?.owner;
  const pushAvailable = publicKey !== null && isPushSupported();
  const [pushResult, setPushResult] = useState<{ text: string; failed: boolean } | null>(null);
  const [testing, setTesting] = useState(false);

  // The permission prompt needs the click that calls this.
  const toggle = async (next: boolean) => {
    setPushResult(null);
    if (!next) {
      writeDesktopNotificationsPreference(false);
      await unsubscribePush(pushApi).catch(() => undefined);
      return;
    }
    const result = await Notification.requestPermission();
    setPermission(result);
    if (result === 'granted') void notificationWorker();
    writeDesktopNotificationsPreference(result === 'granted');
    if (result === 'granted' && publicKey !== null && username !== undefined && pushAvailable) {
      await subscribePush(publicKey, pushApi, username).catch((err: unknown) =>
        setPushResult({
          text: `Push notifications could not be set up, so they arrive only while the board is open: ${errorMessage(err)}`,
          failed: true,
        }),
      );
    }
  };

  const sendPushTest = async () => {
    setTesting(true);
    try {
      const { sent } = await client.push.test.mutate();
      setPushResult({ text: sent === 1 ? 'Sent to 1 device.' : `Sent to ${sent} devices.`, failed: false });
    } catch (err) {
      setPushResult({ text: errorMessage(err), failed: true });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Paper withBorder p="md">
      <Stack>
        <div>
          <Title order={5}>Desktop notifications</Title>
          <Text size="sm" c="dimmed">
            Get a notification when a task needs you. Where the server and the browser support push, it arrives even
            when the board is closed. Otherwise it works while a board tab is open, in the background too, and on a
            phone while the app is open or was left a moment ago.
          </Text>
        </div>
        <Switch
          label="Notify me when a task needs me"
          checked={on && permission === 'granted'}
          disabled={!supported || blocked}
          onChange={(event) => void toggle(event.currentTarget.checked)}
        />
        {!supported && (
          <Text size="sm" c="dimmed">
            This browser does not offer notifications here. They need https or localhost, and on an iPhone or iPad the
            board must be added to the Home Screen first.
          </Text>
        )}
        {blocked && (
          <Text size="sm" c="red">
            The browser blocks notifications for this site. Allow them in the site settings, then reload the page.
          </Text>
        )}
        {supported && publicKey === null && (
          <Text size="sm" c="dimmed">
            This server does not send push notifications, so they arrive only while the board is open.
          </Text>
        )}
        {on && permission === 'granted' && (
          <Group>
            {pushAvailable ? (
              <Button size="xs" variant="default" loading={testing} onClick={() => void sendPushTest()}>
                Send test notification
              </Button>
            ) : (
              <Button
                size="xs"
                variant="default"
                onClick={() => void showNotification('Agent Board', { body: 'Notifications work.' })}
              >
                Send a test
              </Button>
            )}
            {pushResult && (
              <Text size="sm" c={pushResult.failed ? 'red' : 'dimmed'}>
                {pushResult.text}
              </Text>
            )}
          </Group>
        )}
      </Stack>
    </Paper>
  );
}
