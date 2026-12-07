import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OTHER_SESSION, SESSION } from '../__tests__/helpers/fakes.mts';
import { contextTokensOf, createHandoverStore, handoverFile, resultTextOf } from './handover.mts';
import type { HandoverRecord } from './handover.mts';

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'agent-board-handover-'));
  try {
    run(join(dir, 'handover'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const RECORD: HandoverRecord = {
  sessionId: SESSION,
  lastRequestAt: new Date('2026-01-01T12:00:00Z'),
  contextTokens: 52_000,
};

test('a record is kept per task, private to the user, and read back whole', () => {
  withDir((dir) => {
    const store = createHandoverStore(dir);
    assert.equal(store.read('t1'), undefined);
    store.write('t1', RECORD);
    const full = { ...RECORD, handover: { at: new Date('2026-01-01T12:50:00Z'), summary: '## Goal\nShip it.' } };
    store.write('t2', { ...full, skipped: 'x' });
    assert.deepEqual(store.read('t1'), RECORD);
    assert.deepEqual(store.read('t2'), { ...full, skipped: 'x' });
    assert.equal(statSync(handoverFile(dir, 't1')).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(JSON.parse(readFileSync(handoverFile(dir, 't1'), 'utf8')), {
      sessionId: SESSION,
      lastRequestAt: '2026-01-01T12:00:00.000Z',
      contextTokens: 52_000,
    });
    store.write('t1', { ...RECORD, sessionId: OTHER_SESSION });
    assert.equal(store.read('t1')?.sessionId, OTHER_SESSION, 'a run in another session replaces the record');
    assert.equal(store.read('t1')?.handover, undefined);
  });
});

test('a file that is not a record reads as none', () => {
  withDir((dir) => {
    const store = createHandoverStore(dir);
    store.write('seed', RECORD);
    const bad: unknown[] = [
      'not json',
      '[]',
      {},
      { ...RECORD, sessionId: 'abc', lastRequestAt: RECORD.lastRequestAt.toISOString() },
      { sessionId: SESSION, lastRequestAt: 'yesterday', contextTokens: 1 },
      { sessionId: SESSION, lastRequestAt: RECORD.lastRequestAt.toISOString(), contextTokens: -1 },
      { sessionId: SESSION, lastRequestAt: RECORD.lastRequestAt.toISOString(), contextTokens: 1.5 },
      { sessionId: SESSION, lastRequestAt: RECORD.lastRequestAt.toISOString(), contextTokens: 1, handover: 'x' },
      {
        sessionId: SESSION,
        lastRequestAt: RECORD.lastRequestAt.toISOString(),
        contextTokens: 1,
        handover: { at: RECORD.lastRequestAt.toISOString(), summary: '  ' },
      },
      { sessionId: SESSION, lastRequestAt: RECORD.lastRequestAt.toISOString(), contextTokens: 1, skipped: 3 },
    ];
    for (const text of bad) {
      writeFileSync(handoverFile(dir, 'bad'), typeof text === 'string' ? text : JSON.stringify(text));
      assert.equal(store.read('bad'), undefined, JSON.stringify(text));
    }
    assert.throws(() => store.read('../x'), /not a task id/, 'a task id is checked before it is a path');
  });
});

test('the context of a request is what it sent: new tokens, cached and read from the cache', () => {
  const line = (message: unknown, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ type: 'assistant', message, ...extra });
  assert.equal(
    contextTokensOf(
      line({
        usage: { input_tokens: 2, cache_creation_input_tokens: 300, cache_read_input_tokens: 40_000, output_tokens: 9 },
      }),
    ),
    40_302,
  );
  assert.equal(contextTokensOf(line({ usage: { input_tokens: 7 } })), 7);
  assert.equal(contextTokensOf(line({ usage: { input_tokens: 7 } }, { parent_tool_use_id: null })), 7);
  assert.equal(contextTokensOf(line({ usage: { input_tokens: 7 } }, { parent_tool_use_id: 'toolu_1' })), undefined);
  for (const other of [
    line({}),
    line({ usage: { input_tokens: 'many' } }),
    line({ usage: { input_tokens: -1 } }),
    JSON.stringify({ type: 'user', message: { usage: { input_tokens: 7 } } }),
    JSON.stringify({ type: 'result', note: 'assistant' }),
    'assistant {not json',
    '',
  ])
    assert.equal(contextTokensOf(other), undefined, other);
});

test('the text of a hand-over is the result of a run that ended well', () => {
  assert.equal(resultTextOf(JSON.stringify({ type: 'result', is_error: false, result: '\n## Goal\n' })), '## Goal');
  for (const other of [
    JSON.stringify({ type: 'result', is_error: true, result: 'API error' }),
    JSON.stringify({ type: 'result', result: '  ' }),
    JSON.stringify({ type: 'result' }),
    JSON.stringify({ type: 'assistant', result: 'x' }),
    'result',
  ])
    assert.equal(resultTextOf(other), undefined, other);
});
