import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Task, TaskWatch } from '@agent-board/shared';
import {
  commandDef,
  commandResult,
  fakeStreams,
  HEAD,
  PR,
  streamDef,
  tempDir,
  timerDef,
  watchDef,
} from '../__tests__/helpers/watch.mts';
import { task as makeTask } from '../__tests__/helpers/fakes.mts';
import { WAKE_MARKER, WATCH_MARKER } from '../task-rules.mts';
import type { RunJob } from './attempt.mts';
import { ciChecksCommand, ciViewCommand } from './ci.mts';
import { REFRESH_MS } from './publish.mts';
import { createWatchStore } from './store.mts';
import type { OnPass, WatchDef } from './store.mts';
import { createWatchUnit, runWatchUnit } from './unit.mts';
import type { UnitDeps } from './unit.mts';

const TASK = 'Ab3dEf9x';
const START = Date.parse('2026-01-01T12:00:00Z');

function setup({ wakeApplies = true }: { wakeApplies?: boolean } = {}) {
  const dir = join(tempDir(), 'watches');
  const store = createWatchStore(dir);
  const clock = { ms: START };
  const calls: string[] = [];
  const logs: string[] = [];
  const published: (TaskWatch[] | null)[] = [];
  const alive = new Set<number>();
  const answers = new Map<string, (job: RunJob) => ReturnType<typeof commandResult>>();
  const state = { wakeApplies, failWake: false, failNote: false, settleApplies: true, failSettle: false };
  const streams = fakeStreams();
  const deps: UnitDeps = {
    store,
    backend: {
      async addNote(id, text) {
        if (state.failNote) throw new Error('board down');
        calls.push(`note ${id}: ${text}`);
      },
      async wake(id, text) {
        if (state.failWake) throw new Error('board down');
        calls.push(`wake ${id}: ${text}`);
        return { applied: state.wakeApplies, task: makeTask({ id }) as Task };
      },
      async setWatches(_id, watches) {
        published.push(watches === null ? null : [...watches]);
      },
      async settleWait(id, note, status) {
        calls.push(
          `settle ${id} ${status}: ${note.text}${note.suggestion === undefined ? '' : ` [suggest: ${note.suggestion}]`}`,
        );
        if (state.failSettle) throw new Error('board down');
        return {
          applied: state.settleApplies,
          task: makeTask({ id, status: state.settleApplies ? status : 'waiting' }) as Task,
        };
      },
    },
    run: async (job) => (answers.get(job.command) ?? (() => commandResult(1, 'down')))(job),
    stream: streams.start,
    now: () => new Date(clock.ms),
    isAlive: (pid) => alive.has(pid),
    log: (line) => logs.push(line),
  };
  const unit = createWatchUnit(deps);
  const pass = async (): Promise<void> => {
    unit.scan();
    await unit.settled();
  };
  const advance = (ms: number): void => {
    clock.ms += ms;
  };
  return { dir, store, unit, deps, calls, logs, published, alive, answers, state, streams, pass, advance };
}

const wakes = (calls: string[]): string[] => calls.filter((call) => call.startsWith('wake'));

test('a pass touches the heartbeat and attempts a watch only when it is due, one period after registration', async () => {
  const { store, pass, advance, answers, logs } = setup();
  store.write(commandDef('probe', { everyMs: 30_000 }));
  let runs = 0;
  answers.set('probe', () => {
    runs += 1;
    return commandResult(1, `try ${runs}`);
  });
  await pass();
  assert.equal(store.heartbeatAt()?.getTime(), START);
  assert.equal(runs, 0);
  advance(30_000);
  await pass();
  assert.equal(runs, 1);
  assert.equal(store.read(TASK, 'health')?.last?.summary, 'exit 1: try 1');
  advance(2000);
  await pass();
  assert.equal(runs, 1);
  advance(28_000);
  await pass();
  assert.equal(runs, 2);
  assert.deepEqual(logs, []);
});

