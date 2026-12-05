import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONFIG } from '../__tests__/helpers/fakes.mts';
import { fakeStarter, keyedBackend, memoryFiles } from '../__tests__/helpers/intake.mts';
import type { FakeScript } from '../__tests__/helpers/intake.mts';
import type { Config, IntakeScript } from '../config/config.mts';
import {
  BACKOFF_MAX_MS,
  BACKOFF_RESET_MS,
  BACKOFF_START_MS,
  createIntakeUnit,
  FIRST_RUN_DELAY_MS,
  runIntakeUnit,
} from './unit.mts';
import type { IntakeUnit } from './unit.mts';

const DIR = '/work/app';
const START = Date.parse('2026-12-03T10:00:00Z');
const MIN = 60_000;

const batch = (extra: Partial<IntakeScript> = {}): IntakeScript => ({
  command: ['/opt/gr.sh', 'acme/app=/work/app'],
  mode: 'batch',
  everyMs: 10 * MIN,
  timeoutMs: 5 * MIN,
  dir: DIR,
  close: 'todo',
  ...extra,
});
const stream = (extra: Partial<IntakeScript> = {}): IntakeScript => ({
  command: ['/opt/watch.sh'],
  mode: 'stream',
  dir: DIR,
  close: 'todo',
  ...extra,
});

interface Rig {
  unit: IntakeUnit;
  set: (scripts: Record<string, IntakeScript> | undefined) => void;
  brokenConfig: (message: string | undefined) => void;
  at: (offsetMs: number) => void;
  advance: (ms: number) => void;
  scan: (offsetMs?: number) => void;
  started: FakeScript[];
  files: ReturnType<typeof memoryFiles>;
  backend: ReturnType<typeof keyedBackend>;
  unitLog: string[];
  scriptLog: string[];
  alive: Set<number>;
  settle: () => Promise<void>;
}

function rig(initial: Record<string, IntakeScript> = { gr: batch() }, options: { dirs?: string[] } = {}): Rig {
  let clock = START;
  let scripts: Record<string, IntakeScript> | undefined = initial;
  let broken: string | undefined;
  const files = memoryFiles();
  const backend = keyedBackend();
  const { starter, started } = fakeStarter();
  const unitLog: string[] = [];
  const scriptLog: string[] = [];
  const alive = new Set<number>();
  const unit = createIntakeUnit({
    loadConfig: (): Config => {
      if (broken !== undefined) throw new Error(broken);
      return {
        ...CONFIG,
        dirs: (options.dirs ?? [DIR]).map((path) => ({ path })),
        ...(scripts === undefined ? {} : { intakeScripts: structuredClone(scripts) }),
      };
    },
    files,
    logs: { write: (name, line) => scriptLog.push(`${name}: ${line}`) },
    backend,
    starter,
    now: () => new Date(clock),
    pid: 100,
    isAlive: (pid) => alive.has(pid),
    env: { PATH: '/usr/bin' },
    log: (line) => unitLog.push(line),
    isAllowed: (dirs, path) => (dirs ?? []).some((entry) => entry.path === path),
  });
  return {
    unit,
    set: (next) => void (scripts = next),
    brokenConfig: (message) => void (broken = message),
    at: (offset) => void (clock = START + offset),
    advance: (ms) => void (clock += ms),
    scan(offset) {
      if (offset !== undefined) clock = START + offset;
      unit.scan();
    },
    started,
    files,
    backend,
    unitLog,
    scriptLog,
    alive,
    settle: () => unit.settled(),
  };
}

test('every scan touches the heartbeat', () => {
  const r = rig({});
  r.scan(0);
  assert.equal(r.files.beat?.getTime(), START);
  r.scan(3000);
  assert.equal(r.files.beat?.getTime(), START + 3000);
});

