/**
 * The title the agent writes for a task whose user never named it: one cheap `claude -p` call (a separate process, not the
 * run's session) after the run's first turn ends, posted to the board with `set-title`. It runs in the background and never
 * fails or delays the run: whatever goes wrong goes in the run's log.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAgentTitle, isRecord, TITLE_MAX_CHARS } from '@agent-board/shared';
import type { Task } from '@agent-board/shared';
import { errorText } from '../output/text.mts';
import { readSettingsEnv } from './settings-env.mts';

export const DEFAULT_TITLE_PROMPT =
  'Write a title for this task as it would appear on a kanban card: at most 8 words, plain words, no quotes, no trailing period. Name the subject and the goal of the work, not the command, skill name or URL used to start it. Reply with the title only.';

/** How long the call may take before it is killed. */
export const TITLE_TIMEOUT_MS = 60_000;

/** How long the worker waits for a generation that is still going when the run is over. */
export const TITLE_SETTLE_MS = TITLE_TIMEOUT_MS + 10_000;

/** The task prompt and the first turn's answer are cut to this many characters each before they go in the request. */
export const TITLE_CONTEXT_CHARS = 4000;

const SYSTEM_PROMPT = 'You write short titles for cards on a kanban board. You reply with the title and nothing else.';

// No tools, no MCP servers, no settings, skills or session file: a title needs text in and text out. The prompt goes on stdin.
const ARGS = [
  '-p',
  '--model',
  'haiku',
  '--tools',
  '',
  '--strict-mcp-config',
  '--setting-sources',
  '',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--output-format',
  'text',
  '--system-prompt',
  SYSTEM_PROMPT,
];

export interface TitleCall {
  command: string;
  args: string[];
  /** The text for stdin. */
  input: string;
  timeoutMs: number;
}

export interface TitleCallResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs one call to completion; a spawn failure rejects. */
export type TitleSpawner = (call: TitleCall) => Promise<TitleCallResult>;

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** What the call is asked: the instructions, then the task's prompt and what the agent answered in its first turn, both cut. */
export function titleRequest(instructions: string, prompt: string, answer: string): string {
  return [
    instructions.trim(),
    `Task prompt:\n"""\n${cut(prompt.trim(), TITLE_CONTEXT_CHARS)}\n"""`,
    ...(answer.trim() === ''
      ? []
      : [`The agent's answer to it:\n"""\n${cut(answer.trim(), TITLE_CONTEXT_CHARS)}\n"""`]),
    'Reply with the title only.',
  ].join('\n\n');
}

/** The title a reply holds: its first non-empty line without markdown, quotes and control characters, shortened; undefined when nothing is left. */
export function cleanTitle(reply: string): string | undefined {
  const line = reply.split(/\r?\n/).find((candidate) => candidate.trim() !== '');
  if (line === undefined) return undefined;
  const plain = Array.from(line)
    .map((char) => (char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f ? ' ' : char))
    .join('')
    .replace(/^\s*#+\s+/, '')
    .replace(/^\s*(?:title\s*:\s*)/i, '')
    .replace(/[*`]+|(?<!\w)_+|_+(?!\w)/g, '')
    .replace(/^[\s"'“”‘’«»]+|[\s"'“”‘’«»]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const title = plain.length > TITLE_MAX_CHARS ? `${plain.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…` : plain;
  return isAgentTitle(title) ? title : undefined;
}

/** The answer in a `result` line of the agent's stream (an error result counts as none); undefined when the line is no result. */
export function resultOf(line: string): { answer: string } | undefined {
  if (!line.includes('"result"')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed['type'] !== 'result') return undefined;
  const answer = parsed['result'];
  return { answer: typeof answer === 'string' && parsed['is_error'] !== true ? answer : '' };
}

export interface TitleGeneratorDeps {
  task: Pick<Task, 'id' | 'input' | 'titleSet' | 'titleBy'>;
  /** The instructions; the machine's `titlePrompt` or the default. */
  instructions: string;
  spawn: TitleSpawner;
  /** Posts the title to the board for the run's task. */
  post: (title: string) => Promise<void>;
  log: (line: string) => void;
  /** The worker keeps hold of the work, so that it waits for it before it exits. */
  track: (work: Promise<void>) => void;
}

/**
 * Watches the lines of the agent's stream. At the first `result` line of a task whose user left the title unset and that has
 * no agent title yet, it starts the generation in the background, once.
 */
export function createTitleGenerator(deps: TitleGeneratorDeps): { onLine: (line: string) => void } {
  const { task } = deps;
  // Only a task its user left unnamed, and that no agent has named yet, is named; and once, at the first turn's end.
  let finished = !(task.titleSet === false && task.titleBy === 'default');
  const generate = async (answer: string): Promise<void> => {
    const result = await deps.spawn({
      command: 'claude',
      args: ARGS,
      input: titleRequest(deps.instructions, task.input, answer),
      timeoutMs: TITLE_TIMEOUT_MS,
    });
    if (result.timedOut) return deps.log(`no title: the call took longer than ${TITLE_TIMEOUT_MS / 1000} s`);
    if (result.exitCode !== 0)
      return deps.log(`no title: claude exited with ${result.exitCode}: ${cut(result.stderr.trim(), 200)}`);
    const title = cleanTitle(result.stdout);
    if (title === undefined) return deps.log('no title: the reply held none');
    await deps.post(title);
    deps.log(`the agent named the task: ${title}`);
  };
  return {
    onLine(line) {
      if (finished) return;
      const result = resultOf(line);
      if (result === undefined) return;
      finished = true;
      deps.track(generate(result.answer).catch((error: unknown) => deps.log(`no title: ${errorText(error)}`)));
    },
  };
}

/** Waits for the work that was tracked, but no longer than `ms`. */
export async function settleWithin(work: readonly Promise<void>[], ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  await Promise.race([Promise.allSettled(work), limit]);
  clearTimeout(timer);
}

// The worker's environment and the `env` of the user's Claude Code settings (an API endpoint, a token), which the call does not
// load itself, without anything of the board's: the title call has no task, run or key to speak of.
function plainEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries({ ...process.env, ...readSettingsEnv(homedir()) }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !entry[0].startsWith('AGENT_BOARD_'),
    ),
  );
}

/** Runs the call in a new empty directory, with the text on stdin, and kills it (and its group) when the time is up. */
export const spawnTitleCall: TitleSpawner = (call) =>
  new Promise((resolve, reject) => {
    const cwd = mkdtempSync(join(tmpdir(), 'agent-board-title-'));
    const done = (action: () => void): void => {
      rmSync(cwd, { recursive: true, force: true });
      action();
    };
    const child = spawn(call.command, call.args, {
      cwd,
      env: plainEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, call.timeoutMs);
    timer.unref();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.stdin.on('error', () => undefined);
    child.stdin.end(call.input);
    child.on('error', (error) => {
      clearTimeout(timer);
      done(() => reject(error));
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      done(() => resolve({ exitCode, stdout, stderr, timedOut }));
    });
  });
