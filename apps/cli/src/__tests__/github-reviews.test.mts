import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseLine } from '../intake/lines.mts';

const script = fileURLToPath(new URL('../../examples/github-reviews.sh', import.meta.url));
const hasJq = spawnSync('jq', ['--version']).status === 0;
const skip = hasJq ? false : 'jq is not installed';

const REPO = 'acme/app';
const url = (n: number, repo = REPO): string => `https://github.com/${repo}/pull/${n}`;
const SHA = (n: number): string => `abc${n}0`.padEnd(40, 'f');

interface FakePr {
  n: number;
  repo?: string;
  sha?: string | null;
  minutesAgo?: number | null;
  title?: string;
  author?: string | null;
}

// A page of the search answer, as `gh api graphql` prints it.
function searchAnswer(prs: FakePr[]): string {
  const nodes = prs.map(({ n, repo = REPO, sha = SHA(n), minutesAgo = 30, title = `PR ${n}`, author = 'alice' }) => ({
    url: url(n, repo),
    number: n,
    headRefOid: sha,
    title,
    author: author === null ? null : { login: author },
    commits: {
      nodes:
        minutesAgo === null
          ? []
          : [
              {
                commit: {
                  committedDate: new Date(Date.now() - minutesAgo * 60_000).toISOString().replace(/\.\d+Z$/, 'Z'),
                },
              },
            ],
    },
  }));
  return JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
}