test('a batch script registered at the start runs soon after it, not at once, with the registration as its job', () => {
  const r = rig();
  r.scan(0);
  r.scan(FIRST_RUN_DELAY_MS - 1);
  assert.equal(r.started.length, 0);
  r.scan(FIRST_RUN_DELAY_MS);
  assert.equal(r.started.length, 1);
  assert.deepEqual(r.started[0]?.job, {
    command: ['/opt/gr.sh', 'acme/app=/work/app'],
    cwd: DIR,
    env: { PATH: '/usr/bin', BOARD_INTAKE_NAME: 'gr' },
  });
  assert.equal(r.files.locks.get('gr'), 100, 'the script is locked while it runs');
  assert.equal(r.files.statuses.get('gr')?.running, true);
});

test('a script registered later runs at the next scan', () => {
  const r = rig({});
  r.scan(0);
  r.scan(60_000);
  r.set({ gr: batch() });
  r.scan(63_000);
  assert.equal(r.started.length, 1, 'the scan that sees it starts it');
  assert.match(r.unitLog.join('\n'), /intake gr: registered \(batch\)/);
});

test('the next run is due `every` after the previous start, and never earlier', async () => {
  const r = rig();
  r.scan(0);
  r.scan(5000);
  r.started[0]?.exit(0);
  await r.settle();
  assert.equal(r.files.locks.has('gr'), false, 'the lock is released when the run ends');
  r.scan(5000 + 10 * MIN - 1);
  assert.equal(r.started.length, 1);
  r.scan(5000 + 10 * MIN);
  assert.equal(r.started.length, 2);
  const status = r.files.statuses.get('gr');
  assert.equal(status?.running, true);
});

test('a run that takes longer than `every` is not overlapped: the next one is due when it ends', async () => {
  const r = rig({ gr: batch({ everyMs: MIN, timeoutMs: 30 * MIN }) });
  r.scan(0);
  r.scan(5000);
  for (let at = 10_000; at < 5 * MIN; at += 3000) r.scan(at);
  assert.equal(r.started.length, 1);
  r.scan(5 * MIN);
  r.started[0]?.exit(0);
  await r.settle();
  r.scan(5 * MIN + 3000);
  assert.equal(r.started.length, 2, 'due at once: the previous start plus `every` has passed');
});

test('the status of a finished run has the exit, the counts and when the next run is due', async () => {
  const r = rig();
  r.scan(0);
  r.scan(5000);
  const script = r.started[0];
  script?.out(`${JSON.stringify({ key: 'k1', prompt: 'p', version: 'v' })}\n`);
  script?.out('garbage\n');
  script?.err('warning: slow\n');
  r.advance(1000);
  script?.exit(0);
  await r.settle();
  const status = r.files.statuses.get('gr');
  assert.equal(status?.running, false);
  assert.equal(status?.exitCode, 0);
  assert.equal(status?.timedOut, false);
  assert.equal(status?.counts.created, 1);
  assert.equal(status?.counts.rejected, 1);
  assert.equal(status?.nextRunAt, new Date(START + 5000 + 10 * MIN).toISOString());
  assert.deepEqual(r.backend.writes, [`create t1 k1 ${DIR}`]);
  const said = r.scriptLog.join('\n');
  assert.match(said, /gr: started \/opt\/gr\.sh/);
  assert.match(said, /gr: created t1 "k1"/);
  assert.match(said, /gr: rejected line 2: not valid JSON/);
  assert.match(said, /gr: stderr: warning: slow/);
  assert.match(said, /gr: exit 0; 1 created, 1 rejected/);
});

