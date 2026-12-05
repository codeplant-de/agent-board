import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Task } from '@agent-board/shared';
import { BackendError } from '../backend/backend.mts';
import { CONFIG, task } from '../__tests__/helpers/fakes.mts';
import { boardDown, keyedBackend, memoryFiles } from '../__tests__/helpers/intake.mts';
import type { KeyedBackend, MemoryFiles } from '../__tests__/helpers/intake.mts';
import type { IntakeScript } from '../config/config.mts';
import type { RunCounts } from './files.mts';
import { createPipeline } from './pipeline.mts';
import type { IntakePipeline, RunEnd } from './pipeline.mts';

const URL1 = 'https://github.com/o/r/pull/1';
const URL2 = 'https://github.com/o/r/pull/2';
const URL3 = 'https://github.com/o/r/pull/3';
const NOW = new Date('2026-12-03T10:00:00Z');
const DIR = '/work/app';

const schedule = (key: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ key, prompt: `/review-pr ${key}`, version: 'v1', ...extra });

interface Harness {
  pipeline: IntakePipeline;
  backend: KeyedBackend;
  files: MemoryFiles;
  logs: string[];
  feed: (...lines: string[]) => Promise<void>;
  finish: (end?: Partial<RunEnd>) => ReturnType<IntakePipeline['finish']>;
}

function harness(
  options: {
    script?: Partial<IntakeScript>;
    tasks?: Task[];
    known?: Record<string, string>;
    dirs?: string[];
    agents?: string[];
    dryRun?: boolean;
  } = {},
): Harness {
  const script: IntakeScript = {
    command: ['/bin/true'],
    mode: 'batch',
    everyMs: 600_000,
    timeoutMs: 300_000,
    dir: DIR,
    close: 'todo',
    ...options.script,
  };
  const backend = keyedBackend(options.tasks ?? []);
  const files = memoryFiles();
  files.keys.set(
    'gr',
    Object.fromEntries(
      Object.entries(options.known ?? {}).map(([key, id]) => [key, { id, lastSeen: '2026-12-01T00:00:00.000Z' }]),
    ),
  );
  const logs: string[] = [];
  const dirs = options.dirs ?? [DIR, '/work/other'];
  const pipeline = createPipeline({
    name: 'gr',
    script,
    config: () => ({
      ...CONFIG,
      dirs: dirs.map((path) => ({ path })),
      agents: Object.fromEntries(
        (options.agents ?? ['reviewer']).map((name) => [
          name,
          { description: 'd', tools: ['Read'], allowedTools: [], disallowedTools: [], env: [], mcpServers: [] },
        ]),
      ),
    }),
    backend,
    files,
    now: () => NOW,
    log: (line) => logs.push(line),
    isAllowed: (list, path) => (list ?? []).some((entry) => entry.path === path),
    ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
  });
  return {
    pipeline,
    backend,
    files,
    logs,
    async feed(...lines) {
      for (const line of lines) pipeline.line(line);
      await pipeline.idle();
    },
    finish: (end = {}) => pipeline.finish({ exitCode: 0, timedOut: false, ...end }),
  };
}

const keysOf = (h: Harness): string[] => Object.keys(h.files.keys.get('gr') ?? {}).sort();
const todo = (id: string, extra: Partial<Task> = {}): Task => task({ id, status: 'todo', ...extra });

test('a schedule line goes through board schedule --key: the key, the directory of the script and the version', async () => {
  const h = harness();
  await h.feed(schedule(URL1, { title: 'T', agent: 'reviewer', lane: 'reviews' }));
  assert.deepEqual(h.backend.writes, [`create t1 ${URL1} ${DIR}`]);
  assert.equal(h.backend.tasks[0]?.agent, 'reviewer');
  assert.deepEqual(h.pipeline.counts(), {
    created: 1,
    requeued: 0,
    rescheduled: 0,
    superseded: 0,
    exists: 0,
    kept: 0,
    closed: 0,
    rejected: 0,
    failed: 0,
  });
  assert.deepEqual(h.logs, [`created t1 ${JSON.stringify(URL1)}`]);
  assert.deepEqual(h.files.keys.get('gr'), { [URL1]: { id: 't1', lastSeen: NOW.toISOString() } });
});

test('the same key again finds the task: exists with its reason, and the task is remembered', async () => {
  const h = harness();
  await h.feed(schedule(URL1), schedule(URL1));
  assert.equal(h.pipeline.counts().created, 1);
  assert.equal(h.pipeline.counts().exists, 1);
  assert.equal(h.logs[1], `exists t1 ${JSON.stringify(URL1)} (same-version)`);
});

