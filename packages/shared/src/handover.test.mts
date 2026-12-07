import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cacheExpiresAt,
  CACHE_TTL_MINUTES,
  HANDOVER_MARKER,
  handoverNoteText,
  handoverSummary,
  isHandoverNote,
  latestHandover,
  nextContinuation,
  RUN_START_MARKER,
} from './handover.mts';

const at = (minute: number): Date => new Date(Date.UTC(2026, 10, 13, 10, minute));
const note = (text: string, minute: number, overrides: Record<string, unknown> = {}) => ({
  author: 'agent',
  kind: 'comment',
  text,
  createdAt: at(minute),
  ...overrides,
});
const handover = (minute: number, summary = 'the summary') => note(handoverNoteText(summary), minute);
const start = (minute: number) =>
  note(`${RUN_START_MARKER} 2026-11-13 (x)`, minute, { author: 'system', kind: 'event' });

test('a hand-over note is an agent comment that starts with the marker, and its summary is the rest', () => {
  assert.equal(handoverNoteText('  ## Goal\nShip it.  '), `${HANDOVER_MARKER}\n\n## Goal\nShip it.`);
  assert.equal(handoverSummary({ text: handoverNoteText('## Goal\nShip it.') }), '## Goal\nShip it.');
  assert.equal(isHandoverNote(handover(1)), true);
  assert.equal(isHandoverNote(note(handoverNoteText('x'), 1, { author: 'user' })), false);
  assert.equal(isHandoverNote(note(handoverNoteText('x'), 1, { kind: 'question' })), false);
  assert.equal(isHandoverNote(note(handoverNoteText('x'), 1, { unreadable: true })), false);
  assert.equal(isHandoverNote(note(handoverNoteText('x'), 1, { suggestion: 'go' })), false);
  assert.equal(isHandoverNote(note(`Summary: ${HANDOVER_MARKER}`, 1)), false);
});

test('the latest hand-over is the newest one after the last run started, whatever the order of the list', () => {
  assert.equal(latestHandover([]), undefined);
  assert.equal(latestHandover([start(0), note('done', 1)]), undefined);
  assert.equal(latestHandover([handover(5, 'new'), handover(2, 'old'), start(0)])?.text, handoverNoteText('new'));
  assert.equal(latestHandover([handover(2), start(3)]), undefined, 'the next run started over');
});

test('the cache expires an hour after the last request', () => {
  assert.equal(CACHE_TTL_MINUTES, 60);
  assert.deepEqual(cacheExpiresAt(at(0)), at(60));
});

test('the next run resumes while the cache is warm and starts fresh once it has expired, unless the user chose', () => {
  const notes = [start(0), handover(50)];
  const task = { sessionId: 's' };
  const warm = nextContinuation({ task, notes, now: at(100) });
  assert.deepEqual([warm?.way, warm?.chosen, warm?.expiresAt], ['session', false, at(110)]);
  assert.equal(nextContinuation({ task, notes, now: at(110) })?.way, 'handover');
  const chosen = nextContinuation({ task: { ...task, continueFrom: 'handover' }, notes, now: at(100) });
  assert.deepEqual([chosen?.way, chosen?.chosen], ['handover', true]);
  assert.equal(nextContinuation({ task: { sessionId: null }, notes, now: at(100) }), undefined);
  assert.equal(nextContinuation({ task, notes: [start(0)], now: at(100) }), undefined);
});
