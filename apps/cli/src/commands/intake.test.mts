import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ReportedFailure, UsageError } from '../cli.mts';
import type { LinkingContext } from '../cli.mts';
import { loadConfig } from '../config/config.mts';
import { createIntakeFiles, scriptIdentity } from '../intake/files.mts';
import { fakeStarter, keyedBackend } from '../__tests__/helpers/intake.mts';
import type { FakeScript } from '../__tests__/helpers/intake.mts';
import { linkTo, task } from '../__tests__/helpers/fakes.mts';
import { runBoard } from './program.mts';
import { interruptSignals } from './register-intake.mts';
import type { ProgramOptions } from './program-shared.mts';

interface Fixture {
  root: string;
  app: string;
  other: string;
  configFile: string;
  stateDir: string;
  config: () => Record<string, unknown>;
  writeConfig: (extra: Record<string, unknown>) => void;
  backend: ReturnType<typeof keyedBackend>;
  started: FakeScript[];
  printed: string[];
  go: (argv: string[], overrides?: ProgramOptions) => Promise<void>;
  files: ReturnType<typeof createIntakeFiles>;
}

function fixture(context: TestContext, extra: Record<string, unknown> = {}, cwd?: string): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'board-intake-cmd-')));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const other = join(root, 'other');
  mkdirSync(app);
  mkdirSync(other);
  mkdirSync(join(root, 'config'));
  const configFile = join(root, 'config', 'config.json');
  const stateDir = join(root, 'state');
  const writeConfig = (more: Record<string, unknown>): void =>
    writeFileSync(
      configFile,
      `${JSON.stringify({ machine: 'here', defaultCwd: root, dirs: { [app]: {}, [other]: {} }, ...more }, null, 2)}\n`,
    );
  writeConfig(extra);
  const backend = keyedBackend();
  const { starter, started } = fakeStarter();
  const printed: string[] = [];
  const makeContext = (dryRun: boolean): LinkingContext => ({
    get config() {
      return loadConfig(configFile);
    },
    backend,
    dryRun,
    taskLink: linkTo,
    print: (line) => printed.push(line),
  });
  const env = { AGENT_BOARD_CONFIG_DIR: join(root, 'config'), AGENT_BOARD_STATE_DIR: stateDir };
  return {
    root,
    app,
    other,
    configFile,
    stateDir,
    config: () => JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>,
    writeConfig,
    backend,
    started,
    printed,
    files: createIntakeFiles(join(stateDir, 'intake')),
    go: (argv, overrides = {}) =>
      runBoard(argv, {
        env,
        context: makeContext,
        writeOut: (text) => printed.push(text.trimEnd()),
        writeErr: (text) => printed.push(text.trimEnd()),
        cwd: cwd ?? app,
        now: () => new Date('2026-12-03T10:00:00Z'),
        intake: {
          starter,
          every: () => () => undefined,
          onInterrupt: () => () => undefined,
          pid: 4242,
          isAlive: () => false,
        },
        ...overrides,
      }),
  };
}

const ident = (command: string[], dir = '/work/app'): string => scriptIdentity({ command, dir });
const said = (fx: Fixture): string => fx.printed.join('\n');
const scripts = (fx: Fixture): Record<string, Record<string, unknown>> =>
  (fx.config()['intakeScripts'] ?? {}) as Record<string, Record<string, unknown>>;

