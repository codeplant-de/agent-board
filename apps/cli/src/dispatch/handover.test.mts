import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SESSION } from '../__tests__/helpers/fakes.mts';
import type { HandoverRecord } from '../worker/handover.mts';
import { decideHandover, isLingering } from './handover.mts';

const NOW = new Date('2026-01-01T12:00:00Z');
const MIN = 60_000;
const record = (minutesAgo: number, overrides: Partial<HandoverRecord> = {}): HandoverRecord => ({
  sessionId: SESSION,
  lastRequestAt: new Date(NOW.getTime() - minutesAgo * MIN),
  contextTokens: 50_000,
  ...overrides,
});
const input = (
  overrides: Partial<Parameters<typeof decideHandover>[0]> = {},
): Parameters<typeof decideHandover>[0] => ({
  task: { status: 'needs-me', closed: false, machine: 'here', sessionId: SESSION },
  machine: 'here',
  record: record(50),
  ownSession: true,
  settings: { afterMinutes: 50, minContextTokens: 40_000 },
  now: NOW,
  ...overrides,
});

test('the window is open from afterMinutes after the last request up to minute 55', () => {
  assert.deepEqual(decideHandover(input({ record: record(50) })), { kind: 'due' });
  assert.deepEqual(decideHandover(input({ record: record(54.9) })), { kind: 'due' });
  assert.deepEqual(decideHandover(input({ record: record(49) })), {
    kind: 'later',
    at: new Date(NOW.getTime() + MIN),
  });
  const missed = decideHandover(input({ record: record(55) }));
  assert.ok(missed.kind === 'missed');
  assert.match(missed.why, /window missed/);
  assert.deepEqual(decideHandover(input({ settings: { afterMinutes: 20, minContextTokens: 0 }, record: record(30) })), {
    kind: 'due',
  });
});

test('nothing is due for a task that is not parked on this machine in the recorded session', () => {
  const none = { kind: 'none' };
  const task = input().task;
  assert.deepEqual(decideHandover(input({ task: { ...task, status: 'todo' } })), none);
  assert.deepEqual(decideHandover(input({ task: { ...task, status: 'running' } })), none);
  assert.deepEqual(decideHandover(input({ task: { ...task, status: 'done' } })), none);
  assert.deepEqual(decideHandover(input({ task: { ...task, status: 'backlog' } })), none);
  assert.deepEqual(decideHandover(input({ task: { ...task, closed: true } })), none);
  assert.deepEqual(decideHandover(input({ task: { ...task, machine: 'there' } })), none);
  assert.deepEqual(decideHandover(input({ task: { ...task, machine: null } })), none);
  assert.deepEqual(decideHandover(input({ task: { ...task, sessionId: null } })), none);
  assert.deepEqual(decideHandover(input({ record: undefined })), none);
  assert.deepEqual(decideHandover(input({ ownSession: false })), none);
  assert.deepEqual(
    decideHandover(input({ record: record(50, { sessionId: '22222222-2222-4222-8222-222222222222' }) })),
    none,
  );
  assert.deepEqual(decideHandover(input({ task: { ...task, status: 'waiting' } })), { kind: 'due' });
});

test('a session with a hand-over or a given-up one, or a small context, gets none, and neither does a missed window show up twice', () => {
  const none = { kind: 'none' };
  assert.deepEqual(decideHandover(input({ record: record(50, { handover: { at: NOW, summary: 's' } }) })), none);
  assert.deepEqual(decideHandover(input({ record: record(50, { skipped: 'window missed' }) })), none);
  assert.deepEqual(decideHandover(input({ record: record(56, { skipped: 'window missed' }) })), none);
  assert.deepEqual(decideHandover(input({ record: record(50, { contextTokens: 39_999 }) })), none);
  assert.deepEqual(
    decideHandover(input({ record: record(56, { contextTokens: 100 }) })),
    none,
    'no skip for what would not qualify',
  );
});

test('a hand-over worker makes the dispatcher look again soon only when its task waits in Todo', () => {
  assert.equal(isLingering({ handover: true, status: 'needs-me' }), false);
  assert.equal(isLingering({ handover: true, status: 'waiting' }), false);
  assert.equal(isLingering({ handover: true, status: 'todo' }), true);
  assert.equal(isLingering({ handover: false, status: 'needs-me' }), true);
  assert.equal(isLingering({ handover: false, status: 'running' }), false);
});