test('an event claims the watch, spools the event, posts the thread note, logs the timing lines and wakes the task', async () => {
  const { store, pass, advance, answers, calls, logs } = setup();
  store.write(commandDef('probe', { everyMs: 30_000 }));
  answers.set('probe', () => commandResult(0, 'all good\n'));
  advance(30_000);
  await pass();
  assert.deepEqual(store.list(TASK).defs, []);
  const [stored] = store.events(TASK);
  assert.equal(stored?.event.text, 'Exit 0. End of its output:\nall good');
  assert.equal(stored?.event.kind, 'event');
  assert.equal(
    calls[0],
    `note ${TASK}: ${WATCH_MARKER} "health" reported.\n\n\`\`\`\nExit 0. End of its output:\nall good\n\`\`\``,
  );
  assert.equal(calls[1], `wake ${TASK}: ${WAKE_MARKER} watch "health" reported.`);
  assert.deepEqual(logs, [
    `EVENT ${TASK} health event at=${new Date(START + 30_000).toISOString()}`,
    `WAKE ${TASK} applied=true event-age=0`,
  ]);
});

test('a deadline that passed ends the watch with a timeout event, and a timer ends with its own event', async () => {
  const { store, pass, advance, calls } = setup();
  store.write(commandDef('probe', { deadline: new Date(START + 60_000).toISOString(), everyMs: 600_000 }));
  store.write(timerDef({ deadline: new Date(START + 30_000).toISOString() }));
  advance(31_000);
  await pass();
  assert.deepEqual(
    store.events(TASK).map(({ event }) => [event.name, event.kind]),
    [['timer', 'event']],
  );
  advance(30_000);
  await pass();
  assert.deepEqual(
    store.events(TASK).map(({ event }) => [event.name, event.kind]),
    [
      ['timer', 'event'],
      ['health', 'timeout'],
    ],
  );
  assert.equal(calls.filter((call) => call.startsWith('note')).length, 2);
});

test('an event and a finished watch are published at once, with the event waiting', async () => {
  const { store, pass, advance, answers, published } = setup();
  store.write(commandDef('probe', { everyMs: 30_000 }));
  store.write(timerDef({ deadline: new Date(START + 3_600_000).toISOString() }));
  answers.set('probe', () => commandResult(0, 'secret output'));
  advance(30_000);
  await pass();
  assert.equal(published.length, 1);
  const [list] = published;
  assert.deepEqual(
    list?.map(({ name, kind, label }) => [name, kind, label]),
    [['timer', 'timer', 'timer']],
  );
  assert.equal(JSON.stringify(list).includes('probe'), false);
  assert.equal(JSON.stringify(list).includes('secret output'), false);
});

test('a changed state is published at most every 15 seconds per task', async () => {
  const { store, pass, advance, answers, published } = setup();
  store.write(commandDef('probe', { everyMs: 5_000 }));
  let runs = 0;
  answers.set('probe', () => {
    runs += 1;
    return commandResult(1, `try ${runs}`);
  });
  advance(5_000);
  await pass();
  assert.equal(published.length, 1);
  assert.match(published[0]?.[0]?.status ?? '', /^exit 1 at \d\d:\d\d$/);
  for (const _ of [1, 2]) {
    advance(5_000);
    await pass();
  }
  assert.equal(published.length, 1);
  advance(5_000);
  await pass();
  assert.equal(published.length, 2);
});

test('an unchanged state is not published again', async () => {
  const { store, pass, advance, answers, published } = setup();
  store.write(commandDef('probe', { everyMs: 15_000 }));
  answers.set('probe', () => commandResult(1, 'same'));
  for (let pass_ = 0; pass_ < 4; pass_ += 1) {
    advance(15_000);
    await pass();
  }
  assert.equal(published.length, 1);
});

test('an unchanged state is published again after five minutes, so the last look does not freeze', async () => {
  const { store, pass, advance, answers, published } = setup();
  store.write(commandDef('probe', { everyMs: 15_000 }));
  answers.set('probe', () => commandResult(1, 'same'));
  advance(15_000);
  await pass();
  assert.equal(published.length, 1);
  advance(REFRESH_MS - 30_000);
  await pass();
  assert.equal(published.length, 1);
  advance(30_000);
  await pass();
  assert.equal(published.length, 2);
  advance(REFRESH_MS - 15_000);
  await pass();
  assert.equal(published.length, 2);
  advance(15_000);
  await pass();
  assert.equal(published.length, 3);
});

