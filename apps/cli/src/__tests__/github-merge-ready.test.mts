import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseLine } from '../intake/lines.mts';
import { exampleFixture, page, REPO, SHA, skip, summary, url } from './helpers/example-script.mts';

interface FakePr {
  n: number;
  repo?: string;
  sha?: string | null;
  mergeable?: string;
  decision?: string | null;
  requests?: number;
  rollup?: string | null;
  title?: string;
  base?: string;
}

function pullRequests(prs: FakePr[]): unknown {
  return page(
    prs.map(
      ({
        n,
        repo = REPO,
        sha = SHA(n),
        mergeable = 'MERGEABLE',
        decision = 'APPROVED',
        requests = 0,
        rollup = 'FAILURE',
        title = `PR ${n}`,
        base = 'main',
      }) => ({
        url: url(n, repo),
        number: n,
        headRefOid: sha,
        baseRefName: base,
        mergeable,
        reviewDecision: decision,
        title,
        reviewRequests: { totalCount: requests },
        commits: { nodes: [{ commit: { statusCheckRollup: rollup === null ? null : { state: rollup } } }] },
      }),
    ),
  );
}

type FakeCheck =
  { run: string; conclusion?: string; required?: boolean } | { status: string; state: string; required?: boolean };

// The answer of the per-PR check query.
function checks(contexts: FakeCheck[], hasNextPage = false): unknown {
  const nodes = contexts.map((check) =>
    'run' in check
      ? {
          __typename: 'CheckRun',
          status: check.run,
          conclusion: check.conclusion ?? null,
          isRequired: check.required ?? false,
        }
      : { __typename: 'StatusContext', state: check.state, isRequired: check.required ?? false },
  );
  return {
    data: {
      repository: {
        pullRequest: {
          commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage }, nodes } } } }] },
        },
      },
    },
  };
}

const failed: FakeCheck = { run: 'COMPLETED', conclusion: 'FAILURE' };
const passed: FakeCheck = { run: 'COMPLETED', conclusion: 'SUCCESS' };
const running: FakeCheck = { run: 'IN_PROGRESS' };

test(
  'a PR with conflicts is one schedule line: key, version, group, autoDone, title and a plain prompt',
  { skip },
  (context) => {
    const fx = exampleFixture(
      context,
      'github-merge-ready.sh',
      pullRequests([{ n: 1, mergeable: 'CONFLICTING', title: 'Show postal code', base: 'develop' }]),
    );
    const result = fx.run();
    assert.equal(result.code, 0, result.err);
    assert.equal(result.lines.length, 1);
    const [line] = result.lines;
    assert.deepEqual(
      { ...line, prompt: undefined },
      {
        key: `merge-ready:${url(1)}`,
        version: `${SHA(1)}:conflict`,
        supersede: true,
        group: `pr:${url(1)}`,
        autoDone: true,
        title: 'Merge-ready #1 Show postal code (conflict)',
        prompt: undefined,
        dir: fx.checkout,
      },
    );
    const prompt = line?.['prompt'] as string;
    assert.match(prompt, new RegExp(`${url(1)}`));
    assert.match(prompt, /targets develop/);
    assert.match(prompt, new RegExp(`head ${SHA(1)}, reason: it has merge conflicts`));
    assert.match(prompt, /Rebase the branch onto its base/);
    assert.match(prompt, /worktree/);
    assert.match(prompt, /Never merge the PR/);
    assert.match(prompt, /end the task in Done without asking/);
    assert.equal(parseLine(result.out.trim()).ok, true);
    assert.equal(fx.ghLog().match(/n=/g), null, 'conflicts need no check lookup');
  },
);

test('a failed required check is a ci line; a failed check that is not required is not', { skip }, (context) => {
  const fx = exampleFixture(context, 'github-merge-ready.sh', pullRequests([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]), {
    1: checks([{ ...failed, required: true }, passed]),
    2: checks([{ ...passed, required: true }, failed]),
    3: checks([failed, passed]),
    4: checks([passed, passed]),
  });
  const result = fx.run();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(
    result.lines.map(({ key, version, prompt }) => [key, version, /a required check failed/.test(String(prompt))]),
    [
      [`merge-ready:${url(1)}`, `${SHA(1)}:ci`, true],
      [`merge-ready:${url(3)}`, `${SHA(3)}:ci`, true],
    ],
    'PR 2 failed only a check the base does not require, PR 4 passes',
  );
  for (const line of result.out.trim().split('\n')) assert.equal(parseLine(line).ok, true, line);
});

