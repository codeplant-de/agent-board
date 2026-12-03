import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { textBeforeRename } from '@agent-board/shared';
import type { Task } from '@agent-board/shared';
import type { LinkingContext } from '../cli.mts';
import { CONFIG, fakeBackend, linkTo, task } from '../__tests__/helpers/fakes.mts';
import { runBoard } from './program.mts';
import type { ProgramOptions } from './program-shared.mts';

const ID = 'abc12345';

function runner(tasks: Task[]) {
  const backend = fakeBackend(tasks);
  const printed: string[] = [];
  const makeContext = (dryRun: boolean): LinkingContext => ({
    config: CONFIG,
    backend,
    dryRun,
    taskLink: linkTo,
    print: (line) => printed.push(line),
  });
  return {
    backend,
    printed,
    go: (argv: string[], overrides: ProgramOptions = {}) =>
      runBoard(argv, { env: {}, context: makeContext, writeOut: () => {}, writeErr: () => {}, ...overrides }),
  };
}

const noteTexts = (run: ReturnType<typeof runner>): string[] =>
  (run.backend.notes.get(ID) ?? []).map((note) => note.text);

function titleFile(context: TestContext, text: string): string {
  const dir = mkdtempSync('/tmp/board-rename-test-');
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'title.txt'), text);
  return join(dir, 'title.txt');
}

test('set title takes the words after it and keeps the old title in a note of the user’s', async () => {
  const run = runner([task({ id: ID, title: 'Old title', input: 'The prompt' })]);
  await run.go(['task', ID, 'set', 'title', 'Slow', 'bidder', 'export']);
  assert.deepEqual(run.backend.writes, [`rename-task ${ID}: Slow bidder export`]);
  assert.deepEqual(noteTexts(run), [textBeforeRename('Old title')]);
  assert.deepEqual(run.printed, [`${ID} renamed; the old title is kept in a note on the task`]);
  assert.deepEqual(run.backend.tasks[0], { ...run.backend.tasks[0]!, title: 'Slow bidder export', titleSet: true });
});

test('set title works in every status, a running task and a done one included, and for a task an agent made', async () => {
  const run = runner([
    task({ id: ID, status: 'running' }),
    task({ id: 'done0001', status: 'done', closed: true }),
    task({ id: 'agent001', createdBy: 'agent' }),
    task({ id: 'start001', lastActiveAt: new Date(), sessionId: 'session' }),
  ]);
  for (const id of [ID, 'done0001', 'agent001', 'start001']) await run.go(['task', id, 'set', 'title', 'New']);
  assert.equal(run.backend.writes.length, 4);
});

test('a title that is the same says so and writes nothing; - reads stdin and --file a file; a title is one line', async (context) => {
  const run = runner([task({ id: ID, title: 'Same' })]);
  await run.go(['task', ID, 'set', 'title', ' Same ']);
  assert.deepEqual(run.backend.writes, []);
  assert.deepEqual(run.printed, [`${ID} already has this title`]);
  await run.go(['task', ID, 'set', 'title', '-'], { readStdin: async () => ' From stdin \n' });
  await run.go(['task', ID, 'set', 'title', '--file', titleFile(context, 'From a file\n')]);
  assert.deepEqual(run.backend.writes, [`rename-task ${ID}: From stdin`, `rename-task ${ID}: From a file`]);
  await assert.rejects(run.go(['task', ID, 'set', 'title', '-'], { readStdin: async () => 'two\nlines' }), /one line/);
  await assert.rejects(
    run.go(['task', ID, 'set', 'title', 'words', '--file', titleFile(context, 'x')]),
    /words or with --file, not both/,
  );
  assert.equal(run.backend.writes.length, 2);
});

test('unset title gives the naming back to the agent, with the first line of the prompt as the title', async () => {
  const run = runner([task({ id: ID, title: 'Mine', input: 'Find out why X is slow\nmore' })]);
  await run.go(['task', ID, 'unset', 'title']);
  assert.deepEqual(run.backend.writes, [`rename-task ${ID}: (the agent names it)`]);
  assert.equal(run.backend.tasks[0]?.title, 'Find out why X is slow');
  assert.deepEqual(run.backend.tasks[0] && [run.backend.tasks[0].titleSet, run.backend.tasks[0].titleBy], [
    false,
    'default',
  ]);
  assert.match(run.printed.join('\n'), /named by its agent from now on/);
  await run.go(['task', ID, 'unset', 'title']);
  assert.equal(run.backend.writes.length, 1);
  assert.match(run.printed.at(-1) ?? '', /already named by its agent/);
});

test('the settings say who wrote the title, and --json carries titleSet and titleBy', async () => {
  const run = runner([
    task({ id: ID, titleSet: false, titleBy: 'agent' }),
    task({ id: 'plain001', titleSet: false, titleBy: 'default' }),
  ]);
  await run.go(['task', ID]);
  assert.ok(run.printed.some((line) => /title\s+written by the agent/.test(line)));
  await run.go(['task', 'plain001']);
  assert.ok(run.printed.some((line) => /title\s+the first line of the prompt/.test(line)));
  const out: string[] = [];
  await run.go(['task', ID, '--json'], { writeOut: (text) => out.push(text) });
  assert.match(out.join(''), /"titleSet": false,\s*"titleBy": "agent"/);
});

test('set prompt on a task whose title is unset keeps it unset, made from the new prompt', async () => {
  const run = runner([
    task({ id: ID, title: 'Old first line', titleSet: false, titleBy: 'default', input: 'Old first line' }),
  ]);
  await run.go(['task', ID, 'set', 'prompt', 'New first line\nmore']);
  assert.equal(run.backend.tasks[0]?.title, 'New first line');
  assert.equal(run.backend.tasks[0]?.titleSet, false);
});

test('set title and unset title are refused inside a board run, which writes nothing', async () => {
  const run = runner([task({ id: ID })]);
  const env = { AGENT_BOARD_TASK: ID };
  await assert.rejects(run.go(['task', ID, 'set', 'title', 'Mine'], { env }), /not available inside a board run/);
  await assert.rejects(run.go(['task', ID, 'unset', 'title'], { env }), /not available inside a board run/);
  assert.deepEqual(run.backend.writes, []);
});

test('--title belongs to set prompt, and --file to set prompt and set title', async () => {
  const run = runner([task({ id: ID })]);
  await assert.rejects(run.go(['task', ID, 'set', 'title', 'x', '--title', 'y']), /--title belongs to/);
  await assert.rejects(run.go(['task', ID, 'set', 'priority', 'high', '--file', '/tmp/x']), /--file belongs to/);
});

test('a card of a schedule cannot be handed back to the agent, which the board refuses', async () => {
  const run = runner([task({ id: ID, scheduleId: 's1' })]);
  await assert.rejects(run.go(['task', ID, 'unset', 'title']), /keeps the title you give it/);
  await run.go(['task', ID, 'set', 'title', 'Today']);
  assert.deepEqual(run.backend.writes, [`rename-task ${ID}: Today`]);
});