test('a new version of a task that waits in Needs me requeues it', async () => {
  const h = harness();
  await h.feed(schedule(URL1));
  const made = h.backend.tasks[0];
  assert.ok(made);
  made.status = 'needs-me';
  await h.feed(schedule(URL1, { version: 'v2' }));
  assert.equal(h.pipeline.counts().requeued, 1);
  assert.match(h.logs.at(-1) ?? '', /^requeued t1 /);
});

test('with supersede a new version replaces a running task, and the result is counted as superseded', async () => {
  const h = harness();
  await h.feed(schedule(URL1));
  const made = h.backend.tasks[0];
  assert.ok(made);
  made.status = 'running';
  await h.feed(schedule(URL1, { version: 'v2' }));
  assert.equal(h.pipeline.counts().exists, 1);
  await h.feed(schedule(URL1, { version: 'v2', supersede: true }));
  assert.equal(h.pipeline.counts().superseded, 1);
  assert.ok(h.backend.writes.includes('supersede t1 (stopping): v2'), h.backend.writes.join('\n'));
  assert.match(h.logs.at(-1) ?? '', /^superseded t1 /);
});

test('a line can name another listed directory; one that is not listed or not absolute is rejected and the key is protected', async () => {
  const h = harness({ known: { [URL2]: 't2', [URL3]: 't3' }, tasks: [todo('t2'), todo('t3')] });
  await h.feed(
    schedule(URL1, { dir: '/work/other' }),
    schedule(URL2, { dir: '/elsewhere' }),
    schedule(URL3, { dir: 'relative' }),
  );
  assert.deepEqual(h.backend.writes, [`create t1 ${URL1} /work/other`]);
  assert.equal(h.pipeline.counts().rejected, 2);
  assert.match(h.logs[1] ?? '', /^rejected line 2: "dir" \/elsewhere is not a listed directory on here/);
  assert.match(h.logs[2] ?? '', /^rejected line 3: "dir" must be an absolute path/);
  await h.finish();
  assert.deepEqual(
    h.backend.writes.filter((w) => w.startsWith('status')),
    [],
    'a run with rejected lines closes nothing',
  );
});

test('an agent the config does not define is rejected before the board is asked', async () => {
  const h = harness();
  await h.feed(schedule(URL1, { agent: 'ghost' }));
  assert.equal(h.pipeline.counts().rejected, 1);
  assert.match(h.logs[0] ?? '', /rejected line 1: no agents\.ghost in config\.json/);
  assert.deepEqual(h.backend.calls, []);
});

test('a line that does not parse is rejected with its number and the reason, and the rest goes on', async () => {
  const h = harness();
  await h.feed('nonsense', schedule(URL1), '{"close": "a", "prompt": "p"}');
  assert.equal(h.pipeline.counts().created, 1);
  assert.equal(h.pipeline.counts().rejected, 2);
  assert.equal(h.logs[0], 'rejected line 1: not valid JSON');
  assert.match(h.logs[2] ?? '', /^rejected line 3: "close" stands alone/);
});

test('a line over the limit is a rejection too', async () => {
  const h = harness();
  h.pipeline.tooLong();
  await h.pipeline.idle();
  assert.deepEqual(h.logs, ['rejected line 1: longer than 64 KiB']);
  assert.equal(h.pipeline.counts().rejected, 1);
});

test('the log shows a script-controlled key without control characters, cut', async () => {
  const h = harness();
  await h.feed(schedule(`https://x/${'k'.repeat(400)}`));
  assert.ok((h.logs[0] ?? '').length < 300);
  const h2 = harness();
  await h2.feed(JSON.stringify({ close: 'bad\u001b[2J' }));
  await h2.feed(JSON.stringify({ keep: 'bad\u001b[2J' }));
  assert.ok(h2.logs.every((line) => !line.includes('\u001b')));
});

test('a board failure on one line is counted, logged and keeps the key; the next line still runs', async () => {
  const h = harness({ known: { [URL1]: 't9' }, tasks: [todo('t9')] });
  h.backend.failing.set('addTask', boardDown());
  await h.feed(schedule(URL1));
  h.backend.failing.delete('addTask');
  await h.feed(schedule(URL2));
  assert.equal(h.pipeline.counts().failed, 1);
  assert.equal(h.pipeline.counts().created, 1);
  assert.match(h.logs[0] ?? '', /^failed .*the board cannot be reached/);
  await h.finish();
  assert.deepEqual(keysOf(h), [URL1, URL2].sort(), 'the key of the failed call is kept, and is not closed');
  assert.deepEqual(
    h.backend.writes.filter((w) => w.startsWith('status')),
    [],
  );
});

