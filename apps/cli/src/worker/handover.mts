// What this machine knows of a task's Claude session for the hand-over (see docs/workers.md#hand-over-before-the-cache-expires):
// when its last request was, how large its context was then, and the hand-over its agent wrote. The summary the next run
// starts from is read from here, never from the board's note.
//   <state dir>/handover/<task>.json   mode 0600 in a 0700 directory
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, isSessionId } from '@agent-board/shared';
import { getPaths } from '../config/config.mts';
import { requireTaskId } from '../task-id.mts';

export const HANDOVER_SUFFIX = '.json';

export interface HandoverRecord {
  // The Claude session the rest describes; a run in another session replaces the record.
  sessionId: string;
  // When the worker saw the session's last `assistant` line: about when its last API request was.
  lastRequestAt: Date;
  // The size of the context at that request.
  contextTokens: number;
  handover?: { at: Date; summary: string };
  // Why no hand-over will come for this session (the window was missed, or its run failed): it is not tried again.
  skipped?: string;
}

export const handoverFile = (dir: string, taskId: string): string => join(dir, `${taskId}${HANDOVER_SUFFIX}`);

export interface HandoverStore {
  // A file that is missing or does not hold a record reads as none.
  read(taskId: string): HandoverRecord | undefined;
  write(taskId: string, record: HandoverRecord): void;
}

const MAX_SUMMARY_CHARS = 100_000;
const USAGE_KEYS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

const dateOf = (value: unknown): Date | undefined => {
  if (typeof value !== 'string') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

function parseRecord(raw: unknown): HandoverRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const { sessionId, contextTokens, handover, skipped } = raw;
  const lastRequestAt = dateOf(raw['lastRequestAt']);
  if (typeof sessionId !== 'string' || !isSessionId(sessionId) || lastRequestAt === undefined) return undefined;
  if (typeof contextTokens !== 'number' || !Number.isInteger(contextTokens) || contextTokens < 0) return undefined;
  if (skipped !== undefined && typeof skipped !== 'string') return undefined;
  const base = { sessionId: sessionId.toLowerCase(), lastRequestAt, contextTokens };
  const settled = skipped === undefined ? {} : { skipped };
  if (handover === undefined) return { ...base, ...settled };
  const at = isRecord(handover) ? dateOf(handover['at']) : undefined;
  const summary = isRecord(handover) ? handover['summary'] : undefined;
  if (at === undefined || typeof summary !== 'string' || summary.trim() === '' || summary.length > MAX_SUMMARY_CHARS)
    return undefined;
  return { ...base, handover: { at, summary }, ...settled };
}

export function createHandoverStore(dir: string = getPaths().handoverDir): HandoverStore {
  const file = (taskId: string): string => {
    requireTaskId(taskId);
    return handoverFile(dir, taskId);
  };
  return {
    read(taskId) {
      const path = file(taskId);
      try {
        return parseRecord(JSON.parse(readFileSync(path, 'utf8')));
      } catch {
        return undefined;
      }
    },
    write(taskId, record) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = file(taskId);
      // The dispatcher reads it at any time: it sees the old file or the new one, never half of one.
      const temp = `${target}.${process.pid}`;
      try {
        writeFileSync(
          temp,
          JSON.stringify({
            sessionId: record.sessionId,
            lastRequestAt: record.lastRequestAt.toISOString(),
            contextTokens: record.contextTokens,
            ...(record.handover === undefined
              ? {}
              : { handover: { at: record.handover.at.toISOString(), summary: record.handover.summary } }),
            ...(record.skipped === undefined ? {} : { skipped: record.skipped }),
          }),
          { mode: 0o600 },
        );
        renameSync(temp, target);
      } finally {
        rmSync(temp, { force: true });
      }
    },
  };
}

/**
 * The context size of an `assistant` line of the stream-json output: the tokens its request sent (new, cached and read from
 * the cache). Undefined for any other line, a line without usage, and a subagent's message, which has a context of its own.
 */
export function contextTokensOf(line: string): number | undefined {
  if (!line.includes('"assistant"')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed['type'] !== 'assistant') return undefined;
  if (parsed['parent_tool_use_id'] !== undefined && parsed['parent_tool_use_id'] !== null) return undefined;
  const message = parsed['message'];
  const usage = isRecord(message) ? message['usage'] : undefined;
  if (!isRecord(usage)) return undefined;
  let total = 0;
  for (const key of USAGE_KEYS) {
    const part = usage[key] ?? 0;
    if (typeof part !== 'number' || !Number.isFinite(part) || part < 0) return undefined;
    total += part;
  }
  return total;
}

/**
 * The text of the final `result` line of the stream-json output, when the run ended well and said something; undefined for any
 * other line.
 */
export function resultTextOf(line: string): string | undefined {
  if (!line.includes('"result"')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed['type'] !== 'result' || parsed['is_error'] === true) return undefined;
  const text = parsed['result'];
  return typeof text === 'string' && text.trim() !== '' ? text.trim() : undefined;
}
