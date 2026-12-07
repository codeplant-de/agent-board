// Mobile browsers refuse `new Notification()`, so the board shows its notifications through this worker and opens the task
// when one is clicked. It also shows the notifications the server pushes while no board is open. It must stay without a
// `fetch` handler: it never sees a request, so it cannot serve or alter a page.
const TASK_PATH = /^\/t\/[A-Za-z0-9_-]+$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

const FALLBACK = { title: 'A task needs you', body: 'Open the board to see it.' };
const TEXTS = {
  question: { title: 'An agent asked you a question', body: 'Open the task to read it.' },
  'needs-me': FALLBACK,
  test: { title: 'Test notification', body: 'Push notifications work on this device.' },
};

// The server cannot read titles, so a push carries only a task id and a kind. Nothing in it is trusted: anything off
// the expected shape shows the fallback text and opens the board.
function pushed(event) {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    return { ...FALLBACK, path: '/' };
  }
  if (typeof payload !== 'object' || payload === null || payload.v !== 1) return { ...FALLBACK, path: '/' };
  const { kind, task } = payload;
  if (kind === 'test') return { ...TEXTS.test, path: '/' };
  if (kind !== 'question' && kind !== 'needs-me') return { ...FALLBACK, path: '/' };
  if (typeof task !== 'string' || !TASK_ID.test(task)) return { ...FALLBACK, path: '/' };
  return { ...TEXTS[kind], tag: task, path: `/t/${task}` };
}

// Every push shows a notification, also with a board window focused: iOS revokes a subscription after a silent push.
// There is no `pushsubscriptionchange` handler: resubscribing needs the server's key, so the app does it when it opens.
self.addEventListener('push', (event) => {
  const { title, body, tag, path } = pushed(event);
  event.waitUntil(self.registration.showNotification(title, { body, tag, icon: '/favicon.svg', data: { path } }));
});

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = event.notification.data?.path;
  const target = typeof path === 'string' && TASK_PATH.test(path) ? path : '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (!open) return self.clients.openWindow(target);
      await open.focus();
      open.postMessage({ type: 'agent-board:open', path: target });
    })(),
  );
});