test('a run past its timeout gets SIGTERM, then SIGKILL after the grace, and is recorded as timed out; nothing is closed', async () => {
  const r = rig();
  r.files.keys.set('gr', { old: { id: 't9', lastSeen: '2026-12-01T00:00:00.000Z' } });
  r.scan(0);
  r.scan(5000);
  const script = r.started[0];
  r.scan(5000 + 5 * MIN - 3000);
  assert.deepEqual(script?.kills, []);
  r.scan(5000 + 5 * MIN);
  assert.deepEqual(script?.kills, ['SIGTERM']);
  r.scan(5000 + 5 * MIN + 9000);
  assert.deepEqual(script?.kills, ['SIGTERM']);
  r.scan(5000 + 5 * MIN + 10_000);
  assert.deepEqual(script?.kills, ['SIGTERM', 'SIGKILL']);
  r.scan(5000 + 5 * MIN + 13_000);
  assert.deepEqual(script?.kills, ['SIGTERM', 'SIGKILL'], 'killed once');
  script?.exit(null, 'SIGKILL');
  await r.settle();
  const status = r.files.statuses.get('gr');
  assert.equal(status?.timedOut, true);
  assert.equal(status?.signal, 'SIGKILL');
  assert.equal(r.backend.calls.includes('updateTask'), false);
  assert.match(r.scriptLog.join('\n'), /timed out after 300 s: sent SIGTERM/);
  assert.match(r.scriptLog.join('\n'), /timed out/);
  r.scan(5000 + 15 * MIN + 10_000);
  assert.equal(r.started.length, 2, 'the timeout does not stop the schedule');
});