test('keep protects a key from the snapshot without scheduling anything', async () => {
  const h = harness({ known: { [URL1]: 't1', [URL2]: 't2' }, tasks: [todo('t1'), todo('t2')] });
  await h.feed(JSON.stringify({ keep: URL1 }));
  assert.equal(h.pipeline.counts().kept, 1);
  const counts = await h.finish();
  assert.deepEqual(h.backend.writes, ['status t2 -> done']);
  assert.equal(counts.closed, 1);
  assert.deepEqual(keysOf(h), [URL1]);
  assert.equal(h.files.keys.get('gr')?.[URL1]?.lastSeen, NOW.toISOString(), 'a kept key counts as seen now');
});

test('a clean batch run closes the Todo tasks of keys it neither scheduled nor kept, with an expectation of Todo', async () => {
  const h = harness({
    known: { [URL1]: 't1', [URL2]: 't2', [URL3]: 't3' },
    tasks: [todo('t1'), todo('t2'), todo('t3')],
  });
  await h.feed(schedule(URL1));
  assert.equal(h.backend.tasks.find((t) => t.id === 't1')?.status, 'todo');
  await h.finish();
  assert.deepEqual(
    h.backend.writes.filter((w) => w.startsWith('status')),
    ['status t2 -> done', 'status t3 -> done'],
  );
  assert.deepEqual(
    h.logs.filter((line) => line.startsWith('closed')),
    [`closed t2 ${JSON.stringify(URL2)}`, `closed t3 ${JSON.stringify(URL3)}`],
  );
  assert.deepEqual(keysOf(h), [URL1]);
});

for (const [label, end] of [
  ['exits non-zero', { exitCode: 1 }],
  ['is killed by a signal', { exitCode: null }],
  ['times out', { exitCode: 0, timedOut: true }],
] as const) {
  test(`a batch run that ${label} closes nothing, and says why`, async () => {
    const h = harness({ known: { [URL2]: 't2' }, tasks: [todo('t2')] });
    await h.feed(schedule(URL1));
    await h.finish(end);
    assert.deepEqual(
      h.backend.writes.filter((w) => w.startsWith('status')),
      [],
    );
    assert.match(h.logs.at(-1) ?? '', /^nothing closed: the script /);
    assert.deepEqual(keysOf(h), [URL1, URL2].sort());
  });
}

test('a run with a rejected line closes nothing', async () => {
  const h = harness({ known: { [URL2]: 't2' }, tasks: [todo('t2')] });
  await h.feed('garbage');
  await h.finish();
  assert.deepEqual(h.backend.writes, []);
  assert.equal(h.logs.at(-1), 'nothing closed: 1 line was rejected');
});

test('when the Todo listing fails nothing is closed and the run counts as failed', async () => {
  const h = harness({ known: { [URL2]: 't2' }, tasks: [todo('t2')] });
  h.backend.failing.set('listTasks', boardDown());
  const counts = await h.finish();
  assert.equal(counts.failed, 1);
  assert.match(h.logs.at(-1) ?? '', /^cannot list the tasks, nothing closed: /);
  assert.deepEqual(keysOf(h), [URL2], 'the key stays');
});

test('only a task in Todo that starts fresh is closed: others are forgotten, with the reason', async () => {
  const known = { a: 'running', b: 'resume', c: 'needs', d: 'gone', e: 'done', f: 'closed' };
  const h = harness({
    known,
    tasks: [
      task({ id: 'running', status: 'running' }),
      todo('resume', { next: 'resume' }),
      task({ id: 'needs', status: 'needs-me' }),
      task({ id: 'done', status: 'done' }),
      todo('closed', { closed: true }),
    ],
  });
  const counts = await h.finish();
  assert.equal(counts.closed, 0);
  assert.deepEqual(h.backend.writes, []);
  assert.deepEqual(keysOf(h), []);
  const said = h.logs.join('\n');
  assert.match(said, /not closed running .*it is running/);
  assert.match(said, /not closed resume .*waits to resume/);
  assert.match(said, /not closed needs .*it is needs-me/);
  assert.match(said, /not closed gone .*it is gone/);
  assert.match(said, /not closed done .*it is done/);
  assert.match(said, /not closed closed .*it is gone/, 'a closed task is not in the listing');
});

