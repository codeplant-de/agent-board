#!/bin/sh
# Feedback on your own PRs as intake lines, delayed so a session you have open can take it first: a script for `board intake`.
#
#   github-feedback.sh owner/name=dir [owner/name=dir ...]
#
# Register it, and the intake unit (board setup --enable) runs it every 10 minutes. Leave the closing mode at its default, `todo`:
# you pushing or replying is what makes a PR drop out of the output, and the unit then moves only a task that still waits in Todo
# to Done, never one that is running.
#
#   board intake add github-feedback --every 10m -- ~/.local/bin/github-feedback.sh acme/app=~/workspace/acme/app
#
# For every open PR you authored in those repositories it finds the newest feedback: a review that is not a bare approval, a
# conversation comment by anyone but you (bots included, minus IGNORE_AUTHORS), or a note in your own unsubmitted draft review.
# When anything of yours (a commit, a review, a reply or a comment) is newer than that feedback, the PR prints nothing: a session
# of yours is on it. So does a PR without feedback, or whose newest feedback is older than FEEDBACK_MAX_AGE_DAYS. Otherwise it
# prints a schedule line: the key `pr-feedback:<PR URL>`, the version `<feedback id>-<its time>` (newer feedback is a new version,
# and a note added to a draft is newer feedback), `at` the time of the feedback plus FEEDBACK_DELAY_MINUTES (the task waits in
# Todo until then; omitted when that time is within two minutes or past), the group `pr:<PR URL>` (the same group as
# github-merge-ready.sh: the two never run on one PR at the same time), `"priority": "high"` (so feedback goes before
# merge-ready when both wait for the group), the title `Feedback #<n> <title>`, and `dir`, the repository's checkout on this
# machine (`~` is expanded, and the directory must be one that `board dirs` lists). A PR whose feedback cannot be read prints
# `{"keep": <key>}`, so its task is not closed. When the script ends with exit code 0, the intake unit closes the Todo task of
# every key it did not print. When the search fails the script exits 1, and nothing is closed.
# The script keeps no state. Needs: gh (logged in), a POSIX sh.
#
# Environment:
#   FEEDBACK_COMMAND        the command the task runs, such as a skill invocation. The prompt is then `<command> <PR URL>`,
#                           followed by the same two guards as the default: work in a worktree, and ask with `board ask` before acting.
#                           Default: a plain prompt that asks the agent to go through the feedback and ask before it acts.
#   FEEDBACK_DELAY_MINUTES  how long after the newest feedback the task starts (default: 30)
#   FEEDBACK_MAX_AGE_DAYS   feedback older than this many days is not acted on (default: 7), so old PRs make no tasks
#   IGNORE_AUTHORS          space-separated logins whose comments are not feedback (bots that comment on every push)
#   KEY_PREFIX              put in front of the PR URL to make the task's key (default: pr-feedback:)
#
# The lines are built by gh's --jq, which reads the settings from the environment (gojq and jq both have `env`), so the shell
# never writes JSON. Run it by hand to see them: github-feedback.sh acme/app=~/workspace/acme/app
#
# Moving from the script that kept github-feedback.tsv and ran on a timer of its own: see "Upgrading" in docs/setup.md.
set -u

delay_minutes=${FEEDBACK_DELAY_MINUTES:-30}
max_age_days=${FEEDBACK_MAX_AGE_DAYS:-7}

if [ "$#" -eq 0 ]; then
  echo "usage: $0 owner/name=dir [owner/name=dir ...]" >&2
  exit 2
fi
tab=$(printf '\t')
newline='
'
refuse() {
  echo "github-feedback: $*" >&2
  exit 2
}
case $delay_minutes$max_age_days in '' | *[!0-9]*)
  refuse "FEEDBACK_DELAY_MINUTES and FEEDBACK_MAX_AGE_DAYS must be whole numbers"
  ;;
esac
command -v gh >/dev/null 2>&1 || refuse "gh is not installed or not on PATH"

# One line per repository: the repository, a tab, its directory.
dirs=
search="is:pr is:open author:@me"
for arg in "$@"; do
  case $arg in
    *=*) repo=${arg%%=*} dir=${arg#*=} ;;
    *) refuse "'$arg' is not owner/name=dir" ;;
  esac
  case $repo in
    */*/* | */ | /* | *[!A-Za-z0-9_./-]*) refuse "'$repo' is not a GitHub repository (owner/name)" ;;
    */*) ;;
    *) refuse "'$repo' is not a GitHub repository (owner/name)" ;;
  esac
  # shellcheck disable=SC2088 # the pattern is the literal text "~/"
  case $dir in
    '~') dir=$HOME ;;
    '~/'*) dir=$HOME/${dir#'~/'} ;;
  esac
  case $dir in
    '' | *"$tab"* | *"$newline"*) refuse "the directory of $repo is empty or has a tab or newline in it" ;;
  esac
  [ -d "$dir" ] || refuse "'$dir' (for $repo) is not a directory"
  dirs="$dirs$repo$tab$dir$newline"
  search="$search repo:$repo"
done

GF_PREFIX=${KEY_PREFIX-pr-feedback:}
GF_COMMAND=${FEEDBACK_COMMAND-}
GF_IGNORE=${IGNORE_AUTHORS-}
GF_DELAY=$((delay_minutes * 60))
GF_MAX_AGE=$((max_age_days * 86400))
GF_NOW=$(date +%s)
GF_DIRS=$dirs
export GF_PREFIX GF_COMMAND GF_IGNORE GF_DELAY GF_MAX_AGE GF_NOW GF_DIRS

