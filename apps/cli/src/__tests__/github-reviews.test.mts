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
  // Who the review is requested from; default: you.
  requests?: FakeRequest[];
  // How long ago the newest review-request change was; null: the PR has no such event.
  changedMinutesAgo?: number | null;
  state?: string;
  isDraft?: boolean;
}

type FakeRequest = { user: string } | { team: string; org?: string } | { bot: string };

const ME = 'me';

// A page of the search answer, as `gh api graphql` prints it.
function searchAnswer(prs: FakePr[]): string {
  const ago = (minutes: number): string =>
    new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const reviewer = (request: FakeRequest, repo: string): unknown => {
    if ('user' in request) return { __typename: 'User', login: request.user };
    if ('team' in request) {
      return { __typename: 'Team', slug: request.team, organization: { login: request.org ?? repo.split('/')[0] } };
    }
    return { __typename: 'Bot' };
  };
  const nodes = prs.map(
    ({
      n,
      repo = REPO,
      sha = SHA(n),
      minutesAgo = 30,
      title = `PR ${n}`,
      author = 'alice',
      requests = [{ user: ME }],
      changedMinutesAgo = 60,
      state = 'OPEN',
      isDraft = false,
    }) => ({
      url: url(n, repo),
      state,
      isDraft,
      reviewRequests: { nodes: requests.map((request) => ({ requestedReviewer: reviewer(request, repo) })) },
      timelineItems: { nodes: changedMinutesAgo === null ? [] : [{ createdAt: ago(changedMinutesAgo) }] },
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
    }),
  );
  return JSON.stringify({
    data: { viewer: { login: ME }, search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
  });
}

// A `gh` that answers the search (and the team lookup of an org, from teams-<org>.json) from files, running the script's own --jq
// with the real jq, and records its arguments.
function fixture(context: TestContext, prs: FakePr[], teams: Record<string, string[]> = { acme: [] }) {
  const root = mkdtempSync(join(tmpdir(), 'board-reviews-test-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const stateHome = join(root, 'state-home');
  mkdirSync(stateHome);
  writeFileSync(join(root, 'answer.json'), searchAnswer(prs));
  for (const [org, slugs] of Object.entries(teams)) {
    const nodes = slugs.map((slug) => ({ slug }));
    const answer = { data: { organization: { teams: { pageInfo: { hasNextPage: false }, nodes } } } };
    writeFileSync(join(root, `teams-${org}.json`), JSON.stringify(answer));
  }
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE/gh.log"
if [ "$1 $2" = "api user" ]; then
  if [ -e "$FAKE/user-fails" ]; then echo "HTTP 401" >&2; exit 1; fi
  echo ${ME}; exit 0
fi
jq= org=
while [ "$#" -gt 0 ]; do
  if [ "$1" = --jq ]; then jq=$2; fi
  case $1 in org=*) org=\${1#org=} ;; esac
  shift
done
if [ -n "$org" ]; then
  if [ -e "$FAKE/teams-fail" ] || [ ! -e "$FAKE/teams-$org.json" ]; then echo "Could not resolve to an Organization" >&2; exit 1; fi
  exec jq -r "$jq" "$FAKE/teams-$org.json"
fi
if [ -e "$FAKE/gh-fails" ]; then echo "HTTP 502: bad gateway" >&2; exit 1; fi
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
  assert.equal(
    readFileSync(join(fx.root, 'gh.log'), 'utf8').match(/^api graphql --paginate/gm)?.length,
    1,
    'the search ran once',
  );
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

const summary = (lines: Record<string, unknown>[]): string[] =>
  lines.map((line) => ('keep' in line ? `keep ${String(line['keep'])}` : `schedule ${String(line['key'])}`));

test(
  'a PR whose request no longer names you or a team of yours prints nothing, so its task is closed',
  { skip },
  (context) => {
    const fx = fixture(
      context,
      [
        { n: 1, requests: [{ user: 'bob' }] },
        { n: 2, requests: [{ team: 'rotation' }] },
        { n: 3, requests: [] },
        { n: 4, requests: [{ bot: 'copilot' }] },
        { n: 5, requests: [{ team: 'core' }] },
        { n: 6, requests: [{ user: 'bob' }, { user: 'ME' }] },
        { n: 7, requests: [{ team: 'Core', org: 'ACME' }] },
      ],
      { acme: ['core'] },
    );
    const result = fx.run();
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(summary(result.lines), [`schedule ${url(5)}`, `schedule ${url(6)}`, `schedule ${url(7)}`]);
  },
);

test('a team of another organization is not yours', { skip }, (context) => {
  const fx = fixture(context, [{ n: 1, requests: [{ team: 'core', org: 'elsewhere' }] }], { acme: ['core'] });
  assert.deepEqual(fx.run().lines, []);
});

test(
  'a review request that changed less than 10 minutes ago is kept, not scheduled; none on record is settled',
  { skip },
  (context) => {
    const fx = fixture(context, [
      { n: 1, changedMinutesAgo: 3 },
      { n: 2, changedMinutesAgo: 11 },
      { n: 3, changedMinutesAgo: null },
      { n: 4, changedMinutesAgo: 3, requests: [{ user: 'bob' }] },
    ]);
    const result = fx.run();
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(summary(result.lines), [`keep ${url(1)}`, `schedule ${url(2)}`, `schedule ${url(3)}`]);
  },
);

test('when your team membership cannot be read, any team request counts as yours', { skip }, (context) => {
  const prs: FakePr[] = [
    { n: 1, requests: [{ team: 'rotation' }] },
    { n: 2, requests: [{ user: 'bob' }] },
  ];
  const fx = fixture(context, prs, { acme: ['core'] });
  fx.flag('teams-fail');
  const result = fx.run();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(summary(result.lines), [`schedule ${url(1)}`]);
  assert.match(result.err, /cannot read your teams in acme/);

  const noLogin = fixture(context, prs, { acme: ['core'] });
  noLogin.flag('user-fails');
  const second = noLogin.run();
  assert.deepEqual(summary(second.lines), [`schedule ${url(1)}`]);
  assert.match(second.err, /cannot read your GitHub login/);
});

test('every owner is asked for your teams once', { skip }, (context) => {
  const fx = fixture(context, [], { acme: [], other: [] });
  assert.equal(fx.run([`${REPO}=${fx.checkout}`, `acme/two=${fx.checkout}`, `Other/app=${fx.checkout}`]).code, 0);
  const asked = readFileSync(join(fx.root, 'gh.log'), 'utf8');
  assert.equal(asked.match(/org=acme/g)?.length, 1);
  assert.equal(asked.match(/org=other/g)?.length, 1);
});

test(
  'a PR that is merged, closed or a draft by now prints nothing, whatever the search index says',
  { skip },
  (context) => {
    const fx = fixture(context, [
      { n: 1, state: 'MERGED' },
      { n: 2, state: 'CLOSED' },
      { n: 3, isDraft: true },
      { n: 4 },
    ]);
    const result = fx.run();
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(summary(result.lines), [`schedule ${url(4)}`]);
  },
);