test('a task that left Todo between the listing and the move (409) is forgotten, not counted as a failure', async () => {
  const h = harness({ known: { [URL2]: 't2' }, tasks: [todo('t2')] });
  h.backend.updateTask = async () => {
    throw new BackendError('the task is running, not todo', 409);
  };
  const counts = await h.finish();
  assert.equal(counts.failed, 0);
  assert.equal(counts.closed, 0);
  assert.match(h.logs.at(-1) ?? '', /left Todo since the listing; the key is forgotten/);
  assert.deepEqual(keysOf(h), []);
});

test('another failure of the move keeps the key and marks the run failed', async () => {
  const h = harness({ known: { [URL2]: 't2' }, tasks: [todo('t2')] });
  h.backend.updateTask = async () => {
    throw boardDown();
  };
  const counts = await h.finish();
  assert.equal(counts.failed, 1);
  assert.match(h.logs.at(-1) ?? '', /^failed to close t2 /);
  assert.deepEqual(keysOf(h), [URL2]);
});

test('an explicit close line closes the task now, and an unknown key is logged and ignored', async () => {
  const h = harness({ known: { [URL1]: 't1' }, tasks: [todo('t1')] });
  await h.feed(JSON.stringify({ close: URL1 }), JSON.stringify({ close: URL2 }));
  assert.deepEqual(h.backend.writes, ['status t1 -> done']);
  assert.equal(h.pipeline.counts().closed, 1);
  assert.equal(h.logs[1], `close ${JSON.stringify(URL2)} ignored: no task of this script has that key`);
  assert.deepEqual(keysOf(h), []);
  assert.deepEqual(h.backend.calls, ['getTask', 'updateTask']);
});

test('an explicit close of a task that is not in Todo, is closed, or is gone forgets the key', async () => {
  const h = harness({
    known: { [URL1]: 't1', [URL2]: 'gone', [URL3]: 't3' },
    tasks: [task({ id: 't1', status: 'running' }), todo('t3', { closed: true })],
  });
  await h.feed(JSON.stringify({ close: URL1 }), JSON.stringify({ close: URL2 }), JSON.stringify({ close: URL3 }));
  assert.deepEqual(h.backend.writes, []);
  assert.deepEqual(keysOf(h), []);
  assert.match(h.logs.join('\n'), /not closed t3 .*it is closed/);
  assert.equal(h.pipeline.counts().failed, 0);
});

test('an explicit close works in a stream script, and a stream never closes by snapshot', async () => {
  const h = harness({
    script: { mode: 'stream' },
    known: { [URL1]: 't1', [URL2]: 't2' },
    tasks: [todo('t1'), todo('t2')],
  });
  await h.feed(JSON.stringify({ close: URL1 }));
  await h.finish();
  assert.deepEqual(h.backend.writes, ['status t1 -> done']);
  assert.deepEqual(keysOf(h), [URL2]);
});

const OPEN = { close: 'open' } as const;
const notes = (h: Harness): string[] => h.backend.writes.filter((w) => w.startsWith('note'));

test('with close open a clean batch run closes whatever the task is doing, with an expectation of its status', async () => {
  const known = { a: 'todo1', b: 'resume', c: 'wait', d: 'needs', e: 'run' };
  const h = harness({
    script: OPEN,
    known,
    tasks: [
      todo('todo1'),
      todo('resume', { next: 'resume' }),
      task({ id: 'wait', status: 'waiting' }),
      task({ id: 'needs', status: 'needs-me' }),
      task({ id: 'run', status: 'running' }),
    ],
  });
  const counts = await h.finish();
  assert.deepEqual(
    h.backend.writes.filter((w) => w.startsWith('close')),
    ['close todo1', 'close resume', 'close wait', 'close needs', 'close run (stopping)'],
  );
  assert.equal(counts.closed, 4);
  assert.equal(notes(h).length, 5);
  assert.match(notes(h)[0] ?? '', /Closed: no longer listed by intake gr\./);
  assert.deepEqual(keysOf(h), ['e'], 'the running task stays remembered');
  assert.deepEqual(h.files.keys.get('gr')?.['e'], { id: 'run', lastSeen: '2026-12-01T00:00:00.000Z', closing: true });
  const said = h.logs.join('\n');
  assert.match(said, /closed todo1 "a"/);
  assert.match(said, /closed needs "d"/);
  assert.match(said, /closing run "e" \(stopping the run\)/);
});