# The jq program: one line per PR, as a string (gh prints strings as they are).
# Feedback: a submitted review by someone else that is not a bare approval (a review with inline comments counts, which covers
# replies in review threads), a conversation comment by someone else, or your own unsubmitted draft review (only you can see it),
# timed by the newest note added to it. Yours: the head commit and the reviews and comments you submitted; a draft is not acting
# on the PR. A PR whose feedback has an id or time that cannot be read, or whose login is unknown, gets a keep line.
# shellcheck disable=SC2016 # the program's $variables are jq's
jq_program='
  def t: try fromdateiso8601 catch null;
  def clean: gsub("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]"; " ") | gsub(" +"; " ");
  (env.GF_NOW | tonumber) as $now
  | (env.GF_DELAY | tonumber) as $delay
  | (env.GF_MAX_AGE | tonumber) as $maxAge
  | (env.GF_IGNORE | split(" ") | map(select(. != ""))) as $ignore
  | (env.GF_DIRS | split("\n") | map(select(length > 0) | split("\t") | {(.[0] | ascii_downcase): .[1]}) | add) as $dirs
  | (.data.viewer.login // "") as $me
  | .data.search.nodes[]
  | select(.url != null)
  | (.url | capture("^https://github.com/(?<repo>[^/]+/[^/]+)/pull/[0-9]+$")?) as $pr
  | select($pr != null and $dirs[$pr.repo | ascii_downcase] != null)
  | (env.GF_PREFIX + .url) as $key
  | ([.reviews.nodes[]
        | select(.state != "PENDING" and .submittedAt != null)
        | {id, at: (.submittedAt | t), who: (.author.login // "ghost"), draft: false,
           bare: (.state == "APPROVED" and (.body // "") == "" and .comments.totalCount == 0)}]
     + [.comments.nodes[] | {id, at: (.createdAt | t), who: (.author.login // "ghost"), draft: false, bare: false}]
     + [.reviews.nodes[]
        | select(.state == "PENDING" and (.author.login // "") == $me)
        | {id, at: ([.updatedAt, .comments.nodes[].createdAt] | map(t) | map(select(. != null)) | max),
           who: $me, draft: true, bare: ((.body // "") == "" and .comments.totalCount == 0)}]) as $items
  | ([$items[] | select((.draft or .who != $me) and (.who as $w | $ignore | index($w) | not) and (.bare | not) and .at != null)]
     | max_by(.at)) as $newest
  | ([$items[] | select(.who == $me and (.draft | not)) | .at] + [(.commits.nodes[-1].commit.committedDate // "" | t)]
     | map(select(. != null)) | max) as $mine
  | (if $newest == null then null else "\($newest.id)-\($newest.at)" end) as $version
  | if $me == "" then
      {keep: $key}
    elif $newest == null or ($now - $newest.at) > $maxAge or ($mine != null and $mine >= $newest.at) then
      empty
    elif ($version | test("^[A-Za-z0-9_=-]+$") | not) or ($version | length) > 200 then
      {keep: $key}
    else
      ($newest.at + $delay) as $start
      | (.headRefName // "") as $branch
      | {
          key: $key,
          version: $version
        }
        + (if $start > $now + 120 then {at: ($start | todate)} else {} end)
        + {
          group: ("pr:" + .url),
          priority: "high",
          title: ("Feedback #" + (.number | tostring) + " " + (((.title // "") | clean)[0:300])),
          prompt: ((if env.GF_COMMAND != "" then env.GF_COMMAND + " " + .url
              else "Address the review feedback on my PR " + .url
                + (if ($branch | test("^[A-Za-z0-9_./+-]+$")) then " (branch " + $branch + ")" else "" end) + "." end)
            + "\n\nWork in a worktree for that PR, never in this checkout: use the repository'"'"'s own worktree tooling as its CLAUDE.md describes, or `git worktree add` if it has none."
            + (if env.GF_COMMAND != "" then "\nAsk me with `board ask` before you apply, commit, push or reply to anything."
              else "\nIn the worktree, find the unresolved feedback on the PR (reviews, comments and the notes of my unsubmitted draft review), propose fixes, and ask me with `board ask` before you apply, commit, push or reply to anything." end)),
          dir: $dirs[$pr.repo | ascii_downcase]
        }
    end
  | tojson'

# `--paginate` runs the query again for every page. A failed search ends the script with exit code 1, after the lines of the
# pages that were read: the intake unit closes nothing after a run that failed.
# shellcheck disable=SC2016 # the query's $variables are GraphQL's
if ! gh api graphql --paginate \
  -f query='query($q: String!, $endCursor: String) {
    viewer { login }
    search(query: $q, type: ISSUE, first: 20, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest {
        url number headRefName title
        commits(last: 1) { nodes { commit { committedDate } } }
        reviews(last: 50) { nodes { id state body submittedAt updatedAt author { login } comments(last: 50) { totalCount nodes { createdAt } } } }
        comments(last: 100) { nodes { id createdAt author { login } } }
      } }
    }
  }' \
  -f q="$search" \
  --jq "$jq_program"; then
  echo "github-feedback: the search failed" >&2
  exit 1
fi
