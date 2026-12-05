import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLineReader, LINE_FIELDS, MAX_LINE_BYTES, parseLine } from './lines.mts';
import type { ReadEvent } from './lines.mts';

const NOW = new Date('2026-12-03T10:00:00Z');
const good = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ key: 'https://github.com/o/r/pull/7', prompt: '/review-pr 7', ...extra });

function reason(text: string): string {
  const parsed = parseLine(text, NOW);
  assert.equal(parsed.ok, false, text);
  return parsed.ok ? '' : parsed.reason;
}

test('a schedule line maps its fields onto the flags of board schedule --key', () => {
  const parsed = parseLine(
    good({
      version: 'abc123',
      title: 'Review #7',
      agent: 'reviewer',
      model: 'opus',
      effort: 'high',
      lane: 'reviews',
      priority: 'urgent',
      in: '30m',
      dir: '~/work/app',
      group: 'pr:https://github.com/o/r/pull/7',
      autoDone: true,
      supersede: true,
    }),
    NOW,
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok || parsed.line.kind !== 'schedule') return assert.fail('not a schedule');
  const { args, dir } = parsed.line;
  assert.equal(args.key, 'https://github.com/o/r/pull/7');
  assert.equal(args.version, 'abc123');
  assert.equal(args.prompt, '/review-pr 7');
  assert.equal(args.title, 'Review #7');
  assert.equal(args.agent, 'reviewer');
  assert.equal(args.model, 'opus');
  assert.equal(args.effort, 'high');
  assert.equal(args.lane, 'reviews');
  assert.equal(args.priority, 'urgent');
  assert.equal(args.group, 'pr:https://github.com/o/r/pull/7');
  assert.equal(args.autoDone, true);
  assert.equal(args.supersede, true);
  assert.equal(args.notBefore?.getTime(), NOW.getTime() + 30 * 60_000);
  assert.equal(dir, '~/work/app');
});

test('key and prompt are enough; a multi-line prompt is kept as it is', () => {
  const parsed = parseLine(good({ prompt: 'line one\nline two' }), NOW);
  assert.equal(parsed.ok && parsed.line.kind === 'schedule' && parsed.line.args.prompt, 'line one\nline two');
  assert.equal(parsed.ok && parsed.line.kind === 'schedule' && parsed.line.args.version, undefined);
});

test('at takes a time like the flag does', () => {
  const parsed = parseLine(good({ at: '2026-12-04T09:00:00Z' }), NOW);
  assert.equal(
    parsed.ok && parsed.line.kind === 'schedule' && parsed.line.args.notBefore?.toISOString(),
    '2026-12-04T09:00:00.000Z',
  );
});

test('keep and close lines stand alone and carry a key', () => {
  assert.deepEqual(parseLine('{"keep":"k1"}', NOW), { ok: true, line: { kind: 'keep', key: 'k1' } });
  assert.deepEqual(parseLine('{"close":"k2"}', NOW), { ok: true, line: { kind: 'close', key: 'k2' } });
});

test('a line that is not a JSON object is rejected', () => {
  assert.equal(reason('hello'), 'not valid JSON');
  assert.equal(reason('{"key": '), 'not valid JSON');
  for (const text of ['[]', '"x"', '3', 'null', 'true']) assert.equal(reason(text), 'not a JSON object', text);
});

test('an unknown field rejects the line and is named, cut and without control characters', () => {
  assert.equal(reason(good({ every: '2h' })), 'unknown field "every"');
  for (const name of ['cron', 'hold', 'backlog', 'polish', 'after', 'times', 'new', 'supersedes', 'json'])
    assert.equal(reason(good({ [name]: 'x' })), `unknown field "${name}"`, name);
  assert.equal(reason(good({ ['a\u001b[31m'.repeat(30)]: 1 })).includes('\u001b'), false);
  assert.ok(reason(good({ ['x'.repeat(200)]: 1 })).length < 80);
});

test('a field of the wrong type rejects the line', () => {
  assert.equal(reason(good({ title: 5 })), '"title" must be a string');
  assert.equal(reason(good({ autoDone: 'yes' })), '"autoDone" must be a boolean');
  assert.equal(reason(good({ supersede: 1 })), '"supersede" must be a boolean');
  assert.equal(reason(good({ prompt: ['a'] })), '"prompt" must be a string');
  assert.equal(reason('{"keep": true}'), '"keep" must be a string');
  assert.equal(reason('{"close": null}'), '"close" must be a string');
  assert.equal(reason(good({ version: null })), '"version" must be a string');
});

test('supersede needs a version, as the flag does', () => {
  assert.equal(reason(good({ supersede: true })), '--supersede compares versions: add --version');
  const parsed = parseLine(good({ version: 'abc', supersede: false }), NOW);
  assert.equal(parsed.ok && parsed.line.kind === 'schedule' && parsed.line.args.supersede, false);
});

test('key and prompt are required, and a blank prompt does not count', () => {
  assert.equal(reason('{"prompt": "p"}'), 'a schedule line needs a "key"');
  assert.equal(reason('{"key": "k"}'), 'a schedule line needs a "prompt"');
  assert.equal(reason('{"key": "k", "prompt": "  \\n"}'), 'a schedule line needs a "prompt"');
  assert.equal(reason('{}'), 'a schedule line needs a "key"');
});

test('keep and close cannot be mixed with anything else', () => {
  assert.match(reason('{"close": "k", "prompt": "p"}'), /"close" stands alone; it cannot come with "prompt"/);
  assert.match(reason('{"keep": "k", "key": "k"}'), /stands alone/);
  assert.match(reason('{"keep": "k", "close": "k"}'), /stands alone/);
});