test('checks still running, an unreadable lookup and an unknown merge state keep the PR', { skip }, (context) => {
  const fx = exampleFixture(
    context,
    'github-merge-ready.sh',
    pullRequests([
      { n: 1, rollup: 'PENDING' },
      { n: 2 },
      { n: 3 },
      { n: 4, mergeable: 'UNKNOWN' },
      { n: 5, sha: 'not a sha', mergeable: 'CONFLICTING' },
      { n: 6, rollup: 'PENDING' },
    ]),
    {
      1: checks([{ ...running, required: true }, failed]),
      3: checks([failed], true),
      6: checks([]),
    },
  );
  const result = fx.run();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(
    summary(result.lines),
    [1, 2, 3, 4, 5, 6].map((n) => `keep ${'merge-ready:' + url(n)}`),
  );
  assert.match(result.err, /cannot read the checks of .*\/pull\/2: HTTP 500/);
  assert.match(result.err, new RegExp(`${url(3)} has more than 100 checks.*kept`));
});

test('a green rollup, no checks at all and a ready PR print nothing', { skip }, (context) => {
  const fx = exampleFixture(
    context,
    'github-merge-ready.sh',
    pullRequests([
      { n: 1, rollup: 'SUCCESS' },
      { n: 2, rollup: null },
      { n: 3, rollup: 'PENDING' },
    ]),
    { 3: checks([{ ...passed, required: true }, running]) },
  );
  const result = fx.run();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.lines, []);
  assert.equal(fx.ghLog().match(/n=/g)?.length, 1, 'only the PR whose rollup is not green is looked up');
});

test('only PRs that wait for no review and have no changes requested are looked at', { skip }, (context) => {
  const fx = exampleFixture(
    context,
    'github-merge-ready.sh',
    pullRequests([
      { n: 1, decision: 'APPROVED', mergeable: 'CONFLICTING' },
      { n: 2, decision: null, mergeable: 'CONFLICTING' },
      { n: 3, decision: 'REVIEW_REQUIRED', requests: 0, mergeable: 'CONFLICTING' },
      { n: 4, decision: 'REVIEW_REQUIRED', requests: 1, mergeable: 'CONFLICTING' },
      { n: 5, decision: 'CHANGES_REQUESTED', requests: 0, mergeable: 'CONFLICTING' },
      { n: 6, decision: 'APPROVED', requests: 2, mergeable: 'CONFLICTING' },
    ]),
  );
  const result = fx.run();
  assert.deepEqual(
    result.lines.map((line) => line['key']),
    [1, 2, 3, 6].map((n) => `merge-ready:${url(n)}`),
  );
});

test(
  'MERGE_READY_COMMAND makes the prompt a command with the trigger; KEY_PREFIX changes the key',
  { skip },
  (context) => {
    const fx = exampleFixture(context, 'github-merge-ready.sh', pullRequests([{ n: 1, mergeable: 'CONFLICTING' }]));
    const result = fx.run(undefined, { MERGE_READY_COMMAND: '/my-plugin:make-merge-ready', KEY_PREFIX: 'mr:' });
    assert.equal(result.code, 0, result.err);
    assert.equal(result.lines[0]?.['prompt'], `/my-plugin:make-merge-ready ${url(1)} --trigger ${SHA(1)}:conflict`);
    assert.equal(result.lines[0]?.['key'], `mr:${url(1)}`);
  },
);

