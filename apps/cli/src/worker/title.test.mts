import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cleanTitle,
  createTitleGenerator,
  DEFAULT_TITLE_PROMPT,
  resultOf,
  settleWithin,
  TITLE_CONTEXT_CHARS,
  titleRequest,
} from './title.mts';
import type { TitleCall, TitleCallResult, TitleSpawner } from './title.mts';

const RESULT = JSON.stringify({ type: 'result', subtype: 'success', result: 'I fixed the export.' });
const reply = (stdout: string, extra: Partial<TitleCallResult> = {}): TitleCallResult => ({
  exitCode: 0,
  stdout,
  stderr: '',
  timedOut: false,
  ...extra,
});

function setup(
  options: { task?: { titleSet: boolean; titleBy: 'user' | 'agent' | 'default' }; result?: TitleCallResult } = {},
) {
  const calls: TitleCall[] = [];
  const posted: string[] = [];
  const logs: string[] = [];
  const tracked: Promise<void>[] = [];
  const spawn: TitleSpawner = async (call) => {
    calls.push(call);
    return options.result ?? reply('Why the export is slow\n');
  };
  const generator = createTitleGenerator({
    task: {
      id: 'Ab3dEf9x',
      input: 'Find out why the export is slow',
      titleSet: false,
      titleBy: 'default',
      ...options.task,
    },
    instructions: DEFAULT_TITLE_PROMPT,
    spawn,
    post: async (title) => void posted.push(title),
    log: (line) => void logs.push(line),
    track: (work) => void tracked.push(work),
  });
  const settle = () => Promise.all(tracked);
  return { calls, posted, logs, generator, settle };
}

test('a reply becomes one plain title: the first line without markdown, quotes or control characters', () => {
  assert.equal(cleanTitle('Why the export is slow\n'), 'Why the export is slow');
  assert.equal(cleanTitle('\n\n  "Why the export is slow"  \nmore text'), 'Why the export is slow');
  assert.equal(cleanTitle('# **Why** the `export` is slow'), 'Why the export is slow');
  assert.equal(cleanTitle('Title: “Why the export is slow”'), 'Why the export is slow');
  assert.equal(cleanTitle('Why\tthe\u0000 export is   slow'), 'Why the export is slow');
  assert.equal(cleanTitle('x'.repeat(150)), `${'x'.repeat(99)}…`);
  assert.equal(cleanTitle('Raise MIN_CLIENT and _check_ it'), 'Raise MIN_CLIENT and check it');
  assert.equal(cleanTitle('_Why_ the export_is slow_'), 'Why the export_is slow');
  assert.equal(cleanTitle('   \n\n'), undefined);
  assert.equal(cleanTitle('""'), undefined);
  assert.equal(cleanTitle('***'), undefined);
});

test('the request holds the instructions, the prompt and the answer, each of the last two cut', () => {
  const long = 'p'.repeat(TITLE_CONTEXT_CHARS + 500);
  const text = titleRequest(' Name it. ', long, 'It is done.');
  assert.ok(text.startsWith('Name it.'));
  assert.ok(text.includes(`${'p'.repeat(TITLE_CONTEXT_CHARS)}…`));
  assert.ok(!text.includes('p'.repeat(TITLE_CONTEXT_CHARS + 1)));
  assert.ok(text.includes('It is done.'));
  assert.ok(!titleRequest('x', 'prompt', '  ').includes("The agent's answer"));
});

test('only a result line that is not an error carries an answer', () => {
  assert.deepEqual(resultOf(RESULT), { answer: 'I fixed the export.' });
  assert.deepEqual(resultOf(JSON.stringify({ type: 'result', is_error: true, result: 'boom' })), { answer: '' });
  assert.equal(resultOf(JSON.stringify({ type: 'assistant', message: 'result' })), undefined);
  assert.equal(resultOf('not json "result"'), undefined);
});

test('the first turn of an unnamed task is named once: a cheap, tool-less call with the text on stdin, then set-title', async () => {
  const { calls, posted, logs, generator, settle } = setup();
  generator.onLine('{"type":"assistant"}');
  assert.equal(calls.length, 0);
  generator.onLine(RESULT);
  generator.onLine(RESULT);
  await settle();
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call?.command, 'claude');
  assert.deepEqual(call?.args.slice(0, 5), ['-p', '--model', 'haiku', '--tools', '']);
  for (const flag of ['--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands'])
    assert.ok(call?.args.includes(flag), flag);
  assert.ok(!call?.args.some((arg) => arg.includes('Find out why')), 'the prompt is not in argv');
  assert.ok(call?.input.includes('Find out why the export is slow'));
  assert.ok(call?.input.includes('I fixed the export.'));
  assert.deepEqual(posted, ['Why the export is slow']);
  assert.deepEqual(logs, ['the agent named the task: Why the export is slow']);
});

test('a task the user named, or that has a title of its agent already, is left alone', async () => {
  for (const task of [
    { titleSet: true, titleBy: 'user' as const },
    { titleSet: false, titleBy: 'agent' as const },
  ]) {
    const { calls, generator, settle } = setup({ task });
    generator.onLine(RESULT);
    await settle();
    assert.equal(calls.length, 0);
  }
});

test('a call that fails, times out or answers nothing leaves a line in the log and no title', async () => {
  for (const [result, line] of [
    [reply('', { exitCode: 1, stderr: 'no auth\n' }), /exited with 1: no auth/],
    [reply('', { exitCode: null, timedOut: true }), /took longer than 60 s/],
    [reply('  \n'), /held none/],
  ] as const) {
    const { posted, logs, generator, settle } = setup({ result });
    generator.onLine(RESULT);
    await settle();
    assert.deepEqual(posted, []);
    assert.match(logs.join('\n'), line);
  }
});

test('a title the board refuses, or a call that cannot start, is logged and never thrown', async () => {
  const logs: string[] = [];
  const tracked: Promise<void>[] = [];
  const failing = (spawn: TitleSpawner, post: (title: string) => Promise<void>) =>
    createTitleGenerator({
      task: { id: 'Ab3dEf9x', input: 'x', titleSet: false, titleBy: 'default' },
      instructions: 'x',
      spawn,
      post,
      log: (line) => void logs.push(line),
      track: (work) => void tracked.push(work),
    });
  failing(
    async () => reply('A title'),
    async () => Promise.reject(new Error('set-title: refused (409)')),
  ).onLine(RESULT);
  failing(
    async () => Promise.reject(new Error('spawn claude ENOENT')),
    async () => undefined,
  ).onLine(RESULT);
  await Promise.all(tracked);
  assert.deepEqual(logs.sort(), ['no title: set-title: refused (409)', 'no title: spawn claude ENOENT']);
});

test('the worker waits for the work, but not past its limit', async () => {
  let finished = false;
  await settleWithin(
    [
      new Promise<void>((resolve) =>
        setTimeout(() => {
          finished = true;
          resolve();
        }, 10),
      ),
    ],
    1000,
  );
  assert.equal(finished, true);
  const started = Date.now();
  await settleWithin([new Promise<void>(() => undefined)], 20);
  assert.ok(Date.now() - started < 500);
});
