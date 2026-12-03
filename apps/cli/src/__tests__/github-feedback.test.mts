import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseLine } from '../intake/lines.mts';
import { exampleFixture, minutesAgo, page, REPO, skip, summary, url } from './helpers/example-script.mts';

interface FakeReview {
  id?: string;
  state?: string;
  body?: string;
  by?: string;
  ago: number;
  // Inline comments on the review: how many, and how long ago the newest was added.
  inline?: number;
  inlineAgo?: number;
}

interface FakeComment {
  id?: string;
  by: string;
  ago: number;
}

interface FakePr {
  n: number;
  repo?: string;
  branch?: string;
  title?: string;
  // Minutes since the head commit.
  commit?: number;
  reviews?: FakeReview[];
  comments?: FakeComment[];
}

function pullRequests(prs: FakePr[], viewer: string | null = 'me'): unknown {
  return page(
    prs.map(
      ({ n, repo = REPO, branch = `feature-${n}`, title = `PR ${n}`, commit = 600, reviews = [], comments = [] }) => ({
        url: url(n, repo),
        number: n,
        headRefName: branch,
        title,
        commits: { nodes: [{ commit: { committedDate: minutesAgo(commit) } }] },
        reviews: {
          nodes: reviews.map(
            ({ id = `R${n}`, state = 'COMMENTED', body = '', by = 'bob', ago, inline = 0, inlineAgo = ago }) => ({
              id,
              state,
              body,
              submittedAt: state === 'PENDING' ? null : minutesAgo(ago),
              updatedAt: minutesAgo(ago),
              author: { login: by },
              comments: { totalCount: inline, nodes: inline === 0 ? [] : [{ createdAt: minutesAgo(inlineAgo) }] },
            }),
          ),
        },
        comments: {
          nodes: comments.map(({ id = `C${n}`, by, ago }) => ({
            id,
            createdAt: minutesAgo(ago),
            author: { login: by },
          })),
        },
      }),
    ),
    viewer,
  );
}

const lines = (context: Parameters<typeof exampleFixture>[0], prs: FakePr[], extra: Record<string, string> = {}) => {
  const fx = exampleFixture(context, 'github-feedback.sh', pullRequests(prs));
  return { fx, result: fx.run(undefined, extra) };
};

test('feedback nobody answered is a schedule line that starts 30 minutes after it', { skip }, (context) => {
  const { fx, result } = lines(context, [
    { n: 1, title: 'Show postal code', branch: 'postal', comments: [{ by: 'bob', ago: 5 }] },
  ]);
  assert.equal(result.code, 0, result.err);
  assert.equal(result.lines.length, 1);
  const line = result.lines[0] ?? {};
  assert.match(String(line['version']), /^C1-\d+$/);
  assert.deepEqual(
    { ...line, version: undefined, at: undefined, prompt: undefined },
    {
      key: `pr-feedback:${url(1)}`,
      version: undefined,
      at: undefined,
      group: `pr:${url(1)}`,
      priority: 'high',
      title: 'Feedback #1 Show postal code',
      prompt: undefined,
      dir: fx.checkout,
    },
  );
  const start = Date.parse(String(line['at']));
  assert.equal(Math.abs(start - (Date.now() + 25 * 60_000)) < 90_000, true, String(line['at']));
  const prompt = String(line['prompt']);
  assert.match(prompt, new RegExp(`Address the review feedback on my PR ${url(1)} \\(branch postal\\)`));
  assert.match(prompt, /worktree/);
  assert.match(prompt, /board ask/);
  assert.doesNotMatch(prompt, /crane|jaschas/);
  assert.equal(parseLine(result.out.trim()).ok, true);
});

test(
  'feedback that has waited out the delay has no start time; FEEDBACK_DELAY_MINUTES moves it',
  { skip },
  (context) => {
    const prs: FakePr[] = [{ n: 1, comments: [{ by: 'bob', ago: 45 }] }];
    const waited = lines(context, prs).result;
    assert.equal('at' in (waited.lines[0] ?? {}), false);
    assert.equal(parseLine(waited.out.trim()).ok, true);
    const longer = lines(context, prs, { FEEDBACK_DELAY_MINUTES: '120' }).result;
    const start = Date.parse(String(longer.lines[0]?.['at']));
    assert.equal(Math.abs(start - (Date.now() + 75 * 60_000)) < 90_000, true);
    assert.equal(parseLine(longer.out.trim()).ok, true);
    const none = lines(context, prs, { FEEDBACK_DELAY_MINUTES: '0' }).result;
    assert.equal('at' in (none.lines[0] ?? {}), false);
  },
);