test('a task with a live run is not woken: its worker hands the event over', async () => {
  const { store, pass, advance, answers, alive, calls } = setup();
  store.markLive(TASK, 4242);
  alive.add(4242);
  store.write(commandDef('probe'));
  answers.set('probe', () => commandResult(0, 'ok'));
  advance(60_000);
  await pass();
  assert.equal(store.events(TASK).length, 1);
  assert.deepEqual(wakes(calls), []);
  // Scans go on without asking the board anything while the run lives.
  await pass();
  assert.deepEqual(wakes(calls), []);
  assert.equal(store.events(TASK)[0]?.event.wakeTriedAt, undefined);
});

test('a live marker whose process is gone does not count as a live run', async () => {
  const { store, pass, advance, answers, calls } = setup();
  store.markLive(TASK, 4242);
  store.write(commandDef('probe'));
  answers.set('probe', () => commandResult(0, 'ok'));
  advance(60_000);
  await pass();
  assert.equal(wakes(calls).length, 1);
});

test('when the live run goes away with events pending, a wake is tried once; then no scan asks again', async () => {
  const { store, pass, advance, answers, alive, calls, state } = setup({ wakeApplies: false });
  store.markLive(TASK, 4242);
  alive.add(4242);
  store.write(commandDef('probe'));
  answers.set('probe', () => commandResult(0, 'ok'));
  advance(60_000);
  await pass();
  assert.deepEqual(wakes(calls), []);
  alive.delete(4242);
  await pass();
  assert.equal(wakes(calls).length, 1);
  for (let scan = 0; scan < 5; scan += 1) {
    advance(2000);
    await pass();
  }
  assert.equal(wakes(calls).length, 1);
  // A run that comes and goes again gets the event one more wake attempt.
  alive.add(4242);
  await pass();
  alive.delete(4242);
  state.wakeApplies = true;
  await pass();
  assert.equal(wakes(calls).length, 2);
});

test('a wake the board did not apply keeps the event in the spool and is not repeated', async () => {
  const { store, pass, advance, answers, calls, logs } = setup({ wakeApplies: false });
  store.write(commandDef('probe'));
  answers.set('probe', () => commandResult(0, 'ok'));
  advance(60_000);
  await pass();
  for (let scan = 0; scan < 4; scan += 1) {
    advance(2000);
    await pass();
  }
  assert.equal(wakes(calls).length, 1);
  assert.equal(store.events(TASK).length, 1);
  assert.ok(store.events(TASK)[0]?.event.wakeTriedAt);
  assert.ok(logs.includes(`WAKE ${TASK} applied=false event-age=0`));
});

test('a board that fails never stops the unit: the event is in the spool, the failures are logged, nothing is retried', async () => {
  const { store, pass, advance, answers, calls, logs, state } = setup();
  state.failNote = true;
  state.failWake = true;
  store.write(commandDef('probe'));
  store.write(
    watchDef({ name: 'other', source: { kind: 'command', command: 'other', cwd: '/work' }, everyMs: 30_000 }),
  );
  answers.set('probe', () => commandResult(0, 'ok'));
  advance(60_000);
  await pass();
  advance(2000);
  await pass();
  assert.equal(store.events(TASK).length, 1);
  assert.equal(calls.length, 0);
  assert.equal(logs.filter((line) => line.startsWith('WARN')).length, 2);
  // The other watch was attempted all the same.
  assert.match(store.read(TASK, 'other')?.last?.summary ?? '', /^exit 1/);
});

test('a watch that was removed or replaced while its attempt ran produces no event and no write', async () => {
  const { store, advance, deps } = setup();
  store.write(commandDef('probe', { everyMs: 30_000 }));
  advance(30_000);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const unit = createWatchUnit({
    ...deps,
    run: async () => {
      await gate;
      return commandResult(0, 'ok');
    },
  });
  unit.scan();
  store.claim(TASK, 'health')?.done();
  release();
  await unit.settled();
  assert.deepEqual(store.events(TASK), []);
  assert.deepEqual(store.list(TASK).defs, []);
});