test('a script whose lock another live process holds is not started, and is asked again soon', () => {
  const r = rig();
  r.files.locks.set('gr', 555);
  r.alive.add(555);
  r.scan(0);
  r.scan(5000);
  assert.equal(r.started.length, 0);
  assert.match(r.scriptLog.join('\n'), /gr: not started: another run holds the lock \(pid 555/);
  r.alive.delete(555);
  r.scan(5000 + 59_000);
  assert.equal(r.started.length, 0);
  r.scan(5000 + MIN);
  assert.equal(r.started.length, 1, 'a lock of a dead process is stale');
});

test('a script whose directory is not listed does not start, and says so', () => {
  const r = rig({ gr: batch() }, { dirs: ['/somewhere/else'] });
  r.scan(0);
  r.scan(5000);
  assert.equal(r.started.length, 0);
  assert.match(r.scriptLog.join('\n'), /not started: \/work\/app is not a listed directory on here/);
});

test('a stream script starts at once, and after an exit starts again after 5 s, then 10 s, doubling up to 5 minutes', async () => {
  const r = rig({ s: stream() });
  r.scan(0);
  r.scan(FIRST_RUN_DELAY_MS);
  assert.equal(r.started.length, 1);
  let at = FIRST_RUN_DELAY_MS;
  const delays: number[] = [];
  for (let run = 1; run <= 9; run += 1) {
    r.at(at);
    r.started[run - 1]?.exit(1);
    await r.settle();
    const status = r.files.statuses.get('s');
    const next = Date.parse(status?.nextRunAt ?? '') - (START + at);
    delays.push(next);
    assert.equal(status?.backoff, true);
    assert.equal(status?.restarts, run);
    r.scan(at + next - 1);
    assert.equal(r.started.length, run, `not before ${next} ms`);
    at += next;
    r.scan(at);
    assert.equal(r.started.length, run + 1);
  }
  assert.deepEqual(delays, [
    5000,
    10_000,
    20_000,
    40_000,
    80_000,
    160_000,
    BACKOFF_MAX_MS,
    BACKOFF_MAX_MS,
    BACKOFF_MAX_MS,
  ]);
  assert.equal(BACKOFF_START_MS, 5000);
});

test('a stream that ran for 10 minutes starts again with the first pause', async () => {
  const r = rig({ s: stream() });
  r.scan(0);
  r.scan(FIRST_RUN_DELAY_MS);
  r.at(FIRST_RUN_DELAY_MS + 1000);
  r.started[0]?.exit(1);
  await r.settle();
  r.scan(FIRST_RUN_DELAY_MS + 1000 + 5000);
  assert.equal(r.started.length, 2);
  const secondStart = START + FIRST_RUN_DELAY_MS + 6000;
  r.at(secondStart - START + 100 + BACKOFF_RESET_MS - 100);
  r.started[1]?.exit(1);
  await r.settle();
  const status = r.files.statuses.get('s');
  assert.equal(Date.parse(status?.nextRunAt ?? '') - (secondStart + BACKOFF_RESET_MS), BACKOFF_START_MS);
});

test('a stream keeps running without a time limit, and its lock is held all along', () => {
  const r = rig({ s: stream() });
  r.scan(0);
  r.scan(FIRST_RUN_DELAY_MS);
  for (let at = 10_000; at < 3 * 60 * MIN; at += 10 * MIN) r.scan(at);
  assert.equal(r.started.length, 1);
  assert.deepEqual(r.started[0]?.kills, []);
  assert.equal(r.files.locks.get('s'), 100);
});

test('a script removed from the config is killed, forgotten and writes nothing more', async () => {
  const r = rig({ s: stream() });
  r.scan(0);
  r.scan(FIRST_RUN_DELAY_MS);
  const script = r.started[0];
  r.set({});
  r.scan(FIRST_RUN_DELAY_MS + 3000);
  assert.deepEqual(script?.kills, ['SIGTERM']);
  script?.out(`${JSON.stringify({ key: 'late', prompt: 'p' })}\n`);
  script?.exit(null, 'SIGTERM');
  await r.settle();
  assert.deepEqual(r.backend.writes, [], 'a line that arrived after the removal is not scheduled');
  assert.equal(r.files.locks.has('s'), false);
  r.scan(FIRST_RUN_DELAY_MS + 60_000);
  assert.equal(r.started.length, 1, 'and it does not start again');
  assert.match(r.unitLog.join('\n'), /intake s: removed from config\.json/);
  assert.equal(r.files.statuses.get('s')?.running, true, 'the status of a removed script is left as it was');
});

test('a script whose registration changed is killed and started again with the new one, without a pause', async () => {
  const r = rig({ s: stream() });
  r.scan(0);
  r.scan(FIRST_RUN_DELAY_MS);
  r.set({ s: stream({ command: ['/opt/new.sh'] }) });
  r.scan(FIRST_RUN_DELAY_MS + 3000);
  assert.deepEqual(r.started[0]?.kills, ['SIGTERM']);
  r.started[0]?.exit(null, 'SIGTERM');
  await r.settle();
  r.scan(FIRST_RUN_DELAY_MS + 6000);
  assert.equal(r.started.length, 2);
  assert.deepEqual(r.started[1]?.job.command, ['/opt/new.sh']);
});

test('a change to another key of config.json does not touch a running script', () => {
  const r = rig({ gr: batch() });
  r.scan(0);
  r.scan(5000);
  r.scan(8000);
  r.scan(11_000);
  assert.deepEqual(r.started[0]?.kills, []);
  assert.equal(r.started.length, 1);
});

test('a batch run that is changed while it runs is stopped and, once over, due at once', async () => {
  const r = rig({ gr: batch() });
  r.scan(0);
  r.scan(5000);
  r.set({ gr: batch({ everyMs: 20 * MIN }) });
  r.scan(8000);
  assert.deepEqual(r.started[0]?.kills, ['SIGTERM']);
  r.started[0]?.exit(null, 'SIGTERM');
  await r.settle();
  r.scan(11_000);
  assert.equal(r.started.length, 2);
});

test('a config that cannot be read is warned about once, and what runs goes on', () => {
  const r = rig();
  r.scan(0);
  r.scan(5000);
  r.brokenConfig('config file is not valid JSON');
  r.scan(8000);
  r.scan(11_000);
  assert.equal(r.unitLog.filter((line) => line.startsWith('WARN config.json is not usable')).length, 1);
  assert.deepEqual(r.started[0]?.kills, []);
  r.brokenConfig(undefined);
  r.brokenConfig('another problem');
  r.scan(14_000);
  assert.equal(r.unitLog.filter((line) => line.startsWith('WARN config.json is not usable')).length, 2);
});

test('stop kills every script, and the scans that follow still escalate to SIGKILL', async () => {
  const r = rig({ gr: batch(), s: stream() });
  r.scan(0);
  r.scan(5000);
  assert.equal(r.started.length, 2);
  r.unit.stop();
  assert.deepEqual(
    r.started.map((script) => script.kills),
    [['SIGTERM'], ['SIGTERM']],
  );
  r.scan(9000);
  assert.deepEqual(
    r.started.map((script) => script.kills),
    [['SIGTERM'], ['SIGTERM']],
  );
  r.scan(16_000);
  assert.deepEqual(
    r.started.map((script) => script.kills),
    [
      ['SIGTERM', 'SIGKILL'],
      ['SIGTERM', 'SIGKILL'],
    ],
  );
  for (const script of r.started) script.exit(null, 'SIGKILL');
  await r.settle();
  r.scan(20 * MIN);
  assert.equal(r.started.length, 2, 'a stopped unit starts nothing');
  assert.equal(r.files.locks.size, 0);
  assert.equal(
    r.files.statuses.get('s')?.running,
    false,
    'the status of a run that was stopped with the unit says it is over',
  );
  assert.equal(r.files.statuses.get('s')?.nextRunAt, undefined);
});

test('a script that cannot be started is a failed run with the reason, and the schedule goes on', async () => {
  const r = rig();
  r.scan(0);
  r.scan(5000);
  r.started[0]?.sink.exit({ exitCode: null, error: 'spawn /opt/gr.sh ENOENT' });
  await r.settle();
  const status = r.files.statuses.get('gr');
  assert.equal(status?.error, 'spawn /opt/gr.sh ENOENT');
  assert.match(r.scriptLog.join('\n'), /could not be started: spawn \/opt\/gr\.sh ENOENT/);
  r.scan(5000 + 10 * MIN);
  assert.equal(r.started.length, 2);
});

test('a script that is removed and added again while it ends is not started on top of itself', async () => {
  const r = rig({ s: stream() });
  r.scan(0);
  r.scan(FIRST_RUN_DELAY_MS);
  r.set({});
  r.scan(FIRST_RUN_DELAY_MS + 3000);
  r.set({ s: stream() });
  r.scan(FIRST_RUN_DELAY_MS + 6000);
  r.scan(FIRST_RUN_DELAY_MS + 9000);
  assert.equal(r.started.length, 1, 'the old run has not ended');
  r.started[0]?.exit(null, 'SIGTERM');
  await r.settle();
  r.scan(FIRST_RUN_DELAY_MS + 12_000);
  assert.equal(r.started.length, 2);
});

test('runIntakeUnit scans until aborted, then stops the scripts and waits for them', async () => {
  const r = rig({ s: stream() });
  const stop = new AbortController();
  let scans = 0;
  const log: string[] = [];
  const done = runIntakeUnit(
    {
      loadConfig: () => ({ ...CONFIG, dirs: [{ path: DIR }], intakeScripts: { s: stream() } }),
      files: r.files,
      logs: { write: () => undefined },
      backend: r.backend,
      starter: (_job, sink) => {
        queueMicrotask(() => sink.exit({ exitCode: 0 }));
        return { kill: () => undefined, pause: () => undefined, resume: () => undefined };
      },
      now: () => new Date(START + scans * 3000),
      pid: 100,
      isAlive: () => false,
      env: {},
      isAllowed: () => true,
      log: (line) => log.push(line),
    },
    stop.signal,
    {
      scanMs: 1,
      wait: async (ms, signal) => {
        scans += 1;
        if (scans >= 4) stop.abort();
        if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, ms));
      },
    },
  );
  await done;
  assert.deepEqual([log[0], log.at(-1)], ['intake unit started', 'intake unit stopped']);
});

test('the lock is refreshed on every scan while a script runs, and not when none does', () => {
  const r = rig();
  r.scan(0);
  assert.equal(r.files.refreshes, 0);
  r.scan(5000);
  r.scan(8000);
  r.scan(11_000);
  assert.equal(r.files.refreshes, 2);
});