test(
  'anything of yours that is newer than the feedback means a session is on it: nothing is printed',
  { skip },
  (context) => {
    const { result } = lines(context, [
      { n: 1, comments: [{ by: 'bob', ago: 20 }], commit: 10 },
      {
        n: 2,
        comments: [
          { by: 'bob', ago: 20 },
          { by: 'me', ago: 10 },
        ],
      },
      { n: 3, reviews: [{ ago: 20 }, { id: 'mine', by: 'me', ago: 10 }] },
      { n: 4, comments: [{ by: 'bob', ago: 20 }], commit: 20 },
    ]);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(summary(result.lines), []);
  },
);

test('a bare approval is not feedback; an approval with words or inline comments is', { skip }, (context) => {
  const { result } = lines(context, [
    { n: 1, reviews: [{ state: 'APPROVED', ago: 40 }] },
    { n: 2, reviews: [{ state: 'APPROVED', body: 'Nice, one nit', ago: 40 }] },
    { n: 3, reviews: [{ state: 'APPROVED', inline: 2, ago: 40 }] },
    { n: 4, reviews: [{ state: 'CHANGES_REQUESTED', ago: 40 }] },
  ]);
  assert.deepEqual(
    summary(result.lines),
    [2, 3, 4].map((n) => `schedule pr-feedback:${url(n)}`),
  );
});

test('comments of IGNORE_AUTHORS are not feedback; another bot is', { skip }, (context) => {
  const prs: FakePr[] = [
    { n: 1, comments: [{ by: 'codecov', ago: 40 }] },
    { n: 2, comments: [{ by: 'other-bot', ago: 40 }] },
    {
      n: 3,
      comments: [
        { by: 'codecov', ago: 40 },
        { by: 'bob', ago: 50 },
      ],
    },
  ];
  const { result } = lines(context, prs, { IGNORE_AUTHORS: 'codecov  renovate' });
  assert.deepEqual(
    summary(result.lines),
    [2, 3].map((n) => `schedule pr-feedback:${url(n)}`),
  );
  assert.deepEqual(summary(lines(context, prs).result.lines).length, 3);
});

test(
  'a note in your own draft review is feedback, timed by its newest note, and a draft is not you acting',
  { skip },
  (context) => {
    const { result } = lines(context, [
      { n: 1, reviews: [{ id: 'D1', state: 'PENDING', by: 'me', ago: 90, inline: 1, inlineAgo: 40 }] },
      { n: 2, reviews: [{ id: 'D2', state: 'PENDING', by: 'me', ago: 90 }] },
      {
        n: 3,
        reviews: [{ id: 'D3', state: 'PENDING', by: 'me', ago: 60, inline: 1 }],
        comments: [{ by: 'bob', ago: 90 }],
      },
    ]);
    assert.deepEqual(
      summary(result.lines),
      [1, 3].map((n) => `schedule pr-feedback:${url(n)}`),
    );
    assert.match(String(result.lines[0]?.['version']), /^D1-\d+$/);
    assert.match(String(result.lines[1]?.['version']), /^D3-\d+$/, 'the draft note is newer than the comment');
  },
);

test('newer feedback is a new version', { skip }, (context) => {
  const first = lines(context, [{ n: 1, comments: [{ by: 'bob', ago: 60 }] }]).result;
  const second = lines(context, [{ n: 1, comments: [{ id: 'C2', by: 'bob', ago: 50 }] }]).result;
  assert.notEqual(first.lines[0]?.['version'], second.lines[0]?.['version']);
});

test('feedback older than FEEDBACK_MAX_AGE_DAYS makes no task', { skip }, (context) => {
  const prs: FakePr[] = [
    { n: 1, commit: 20 * 24 * 60, comments: [{ by: 'bob', ago: 6 * 24 * 60 }] },
    { n: 2, commit: 20 * 24 * 60, comments: [{ by: 'bob', ago: 8 * 24 * 60 }] },
    { n: 3, commit: 20 * 24 * 60 },
  ];
  assert.deepEqual(summary(lines(context, prs).result.lines), [`schedule pr-feedback:${url(1)}`]);
  assert.deepEqual(summary(lines(context, prs, { FEEDBACK_MAX_AGE_DAYS: '10' }).result.lines).length, 2);
  assert.deepEqual(summary(lines(context, prs, { FEEDBACK_MAX_AGE_DAYS: '1' }).result.lines), []);
});