test('with close open a running task is asked again until it is Done, noted once, and then forgotten', async () => {
  const h = harness({ script: OPEN, known: { a: 'run' }, tasks: [task({ id: 'run', status: 'running' })] });
  await h.finish();
  assert.equal(notes(h).length, 1);
  const nextRun = (): Promise<RunCounts> =>
    createPipeline({
      name: 'gr',
      script: { command: ['/bin/true'], mode: 'batch', everyMs: 600_000, timeoutMs: 300_000, dir: DIR, close: 'open' },
      config: () => CONFIG,
      backend: h.backend,
      files: h.files,
      now: () => NOW,
      log: (line) => h.logs.push(line),
    }).finish({ exitCode: 0, timedOut: false });
  await nextRun();
  assert.equal(notes(h).length, 1, 'no second note');
  assert.deepEqual(keysOf(h), ['a']);
  const found = h.backend.tasks[0];
  assert.ok(found);
  found.status = 'done';
  assert.equal((await nextRun()).closed, 1);
  assert.deepEqual(keysOf(h), []);
  assert.match(h.logs.at(-1) ?? '', /closed run "a" \(the run ended\)/);
});

test('with close open Backlog and Done are forgotten like before, and nothing is written', async () => {
  const h = harness({
    script: OPEN,
    known: { a: 'back', b: 'done', c: 'gone' },
    tasks: [task({ id: 'back', status: 'backlog' }), task({ id: 'done', status: 'done' })],
  });
  const counts = await h.finish();
  assert.equal(counts.closed, 0);
  assert.deepEqual(h.backend.writes, []);
  assert.deepEqual(keysOf(h), []);
  assert.match(h.logs.join('\n'), /not closed back .*it is backlog/);
});

test('with close open an explicit close line closes a task in Needs me, and a running one keeps its key', async () => {
  const h = harness({
    script: OPEN,
    known: { [URL1]: 't1', [URL2]: 't2' },
    tasks: [task({ id: 't1', status: 'needs-me' }), task({ id: 't2', status: 'running' })],
  });
  await h.feed(JSON.stringify({ close: URL1 }), JSON.stringify({ close: URL2 }));
  assert.deepEqual(
    h.backend.writes.filter((w) => w.startsWith('close')),
    ['close t1', 'close t2 (stopping)'],
  );
  assert.deepEqual(keysOf(h), [URL2]);
});

test('with close open a stream forgets the key of a running task at once: nothing would ever forget it later', async () => {
  const h = harness({
    script: { close: 'open', mode: 'stream' },
    known: { [URL1]: 't1' },
    tasks: [task({ id: 't1', status: 'running' })],
  });
  await h.feed(JSON.stringify({ close: URL1 }));
  assert.deepEqual(
    h.backend.writes.filter((w) => w.startsWith('close')),
    ['close t1 (stopping)'],
  );
  assert.deepEqual(keysOf(h), []);
  assert.match(h.logs.at(-1) ?? '', /^closing t1 .*\(stopping the run\)$/);
});

test('with close open a task that changed since the listing (409) keeps its key for the next run', async () => {
  const h = harness({ script: OPEN, known: { a: 't1' }, tasks: [todo('t1')] });
  h.backend.closeTask = async () => {
    throw new BackendError('the task is running, not todo', 409);
  };
  const counts = await h.finish();
  assert.equal(counts.failed, 0);
  assert.deepEqual(keysOf(h), ['a']);
  assert.match(h.logs.at(-1) ?? '', /changed since the listing; the key stays/);
});

test('with close open a server without task.close falls back to the Todo-only closing, and says so once', async () => {
  const h = harness({
    script: OPEN,
    known: { a: 't1', b: 't2', c: 't3' },
    tasks: [todo('t1'), task({ id: 't2', status: 'needs-me' }), todo('t3')],
  });
  h.backend.closeTask = async () => {
    throw Object.assign(new BackendError('the board server does not support closing a task yet'), {
      missingFeature: 'task.close',
    });
  };
  const counts = await h.finish();
  assert.equal(counts.closed, 2);
  assert.deepEqual(
    h.backend.writes.filter((w) => w.startsWith('status')),
    ['status t1 -> done', 'status t3 -> done'],
  );
  assert.equal(h.logs.filter((line) => line.includes('cannot close a task whatever it is doing')).length, 1);
  assert.match(h.logs.join('\n'), /not closed t2 .*it is needs-me/);
  assert.deepEqual(keysOf(h), []);
});

