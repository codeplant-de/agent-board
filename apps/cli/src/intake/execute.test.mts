import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONFIG } from '../__tests__/helpers/fakes.mts';
import { fakeStarter, keyedBackend, memoryFiles } from '../__tests__/helpers/intake.mts';
import type { IntakeScript } from '../config/config.mts';
import { startRun } from './execute.mts';
import { createPipeline } from './pipeline.mts';

const script: IntakeScript = {
  command: ['/opt/x'],
  mode: 'batch',
  everyMs: 600_000,
  timeoutMs: 60_000,
  dir: '/work',
  close: true,
};

function setup(overrides: Partial<IntakeScript> = {}) {
  const backend = keyedBackend();
  const logs: string[] = [];
  let clock = 0;
  const { starter, started } = fakeStarter();
  const registered = { ...script, ...overrides };
  const pipeline = createPipeline({
    name: 'x',
    script: registered,
    config: () => ({ ...CONFIG, dirs: [{ path: '/work' }] }),
    backend,
    files: memoryFiles(),
    now: () => new Date(clock),
    log: (line) => logs.push(line),
    isAllowed: () => true,
  });
  const run = startRun({
    name: 'x',
    script: registered,
    pipeline,
    starter,
    now: () => new Date(clock),
    env: {},
    log: (line) => logs.push(line),
  });
  return { run, pipeline, started, logs, advance: (ms: number) => void (clock += ms), backend };
}

test('a script that prints faster than the board answers is paused, and a line is never lost', async () => {
  const { started, pipeline, backend } = setup();
  const lines = Array.from({ length: 300 }, (_, n) => `${JSON.stringify({ key: `k${n}`, prompt: 'p' })}\n`).join('');
  started[0]?.out(lines);
  assert.equal(started[0]?.paused, 1);
  await pipeline.idle();
  assert.equal(backend.byKey.size, 300);
});

test('tick does nothing before the timeout; a stream has no timeout at all', () => {
  const batch = setup();
  batch.advance(59_000);
  batch.run.tick();
  assert.deepEqual(batch.started[0]?.kills, []);
  const stream = setup({ mode: 'stream' });
  stream.advance(10 * 60 * 60_000);
  stream.run.tick();
  assert.deepEqual(stream.started[0]?.kills, []);
});

test('stop is signalled once, and a stop after the exit does nothing', async () => {
  const { run, started } = setup();
  run.stop('shutdown');
  run.stop('removed');
  assert.deepEqual(started[0]?.kills, ['SIGTERM']);
  started[0]?.exit(null, 'SIGTERM');
  const result = await run.done;
  assert.equal(result.stopped, 'shutdown');
  run.stop('changed');
  assert.deepEqual(started[0]?.kills, ['SIGTERM']);
});

test('a stderr line is logged as the script printed it, without control characters, and an over-long one is cut', () => {
  const { started, logs } = setup();
  started[0]?.err(`warn\u001b[2J\n${'e'.repeat(5000)}\n`);
  assert.ok(logs[0]?.startsWith('stderr: warn'));
  assert.ok(!logs[0]?.includes('\u001b'));
  assert.ok((logs[1]?.length ?? 0) < 1100);
});