test('keys and versions have the limits of the flags: not empty, no control characters, 500 and 200 characters', () => {
  assert.match(reason(good({ key: ' ' })), /--key must not be empty/);
  assert.match(reason(good({ key: 'a\nb' })), /--key must not contain control characters/);
  assert.match(reason(good({ key: 'k'.repeat(501) })), /--key is longer than 500 characters/);
  assert.equal(parseLine(good({ key: 'k'.repeat(500) }), NOW).ok, true);
  assert.match(reason(good({ version: 'v'.repeat(201) })), /--version is longer than 200 characters/);
  assert.match(reason(good({ version: 'a\u0000b' })), /--version must not contain control characters/);
  assert.equal(reason('{"keep": ""}'), 'keep must not be empty');
  assert.equal(reason('{"close": "a\\tb"}'), 'close must not contain control characters');
  assert.equal(reason(`{"keep": "${'k'.repeat(501)}"}`), 'keep is longer than 500 characters');
});

test('the values are checked like the flags are', () => {
  assert.match(reason(good({ priority: 'asap' })), /unknown priority/);
  assert.match(reason(good({ effort: 'huge' })), /unknown effort/);
  assert.match(reason(good({ model: 'not a model!' })), /not a model name/);
  assert.match(reason(good({ lane: 'Bad Lane' })), /not a lane name/);
  assert.match(reason(good({ agent: 'Bad Agent' })), /not an agent name/);
  assert.match(reason(good({ group: '' })), /--group takes 1 to 200/);
  assert.match(reason(good({ group: 'a\u0007b' })), /--group takes 1 to 200/);
  assert.match(reason(good({ group: 'g'.repeat(201) })), /--group takes 1 to 200/);
  assert.match(reason(good({ in: 'soon' })), /not a duration/);
  assert.match(reason(good({ at: 'whenever' })), /not a time/);
  assert.match(reason(good({ at: '2020-01-01' })), /in the past/);
  assert.match(reason(good({ in: '1h', at: '2027-01-01' })), /cannot be combined/);
});

test('a title has no control characters and at most 500 characters', () => {
  assert.equal(reason(good({ title: 'a\u001b[31mb' })), '"title" must not contain control characters');
  assert.equal(reason(good({ title: 'a\nb' })), '"title" must not contain control characters');
  assert.equal(reason(good({ title: 't'.repeat(501) })), '"title" is longer than 500 characters');
  assert.equal(parseLine(good({ title: 't'.repeat(500) }), NOW).ok, true);
});

test('a rejected schedule line still names its key, so the snapshot does not close it', () => {
  const parsed = parseLine(good({ priority: 'asap' }), NOW);
  assert.equal(parsed.ok, false);
  assert.equal(!parsed.ok && parsed.key, 'https://github.com/o/r/pull/7');
});

test('a rejection never carries a control character of the script', () => {
  const parsed = parseLine(JSON.stringify({ key: 'k', prompt: 'p', priority: 'a\u001b[2Jb' }), NOW);
  // eslint-disable-next-line no-control-regex
  assert.equal(!parsed.ok && /\u001b/.test(parsed.reason), false);
});

test('the field table is the one place a field is added', () => {
  assert.deepEqual(Object.keys(LINE_FIELDS).sort(), [
    'agent',
    'at',
    'autoDone',
    'close',
    'dir',
    'effort',
    'group',
    'in',
    'keep',
    'key',
    'lane',
    'model',
    'priority',
    'prompt',
    'supersede',
    'title',
    'version',
  ]);
});

function read(chunks: (string | Buffer)[]): ReadEvent[] {
  const events: ReadEvent[] = [];
  const reader = createLineReader((event) => events.push(event));
  for (const chunk of chunks) reader.push(Buffer.from(chunk));
  reader.end();
  return events;
}

test('the reader cuts lines at line ends, joins chunks, skips blank lines and keeps a last line without an end', () => {
  assert.deepEqual(read(['{"a":1}\n\n  \n{"b"', ':2}\r\n', 'last']), [
    { line: '{"a":1}' },
    { line: '{"b":2}' },
    { line: 'last' },
  ]);
});

test('a multi-byte character cut between two chunks is read whole', () => {
  const bytes = Buffer.from('é\n', 'utf8');
  assert.deepEqual(read([bytes.subarray(0, 1), bytes.subarray(1)]), [{ line: 'é' }]);
});

test('a line over 64 KiB is reported once and dropped without its tail leaking into the next line', () => {
  const big = 'x'.repeat(MAX_LINE_BYTES + 10);
  assert.deepEqual(read([`${big}\nnext\n`]), [{ tooLong: true }, { line: 'next' }]);
  assert.deepEqual(read([big.slice(0, 40_000), big.slice(40_000), '\n', 'after\n']), [
    { tooLong: true },
    { line: 'after' },
  ]);
  assert.deepEqual(read(['y'.repeat(MAX_LINE_BYTES * 3)]), [{ tooLong: true }]);
  assert.deepEqual(read(['x'.repeat(MAX_LINE_BYTES)]), [{ line: 'x'.repeat(MAX_LINE_BYTES) }]);
});

test('a line of multi-byte characters is measured in bytes', () => {
  const line = 'é'.repeat(MAX_LINE_BYTES / 2 + 1);
  assert.deepEqual(read([`${line}\n`]), [{ tooLong: true }]);
});
