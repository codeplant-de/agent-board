import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

export const hasJq = spawnSync('jq', ['--version']).status === 0;
export const skip = hasJq ? false : 'jq is not installed';

export const REPO = 'acme/app';
export const url = (n: number, repo = REPO): string => `https://github.com/${repo}/pull/${n}`;
export const SHA = (n: number): string => `abc${n}0`.padEnd(40, 'f');
export const minutesAgo = (minutes: number): string =>
  new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * The search answer is one page of `gh api graphql`; `lookups` answers the per-PR queries that carry `-F n=<number>`, from
 * `lookup-<number>.json`. A `gh` that has no file for a lookup fails it. The script's own --jq runs with the real jq.
 */
export function exampleFixture(
  context: TestContext,
  name: string,
  search: unknown,
  lookups: Record<number, unknown> = {},
) {
  const script = fileURLToPath(new URL(`../../../examples/${name}`, import.meta.url));
  const root = mkdtempSync(join(tmpdir(), 'board-example-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(root, 'answer.json'), JSON.stringify(search));
  for (const [number, answer] of Object.entries(lookups))
    writeFileSync(join(root, `lookup-${number}.json`), JSON.stringify(answer));
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE/gh.log"
jq= n=
while [ "$#" -gt 0 ]; do
  if [ "$1" = --jq ]; then jq=$2; fi
  case $1 in n=*) n=\${1#n=} ;; esac
  shift
done
if [ -n "$n" ]; then
  if [ ! -e "$FAKE/lookup-$n.json" ]; then echo "HTTP 500: lookup failed" >&2; exit 1; fi
  exec jq -r "$jq" "$FAKE/lookup-$n.json"
fi
if [ -e "$FAKE/gh-fails" ]; then echo "HTTP 502: bad gateway" >&2; exit 1; fi
exec jq -r "$jq" "$FAKE/answer.json"
`,
    { mode: 0o755 },
  );
  const checkout = join(root, 'checkout');
  mkdirSync(checkout);
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, FAKE: root };
  return {
    root,
    checkout,
    flag: (flag: string) => writeFileSync(join(root, flag), ''),
    ghLog: () => readFileSync(join(root, 'gh.log'), 'utf8'),
    run(args: string[] = [`${REPO}=${checkout}`], extra: Record<string, string> = {}) {
      const result = spawnSync('/bin/sh', [script, ...args], {
        env: { ...env, ...extra },
        encoding: 'utf8',
        cwd: root,
      });
      return {
        code: result.status,
        err: result.stderr,
        out: result.stdout,
        lines: result.stdout
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      };
    },
  };
}

export const page = (nodes: unknown[], viewer: string | null = 'me'): unknown => ({
  data: {
    viewer: viewer === null ? null : { login: viewer },
    search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
  },
});

export const summary = (lines: Record<string, unknown>[]): string[] =>
  lines.map((line) => ('keep' in line ? `keep ${String(line['keep'])}` : `schedule ${String(line['key'])}`));
