import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createIntakeFiles, createIntakeLog, LOCK_STALE_MS, NO_COUNTS, scriptIdentity } from './files.mts';
import type { RunStatus } from './files.mts';

function dirIn(context: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-intake-files-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const STATUS: RunStatus = {
  mode: 'batch',
  startedAt: '2026-12-03T10:00:00.000Z',
  endedAt: '2026-12-03T10:00:09.000Z',
  running: false,
  exitCode: 0,
  timedOut: false,
  counts: { ...NO_COUNTS, created: 2, exists: 1 },
  restarts: 0,
  nextRunAt: '2026-12-03T10:10:00.000Z',
};

test('keys and status are written atomically, owner-only, and read back; a missing or broken file is empty', (context) => {
  const dir = join(dirIn(context), 'intake');
  const files = createIntakeFiles(dir);
  assert.deepEqual(files.readKeys('gr', 'id1'), {});
  assert.equal(files.readStatus('gr'), undefined);
  files.writeKeys('gr', 'id1', { k: { id: 't1', lastSeen: '2026-12-03T10:00:00.000Z' } });
  files.writeStatus('gr', STATUS);
  assert.deepEqual(files.readKeys('gr', 'id1'), { k: { id: 't1', lastSeen: '2026-12-03T10:00:00.000Z' } });
  assert.deepEqual(files.readStatus('gr'), STATUS);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, 'gr.keys.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir).sort(), ['gr.keys.json', 'gr.status.json']);
  writeFileSync(join(dir, 'gr.keys.json'), '{nope');
  writeFileSync(join(dir, 'gr.status.json'), JSON.stringify({ mode: 'batch' }));
  assert.deepEqual(files.readKeys('gr', 'id1'), {});
  assert.equal(files.readStatus('gr'), undefined);
  writeFileSync(
    join(dir, 'gr.keys.json'),
    JSON.stringify({
      identity: 'id1',
      keys: { ok: { id: 'a', lastSeen: '2026-12-03T10:00:00Z' }, bad: { id: 3 }, worse: 'x' },
    }),
  );
  assert.deepEqual(Object.keys(files.readKeys('gr', 'id1')), ['ok']);
});

test('keys made by another command or directory are not read back', (context) => {
  const files = createIntakeFiles(dirIn(context));
  files.writeKeys('gr', scriptIdentity({ command: ['a'], dir: '/d' }), {
    k: { id: 't1', lastSeen: '2026-12-03T10:00:00.000Z' },
  });
  assert.deepEqual(Object.keys(files.readKeys('gr', scriptIdentity({ command: ['a'], dir: '/d' }))), ['k']);
  assert.deepEqual(files.readKeys('gr', scriptIdentity({ command: ['b'], dir: '/d' })), {});
  assert.deepEqual(files.readKeys('gr', scriptIdentity({ command: ['a'], dir: '/e' })), {});
});

test('a lock that was not refreshed for a minute is stale even when its pid answers, and a refresh keeps it', (context) => {
  const dir = dirIn(context);
  const files = createIntakeFiles(dir);
  files.acquireLock('gr', 10, () => true);
  const old = new Date(Date.now() - 2 * LOCK_STALE_MS);
  utimesSync(join(dir, 'gr.lock'), old, old);
  files.refreshLock('gr', 11);
  assert.ok(Date.now() - statSync(join(dir, 'gr.lock')).mtimeMs > LOCK_STALE_MS, 'only the holder refreshes');
  files.refreshLock('gr', 10);
  assert.deepEqual(
    files.acquireLock('gr', 12, () => true),
    { ok: false, pid: 10 },
  );
  utimesSync(join(dir, 'gr.lock'), old, old);
  assert.deepEqual(
    files.acquireLock('gr', 12, () => true),
    { ok: true },
    'a reused pid does not block for ever',
  );
});

test('removing a script deletes its keys and status and nothing else', (context) => {
  const dir = dirIn(context);
  const files = createIntakeFiles(dir);
  files.writeKeys('gr', 'id1', {});
  files.writeStatus('gr', STATUS);
  files.writeKeys('other', 'id1', {});
  files.removeScript('gr');
  assert.deepEqual(readdirSync(dir), ['other.keys.json']);
});

test('the lock is taken once; a live other process holds it, a dead one does not, and the owner can take it again', (context) => {
  const files = createIntakeFiles(dirIn(context));
  assert.deepEqual(
    files.acquireLock('gr', 10, () => true),
    { ok: true },
  );
  assert.deepEqual(
    files.acquireLock('gr', 11, (pid) => pid === 10),
    { ok: false, pid: 10 },
  );
  assert.deepEqual(
    files.acquireLock('gr', 10, () => true),
    { ok: true },
    'the same process',
  );
  assert.deepEqual(
    files.acquireLock('gr', 11, () => false),
    { ok: true },
    'stale: its process is dead',
  );
  files.releaseLock('gr', 10);
  assert.deepEqual(
    files.acquireLock('gr', 12, (pid) => pid === 11),
    { ok: false, pid: 11 },
    'a release by another pid frees nothing',
  );
  files.releaseLock('gr', 11);
  assert.deepEqual(
    files.acquireLock('gr', 12, () => true),
    { ok: true },
  );
});

test('a lock file with rubbish in it is stale', (context) => {
  const dir = dirIn(context);
  const files = createIntakeFiles(dir);
  writeFileSync(join(dir, 'gr.lock'), 'not a pid');
  assert.deepEqual(
    files.acquireLock('gr', 10, () => true),
    { ok: true },
  );
});

test('the heartbeat is the mtime of a file the unit touches', (context) => {
  const files = createIntakeFiles(dirIn(context));
  assert.equal(files.heartbeatAt(), undefined);
  const at = new Date('2026-12-03T10:00:00Z');
  files.touchHeartbeat(at);
  assert.equal(files.heartbeatAt()?.getTime(), at.getTime());
});

test('the log appends lines with the time, owner-only, and rotates once at the cap', (context) => {
  const dir = join(dirIn(context), 'logs', 'intake');
  const log = createIntakeLog(dir, { maxBytes: 400, now: () => new Date('2026-12-03T10:00:00Z') });
  log.write('gr', 'started');
  log.write('gr', 'bad\u001b[31m line');
  const text = readFileSync(join(dir, 'gr.log'), 'utf8');
  assert.equal(text, '2026-12-03T10:00:00.000Z started\n2026-12-03T10:00:00.000Z bad␛[31m line\n');
  assert.equal(statSync(join(dir, 'gr.log')).mode & 0o777, 0o600);
  for (let n = 0; n < 20; n += 1) log.write('gr', `line ${n}`);
  assert.deepEqual(readdirSync(dir).sort(), ['gr.log', 'gr.log.1']);
  assert.ok(statSync(join(dir, 'gr.log')).size <= 400);
  assert.ok(readFileSync(join(dir, 'gr.log'), 'utf8').includes('line 19'));
  for (let n = 0; n < 60; n += 1) log.write('gr', `more ${n}`);
  assert.deepEqual(readdirSync(dir).sort(), ['gr.log', 'gr.log.1'], 'one rotated copy, no more');
});

test('a very long line is cut, and a log directory that cannot be made does not throw', (context) => {
  const dir = dirIn(context);
  const log = createIntakeLog(join(dir, 'l'));
  log.write('gr', 'x'.repeat(10_000));
  assert.ok(statSync(join(dir, 'l', 'gr.log')).size < 2100);
  writeFileSync(join(dir, 'file'), '');
  assert.doesNotThrow(() => createIntakeLog(join(dir, 'file', 'sub')).write('gr', 'x'));
  mkdirSync(join(dir, 'ok'));
});
