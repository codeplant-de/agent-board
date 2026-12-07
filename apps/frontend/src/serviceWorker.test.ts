// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

type Listener = (event: unknown) => void;

function loadWorker() {
  const listeners = new Map<string, Listener>();
  const showNotification = vi.fn(async (_title: string, _options: object) => undefined);
  const self = {
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    registration: { showNotification },
  };
  new Function('self', source)(self);
  const push = (data: { json: () => unknown } | null) => {
    const waitUntil = vi.fn();
    listeners.get('push')?.({ data, waitUntil });
    return waitUntil;
  };
  return { showNotification, push, listeners };
}

const json = (value: unknown) => ({ json: () => value });

describe('the service worker push handler', () => {
  it.each([
    [{ v: 1, task: 'abc_1-Z', kind: 'question' }, 'An agent asked you a question', 'abc_1-Z', '/t/abc_1-Z'],
    [{ v: 1, task: 'abc', kind: 'needs-me' }, 'A task needs you', 'abc', '/t/abc'],
  ])('shows fixed text for %j and opens the task', (payload, title, tag, path) => {
    const { push, showNotification } = loadWorker();
    const waitUntil = push(json(payload));
    expect(showNotification).toHaveBeenCalledWith(
      title,
      expect.objectContaining({ tag, icon: '/favicon.svg', data: { path } }),
    );
    expect(waitUntil).toHaveBeenCalledOnce();
  });

  it('shows the test notification and opens the board', () => {
    const { push, showNotification } = loadWorker();
    push(json({ v: 1, kind: 'test' }));
    expect(showNotification).toHaveBeenCalledWith(
      'Test notification',
      expect.objectContaining({ body: 'Push notifications work on this device.', data: { path: '/' } }),
    );
  });

  it.each([
    [
      'malformed JSON',
      {
        json: () => {
          throw new SyntaxError('bad');
        },
      },
    ],
    ['no data', null],
    ['not an object', json('text')],
    ['another version', json({ v: 2, task: 'abc', kind: 'question' })],
    ['an unknown kind', json({ v: 1, task: 'abc', kind: 'deploy' })],
    ['a task id with a slash', json({ v: 1, task: '../settings', kind: 'question' })],
    ['a task id that is too long', json({ v: 1, task: 'a'.repeat(65), kind: 'question' })],
    ['a task id that is not a string', json({ v: 1, task: 7, kind: 'needs-me' })],
  ])('falls back to the generic text and the board for %s', (_name, data) => {
    const { push, showNotification } = loadWorker();
    push(data);
    expect(showNotification).toHaveBeenCalledWith('A task needs you', expect.objectContaining({ data: { path: '/' } }));
    expect(showNotification.mock.calls[0]?.[1]).toMatchObject({ tag: undefined });
  });

  it('still has no fetch handler', () => {
    expect(loadWorker().listeners.has('fetch')).toBe(false);
  });
});
