import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandResult, fakeRunner, HEAD, PR, streamDef, tempDir, watchDef } from '../__tests__/helpers/watch.mts';
import { task } from '../__tests__/helpers/fakes.mts';
import { createWatchStore } from './store.mts';
import type { WatchDef } from './store.mts';
import { nextWatchDue, pollWatches, undeliveredEvent } from './tick.mts';
import type { TickWatchDeps } from './tick.mts';

function setup(now: string, { settleApplies = true }: { settleApplies?: boolean } = {}) {
  const store = createWatchStore(tempDir());
  const run = fakeRunner({
    'gh pr checks': commandResult(0, JSON.stringify([{ name: 'build', bucket: 'pass', link: '' }])),
  });
  const notes: string[] = [];
  const settles: string[] = [];
  const deps: TickWatchDeps = {
    store,
    backend: {
      async addNote(_id, text) {
        notes.push(text);
      },
      async settleWait(id, note, status) {
        settles.push(`${id} ${status}: ${note.text}`);
        return { applied: settleApplies, task: task({ id, status }) };
      },
      async setWatches() {},
    },
    run,
    now: () => new Date(now),
    log: () => undefined,
    isAlive: () => false,
  };
  return { store, run, notes, settles, deps };
}

test('the tick never runs the command of a stream: it has only its deadline to look at', async () => {
  const { store, run, deps } = setup('2026-01-01T13:00:00Z');
  const def = streamDef('tail -f log');
  store.write(def);
  assert.deepEqual(nextWatchDue([def]), [new Date(def.deadline)]);
  assert.deepEqual(await pollWatches(deps, [def], { timeLeftMs: 100_000 }), []);
  assert.deepEqual(run.calls, []);
  assert.deepEqual(store.read(def.task, def.name), def);
});

test('a stream whose deadline passed times out, with how far it got', async () => {
  const { store, deps, notes } = setup('2026-01-01T14:00:01Z');
  const running = streamDef('tail -f log', {
    source: { kind: 'stream', command: 'tail -f log', cwd: '/work', starts: 1, events: 4 },
  });
  const idle = streamDef('tail -f other', { id: 'b1b2c3d4e5f60718', name: 'idle' });
  store.write(running);
  store.write(idle);
  assert.deepEqual(await pollWatches(deps, [running, idle], { timeLeftMs: 100_000 }), [running.task]);
  const texts = store.events(running.task).map(({ event }) => `${event.kind}: ${event.text}`);
  assert.equal(texts.length, 2);
  assert.ok(
    texts.some((text) =>
      /^timeout: Watch "log" timed out after 2h .+ Its command was stopped after 4 events\.$/.test(text),
    ),
  );
  assert.ok(texts.some((text) => /^timeout: Watch "idle" timed out .+ Its command never started\.$/.test(text)));
  assert.equal(notes.length, 2);
  assert.deepEqual(store.list(running.task).defs, []);
});

const withSummary = (): WatchDef =>
  watchDef({
    source: {
      kind: 'ci',
      pr: PR,
      required: false,
      cwd: '/work',
      head: HEAD,
      headSince: '2026-01-01T12:00:00.000Z',
      onPass: { text: 'Ready.', move: 'needs-me' },
    },
  });

// The first look finds the checks all passed and asks for a second; the second reports.
async function polledTwice(deps: TickWatchDeps, store: ReturnType<typeof createWatchStore>, def: WatchDef) {
  store.write(def);
  const first = await pollWatches({ ...deps, now: () => new Date('2026-01-01T12:00:30Z') }, [def], {
    timeLeftMs: 100_000,
  });
  const second = await pollWatches(
    { ...deps, now: () => new Date('2026-01-01T12:01:00Z') },
    store.list(def.task).defs,
    { timeLeftMs: 100_000 },
  );
  return { first, second };
}

test('the tick settles a passing ci watch with a summary: the task is not woken, and no watch note is posted', async () => {
  const { store, deps, notes, settles } = setup('2026-01-01T12:00:30Z');
  const { first, second } = await polledTwice(deps, store, withSummary());
  assert.deepEqual(first, []);
  assert.deepEqual(second, []);
  assert.deepEqual(settles, [
    'Ab3dEf9x needs-me: Ready.\n\n— posted by watch "ci" when CI passed at aaaaaaa (1 check).',
  ]);
  assert.deepEqual(notes, []);
  assert.deepEqual(
    store.events('Ab3dEf9x').map(({ event }) => event.settled),
    [{ status: 'needs-me' }],
  );
  assert.equal(undeliveredEvent(store, 'Ab3dEf9x'), undefined);
});

test('the tick wakes the task as always when the board does not apply the summary', async () => {
  const { store, deps, notes, settles } = setup('2026-01-01T12:00:30Z', { settleApplies: false });
  const { second } = await polledTwice(deps, store, withSummary());
  assert.deepEqual(second, ['Ab3dEf9x']);
  assert.equal(settles.length, 1);
  assert.equal(notes.length, 1);
  assert.equal(undeliveredEvent(store, 'Ab3dEf9x'), 'ci');
});

test('the tick does not settle while another watch of the task is open', async () => {
  const { store, deps, settles } = setup('2026-01-01T12:00:30Z');
  store.write(streamDef('tail -f log', { id: 'b1b2c3d4e5f60718' }));
  const { second } = await polledTwice(deps, store, withSummary());
  assert.deepEqual(second, ['Ab3dEf9x']);
  assert.deepEqual(settles, []);
});
