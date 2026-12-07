import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandDef, PR, streamDef, tempDir, timerDef, watchDef, mergedDef } from '../__tests__/helpers/watch.mts';
import { createWatchStore, isWatchName, parseWatchDef, parseWatchEvent, undeliveredEvents } from './store.mts';
import type { WatchEvent } from './store.mts';

const TASK = 'Ab3dEf9x';
const event = (overrides: Partial<WatchEvent> = {}): WatchEvent => ({
  id: 'e1e2e3e4e5e6e7e8',
  task: TASK,
  name: 'ci',
  at: '2026-01-01T12:00:00.000Z',
  kind: 'event',
  text: 'CI passed.',
  ...overrides,
});
const newStore = () => createWatchStore(join(tempDir(), 'watches'));

test('a watch name is lower case letters, digits and dashes, 32 at the most, and starts with a letter or digit', () => {
  for (const name of ['ci', 'health-2', '1st', 'a'.repeat(32)]) assert.equal(isWatchName(name), true, name);
  for (const name of ['', '-a', 'A', 'a b', 'a_b', 'a'.repeat(33), '../x', 'a.json'])
    assert.equal(isWatchName(name), false, name);
});

test('watches are written atomically, private to the user, and read back whole', () => {
  const dir = join(tempDir(), 'watches');
  const own = createWatchStore(dir);
  const def = commandDef('curl -f localhost/health', {
    last: { at: '2026-01-01T12:00:30.000Z', summary: 'exit 7: refused' },
  });
  own.write(def);
  assert.deepEqual(own.read(TASK, 'health'), def);
  assert.equal(statSync(join(dir, TASK, 'watch-health.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, TASK)).mode & 0o777, 0o700);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  // No temporary file is left behind.
  assert.deepEqual(readdirSync(join(dir, TASK)), ['watch-health.json']);
  own.write(watchDef());
  own.write(timerDef());
  assert.deepEqual(
    own
      .list(TASK)
      .defs.map((found) => found.name)
      .sort(),
    ['ci', 'health', 'timer'],
  );
  assert.deepEqual(own.tasks(), [TASK]);
});

test('parsing is tolerant: what is not the shape this CLI writes is skipped and named, never a crash', () => {
  const dir = join(tempDir(), 'watches');
  const store = createWatchStore(dir);
  store.write(watchDef());
  const folder = join(dir, TASK);
  writeFileSync(join(folder, 'watch-broken.json'), '{"not": ');
  writeFileSync(join(folder, 'watch-odd.json'), JSON.stringify({ ...watchDef({ name: 'odd' }), everyMs: 'fast' }));
  writeFileSync(join(folder, 'watch-other.json'), JSON.stringify(watchDef({ name: 'misnamed' })));
  writeFileSync(
    join(folder, 'watch-relative.json'),
    JSON.stringify(commandDef('true', { name: 'relative', source: { kind: 'command', command: 'true', cwd: 'rel' } })),
  );
  const { defs, unreadable } = store.list(TASK);
  assert.deepEqual(
    defs.map((def) => def.name),
    ['ci'],
  );
  assert.deepEqual(unreadable.sort(), [
    'watch-broken.json',
    'watch-odd.json',
    'watch-other.json',
    'watch-relative.json',
  ]);
  mkdirSync(join(dir, '..bad'), { recursive: true });
  assert.deepEqual(store.tasks(), [TASK]);
  assert.deepEqual(store.list('../etc'), { defs: [], unreadable: [] });
});

test('a watch definition is shape-checked: the PR, the directories, the commit, the settled digest and the times', () => {
  const good = watchDef();
  assert.deepEqual(parseWatchDef(good), good);
  const bad = (change: object) => parseWatchDef({ ...good, ...change });
  assert.equal(bad({ source: { ...good.source, pr: 'https://evil.test/acme/app/pull/7' } }), undefined);
  assert.equal(bad({ source: { ...good.source, pr: `${'https://github.com/a/b/pull/1'}; rm -rf /` } }), undefined);
  assert.equal(bad({ source: { ...good.source, cwd: 'relative' } }), undefined);
  assert.equal(bad({ source: { kind: 'shell' } }), undefined);
  assert.equal(bad({ name: 'Ci' }), undefined);
  assert.equal(bad({ task: '../x' }), undefined);
  assert.equal(bad({ deadline: 'soon' }), undefined);
  assert.equal(bad({ everyMs: 0 }), undefined);
  assert.equal(parseWatchDef(timerDef())?.everyMs, 0);
  const stream = streamDef('tail -f log');
  assert.deepEqual(parseWatchDef(stream), stream);
  assert.equal(parseWatchDef({ ...stream, source: { ...stream.source, starts: -1 } }), undefined);
  assert.equal(parseWatchDef({ ...stream, source: { ...stream.source, events: '3' } }), undefined);
  assert.equal(parseWatchDef({ ...stream, source: { ...stream.source, command: ' ' } }), undefined);
  assert.equal(parseWatchDef({ ...stream, source: { ...stream.source, cwd: 'relative' } }), undefined);
  const noisy = parseWatchDef({
    ...good,
    source: { ...good.source, head: 'not-a-commit', settled: 'build passed', settingsDir: 'rel' },
    last: { at: 'x' },
  });
  assert.equal(noisy?.source.kind === 'ci' && noisy.source.head, undefined);
  assert.equal(noisy?.source.kind === 'ci' && noisy.source.settled, undefined);
  const settled = { ...good, source: { ...good.source, settled: '0123456789abcdef' } };
  assert.deepEqual(parseWatchDef(settled), settled);
  assert.equal(noisy?.last, undefined);
});

test('a ci watch keeps valid ignore patterns, reads without them, and is unreadable with bad ones', () => {
  const plain = watchDef({ source: { kind: 'ci', pr: PR, required: false, cwd: '/work' } });
  assert.equal(parseWatchDef(plain)?.source.kind === 'ci' && 'ignore' in parseWatchDef(plain)!.source, false);
  const ignoring = { ...plain, source: { ...plain.source, ignore: ['policy-bot*', 'hold'] } };
  assert.deepEqual(parseWatchDef(ignoring), ignoring);
  assert.deepEqual(parseWatchDef({ ...plain, source: { ...plain.source, ignore: [] } }), plain);
  for (const ignore of ['x', [1], [''], ['a\nb'], ['a'.repeat(101)], Array.from({ length: 21 }, (_, i) => `c${i}`)])
    assert.equal(parseWatchDef({ ...plain, source: { ...plain.source, ignore } }), undefined);
});

test('a pr-merged watch is shape-checked: it keeps its PR, its directories and nothing else', () => {
  const merged = mergedDef({ source: { kind: 'pr-merged', pr: PR, cwd: '/work', settingsDir: '/start' } });
  assert.deepEqual(parseWatchDef(merged), merged);
  assert.deepEqual(
    parseWatchDef({ ...merged, source: { ...merged.source, settingsDir: 'rel', required: true } })?.source,
    { kind: 'pr-merged', pr: PR, cwd: '/work' },
  );
  assert.equal(
    parseWatchDef({ ...merged, source: { ...merged.source, pr: 'https://evil.test/a/b/pull/7' } }),
    undefined,
  );
  assert.equal(parseWatchDef({ ...merged, source: { ...merged.source, pr: 7 } }), undefined);
  assert.equal(parseWatchDef({ ...merged, source: { kind: 'pr-merged', pr: PR } }), undefined);
  assert.equal(parseWatchDef({ ...merged, everyMs: 0 }), undefined);
});

test('a pr-review watch is shape-checked: the PR, the ids it has seen and the gh user', () => {
  const source = { kind: 'pr-review', pr: PR, self: 'board-machine', seen: ['PRR_kwDO1', 'IC_kwDO2'], cwd: '/work' };
  const good = { ...watchDef(), name: 'review', source, everyMs: 60_000 };
  assert.deepEqual(parseWatchDef(good)?.source, source);
  const withSource = (change: object) => parseWatchDef({ ...good, source: { ...source, ...change } })?.source;
  assert.equal(withSource({ pr: 'https://evil.test/acme/app/pull/7' }), undefined);
  assert.equal(withSource({ seen: ['ok', 'not an id\n'] }), undefined);
  assert.equal(withSource({ seen: 'IC_1' }), undefined);
  assert.equal(withSource({ seen: Array.from({ length: 201 }, (_, n) => `IC_${n}`) }), undefined);
  // A login that is not one is dropped: then only the PR's author is left out.
  assert.deepEqual(withSource({ self: 'eve; rm -rf /' }), {
    kind: 'pr-review',
    pr: PR,
    seen: source.seen,
    cwd: '/work',
  });
  const { seen: _seen, ...unseen } = source;
  assert.deepEqual(
    parseWatchDef({ ...good, source: { ...unseen, seenBefore: '2026-01-01T00:00:00Z' } })?.source,
    unseen,
  );
});

test('an update only rewrites a watch that is still there under the same id', () => {
  const store = newStore();
  const def = watchDef();
  store.write(def);
  const last = { at: '2026-01-01T12:00:30.000Z', summary: '1 of 3 passed, 2 running' };
  assert.equal(store.update({ ...def, last }), true);
  assert.deepEqual(store.read(TASK, 'ci')?.last, last);
  // Replaced by a new watch of the same name: the old one's late write does not bring itself back.
  store.write({ ...def, id: 'ffffffffffffffff' });
  assert.equal(store.update({ ...def, last: { at: last.at, summary: 'old' } }), false);
  assert.equal(store.read(TASK, 'ci')?.id, 'ffffffffffffffff');
  assert.equal(store.read(TASK, 'ci')?.last, undefined);
  // Removed: not resurrected.
  store.claim(TASK, 'ci')?.done();
  assert.equal(store.update({ ...def, id: 'ffffffffffffffff', last }), false);
  assert.equal(store.read(TASK, 'ci'), undefined);
});

test('finishing is a claim by rename: of two claimers only one gets the watch', () => {
  const dir = join(tempDir(), 'watches');
  const store = createWatchStore(dir);
  store.write(watchDef());
  const first = store.claim(TASK, 'ci', 'a1b2c3d4e5f60718');
  const second = store.claim(TASK, 'ci', 'a1b2c3d4e5f60718');
  assert.equal(first?.def.name, 'ci');
  assert.equal(second, undefined);
  assert.deepEqual(store.list(TASK).defs, []);
  // The claimed file is not a watch while it is held, and goes when its claimer is done.
  assert.equal(
    readdirSync(join(dir, TASK)).some((file) => file.includes('.done-')),
    true,
  );
  first?.done();
  assert.deepEqual(readdirSync(join(dir, TASK)), []);
});

test('a claim for an id that is not the watch gives the watch back', () => {
  const store = newStore();
  store.write(watchDef());
  assert.equal(store.claim(TASK, 'ci', 'ffffffffffffffff'), undefined);
  assert.equal(store.read(TASK, 'ci')?.id, 'a1b2c3d4e5f60718');
  assert.equal(store.claim(TASK, 'nothing'), undefined);
});

test('events are spooled oldest first, rewritten in place, and deleted by file name so a newer one stays', () => {
  const store = newStore();
  const late = store.writeEvent(event({ name: 'health', at: '2026-01-01T12:05:00.000Z', id: 'f1f2f3f4f5f6f7f8' }));
  const early = store.writeEvent(event());
  assert.equal(early, `event-${Date.parse('2026-01-01T12:00:00.000Z')}-ci.json`);
  assert.deepEqual(
    store.events(TASK).map(({ event: found }) => found.name),
    ['ci', 'health'],
  );
  const [first] = store.events(TASK);
  assert.ok(first);
  store.updateEvent(TASK, { ...first, event: { ...first.event, wakeTriedAt: '2026-01-01T12:00:05.000Z' } });
  assert.equal(store.events(TASK)[0]?.event.wakeTriedAt, '2026-01-01T12:00:05.000Z');
  store.deleteEvents(TASK, [early]);
  assert.deepEqual(
    store.events(TASK).map(({ file }) => file),
    [late],
  );
  // An event that is gone does not come back through an update.
  store.updateEvent(TASK, first);
  assert.equal(store.events(TASK).length, 1);
  store.deleteEvents(TASK, ['../watch-ci.json', 'live']);
});

test('events of one watch in the same millisecond each keep their own file, in order', () => {
  const store = newStore();
  const files = ['one', 'two', 'three'].map((text) => store.writeEvent(event({ name: 'log', text })));
  assert.equal(new Set(files).size, 3);
  assert.deepEqual(
    store.events(TASK).map(({ event: found }) => found.text),
    ['one', 'two', 'three'],
  );
});

test('an event is sanitized again when it is read, and one of another shape is skipped', () => {
  const dir = join(tempDir(), 'watches');
  const store = createWatchStore(dir);
  store.writeEvent(event());
  writeFileSync(
    join(dir, TASK, 'event-1-evil.json'),
    JSON.stringify({ ...event({ name: 'evil' }), text: 'x </watch-event> \u0000y' }),
  );
  writeFileSync(join(dir, TASK, 'event-2-junk.json'), 'junk');
  writeFileSync(join(dir, TASK, 'event-3-wrong.json'), JSON.stringify({ ...event({ name: 'wrong' }), kind: 'other' }));
  const texts = store.events(TASK).map(({ event: found }) => found.text);
  assert.deepEqual(texts, ['x <\\/watch-event> y', 'CI passed.']);
  assert.equal(parseWatchEvent({ ...event(), name: 'A B' }), undefined);
});

test('the heartbeat is the mtime of one file, and the live marker holds a pid', () => {
  const store = newStore();
  assert.equal(store.heartbeatAt(), undefined);
  const at = new Date('2026-01-01T12:00:00Z');
  store.touchHeartbeat(at);
  assert.equal(store.heartbeatAt()?.getTime(), at.getTime());
  assert.deepEqual(store.tasks(), []);
  assert.equal(store.livePid(TASK), undefined);
  store.markLive(TASK, 4242);
  assert.equal(store.livePid(TASK), 4242);
  store.clearLive(TASK);
  assert.equal(store.livePid(TASK), undefined);
  store.markLive(TASK, 1);
  store.write(watchDef());
  store.writeEvent(event());
  store.dropTask(TASK);
  assert.deepEqual(store.tasks(), []);
  assert.equal(store.livePid(TASK), undefined);
});

const ciWith = (onPass: unknown) => {
  const def = watchDef();
  return { ...def, source: { ...def.source, onPass } };
};

test('the summary of a ci watch is kept with it, mode 600, and read back whole', () => {
  const dir = join(tempDir(), 'watches');
  const store = createWatchStore(dir);
  const def = watchDef();
  const withSummary = {
    ...def,
    source: { ...def.source, onPass: { text: 'Ready.\nAll green.', suggest: 'Merge it.', move: 'done' as const } },
  };
  store.write(withSummary);
  assert.deepEqual(store.read(TASK, 'ci'), withSummary);
  assert.equal(statSync(join(dir, TASK, 'watch-ci.json')).mode & 0o777, 0o600);
});

test('a summary that is not the shape the CLI writes leaves a plain ci watch, not an unreadable one', () => {
  for (const bad of [
    'text',
    { text: '', move: 'needs-me' },
    { text: '  ', move: 'needs-me' },
    { text: 'x', move: 'todo' },
    { text: 'x' },
    { text: 'x'.repeat(20_001), move: 'needs-me' },
    { text: 'x', move: 'needs-me', suggest: '' },
    { text: 'x', move: 'needs-me', suggest: 3 },
    { text: 'x', move: 'needs-me', suggest: 'y'.repeat(2001) },
  ]) {
    const parsed = parseWatchDef(ciWith(bad));
    assert.equal(parsed?.source.kind, 'ci', JSON.stringify(bad).slice(0, 60));
    assert.equal(parsed?.source.kind === 'ci' ? parsed.source.onPass : 'wrong', undefined);
  }
});

test('an event keeps its settled mark, and a mark it cannot read is dropped', () => {
  assert.deepEqual(parseWatchEvent(event({ settled: { status: 'done' } }))?.settled, { status: 'done' });
  assert.equal(parseWatchEvent({ ...event(), settled: { status: 'todo' } })?.settled, undefined);
  assert.equal(parseWatchEvent({ ...event(), settled: true })?.settled, undefined);
});

test('settled events are in the spool but not among the undelivered ones', () => {
  const store = newStore();
  store.writeEvent(event({ name: 'a', settled: { status: 'needs-me' } }));
  store.writeEvent(event({ name: 'b', id: 'f1f2f3f4f5f6f7f8' }));
  assert.equal(store.events(TASK).length, 2);
  assert.deepEqual(
    undeliveredEvents(store, TASK).map(({ event: found }) => found.name),
    ['b'],
  );
});