test('an attempt is not started twice while one is in flight', async () => {
  const { store, advance, deps } = setup();
  store.write(commandDef('probe', { everyMs: 30_000 }));
  advance(30_000);
  let runs = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const unit = createWatchUnit({
    ...deps,
    run: async () => {
      runs += 1;
      await gate;
      return commandResult(1, 'no');
    },
  });
  unit.scan();
  advance(5000);
  unit.scan();
  unit.scan();
  release();
  await unit.settled();
  assert.equal(runs, 1);
});

test('an unreadable watch file is logged once and skipped', async () => {
  const { dir, store, pass, logs } = setup();
  store.write(commandDef('probe'));
  mkdirSync(join(dir, TASK), { recursive: true });
  writeFileSync(join(dir, TASK, 'watch-broken.json'), '{"half');
  await pass();
  await pass();
  await pass();
  assert.deepEqual(logs, ['WARN Ab3dEf9x/watch-broken.json cannot be read and is skipped']);
});

test('a stopped unit kills what is in flight and writes nothing for it', async () => {
  const { store, deps, advance, logs } = setup();
  store.write(commandDef('probe', { everyMs: 30_000 }));
  advance(30_000);
  let aborted = false;
  const unit = createWatchUnit({
    ...deps,
    run: (job) =>
      new Promise((resolve) => {
        job.signal?.addEventListener('abort', () => {
          aborted = true;
          resolve(commandResult(null));
        });
      }),
  });
  unit.scan();
  unit.stop();
  await unit.settled();
  assert.equal(aborted, true);
  assert.equal(store.read(TASK, 'health')?.last, undefined);
  assert.deepEqual(logs, []);
});

test('the main loop scans every period and stops on its signal, waiting for what is in flight', async () => {
  const { deps, store, logs } = setup();
  store.write(commandDef('probe', { everyMs: 15_000 }));
  const stop = new AbortController();
  let scans = 0;
  await runWatchUnit(deps, stop.signal, {
    scanMs: 2000,
    wait: async (ms) => {
      assert.equal(ms, 2000);
      scans += 1;
      if (scans === 3) stop.abort();
    },
  });
  assert.equal(scans, 3);
  assert.deepEqual(logs, ['watch unit started', 'watch unit stopped']);
});

// A unit over the same store, as after a restart of the unit or a reboot.
function secondUnit(first: ReturnType<typeof setup>) {
  const streams = fakeStreams();
  const unit = createWatchUnit({ ...first.deps, stream: streams.start });
  const pass = async (): Promise<void> => {
    unit.scan();
    await unit.settled();
  };
  return { unit, streams, pass };
}

const eventTexts = (store: ReturnType<typeof setup>['store']): string[] =>
  store.events(TASK).map(({ event }) => `${event.kind}: ${event.text}`);

test('a stream: the unit starts the command once, and the lines between two passes are one event while the watch stays open', async () => {
  const { store, pass, advance, streams, calls, logs, published } = setup();
  store.write(
    streamDef('tail -f log', {
      source: { kind: 'stream', command: 'tail -f log', cwd: '/work', starts: 0, events: 0, settingsDir: '/start' },
    }),
  );
  await pass();
  assert.deepEqual(
    streams.started.map(({ job }) => job),
    [{ command: 'tail -f log', cwd: '/work', settingsDir: '/start' }],
  );
  assert.deepEqual(store.read(TASK, 'log')?.source, {
    kind: 'stream',
    command: 'tail -f log',
    cwd: '/work',
    settingsDir: '/start',
    starts: 1,
    events: 0,
  });
  assert.ok(logs.includes(`STREAM ${TASK} log started`));
  assert.equal(published.at(-1)?.[0]?.status, 'streaming, 0 events');
  const { sink } = streams.started[0] ?? assert.fail('no stream');
  advance(2000);
  await pass();
  assert.deepEqual(eventTexts(store), []);

  sink.line('first');
  advance(500);
  sink.line('second');
  advance(1500);
  await pass();
  sink.line('third');
  advance(2000);
  await pass();
  await pass();
  assert.deepEqual(eventTexts(store), ['event: first\nsecond', 'event: third']);
  assert.equal(streams.started.length, 1);
  assert.equal(streams.started[0]?.killed, false);
  const open = store.read(TASK, 'log');
  assert.equal(open?.source.kind === 'stream' && open.source.events, 2);
  assert.equal(open?.last?.summary, 'streaming');
  assert.deepEqual(
    calls.filter((call) => call.startsWith('note')),
    [
      `note ${TASK}: ${WATCH_MARKER} "log" reported.\n\n\`\`\`\nfirst\nsecond\n\`\`\``,
      `note ${TASK}: ${WATCH_MARKER} "log" reported.\n\n\`\`\`\nthird\n\`\`\``,
    ],
  );
  // The first event woke the task; the second came before a worker was there and asks again.
  assert.equal(wakes(calls).length, 2);
});

