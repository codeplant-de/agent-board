// The lines an intake script prints: one JSON object per line. A line is a schedule (the flags of `board schedule --key`, by
// name), `{"keep": key}` or `{"close": key}`. Everything in it comes from a script and is untrusted: it is shape-checked here
// before anything uses it, and a line that is not exactly one of the three is rejected whole with a reason.
import { StringDecoder } from 'node:string_decoder';
import { isRecord } from '@agent-board/shared';
import { parseScheduleArgs } from '../commands/schedule.mts';
import type { ScheduleArgs, ScheduleFlags } from '../commands/schedule.mts';
import { UsageError } from '../cli.mts';
import { plainLine } from '../output/terminal.mts';

export const MAX_LINE_BYTES = 64 * 1024;
const TITLE_MAX = 500;

// What a field of a line is, and the flag of `board schedule` it stands for. A new field is one more row here, plus where the
// pipeline uses it.
type FieldKind = 'string' | 'boolean';
interface Field {
  kind: FieldKind;
  // Which kind of line carries it.
  line: 'schedule' | 'keep' | 'close';
}

export const LINE_FIELDS: Record<string, Field> = {
  key: { kind: 'string', line: 'schedule' },
  prompt: { kind: 'string', line: 'schedule' },
  version: { kind: 'string', line: 'schedule' },
  title: { kind: 'string', line: 'schedule' },
  agent: { kind: 'string', line: 'schedule' },
  model: { kind: 'string', line: 'schedule' },
  effort: { kind: 'string', line: 'schedule' },
  lane: { kind: 'string', line: 'schedule' },
  priority: { kind: 'string', line: 'schedule' },
  in: { kind: 'string', line: 'schedule' },
  at: { kind: 'string', line: 'schedule' },
  dir: { kind: 'string', line: 'schedule' },
  group: { kind: 'string', line: 'schedule' },
  autoDone: { kind: 'boolean', line: 'schedule' },
  supersede: { kind: 'boolean', line: 'schedule' },
  keep: { kind: 'string', line: 'keep' },
  close: { kind: 'string', line: 'close' },
};

const KEY_MAX = 500;

export type Line =
  | { kind: 'schedule'; key: string; args: ScheduleArgs; flags: ScheduleFlags; dir: string | undefined }
  | { kind: 'keep'; key: string }
  | { kind: 'close'; key: string };

export type ParsedLine = { ok: true; line: Line } | { ok: false; reason: string; key?: string };

const reject = (reason: string, key?: string): ParsedLine => ({
  ok: false,
  reason,
  ...(key === undefined ? {} : { key }),
});

const shown = (name: string): string => JSON.stringify(plainLine(name).slice(0, 40));

function checkedKey(field: string, value: string): string | undefined {
  if (value.trim() === '') return `${field} must not be empty`;
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) return `${field} must not contain control characters`;
  if (value.length > KEY_MAX) return `${field} is longer than ${KEY_MAX} characters`;
  return undefined;
}

/** Reads one line of a script's stdout; `now` is what `in` and `at` count from. */
export function parseLine(source: string, now: Date = new Date()): ParsedLine {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return reject('not valid JSON');
  }
  if (!isRecord(value)) return reject('not a JSON object');
  const names = Object.keys(value);
  const unknown = names.find((name) => !Object.hasOwn(LINE_FIELDS, name));
  if (unknown !== undefined) return reject(`unknown field ${shown(unknown)}`);
  for (const name of names) {
    const field = LINE_FIELDS[name];
    if (field === undefined) continue;
    const kind = typeof value[name];
    if (kind !== field.kind) return reject(`${shown(name)} must be a ${field.kind}`);
  }
  const standalone = names.find((name) => LINE_FIELDS[name]?.line !== 'schedule');
  if (standalone !== undefined) {
    const extra = names.find((name) => name !== standalone);
    if (extra !== undefined) return reject(`${shown(standalone)} stands alone; it cannot come with ${shown(extra)}`);
    const key = value[standalone] as string;
    const problem = checkedKey(standalone, key);
    if (problem !== undefined) return reject(problem);
    return { ok: true, line: { kind: LINE_FIELDS[standalone]?.line === 'keep' ? 'keep' : 'close', key } };
  }
  const key = value['key'];
  if (typeof key !== 'string') return reject('a schedule line needs a "key"');
  const prompt = value['prompt'];
  if (typeof prompt !== 'string' || prompt.trim() === '') return reject('a schedule line needs a "prompt"', key);
  const title = value['title'];
  if (typeof title === 'string') {
    if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(title)) return reject('"title" must not contain control characters', key);
    if (title.length > TITLE_MAX) return reject(`"title" is longer than ${TITLE_MAX} characters`, key);
  }
  const text = (name: string): string | undefined => {
    const field = value[name];
    return typeof field === 'string' ? field : undefined;
  };
  const flags: ScheduleFlags = { key };
  for (const name of [
    'version',
    'title',
    'agent',
    'model',
    'effort',
    'lane',
    'priority',
    'in',
    'at',
    'group',
  ] as const) {
    const field = text(name);
    if (field !== undefined) flags[name] = field;
  }
  if (value['autoDone'] === true) flags.autoDone = true;
  if (value['supersede'] === true) flags.supersede = true;
  try {
    const args = parseScheduleArgs(flags, [prompt], now);
    const dir = text('dir');
    return { ok: true, line: { kind: 'schedule', key, args, flags, dir } };
  } catch (error) {
    if (error instanceof UsageError) return reject(plainLine(error.message).slice(0, 300), key);
    throw error;
  }
}

export type ReadEvent = { line: string } | { tooLong: true };

/**
 * Cuts a script's stdout into lines. A line over 64 KiB is dropped as it comes (one `tooLong` for it) without being held in
 * memory; blank lines are skipped.
 */
export function createLineReader(emit: (event: ReadEvent) => void): {
  push: (chunk: Buffer) => void;
  end: () => void;
} {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  let skipping = false;
  const complete = (line: string): void => {
    if (skipping) {
      skipping = false;
      return;
    }
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (text.trim() === '') return;
    if (Buffer.byteLength(text, 'utf8') > MAX_LINE_BYTES) emit({ tooLong: true });
    else emit({ line: text });
  };
  const take = (text: string): void => {
    const pieces = (rest + text).split('\n');
    rest = pieces.pop() ?? '';
    for (const piece of pieces) complete(piece);
    if (!skipping && rest.length > MAX_LINE_BYTES) {
      emit({ tooLong: true });
      skipping = true;
    }
    if (skipping) rest = '';
  };
  return {
    push: (chunk) => take(decoder.write(chunk)),
    end: () => {
      take(decoder.end());
      if (rest !== '') complete(rest);
      rest = '';
    },
  };
}