test('every line is one the intake pipeline accepts, whatever the title holds', { skip }, (context) => {
  const fx = exampleFixture(
    context,
    'github-merge-ready.sh',
    pullRequests([
      { n: 1, mergeable: 'CONFLICTING', title: 'Two\nlines\tand \u001b[31mescapes\\ "quoted"   here', base: 'a"b\nc' },
      { n: 2, mergeable: 'CONFLICTING', title: 'x'.repeat(900) },
    ]),
  );
  const result = fx.run();
  assert.equal(result.code, 0, result.err);
  assert.equal(result.lines.length, 2);
  for (const line of result.out.trim().split('\n')) {
    const parsed = parseLine(line);
    assert.equal(parsed.ok, true, `${line}: ${JSON.stringify(parsed)}`);
  }
  assert.equal(result.lines[0]?.['title'], 'Merge-ready #1 Two lines and [31mescapes\\ "quoted" here (conflict)');
  assert.equal((result.lines[1]?.['title'] as string).length <= 330, true);
});

test(
  'each repository has its own directory; a PR of a repository that was not given is not printed',
  { skip },
  (context) => {
    const fx = exampleFixture(
      context,
      'github-merge-ready.sh',
      pullRequests([
        { n: 1, mergeable: 'CONFLICTING' },
        { n: 2, mergeable: 'CONFLICTING', repo: 'Acme/Other' },
        { n: 3, mergeable: 'CONFLICTING', repo: 'acme/unlisted' },
      ]),
    );
    const other = join(fx.root, 'my dir');
    mkdirSync(other);
    const result = fx.run([`${REPO}=${fx.checkout}`, 'acme/other=~/my dir']);
    assert.deepEqual(
      result.lines.map(({ key, dir }) => [key, dir]),
      [
        [`merge-ready:${url(1)}`, fx.checkout],
        [`merge-ready:${url(2, 'Acme/Other')}`, other],
      ],
    );
    assert.match(fx.ghLog(), /repo:acme\/app repo:acme\/other/);
  },
);

test('a failed search exits 1 with a message and prints nothing', { skip }, (context) => {
  const fx = exampleFixture(context, 'github-merge-ready.sh', pullRequests([{ n: 1, mergeable: 'CONFLICTING' }]));
  fx.flag('gh-fails');
  const result = fx.run();
  assert.equal(result.code, 1);
  assert.equal(result.out, '');
  assert.match(result.err, /the search failed/);
});

test('a bad argument is refused before gh runs', { skip }, (context) => {
  const fx = exampleFixture(context, 'github-merge-ready.sh', pullRequests([]));
  const bad: [string[], RegExp][] = [
    [[], /usage:/],
    [['acme/app'], /not owner\/name=dir/],
    [[`app=${fx.checkout}`], /not a GitHub repository/],
    [['acme/app=/does/not/exist'], /not a directory/],
  ];
  for (const [args, message] of bad) {
    const result = fx.run(args);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.err}`);
    assert.match(result.err, message);
  }
  assert.throws(() => fx.ghLog(), /ENOENT/);
});

test('a cancelled, timed out or action-required check is failed; a stale one is still running', { skip }, (context) => {
  const fx = exampleFixture(
    context,
    'github-merge-ready.sh',
    pullRequests([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }]),
    {
      1: checks([{ run: 'COMPLETED', conclusion: 'ACTION_REQUIRED', required: true }]),
      2: checks([{ run: 'COMPLETED', conclusion: 'CANCELLED', required: true }]),
      3: checks([{ run: 'COMPLETED', conclusion: 'TIMED_OUT', required: true }]),
      4: checks([{ run: 'COMPLETED', conclusion: 'STALE', required: true }]),
      5: checks([{ status: 'ERROR', state: 'ERROR', required: true }]),
    },
  );
  const result = fx.run();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(summary(result.lines), [
    `schedule merge-ready:${url(1)}`,
    `schedule merge-ready:${url(2)}`,
    `schedule merge-ready:${url(3)}`,
    `keep merge-ready:${url(4)}`,
    `schedule merge-ready:${url(5)}`,
  ]);
});

test('a base branch name that is not plain is not put in the prompt', { skip }, (context) => {
  const fx = exampleFixture(
    context,
    'github-merge-ready.sh',
    pullRequests([
      { n: 1, mergeable: 'CONFLICTING', base: 'a"b\nc' },
      { n: 2, mergeable: 'CONFLICTING', base: 'release/1.0' },
    ]),
  );
  const result = fx.run();
  assert.match(String(result.lines[0]?.['prompt']), /targets its base branch\./);
  assert.match(String(result.lines[1]?.['prompt']), /targets release\/1\.0\./);
});