test('a stream: the board is told the count of events, at most every 15 seconds, and never a line', async () => {
  const { store, pass, advance, streams, published } = setup();
  store.write(streamDef('tail -f SECRET'));
  await pass();
  const { sink } = streams.started[0] ?? assert.fail('no stream');
  for (let index = 0; index < 4; index += 1) {
    sink.line(`SECRET-OUTPUT ${index}`);
    advance(5000);
    await pass();
  }
  const statuses = published.map((list) => list?.[0]?.status);
  assert.deepEqual(statuses, ['streaming, 0 events', 'streaming, 3 events']);
  advance(15_000);
  await pass();
  assert.equal(published.at(-1)?.[0]?.status, 'streaming, 4 events');
  assert.equal(JSON.stringify(published).includes('SECRET'), false);
});

test('a stream: a live run is not woken for its events, and gets every one of them', async () => {
  const { store, pass, advance, streams, alive, calls } = setup();
  store.markLive(TASK, 4242);
  alive.add(4242);
  store.write(streamDef('tail -f log'));
  await pass();
  const { sink } = streams.started[0] ?? assert.fail('no stream');
  sink.line('one');
  await pass();
  advance(2000);
  sink.line('two');
  await pass();
  assert.deepEqual(eventTexts(store), ['event: one', 'event: two']);
  assert.deepEqual(wakes(calls), []);
});

test('a stream: the exit of the command is the last event, with its exit code, and ends the watch', async () => {
  const { store, pass, advance, streams, published, logs } = setup();
  store.write(streamDef('deploy --follow'));
  await pass();
  const { sink } = streams.started[0] ?? assert.fail('no stream');
  sink.line('rolling out');
  advance(2000);
  await pass();
  sink.line('rolled out');
  sink.exit({ exitCode: 0 });
  advance(2000);
  await pass();
  assert.deepEqual(eventTexts(store), [
    'event: rolling out',
    'event: rolled out\nThe command exited with code 0. The watch is over.',
  ]);
  assert.equal(store.read(TASK, 'log'), undefined);
  assert.equal(published.at(-1), null);
  await pass();
  assert.equal(streams.started.length, 1);
  assert.equal(
    logs.some((line) => line.includes('its watch is gone')),
    false,
  );
});

test('a stream: a command that floods is killed and the watch ends with a notice', async () => {
  const { store, pass, advance, streams } = setup();
  store.write(streamDef('yes'));
  await pass();
  const stream = streams.started[0] ?? assert.fail('no stream');
  for (let index = 0; index < 30; index += 1) stream.sink.line('y'.repeat(999));
  assert.equal(stream.killed, true);
  advance(2000);
  await pass();
  const texts = eventTexts(store);
  assert.equal(texts.length, 1);
  assert.match(
    texts[0] ?? '',
    /^stopped: \(\d+ earlier lines left out\)\n[y…\n]+\nThe command printed too much: more than 50 events or 20 KB in 10 minutes\. It was stopped and the watch is over\.$/,
  );
  assert.equal(store.read(TASK, 'log'), undefined);
  await pass();
  assert.equal(streams.started.length, 1);
});

