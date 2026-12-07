import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SettleNote, SettleStatus, Task, TaskWatch } from '@agent-board/shared';
import { commandDef, tempDir, watchDef } from '../__tests__/helpers/watch.mts';
import { task as makeTask } from '../__tests__/helpers/fakes.mts';
import { WATCH_MARKER } from '../task-rules.mts';
import { finishWatchSettling, settleComment } from './settle.mts';
import type { SettleDeps, WatchReport } from './settle.mts';
import { createWatchStore, undeliveredEvents } from './store.mts';
import type { OnPass, WatchDef } from './store.mts';

const TASK = 'Ab3dEf9x';
const NOW = '2026-01-01T12:30:00.000Z';
const PASSED: WatchReport = {
  kind: 'event',
  text: 'CI on https://github.com/acme/app/pull/7 at aaaaaaa passed: 3 checks passed.',
  passed: { sha: 'aaaaaaa', checks: 3 },
};
const ON_PASS: OnPass = { text: 'Done: PR 7 is ready.', suggest: 'Merge it.', move: 'needs-me' };

function ciDef(onPass: OnPass | false = ON_PASS, overrides: Partial<WatchDef> = {}): WatchDef {
  const base = watchDef(overrides);
  return base.source.kind === 'ci'
    ? { ...base, source: { ...base.source, ...(onPass === false ? {} : { onPass }) } }
    : base;
}

interface Settle {
  note: SettleNote;
  status: SettleStatus;
}

function setup(answer: { applied?: boolean; lands?: Task['status']; throws?: boolean } = {}) {
  const dir = join(tempDir(), 'watches');
  const store = createWatchStore(dir);
  const calls: string[] = [];
  const settles: Settle[] = [];
  const logs: string[] = [];
  const published: (TaskWatch[] | null)[] = [];
  const alive = new Set<number>();
  const deps: SettleDeps = {
    store,
    backend: {
      async addNote(id, text) {
        calls.push(`note ${id}: ${text}`);
      },
      async settleWait(id, note, status) {
        calls.push(`settle ${id}`);
        settles.push({ note, status });
        if (answer.throws === true) throw new Error('board down');
        const applied = answer.applied ?? true;
        return { applied, task: makeTask({ id, status: answer.lands ?? status }) };
      },
      async setWatches(_id, watches) {
        published.push(watches === null ? null : [...watches]);
      },
    },
    now: () => new Date(NOW),
    isAlive: (pid) => alive.has(pid),
    log: (line) => logs.push(line),
  };
  return { dir, store, deps, calls, settles, logs, published, alive };
}

test('a passing ci watch with a summary posts nothing itself: the event is spooled as settled, the watches are published, and the board is asked', async () => {
  const { store, deps, calls, settles, published } = setup();
  const def = ciDef();
  store.write(def);
  const finished = await finishWatchSettling(deps, def, PASSED);
  assert.equal(finished?.settled, true);
  assert.deepEqual(calls, [`settle ${TASK}`]);
  assert.deepEqual(published, [null]);
  assert.deepEqual(store.list(TASK).defs, []);
  assert.deepEqual(settles, [
    {
      note: {
        text: `Done: PR 7 is ready.\n\n— posted by watch "ci" when CI passed at aaaaaaa (3 checks).`,
        suggestion: 'Merge it.',
      },
      status: 'needs-me',
    },
  ]);
  const [stored] = store.events(TASK);
  assert.deepEqual(stored?.event.settled, { status: 'needs-me' });
  assert.equal(stored?.event.text, PASSED.text);
  assert.deepEqual(undeliveredEvents(store, TASK), []);
});

test('the comment line counts one check in the singular, and the summary has no suggestion unless the watch has one', () => {
  assert.equal(
    settleComment({ name: 'ci' }, { text: 'Ready.\n', move: 'done' }, { sha: 'abcdef0', checks: 1 }),
    'Ready.\n\n— posted by watch "ci" when CI passed at abcdef0 (1 check).',
  );
});

test('a task that lands in Needs me when Done was asked (auto-done is off) is recorded with the status it landed in', async () => {
  const { store, deps, settles } = setup({ lands: 'needs-me' });
  const def = ciDef({ text: 'Ready.', move: 'done' });
  store.write(def);
  const finished = await finishWatchSettling(deps, def, PASSED);
  assert.equal(finished?.settled, true);
  assert.equal(settles[0]?.status, 'done');
  assert.equal(settles[0]?.note.suggestion, undefined);
  assert.deepEqual(store.events(TASK)[0]?.event.settled, { status: 'needs-me' });
});