test(
  'FEEDBACK_COMMAND makes the prompt the command and the URL, then the guards; KEY_PREFIX changes the key',
  { skip },
  (context) => {
    const { result } = lines(context, [{ n: 1, comments: [{ by: 'bob', ago: 5 }] }], {
      FEEDBACK_COMMAND: '/my-plugin:check-review-feedback',
      KEY_PREFIX: 'fb:',
    });
    const prompt = String(result.lines[0]?.['prompt']);
    assert.equal(prompt.startsWith(`/my-plugin:check-review-feedback ${url(1)}\n`), true, prompt);
    assert.match(prompt, /worktree/);
    assert.match(prompt, /Ask me with `board ask` before you apply, commit, push or reply to anything/);
    assert.equal(result.lines[0]?.['key'], `fb:${url(1)}`);
  },
);

test('every line is one the intake pipeline accepts, whatever the title and branch hold', { skip }, (context) => {
  const { result } = lines(context, [
    {
      n: 1,
      title: 'Two\nlines\tand \u001b[31mescapes\\ "quoted"   here',
      branch: 'a"b\nc',
      comments: [{ id: 'C=1_x-y', by: 'bob', ago: 5 }],
    },
    { n: 2, title: 'x'.repeat(900), comments: [{ by: 'bob', ago: 5 }] },
  ]);
  assert.equal(result.code, 0, result.err);
  assert.equal(result.lines.length, 2);
  for (const line of result.out.trim().split('\n')) {
    const parsed = parseLine(line);
    assert.equal(parsed.ok, true, `${line}: ${JSON.stringify(parsed)}`);
  }
  assert.equal(result.lines[0]?.['title'], 'Feedback #1 Two lines and [31mescapes\\ "quoted" here');
  assert.doesNotMatch(String(result.lines[0]?.['prompt']), /branch/);
});

test('feedback with an id that is not plain, or without a known login, is kept', { skip }, (context) => {
  const odd = lines(context, [{ n: 1, comments: [{ id: 'a b', by: 'bob', ago: 5 }] }]).result;
  assert.deepEqual(summary(odd.lines), [`keep pr-feedback:${url(1)}`]);
  const fx = exampleFixture(
    context,
    'github-feedback.sh',
    pullRequests([{ n: 1, comments: [{ by: 'bob', ago: 5 }] }], null),
  );
  assert.deepEqual(summary(fx.run().lines), [`keep pr-feedback:${url(1)}`]);
});

test(
  'each repository has its own directory; a PR of a repository that was not given is not printed',
  { skip },
  (context) => {
    const fx = exampleFixture(
      context,
      'github-feedback.sh',
      pullRequests([
        { n: 1, comments: [{ by: 'bob', ago: 5 }] },
        { n: 2, repo: 'Acme/Other', comments: [{ by: 'bob', ago: 5 }] },
        { n: 3, repo: 'acme/unlisted', comments: [{ by: 'bob', ago: 5 }] },
      ]),
    );
    const other = join(fx.root, 'my dir');
    mkdirSync(other);
    const result = fx.run([`${REPO}=${fx.checkout}`, 'acme/other=~/my dir']);
    assert.deepEqual(
      result.lines.map(({ key, dir }) => [key, dir]),
      [
        [`pr-feedback:${url(1)}`, fx.checkout],
        [`pr-feedback:${url(2, 'Acme/Other')}`, other],
      ],
    );
    assert.match(fx.ghLog(), /is:pr is:open author:@me repo:acme\/app repo:acme\/other/);
  },
);

test('a failed search exits 1 with a message and prints nothing', { skip }, (context) => {
  const fx = exampleFixture(context, 'github-feedback.sh', pullRequests([]));
  fx.flag('gh-fails');
  const result = fx.run();
  assert.equal(result.code, 1);
  assert.equal(result.out, '');
  assert.match(result.err, /the search failed/);
});

test('a bad argument or setting is refused before gh runs', { skip }, (context) => {
  const fx = exampleFixture(context, 'github-feedback.sh', pullRequests([]));
  const bad: [string[], Record<string, string>, RegExp][] = [
    [[], {}, /usage:/],
    [['acme/app'], {}, /not owner\/name=dir/],
    [[`app=${fx.checkout}`], {}, /not a GitHub repository/],
    [['acme/app=/does/not/exist'], {}, /not a directory/],
    [[`${REPO}=${fx.checkout}`], { FEEDBACK_DELAY_MINUTES: '5m' }, /must be whole numbers/],
    [[`${REPO}=${fx.checkout}`], { FEEDBACK_MAX_AGE_DAYS: '-1' }, /must be whole numbers/],
  ];
  for (const [args, env, message] of bad) {
    const result = fx.run(args, env);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.err}`);
    assert.match(result.err, message);
  }
  assert.throws(() => fx.ghLog(), /ENOENT/);
});