test('a stream: after a restart of the unit the command starts again from the beginning, and its next event says so', async () => {
  const first = setup();
  const { store, advance } = first;
  store.write(streamDef('tail -f log'));
  await first.pass();
  first.streams.started[0]?.sink.line('before');
  advance(2000);
  await first.pass();
  first.unit.stop();
  await first.unit.settled();
  assert.equal(first.streams.started[0]?.killed, true);
  // What the killed command still says is not an event.
  first.streams.started[0]?.sink.exit({ exitCode: null, signal: 'SIGKILL' });
  await first.pass();
  assert.deepEqual(eventTexts(store), ['event: before']);
  assert.ok(store.read(TASK, 'log') !== undefined);

  advance(60_000);
  const second = secondUnit(first);
  await second.pass();
  assert.equal(second.streams.started.length, 1);
  assert.ok(first.logs.includes(`STREAM ${TASK} log started again from the beginning`));
  const restarted = store.read(TASK, 'log');
  assert.equal(restarted?.source.kind === 'stream' && restarted.source.starts, 2);
  assert.equal(restarted?.last?.summary, 'started again');
  // No event for the restart alone: a parked task is not woken for it.
  assert.equal(eventTexts(store).length, 1);
  second.streams.started[0]?.sink.line('before');
  second.streams.started[0]?.sink.line('after');
  advance(2000);
  await second.pass();
  second.streams.started[0]?.sink.line('later');
  advance(2000);
  await second.pass();
  const texts = eventTexts(store);
  assert.match(
    texts[1] ?? '',
    /^event: The watch unit was restarted \(or the machine rebooted\): the command was started again from the beginning at .+\. Lines it printed before may come again\.\nbefore\nafter$/,
  );
  assert.equal(texts[2], 'event: later');
  const counted = store.read(TASK, 'log');
  assert.equal(counted?.source.kind === 'stream' && counted.source.events, 3);
});

test('a stream: a watch that is stopped, replaced or dropped has its command killed and reports nothing more', async () => {
  const { store, pass, advance, streams, logs } = setup();
  store.write(streamDef('tail -f log'));
  await pass();
  const stream = streams.started[0] ?? assert.fail('no stream');
  stream.sink.line('unreported');
  store.claim(TASK, 'log')?.done();
  advance(2000);
  await pass();
  assert.equal(stream.killed, true);
  assert.deepEqual(eventTexts(store), []);
  assert.ok(logs.includes(`STREAM ${TASK} log stopped: its watch is gone`));

  store.write(streamDef('tail -f log'));
  await pass();
  store.write(streamDef('tail -f other', { id: 'c1b2c3d4e5f60718' }));
  await pass();
  assert.deepEqual(
    streams.started.map(({ job, killed }) => `${job.command} ${killed}`),
    ['tail -f log true', 'tail -f log true', 'tail -f other false'],
  );
});

test('a stream: its deadline ends it with a timeout event and kills the command', async () => {
  const { store, pass, advance, streams } = setup();
  store.write(streamDef('tail -f log'));
  await pass();
  streams.started[0]?.sink.line('a line');
  advance(2000);
  await pass();
  advance(2 * 60 * 60_000);
  await pass();
  await pass();
  assert.equal(streams.started[0]?.killed, true);
  const texts = eventTexts(store);
  assert.match(texts[1] ?? '', /^timeout: Watch "log" timed out after 2h .+ Its command was stopped after 1 event\.$/);
  assert.equal(store.read(TASK, 'log'), undefined);
});

test('a stream: lines wait while the event before them is still on its way to the board', async () => {
  const { store, deps, advance } = setup();
  const streams = fakeStreams();
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const unit = createWatchUnit({
    ...deps,
    stream: streams.start,
    backend: { ...deps.backend, addNote: () => held },
  });
  store.write(streamDef('tail -f log'));
  unit.scan();
  const { sink } = streams.started[0] ?? assert.fail('no stream');
  sink.line('one');
  unit.scan();
  sink.line('two');
  advance(2000);
  unit.scan();
  sink.line('three');
  advance(2000);
  unit.scan();
  assert.deepEqual(eventTexts(store), ['event: one']);
  release();
  await unit.settled();
  advance(2000);
  unit.scan();
  await unit.settled();
  assert.deepEqual(eventTexts(store), ['event: one', 'event: two\nthree']);
});

// Two looks 30 s apart that find the same checks all passed end a ci watch (see decideCi).
function answerPassingCi(answers: ReturnType<typeof setup>['answers']): void {
  answers.set(ciViewCommand(PR), () => commandResult(0, JSON.stringify({ url: PR, headRefOid: HEAD, state: 'OPEN' })));
  answers.set(ciChecksCommand(PR, false), () =>
    commandResult(
      0,
      JSON.stringify([
        { name: 'build', bucket: 'pass', link: '' },
        { name: 'lint', bucket: 'pass', link: '' },
      ]),
    ),
  );
}