test('a task that lands in Done is recorded as Done', async () => {
  const { store, deps } = setup({ lands: 'done' });
  const def = ciDef({ text: 'Ready.', move: 'done' });
  store.write(def);
  await finishWatchSettling(deps, def, PASSED);
  assert.deepEqual(store.events(TASK)[0]?.event.settled, { status: 'done' });
});

async function assertOrdinary(
  setupResult: ReturnType<typeof setup>,
  def: WatchDef,
  report: WatchReport,
  settleCalled: boolean,
): Promise<void> {
  const { store, deps, calls } = setupResult;
  const finished = await finishWatchSettling(deps, def, report);
  assert.equal(finished?.settled, false);
  assert.equal(calls.filter((call) => call.startsWith('settle')).length, settleCalled ? 1 : 0);
  const [stored] = store.events(TASK);
  assert.equal(stored?.event.settled, undefined);
  assert.equal(stored?.event.text, report.text.slice(0, 2000));
  assert.equal(undeliveredEvents(store, TASK).length, 1);
  assert.ok(calls.some((call) => call.startsWith(`note ${TASK}: ${WATCH_MARKER} "${def.name}" reported.`)));
}

test('a live run of the task: the pass is an ordinary event', async () => {
  const state = setup();
  const def = ciDef();
  state.store.write(def);
  state.store.markLive(TASK, 4242);
  state.alive.add(4242);
  await assertOrdinary(state, def, PASSED, false);
});

test('a dead worker marker does not count as a live run', async () => {
  const { store, deps, settles } = setup();
  const def = ciDef();
  store.write(def);
  store.markLive(TASK, 4242);
  assert.equal((await finishWatchSettling(deps, def, PASSED))?.settled, true);
  assert.equal(settles.length, 1);
});

test('another open watch of the task: the pass is an ordinary event', async () => {
  const state = setup();
  const def = ciDef();
  state.store.write(def);
  state.store.write(commandDef('probe', { id: 'b1b2c3d4e5f60718' }));
  await assertOrdinary(state, def, PASSED, false);
});

test('an unreadable watch file of the task counts as another watch', async () => {
  const state = setup();
  const def = ciDef();
  state.store.write(def);
  writeFileSync(join(state.dir, TASK, 'watch-broken.json'), '{not json');
  await assertOrdinary(state, def, PASSED, false);
});

test('another event in the spool: the pass is an ordinary event', async () => {
  const state = setup();
  const def = ciDef();
  state.store.write(def);
  state.store.writeEvent({
    id: 'e1b2c3d4e5f60718',
    task: TASK,
    name: 'other',
    at: NOW,
    kind: 'event',
    text: 'earlier',
  });
  const finished = await finishWatchSettling(state.deps, def, PASSED);
  assert.equal(finished?.settled, false);
  assert.equal(state.settles.length, 0);
  assert.equal(undeliveredEvents(state.store, TASK).length, 2);
});

test('the board does not apply it: the settled mark goes, the usual note is posted, and the caller wakes', async () => {
  const state = setup({ applied: false });
  const def = ciDef();
  state.store.write(def);
  await assertOrdinary(state, def, PASSED, true);
});

test('the board cannot be reached: the same fallback, and the failure is logged', async () => {
  const state = setup({ throws: true });
  const def = ciDef();
  state.store.write(def);
  await assertOrdinary(state, def, PASSED, true);
  assert.ok(state.logs.some((line) => line.includes('settling') && line.includes('board down')));
});

test('anything but a pass ends as always: a failure, a timeout, a merged PR', async () => {
  for (const report of [
    { kind: 'event', text: 'CI on x at aaaaaaa failed.' },
    { kind: 'timeout', text: 'Watch "ci" timed out.' },
    { kind: 'event', text: 'PR was merged.' },
  ] as const) {
    const state = setup();
    const def = ciDef();
    state.store.write(def);
    await assertOrdinary(state, def, report, false);
  }
});

test('a pass of a watch without a summary, or of a command watch, is an ordinary event', async () => {
  for (const def of [ciDef(false), commandDef('probe')]) {
    const state = setup();
    state.store.write(def);
    await assertOrdinary(state, def, PASSED, false);
  }
});

test('a watch someone else finished first yields nothing and asks nobody', async () => {
  const { deps, calls, store } = setup();
  assert.equal(await finishWatchSettling(deps, ciDef(), PASSED), undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(store.events(TASK), []);
});
