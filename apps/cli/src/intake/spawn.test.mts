import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { startScript } from './spawn.mts';
import type { ScriptExit } from './spawn.mts';

function run(
  context: TestContext,
  command: string[],
  env: Record<string, string | undefined> = { PATH: process.env['PATH'] },
): Promise<{ out: string; err: string; exit: ScriptExit; cwd: string; handle: ReturnType<typeof startScript> }> {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'board-intake-spawn-')));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const handle = startScript(
      { command, cwd, env },
      {
        stdout: (chunk) => void (out += chunk.toString()),
        stderr: (chunk) => void (err += chunk.toString()),
        exit: (exit) => resolve({ out, err, exit, cwd, handle }),
      },
    );
  });
}

test('the program runs without a shell, in its directory, with the given environment and nothing on stdin', async (context) => {
  const result = await run(
    context,
    ['/bin/sh', '-c', 'pwd; echo "$X"; cat; echo "$0 $1" >&2', '$(touch /tmp/nope)', ';x'],
    {
      PATH: '/usr/bin:/bin',
      X: 'from env',
    },
  );
  assert.deepEqual(result.exit, { exitCode: 0 });
  assert.equal(result.out, `${result.cwd}\nfrom env\n`);
  assert.equal(result.err, '$(touch /tmp/nope) ;x\n', 'the arguments reach the program as they are');
});

test('an exit code is reported, and so is a program that does not exist', async (context) => {
  assert.deepEqual((await run(context, ['/bin/sh', '-c', 'exit 3'])).exit, { exitCode: 3 });
  const missing = (await run(context, ['/nonexistent/program'])).exit;
  assert.equal(missing.exitCode, null);
  assert.match(missing.error ?? '', /ENOENT/);
});

test('kill signals the whole process group, children included', async (context) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'board-intake-spawn-')));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const result = await new Promise<{ out: string; exit: ScriptExit }>((resolve) => {
    let out = '';
    const handle = startScript(
      { command: ['/bin/sh', '-c', 'sleep 60 & echo $!; wait'], cwd, env: { PATH: '/usr/bin:/bin' } },
      {
        stdout: (chunk) => {
          out += chunk.toString();
          if (out.includes('\n')) handle.kill('SIGTERM');
        },
        stderr: () => undefined,
        exit: (exit) => resolve({ out, exit }),
      },
    );
  });
  assert.equal(result.exit.signal, 'SIGTERM');
  const child = Number(result.out.trim());
  assert.ok(child > 1);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.throws(() => process.kill(child, 0), 'the sleeping child is gone too');
});