function ciWithSummary(onPass: OnPass = { text: 'PR 7 is ready.', suggest: 'Merge it.', move: 'needs-me' }): WatchDef {
  return watchDef({
    source: {
      kind: 'ci',
      pr: PR,
      required: false,
      cwd: '/work',
      head: HEAD,
      headSince: new Date(START).toISOString(),
      onPass,
    },
  });
}

test('a ci watch with a summary that passes settles the task: no thread note of the watch, no wake, and the resume prompt gets the event', async () => {
  const { store, pass, advance, answers, calls, logs, published } = setup();
  store.write(ciWithSummary());
  answerPassingCi(answers);
  advance(30_000);
  await pass();
  assert.deepEqual(calls, []);
  advance(30_000);
  await pass();
  assert.deepEqual(calls, [
    `settle ${TASK} needs-me: PR 7 is ready.\n\n— posted by watch "ci" when CI passed at aaaaaaa (2 checks). [suggest: Merge it.]`,
  ]);
  assert.deepEqual(store.list(TASK).defs, []);
  assert.equal(published.at(-1), null);
  assert.deepEqual(store.events(TASK)[0]?.event.settled, { status: 'needs-me' });
  assert.ok(logs.some((line) => line.startsWith(`SETTLE ${TASK} ci applied=true status=needs-me`)));
  // Later scans do not try to wake the task for it.
  advance(10_000);
  await pass();
  advance(10_000);
  await pass();
  assert.deepEqual(wakes(calls), []);
  assert.equal(store.events(TASK).length, 1);
});

test('a ci watch whose summary the board does not apply falls back to the usual note and wake, in the same pass', async () => {
  const { store, pass, advance, answers, calls, state } = setup();
  state.settleApplies = false;
  store.write(ciWithSummary());
  answerPassingCi(answers);
  advance(30_000);
  await pass();
  advance(30_000);
  await pass();
  assert.equal(calls.length, 3);
  assert.ok(calls[0]?.startsWith(`settle ${TASK}`));
  assert.ok(calls[1]?.startsWith(`note ${TASK}: ${WATCH_MARKER} "ci" reported.`));
  assert.equal(calls[2], `wake ${TASK}: ${WAKE_MARKER} watch "ci" reported.`);
  assert.equal(store.events(TASK)[0]?.event.settled, undefined);
});

test('a ci watch whose settling throws falls back to the usual note and wake', async () => {
  const { store, pass, advance, answers, calls, state } = setup();
  state.failSettle = true;
  store.write(ciWithSummary());
  answerPassingCi(answers);
  advance(30_000);
  await pass();
  advance(30_000);
  await pass();
  assert.deepEqual(
    calls.map((call) => call.split(' ')[0]),
    ['settle', 'note', 'wake'],
  );
});

test('a ci watch with a summary whose checks fail reports and wakes as always', async () => {
  const { store, pass, advance, answers, calls } = setup();
  store.write(ciWithSummary());
  answers.set(ciViewCommand(PR), () => commandResult(0, JSON.stringify({ url: PR, headRefOid: HEAD, state: 'OPEN' })));
  answers.set(ciChecksCommand(PR, false), () =>
    commandResult(0, JSON.stringify([{ name: 'build', bucket: 'fail', link: '' }])),
  );
  advance(30_000);
  await pass();
  assert.deepEqual(
    calls.map((call) => call.split(' ')[0]),
    ['note', 'wake'],
  );
  assert.equal(store.events(TASK)[0]?.event.settled, undefined);
});

test('a settled event left in the spool never wakes the task, also when its run is gone', async () => {
  const { store, pass, calls, alive } = setup();
  store.writeEvent({
    id: 'e1b2c3d4e5f60718',
    task: TASK,
    name: 'ci',
    at: new Date(START).toISOString(),
    kind: 'event',
    text: 'passed',
    settled: { status: 'needs-me' },
  });
  store.markLive(TASK, 99);
  alive.add(99);
  await pass();
  alive.clear();
  await pass();
  assert.deepEqual(calls, []);
});