test('a close line in mode todo still leaves a running task alone', async () => {
  const h = harness({ known: { [URL1]: 't1' }, tasks: [task({ id: 't1', status: 'running' })] });
  await h.feed(JSON.stringify({ close: URL1 }));
  assert.deepEqual(h.backend.writes, []);
  assert.deepEqual(keysOf(h), []);
});

test('an explicit close line fails the run when the board cannot be read, and keeps the key', async () => {
  const h = harness({ known: { [URL1]: 't1' }, tasks: [todo('t1')] });
  h.backend.failing.set('getTask', boardDown());
  await h.feed(JSON.stringify({ close: URL1 }));
  assert.equal(h.pipeline.counts().failed, 1);
  assert.deepEqual(keysOf(h), [URL1]);
});

test('with close off nothing is remembered or closed, and a close line says it is ignored', async () => {
  const h = harness({ script: { close: false }, known: { [URL2]: 't2' }, tasks: [todo('t2')] });
  await h.feed(schedule(URL1), JSON.stringify({ close: URL2 }));
  await h.finish();
  assert.equal(h.files.keyWrites, 0);
  assert.deepEqual(h.backend.writes, [`create t1 ${URL1} ${DIR}`]);
  assert.match(h.logs[1] ?? '', /ignored: close is off for this script/);
});

test('a stopped run (unit stop, registration removed) writes and closes nothing more', async () => {
  const h = harness({ known: { [URL2]: 't2' }, tasks: [todo('t2')] });
  await h.feed(schedule(URL1));
  const writes = h.files.keyWrites;
  h.pipeline.abandon();
  h.pipeline.line(schedule(URL3));
  await h.finish({ exitCode: null, aborted: true });
  assert.equal(h.files.keyWrites, writes);
  assert.deepEqual(h.backend.writes, [`create t1 ${URL1} ${DIR}`]);
});

test('a dry run keeps no key state, and the dry backend is what prints the writes', async () => {
  const h = harness({ dryRun: true, known: { [URL2]: 't2' }, tasks: [todo('t2')] });
  await h.feed(schedule(URL1));
  await h.finish();
  assert.equal(h.files.keyWrites, 0);
  assert.equal(h.pipeline.counts().closed, 1);
});

test('lines are handled one at a time, in order, and idle resolves when the queue is empty', async () => {
  const h = harness();
  const seen: string[] = [];
  const original = h.backend.addTask;
  h.backend.addTask = async (draft) => {
    seen.push(`start ${draft.dedupeKey}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const result = await original(draft);
    seen.push(`end ${draft.dedupeKey}`);
    return result;
  };
  for (const key of [URL1, URL2, URL3]) h.pipeline.line(schedule(key));
  assert.equal(h.pipeline.backlog(), 3);
  await h.pipeline.idle();
  assert.equal(h.pipeline.backlog(), 0);
  assert.deepEqual(
    seen,
    [URL1, URL2, URL3].flatMap((key) => [`start ${key}`, `end ${key}`]),
  );
});

test('keys that are object property names are keys like any other', async () => {
  const h = harness({ tasks: [todo('t9')] });
  await h.feed(schedule('__proto__'), schedule('constructor'), JSON.stringify({ keep: 'toString' }));
  assert.equal(h.pipeline.counts().created, 2);
  assert.deepEqual(keysOf(h), ['__proto__', 'constructor', 'toString'].filter((key) => key !== 'toString').sort());
  const again = harness({ known: {}, tasks: [] });
  await again.feed(JSON.stringify({ close: 'constructor' }), JSON.stringify({ close: '__proto__' }));
  assert.equal(again.pipeline.counts().failed, 0);
  assert.match(again.logs[0] ?? '', /no task of this script has that key/);
});

test("keys written for another command are not this script's: nothing is closed after a replace", async () => {
  const h = harness({ tasks: [todo('t2')] });
  h.files.identities.set('gr', 'another command');
  h.files.keys.set('gr', { [URL2]: { id: 't2', lastSeen: '2026-12-01T00:00:00.000Z' } });
  const again = createPipeline({
    name: 'gr',
    script: { command: ['/bin/true'], mode: 'batch', everyMs: 600_000, timeoutMs: 300_000, dir: DIR, close: 'todo' },
    config: () => ({ ...CONFIG, dirs: [{ path: DIR }] }),
    backend: h.backend,
    files: h.files,
    now: () => NOW,
    log: () => undefined,
    isAllowed: () => true,
  });
  await again.finish({ exitCode: 0, timedOut: false });
  assert.deepEqual(h.backend.writes, []);
});