test('list says so when nothing is registered, and add registers a batch script in the current directory', async (context) => {
  const fx = fixture(context);
  await fx.go(['intake']);
  assert.match(said(fx), /no intake scripts are registered; "board intake add/);
  fx.printed.length = 0;
  await fx.go(['intake', 'add', 'github-reviews', '--every', '10m', '--', '/opt/gr.sh', 'acme/app=/work/app']);
  assert.deepEqual(scripts(fx), {
    'github-reviews': { command: ['/opt/gr.sh', 'acme/app=/work/app'], mode: 'batch', every: '10m', dir: fx.app },
  });
  assert.match(said(fx), /added github-reviews: every 10m, /);
});

test('add keeps every other key of config.json, in place', async (context) => {
  const fx = fixture(context, { autoUpdate: 'never', zzz: [1, { x: null }] });
  const before = fx.config();
  await fx.go(['intake', 'add', 'a', '--every', '1h', '--', 'x']);
  const after = fx.config();
  assert.deepEqual(Object.keys(after), [...Object.keys(before), 'intakeScripts']);
  for (const [key, value] of Object.entries(before)) assert.deepEqual(after[key], value, key);
});

test('add takes --close todo or open, and refuses another mode', async (context) => {
  const fx = fixture(context);
  await fx.go(['intake', 'add', 'reviews', '--every', '10m', '--close', 'open', '--', 'reviews.sh']);
  await fx.go(['intake', 'add', 'plain', '--every', '10m', '--close', 'todo', '--', 'plain.sh']);
  assert.equal(scripts(fx)['reviews']?.['close'], 'open');
  assert.equal(scripts(fx)['plain']?.['close'], undefined);
  await assert.rejects(
    fx.go(['intake', 'add', 'bad', '--every', '10m', '--close', 'all', '--', 'bad.sh']),
    /--close takes todo or open, not "all"/,
  );
  await fx.go(['intake', 'list']);
  assert.match(fx.printed.join(''), /reviews .*close open/);
});

test('add takes --stream, --timeout, --dir with ~ and --no-close, and the command may hold flags after --', async (context) => {
  const fx = fixture(context);
  await fx.go([
    'intake',
    'add',
    'inbox',
    '--stream',
    '--dir',
    fx.other,
    '--no-close',
    '--',
    '/opt/watch.sh',
    '--verbose',
    '-x',
  ]);
  await fx.go(['intake', 'add', 'nightly', '--every', '1d', '--timeout', '30m', '--', 'nightly.sh']);
  assert.deepEqual(scripts(fx)['inbox'], {
    command: ['/opt/watch.sh', '--verbose', '-x'],
    mode: 'stream',
    dir: fx.other,
    close: false,
  });
  assert.deepEqual(scripts(fx)['nightly'], {
    command: ['nightly.sh'],
    mode: 'batch',
    every: '1d',
    timeout: '30m',
    dir: fx.app,
  });
  const savedHome = process.env['HOME'];
  context.after(() => void (process.env['HOME'] = savedHome));
  process.env['HOME'] = fx.root;
  await fx.go(['intake', 'add', 'h', '--every', '5m', '--dir', '~/app', '--', 'x']);
  assert.equal(scripts(fx)['h']?.['dir'], fx.app, '~ is the home directory');
});

test('add refuses what is wrong, and says what to do', async (context) => {
  const fx = fixture(context);
  const refuse = (argv: string[], message: RegExp): Promise<void> =>
    assert.rejects(
      fx.go(['intake', ...argv]),
      (error) => error instanceof UsageError && message.test(error.message),
      argv.join(' '),
    );
  await refuse(['add'], /takes a name/);
  await refuse(['add', 'Bad Name', '--every', '10m', '--', 'x'], /not a script name/);
  await refuse(['add', 'a', '--every', '10m'], /needs the command after --/);
  await refuse(['add', 'a', '--', 'x'], /exactly one of --every <duration> and --stream/);
  await refuse(['add', 'a', '--every', '10m', '--stream', '--', 'x'], /exactly one of/);
  await refuse(['add', 'a', '--stream', '--timeout', '5m', '--', 'x'], /--timeout belongs to a batch script/);
  await refuse(['add', 'a', '--every', '30s', '--', 'x'], /--every: .*not a duration/);
  await refuse(['add', 'a', '--every', '10m', '--timeout', 'x', '--', 'x'], /--timeout: .*not a duration/);
  await refuse(
    ['add', 'a', '--every', '10m', '--dir', join(fx.root, 'nope'), '--', 'x'],
    /is not an existing directory/,
  );
  const unlisted = join(fx.root, 'unlisted');
  mkdirSync(unlisted);
  await refuse(
    ['add', 'a', '--every', '10m', '--dir', unlisted, '--', 'x'],
    /not a listed directory on here.*board dirs add .*unlisted/,
  );
  await refuse(['list', 'x'], /takes no name/);
  await refuse(['frobnicate'], /takes nothing, or list, add, rm or run/);
  await refuse(['rm', 'a', 'b'], /takes one name/);
  await refuse(['list', '--every', '5m'], /belong to add/);
  await refuse(['list', '--json', '--no-close'], /belong to add/);
  await refuse(['rm', 'a', '--json'], /--json belongs to list/);
  assert.deepEqual(scripts(fx), {}, 'nothing was written');
});

test('add refuses a registered name unless --replace, which keeps the other scripts', async (context) => {
  const fx = fixture(context);
  await fx.go(['intake', 'add', 'a', '--every', '10m', '--', 'x']);
  await fx.go(['intake', 'add', 'b', '--every', '10m', '--', 'y']);
  await assert.rejects(
    fx.go(['intake', 'add', 'a', '--every', '20m', '--', 'z']),
    /registered already; --replace changes it/,
  );
  await fx.go(['intake', 'add', 'a', '--every', '20m', '--replace', '--', 'z']);
  assert.deepEqual(Object.keys(scripts(fx)), ['a', 'b']);
  assert.deepEqual(scripts(fx)['a'], { command: ['z'], mode: 'batch', every: '20m', dir: fx.app });
  assert.match(said(fx), /replaced a: every 20m/);
});

test('add warns when the intake unit does not run, and not when its heartbeat is fresh', async (context) => {
  const fx = fixture(context);
  await fx.go(['intake', 'add', 'a', '--every', '10m', '--', 'x']);
  assert.match(said(fx), /note: the intake unit is not running.*board setup --enable/);
  fx.printed.length = 0;
  fx.files.touchHeartbeat(new Date('2026-12-03T09:59:50Z'));
  await fx.go(['intake', 'add', 'b', '--every', '10m', '--', 'x']);
  assert.ok(!said(fx).includes('note:'));
  fx.printed.length = 0;
  fx.files.touchHeartbeat(new Date('2026-12-03T09:50:00Z'));
  await fx.go(['intake', 'add', 'c', '--every', '10m', '--', 'x']);
  assert.match(said(fx), /note: the intake unit is not running/);
});

test('add with --dry-run prints what it would do and writes nothing', async (context) => {
  const fx = fixture(context);
  await fx.go(['intake', 'add', '--dry-run', 'a', '--every', '10m', '--', 'x']);
  await fx.go(['--dry-run', 'intake', 'add', 'b', '--every', '10m', '--', 'x']);
  assert.match(said(fx), /DRY added a: every 10m/);
  assert.match(said(fx), /DRY added b: every 10m/);
  assert.deepEqual(scripts(fx), {});
});

test('list shows the script, its last run and the next, and --json prints the same as data', async (context) => {
  const fx = fixture(context, {
    intakeScripts: {
      gr: { command: ['/opt/gr.sh', 'a b'], mode: 'batch', every: '10m', dir: '/work/app' },
      inbox: { command: ['/opt/watch.sh'], mode: 'stream', dir: '/work/app', close: false },
      fresh: { command: ['x'], mode: 'batch', every: '1h', timeout: '2m', dir: '/work/app' },
    },
  });
  fx.files.writeStatus('gr', {
    mode: 'batch',
    startedAt: '2026-12-03T09:50:00.000Z',
    endedAt: '2026-12-03T09:50:05.000Z',
    running: false,
    exitCode: 0,
    timedOut: false,
    counts: {
      created: 2,
      requeued: 0,
      rescheduled: 0,
      superseded: 0,
      exists: 5,
      kept: 1,
      closed: 0,
      rejected: 0,
      failed: 0,
    },
    restarts: 0,
    nextRunAt: '2026-12-03T10:00:00.000Z',
  });
  fx.files.writeStatus('inbox', {
    mode: 'stream',
    startedAt: '2026-12-03T09:00:00.000Z',
    running: true,
    exitCode: null,
    timedOut: false,
    counts: {
      created: 1,
      requeued: 0,
      rescheduled: 0,
      superseded: 0,
      exists: 0,
      kept: 0,
      closed: 0,
      rejected: 0,
      failed: 0,
    },
    restarts: 2,
  });
  await fx.go(['intake', 'list']);
  const text = said(fx);
  assert.match(text, /^intake scripts \(3\)/);
  assert.match(text, /gr {2}every 10m {2}\/work\/app {2}last .* exit 0 \(2 created, 5 exists, 1 kept\) {2}next /);
  assert.match(text, /inbox {2}stream {2}\/work\/app {2}last running since .* \(1 created\) {2}running {2}no close/);
  assert.match(text, /fresh {2}every 1h {2}\/work\/app {2}last never run {2}next -/);
  assert.match(text, / {4}\/opt\/gr\.sh a b/);
  fx.printed.length = 0;
  await fx.go(['intake', 'list', '--json']);
  const rows = JSON.parse(fx.printed.join('')) as {
    name: string;
    mode: string;
    every: string | null;
    timeout: string | null;
    close: boolean | string;
    command: string[];
    last: { exitCode: number } | null;
    next: string | null;
  }[];
  assert.deepEqual(
    rows.map((row) => [row.name, row.mode, row.every, row.timeout, row.close, row.last?.exitCode ?? null, row.next]),
    [
      ['gr', 'batch', '10m', '5m', 'todo', 0, '2026-12-03T10:00:00.000Z'],
      ['inbox', 'stream', null, null, false, null, null],
      ['fresh', 'batch', '1h', '2m', 'todo', null, null],
    ],
  );
  assert.deepEqual(rows[0]?.command, ['/opt/gr.sh', 'a b']);
});

test('rm unregisters the script, deletes its keys and status, and says what that means', async (context) => {
  const fx = fixture(context, {
    intakeScripts: {
      a: { command: ['x'], mode: 'batch', every: '10m', dir: '/work/app' },
      b: { command: ['y'], mode: 'batch', every: '10m', dir: '/work/app' },
    },
  });
  fx.files.writeKeys('a', ident(['x']), { k: { id: 't1', lastSeen: '2026-12-03T10:00:00.000Z' } });
  fx.files.writeKeys('b', ident(['y']), { k: { id: 't2', lastSeen: '2026-12-03T10:00:00.000Z' } });
  await fx.go(['intake', 'rm', 'a']);
  assert.deepEqual(Object.keys(scripts(fx)), ['b']);
  assert.deepEqual(fx.files.readKeys('a', ident(['x'])), {});
  assert.deepEqual(Object.keys(fx.files.readKeys('b', ident(['y']))), ['k']);
  assert.match(said(fx), /removed a and the keys it remembered: the tasks it made are no longer closed/);
  await fx.go(['intake', 'rm', 'b']);
  assert.equal('intakeScripts' in fx.config(), false, 'the key goes with its last script');
  await assert.rejects(fx.go(['intake', 'rm', 'b']), /no intake script "b"; none is registered/);
});

test('rm of an unknown name lists the registered ones, and --dry-run removes nothing', async (context) => {
  const fx = fixture(context, {
    intakeScripts: { a: { command: ['x'], mode: 'batch', every: '10m', dir: '/work/app' } },
  });
  fx.files.writeKeys('a', ident(['x']), { k: { id: 't1', lastSeen: '2026-12-03T10:00:00.000Z' } });
  await assert.rejects(fx.go(['intake', 'rm', 'zzz']), /the registered ones are a/);
  await fx.go(['intake', 'rm', '--dry-run', 'a']);
  assert.deepEqual(Object.keys(scripts(fx)), ['a']);
  assert.deepEqual(Object.keys(fx.files.readKeys('a', ident(['x']))), ['k']);
});

test('add, rm and run are refused inside a board run; list is not', async (context) => {
  const fx = fixture(context);
  const env = { AGENT_BOARD_TASK: 'Zt0Test1', AGENT_BOARD_CONFIG_DIR: join(fx.root, 'config') };
  for (const argv of [
    ['add', 'a', '--every', '10m', '--', 'x'],
    ['rm', 'a'],
    ['run', 'a'],
  ])
    await assert.rejects(fx.go(['intake', ...argv], { env }), /not available inside a board run/, argv.join(' '));
  await fx.go(['intake'], { env });
});

function register(fx: Fixture, extra: Record<string, unknown> = {}): void {
  fx.writeConfig({
    intakeScripts: { gr: { command: ['/opt/gr.sh'], mode: 'batch', every: '10m', dir: fx.app, ...extra } },
  });
}

const line = (key: string): string => `${JSON.stringify({ key, prompt: `review ${key}`, version: 'v1' })}\n`;

test('run runs the script once in the foreground, prints each result and saves the keys and the status', async (context) => {
  const fx = fixture(context);
  register(fx);
  const done = fx.go(['intake', 'run', 'gr']);
  await new Promise((resolve) => setImmediate(resolve));
  const script = fx.started[0];
  assert.ok(script);
  assert.equal(script.job.cwd, fx.app);
  assert.equal(script.job.env['BOARD_INTAKE_NAME'], 'gr');
  script.out(line('k1'));
  script.out(`${line('k2')}not json\n`);
  script.err('careful\n');
  script.exit(0);
  await assert.rejects(done, (error) => error instanceof ReportedFailure, 'a rejected line is not a clean run');
  assert.match(said(fx), /created t1 "k1"/);
  assert.match(said(fx), /created t2 "k2"/);
  assert.match(said(fx), /rejected line 3: not valid JSON/);
  assert.match(said(fx), /stderr: careful/);
  assert.match(said(fx), /exit 0; 2 created, 1 rejected/);
  assert.deepEqual(Object.keys(fx.files.readKeys('gr', ident(['/opt/gr.sh'], fx.app))).sort(), ['k1', 'k2']);
  assert.equal(fx.files.readStatus('gr')?.running, false);
  assert.equal(fx.files.readStatus('gr')?.counts.created, 2);
  assert.deepEqual(fx.backend.writes, [`create t1 k1 ${fx.app}`, `create t2 k2 ${fx.app}`]);
});

test('a clean run succeeds, closes the tasks of keys it no longer lists, and releases the lock', async (context) => {
  const fx = fixture(context);
  register(fx);
  fx.backend.tasks.push(task({ id: 'old', status: 'todo' }));
  fx.files.writeKeys('gr', ident(['/opt/gr.sh'], fx.app), {
    gone: { id: 'old', lastSeen: '2026-12-01T00:00:00.000Z' },
  });
  const done = fx.go(['intake', 'run', 'gr']);
  await new Promise((resolve) => setImmediate(resolve));
  fx.started[0]?.out(line('k1'));
  fx.started[0]?.exit(0);
  await done;
  assert.deepEqual(
    fx.backend.writes.filter((w) => w.startsWith('status')),
    ['status old -> done'],
  );
  assert.match(said(fx), /closed old "gone"/);
  assert.deepEqual(
    fx.files.acquireLock('gr', 1, () => false),
    { ok: true },
    'the lock is free again',
  );
});

test('a script that exits non-zero fails the command, and closes nothing', async (context) => {
  const fx = fixture(context);
  register(fx);
  fx.files.writeKeys('gr', ident(['/opt/gr.sh'], fx.app), {
    gone: { id: 'old', lastSeen: '2026-12-01T00:00:00.000Z' },
  });
  const done = fx.go(['intake', 'run', 'gr']);
  await new Promise((resolve) => setImmediate(resolve));
  fx.started[0]?.exit(2);
  await assert.rejects(done, ReportedFailure);
  assert.equal(fx.files.readStatus('gr')?.exitCode, 2);
  assert.match(said(fx), /nothing closed: the script ended with exit code 2/);
  assert.equal(fx.backend.calls.includes('listTasks'), false);
});

test('run refuses while another process holds the lock, and starts nothing', async (context) => {
  const fx = fixture(context);
  register(fx);
  fx.files.acquireLock('gr', 777, () => false);
  await assert.rejects(
    fx.go(['intake', 'run', 'gr'], {
      intake: {
        starter: () => assert.fail('the script must not start'),
        every: () => () => undefined,
        onInterrupt: () => () => undefined,
        pid: 4242,
        isAlive: (pid) => pid === 777,
      },
    }),
    (error) =>
      error instanceof UsageError &&
      /gr is running now \(pid 777: the intake unit, or another "board intake run"\)/.test(error.message),
  );
  assert.equal(fx.started.length, 0);
});

test('run refuses an unknown name and a directory that is not listed', async (context) => {
  const fx = fixture(context);
  await assert.rejects(fx.go(['intake', 'run', 'gr']), /no intake script "gr"; none is registered/);
  register(fx, { dir: join(fx.root, 'unlisted') });
  mkdirSync(join(fx.root, 'unlisted'));
  await assert.rejects(fx.go(['intake', 'run', 'gr']), /not a listed directory on here: run "board dirs add /);
  await assert.rejects(fx.go(['intake', 'run']), /takes a script name/);
});

test('run --dry-run runs the script and checks its lines, but writes no keys, no status and no task', async (context) => {
  const fx = fixture(context);
  register(fx);
  const done = fx.go(['intake', 'run', '--dry-run', 'gr']);
  await new Promise((resolve) => setImmediate(resolve));
  fx.started[0]?.out(line('k1'));
  fx.started[0]?.exit(0);
  await done;
  assert.deepEqual(fx.files.readKeys('gr', ident(['/opt/gr.sh'], fx.app)), {});
  assert.equal(fx.files.readStatus('gr'), undefined);
  assert.match(said(fx), /created /);
});

test('a stream script runs until it exits or is interrupted, and an interrupt is not a failure', async (context) => {
  const fx = fixture(context);
  fx.writeConfig({ intakeScripts: { inbox: { command: ['/opt/watch.sh'], mode: 'stream', dir: fx.app } } });
  let interrupt: () => void = () => undefined;
  const done = fx.go(['intake', 'run', 'inbox'], {
    intake: {
      starter: (_job, sink) => {
        const handle = {
          kill: () => queueMicrotask(() => sink.exit({ exitCode: null, signal: 'SIGTERM' })),
          pause: () => undefined,
          resume: () => undefined,
        };
        queueMicrotask(() => sink.stdout(Buffer.from(line('k1'))));
        return handle;
      },
      every: () => () => undefined,
      onInterrupt: (handler) => {
        interrupt = handler;
        return () => undefined;
      },
      pid: 4242,
      isAlive: () => false,
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  interrupt();
  await done;
  assert.match(said(fx), /interrupted; 1 created/);
});

test('run stops a batch script that outlasts its timeout, through the tick of the clock', async (context) => {
  const fx = fixture(context);
  register(fx, { timeout: '1m' });
  let clock = Date.parse('2026-12-03T10:00:00Z');
  let tick: () => void = () => undefined;
  const kills: string[] = [];
  const done = fx.go(['intake', 'run', 'gr'], {
    now: () => new Date(clock),
    intake: {
      starter: (_job, sink) => ({
        kill: (signal) => {
          kills.push(signal);
          queueMicrotask(() => sink.exit({ exitCode: null, signal }));
        },
        pause: () => undefined,
        resume: () => undefined,
      }),
      every: (fn) => {
        tick = fn;
        return () => undefined;
      },
      onInterrupt: () => () => undefined,
      pid: 4242,
      isAlive: () => false,
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  clock += 61_000;
  tick();
  await assert.rejects(done, ReportedFailure);
  assert.deepEqual(kills, ['SIGTERM']);
  assert.match(said(fx), /timed out after 60 s: sent SIGTERM/);
  assert.equal(fx.files.readStatus('gr')?.timedOut, true);
});

test('closing the terminal (SIGHUP) stops a foreground run like Ctrl-C does', () => {
  assert.deepEqual([...interruptSignals], ['SIGINT', 'SIGTERM', 'SIGHUP']);
});
