#!/bin/sh
# Review requests as intake lines: a script for `board intake` that prints one JSON line per pull request.
#
#   github-reviews.sh owner/name=dir [owner/name=dir ...]
#
# Register it, and the intake unit (board setup --enable) runs it every 10 minutes:
#
#   board intake add github-reviews --every 10m -- ~/.local/bin/github-reviews.sh acme/app=~/workspace/acme/app
#
# For every open, non-draft PR in those repositories that asks for your review (review-requested:@me) and whose head commit is at
# least 10 minutes old, it prints a schedule line: the PR URL as the key, the head sha as the version, `/review-pr <url> --auto`
# as the prompt, and `dir` (the repository's checkout on this machine; `~` is expanded, and the directory must be one that
# `board dirs` lists). The board makes one task per PR, and a new head sends a task that waits in Needs me or is Done back to
# Todo. With `"supersede": true` a new head also replaces a review that is queued, waiting or running (a running one is stopped
# first), so the review of a stale commit does not run; that needs a board server that lists `task.supersede`. A PR that is listed but skipped (its head is too new, or gh gave no readable head) prints `{"keep": <key>}`, so its task
# is not closed. A PR that no longer asks for the review prints nothing: when the script ends with exit code 0, the intake unit
# moves the Todo task of every key it did not print to Done. When the search fails the script exits 1, and nothing is closed.
# The script keeps no state. Needs: gh (logged in), a POSIX sh.
#
# Environment:
#   BOARD_AGENT   the agent of this machine's config.json the reviews run as (default: reviewer)
#   BOARD_LANE    the lane the reviews ask for (default: reviews); a machine without that lane runs them in its default lane
#   KEY_PREFIX    put in front of the PR URL to make the task's key (default: none, the bare URL)
#
# The lines are built by gh's --jq, which reads the settings from the environment (gojq and jq both have `env`), so the shell
# never writes JSON. Run it by hand to see them: github-reviews.sh acme/app=~/workspace/acme/app
#
# Moving from the script that kept github-reviews.tsv and ran on a timer of its own: see "Upgrading" in docs/setup.md. The keys
# are the same, so the tasks it made keep deduping.
set -u

settle_seconds=600
tab=$(printf '\t')
newline='
'

if [ "$#" -eq 0 ]; then
  echo "usage: $0 owner/name=dir [owner/name=dir ...]" >&2
  exit 2
fi
refuse() {
  echo "github-reviews: $*" >&2
  exit 2
}
command -v gh >/dev/null 2>&1 || refuse "gh is not installed or not on PATH"

# One line per repository: the repository, a tab, its directory.
dirs=
search="is:pr is:open draft:false review-requested:@me"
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

GR_AGENT=${BOARD_AGENT:-reviewer}
GR_LANE=${BOARD_LANE:-reviews}
GR_PREFIX=${KEY_PREFIX-}
GR_SETTLE=$settle_seconds
GR_NOW=$(date +%s)
GR_DIRS=$dirs
export GR_AGENT GR_LANE GR_PREFIX GR_SETTLE GR_NOW GR_DIRS

# The jq program: one line per PR, as a string (gh prints strings as they are). A PR whose head is not a sha, whose commit time
# cannot be read or whose head is younger than GR_SETTLE gets a keep line. Control characters leave the title as spaces.
# shellcheck disable=SC2016 # the program's $variables are jq's
jq_program='
  (env.GR_NOW | tonumber) as $now
  | (env.GR_SETTLE | tonumber) as $settle
  | (env.GR_DIRS | split("\n") | map(select(length > 0) | split("\t") | {(.[0] | ascii_downcase): .[1]}) | add) as $dirs
  | .data.search.nodes[]
  | select(.url != null)
  | (.url | capture("^https://github.com/(?<repo>[^/]+/[^/]+)/pull/[0-9]+$")?) as $pr
  | select($pr != null and $dirs[$pr.repo | ascii_downcase] != null)
  | (env.GR_PREFIX + .url) as $key
  | (try (.commits.nodes[-1].commit.committedDate | fromdateiso8601) catch null) as $committed
  | (.headRefOid // "") as $sha
  | if ($sha | test("^[0-9a-f]{7,64}$") | not) or $committed == null or ($now - $committed) < $settle then
      {keep: $key}
    else
      {
        key: $key,
        version: $sha,
        supersede: true,
        prompt: ("/review-pr " + .url + " --auto"),
        title: ("#" + (.number | tostring) + " " + (((.title // "") | gsub("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]"; " ") | gsub(" +"; " "))[0:300]) + " (" + ((.author.login // "ghost") | gsub("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]"; " ")) + ")"),
        agent: env.GR_AGENT,
        lane: env.GR_LANE,
        dir: $dirs[$pr.repo | ascii_downcase]
      }
    end
  | tojson'

# `--paginate` runs the query again for every page. A failed search ends the script with exit code 1, after the lines of the
# pages that were read: the intake unit closes nothing after a run that failed.
# shellcheck disable=SC2016 # the query's $variables are GraphQL's
if ! gh api graphql --paginate \
  -f query='query($q: String!, $endCursor: String) {
    search(query: $q, type: ISSUE, first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest {
        url number headRefOid title author { login }
        commits(last: 1) { nodes { commit { committedDate } } }
      } }
    }
  }' \
  -f q="$search" \
  --jq "$jq_program"; then
  echo "github-reviews: the search failed" >&2
  exit 1
fi