// A `gh` that answers the search from a file, running the script's own --jq with the real jq, and records its arguments.
function fixture(context: TestContext, prs: FakePr[]) {
  const root = mkdtempSync(join(tmpdir(), 'board-reviews-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const stateHome = join(root, 'state-home');
  mkdirSync(stateHome);
  writeFileSync(join(root, 'answer.json'), searchAnswer(prs));
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE/gh.log"
if [ -e "$FAKE/gh-fails" ]; then echo "HTTP 502: bad gateway" >&2; exit 1; fi
jq=
while [ "$#" -gt 0 ]; do if [ "$1" = --jq ]; then jq=$2; fi; shift; done
exec jq -r "$jq" "$FAKE/answer.json"
`,
    { mode: 0o755 },
  );
  const checkout = join(root, 'checkout');
  mkdirSync(checkout);
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, XDG_STATE_HOME: stateHome, FAKE: root };
  return {
    root,
    checkout,
    stateHome,
    flag: (name: string) => writeFileSync(join(root, name), ''),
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

test(
  'a settled PR is one schedule line: URL as the key, head as the version, the review prompt, agent, lane and directory',
  { skip },
  (context) => {
    const fx = fixture(context, [{ n: 1, title: 'Show postal code', author: 'alice' }]);
    const result = fx.run();
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(result.lines, [
      {
        key: url(1),
        version: SHA(1),
        supersede: true,
        prompt: `/review-pr ${url(1)} --auto`,
        title: '#1 Show postal code (alice)',
        agent: 'reviewer',
        lane: 'reviews',
        dir: fx.checkout,
      },
    ]);
    const parsed = parseLine(result.out.trim());
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
  },
);

test(
  'every line the script prints is one the intake pipeline accepts, whatever the title holds',
  { skip },
  (context) => {
    const fx = fixture(context, [
      { n: 1, title: 'Two\nlines\tand \u001b[31mescapes\\ "quoted"   here', author: 'a"b' },
      { n: 2, title: 'x'.repeat(900), author: null },
      { n: 3, minutesAgo: 2 },
      { n: 4, sha: 'not a sha' },
      { n: 5, minutesAgo: null },
    ]);
    const result = fx.run();
    assert.equal(result.code, 0, result.err);
    assert.equal(result.lines.length, 5);
    for (const line of result.out.trim().split('\n')) {
      const parsed = parseLine(line);
      assert.equal(parsed.ok, true, `${line}: ${JSON.stringify(parsed)}`);
    }
    assert.equal(result.lines[0]?.['title'], '#1 Two lines and [31mescapes\\ "quoted" here (a"b)');
    assert.equal((result.lines[1]?.['title'] as string).length <= 320, true);
    assert.match(result.lines[1]?.['title'] as string, / \(ghost\)$/);
  },
);

test(
  'a PR that is listed but skipped is kept, not scheduled: head too new, no sha, no commit time',
  { skip },
  (context) => {
    const fx = fixture(context, [
      { n: 3, minutesAgo: 2 },
      { n: 4, sha: 'not a sha' },
      { n: 5, minutesAgo: null },
      { n: 6, minutesAgo: 11 },
      { n: 7, minutesAgo: 9 },
    ]);
    const result = fx.run();
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(
      result.lines.map((line) => ('keep' in line ? `keep ${String(line['keep'])}` : `schedule ${String(line['key'])}`)),
      [`keep ${url(3)}`, `keep ${url(4)}`, `keep ${url(5)}`, `schedule ${url(6)}`, `keep ${url(7)}`],
    );
  },
);

test(
  'each repository gets its own directory, with ~ expanded; the environment sets agent, lane and the key prefix',
  { skip },
  (context) => {
    const fx = fixture(context, [{ n: 1 }, { n: 2, repo: 'acme/other' }, { n: 3, repo: 'acme/unlisted' }]);
    const other = join(fx.root, 'my dir');
    mkdirSync(other);
    const result = fx.run([`${REPO}=${fx.checkout}`, 'acme/other=~/my dir'], {
      BOARD_AGENT: 'bot',
      BOARD_LANE: 'fast',
      KEY_PREFIX: 'github-review:',
    });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(
      result.lines.map(({ key, dir, agent, lane }) => [key, dir, agent, lane]),
      [
        [`github-review:${url(1)}`, fx.checkout, 'bot', 'fast'],
        [`github-review:${url(2, 'acme/other')}`, other, 'bot', 'fast'],
      ],
      'a PR of a repository that was not given is not printed',
    );
  },
);

test('a failed search exits 1 with a message and prints nothing', { skip }, (context) => {
  const fx = fixture(context, [{ n: 1 }]);
  fx.flag('gh-fails');
  const result = fx.run();
  assert.equal(result.code, 1);
  assert.equal(result.out, '');
  assert.match(result.err, /bad gateway/);
  assert.match(result.err, /the search failed/);
});

test('it keeps no state and calls no board: the state directory stays empty', { skip }, (context) => {
  const fx = fixture(context, [{ n: 1 }]);
  assert.equal(fx.run().code, 0);
  assert.deepEqual(readdirSync(fx.stateHome), []);
  assert.equal(existsSync(join(fx.root, 'calls.log')), false);
});

test('the search names every repository, and a bad argument is refused before gh runs', { skip }, (context) => {
  const fx = fixture(context, []);
  assert.equal(fx.run([`${REPO}=${fx.checkout}`, `acme/other=${fx.checkout}`]).code, 0);
  const asked = readFileSync(join(fx.root, 'gh.log'), 'utf8');
  assert.match(asked, /repo:acme\/app repo:acme\/other/);
  assert.match(asked, /review-requested:@me/);
  const bad: [string[], RegExp][] = [
    [[], /usage:/],
    [['acme/app'], /not owner\/name=dir/],
    [[`app=${fx.checkout}`], /not a GitHub repository/],
    [[`acme/app/x=${fx.checkout}`], /not a GitHub repository/],
    [['acme/app=/does/not/exist'], /not a directory/],
    [[`acme/app=`], /empty|not a directory/],
  ];
  for (const [args, message] of bad) {
    const result = fx.run(args);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.err}`);
    assert.match(result.err, message);
  }
  assert.equal(readFileSync(join(fx.root, 'gh.log'), 'utf8').match(/^api graphql/gm)?.length, 1, 'gh ran once');
});

test('without gh on PATH the script says so and exits 2', { skip }, (context) => {
  const fx = fixture(context, []);
  const result = spawnSync('/bin/sh', [script, `${REPO}=${fx.checkout}`], {
    env: { PATH: '/nonexistent', HOME: fx.root },
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /gh is not installed/);
});

test('a repository is found whatever case the user typed and GitHub prints', { skip }, (context) => {
  const fx = fixture(context, [{ n: 1, repo: 'Acme/App' }]);
  const result = fx.run([`${REPO}=${fx.checkout}`]);
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(
    result.lines.map((line) => [line['key'], line['dir']]),
    [[url(1, 'Acme/App'), fx.checkout]],
  );
  const reverse = fixture(context, [{ n: 1 }]).run([`Acme/App=${fx.checkout}`]);
  assert.equal(reverse.lines.length, 1);
});
