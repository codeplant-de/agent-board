#!/bin/sh
# PRs of yours that do not wait for a review but are not merge-ready, as intake lines: a script for `board intake`.
#
#   github-merge-ready.sh owner/name=dir [owner/name=dir ...]
#
# Register it, and the intake unit (board setup --enable) runs it every 10 minutes. Leave the closing mode at its default, `todo`:
# the task's own work (a rebase, a fix of the checks) is what makes the PR drop out of the output, and the unit must not stop the
# task at that moment. It only moves a task that still waits in Todo to Done.
#
#   board intake add github-merge-ready --every 10m -- ~/.local/bin/github-merge-ready.sh acme/app=~/workspace/acme/app
#
# For every open, non-draft PR you authored in those repositories that is approved, needs no review (its base requires none) or has
# no review requested from anyone, and has no changes requested, it looks at the merge state and the checks (the required ones, or
# all of them when the PR's base has none required, as for a stacked PR):
#
#   conflicts            a schedule line with the reason `conflict`
#   a failed check       a schedule line with the reason `ci`
#   checks still running, or a merge state GitHub has not computed yet
#                        `{"keep": <key>}`: the PR is looked at again next time, and its task is not closed
#   merge-ready          nothing; neither is anything printed for a PR that is merged, closed or waits for a review again
#
# The line: the key is `merge-ready:<PR URL>`, the version `<head sha>:<conflict|ci>` (a new head or a new reason sends a task from
# Needs me or Done back to Todo, and with `"supersede": true` it also replaces a run that is queued, waiting or running), the group
# `pr:<PR URL>` (so this and github-feedback.sh never work on one PR at the same time), `"autoDone": true`, the title
# `Merge-ready #<n> <title> (<reason>)`, and `dir`, the repository's checkout on this machine (`~` is expanded, and the directory
# must be one that `board dirs` lists). When the script ends with exit code 0, the intake unit closes the Todo task of every key it
# did not print. When the search fails the script exits 1, and nothing is closed. A check lookup that fails for one PR only logs to
# stderr and keeps that PR, as does a PR with more than 100 checks (only the first 100 can be read). A cancelled, timed out or
# action-required check counts as failed, a stale one as still running.
# The script keeps no state. Needs: gh (logged in), a POSIX sh.
#
# Environment:
#   MERGE_READY_COMMAND  the command the task runs, such as /my-plugin:make-merge-ready. The prompt is then
#                        `<command> <PR URL> --trigger <head sha>:<reason>`. Default: a plain prompt that says what to do.
#   KEY_PREFIX           put in front of the PR URL to make the task's key (default: merge-ready:)
#
# The lines are built by gh's --jq, which reads the settings from the environment (gojq and jq both have `env`), so the shell
# never writes JSON. The checks of a PR are only looked up when the PR's rollup is not green: the query behind `isRequired` needs
# the PR's number, so the search cannot answer it, and a second search prints the lines. Run it by hand to see them:
# github-merge-ready.sh acme/app=~/workspace/acme/app
#
# Moving from the script that kept github-merge-ready.tsv and ran on a timer of its own: see "Upgrading" in docs/setup.md.
set -u

if [ "$#" -eq 0 ]; then
  echo "usage: $0 owner/name=dir [owner/name=dir ...]" >&2
  exit 2
fi
tab=$(printf '\t')
newline='
'
refuse() {
  echo "github-merge-ready: $*" >&2
  exit 2
}
command -v gh >/dev/null 2>&1 || refuse "gh is not installed or not on PATH"

# One line per repository: the repository, a tab, its directory.
dirs=
search="is:pr is:open draft:false author:@me"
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

GM_PREFIX=${KEY_PREFIX-merge-ready:}
GM_COMMAND=${MERGE_READY_COMMAND-}
GM_DIRS=$dirs
GM_CHECKS=
export GM_PREFIX GM_COMMAND GM_DIRS GM_CHECKS

# The PRs this script is about, as jq definitions: yours that wait for no review and have no changes requested, in a repository
# that was given. `$dirs` maps the lower-cased repository to its directory.
# shellcheck disable=SC2016 # the program's $variables are jq's
jq_common='
  (env.GM_DIRS | split("\n") | map(select(length > 0) | split("\t") | {(.[0] | ascii_downcase): .[1]}) | add) as $dirs
  | def candidates:
      .data.search.nodes[]
      | select(.url != null
          and (.reviewDecision == "APPROVED" or .reviewDecision == null
            or (.reviewDecision != "CHANGES_REQUESTED" and (.reviewRequests.totalCount // 1) == 0)))
      | (.url | capture("^https://github.com/(?<owner>[^/]+)/(?<name>[^/]+)/pull/[0-9]+$")?) as $pr
      | select($pr != null and $dirs[($pr.owner + "/" + $pr.name) | ascii_downcase] != null)
      | . + {pr: $pr, dir: $dirs[($pr.owner + "/" + $pr.name) | ascii_downcase]};
  def rollup: .commits.nodes[-1].commit.statusCheckRollup.state;
  def sha: .headRefOid // "";
  def validSha: sha | test("^[0-9a-f]{7,64}$");'

# shellcheck disable=SC2016 # the query's $variables are GraphQL's
search_query='query($q: String!, $endCursor: String) {
  search(query: $q, type: ISSUE, first: 50, after: $endCursor) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      url number headRefOid baseRefName mergeable reviewDecision title
      reviewRequests(first: 1) { totalCount }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    } }
  }
}'

# Step 1: the PRs that are mergeable but whose checks are not all green, as "number, owner, name, sha, url", tab separated.
# shellcheck disable=SC2016 # the program's $variables are jq's
if ! need=$(gh api graphql --paginate -f query="$search_query" -f q="$search" --jq "$jq_common"'
  candidates
  | select(.mergeable == "MERGEABLE" and validSha and rollup != null and rollup != "SUCCESS")
  | [.number, .pr.owner, .pr.name, sha, .url] | @tsv'); then
  echo "github-merge-ready: the search failed" >&2
  exit 1
fi

# Step 2: the state of those checks, one gh call per PR: fail, pending or pass. The required checks count, or all of them when
# none is required. "tab url, tab sha, tab word" lines go to the program of step 3; a PR whose lookup fails is not listed.
# shellcheck disable=SC2016 # the query's $variables are GraphQL's
checks_query='query($owner: String!, $name: String!, $n: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $n) {
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) {
      pageInfo { hasNextPage }
      nodes { __typename
        ... on CheckRun { status conclusion isRequired(pullRequestNumber: $n) }
        ... on StatusContext { state isRequired(pullRequestNumber: $n) }
      }
    } } } } }
  } }
}'
# shellcheck disable=SC2016 # the program's $variables are jq's
checks_jq='
  .data.repository.pullRequest.commits.nodes[-1].commit.statusCheckRollup.contexts as $contexts
  | if $contexts.pageInfo.hasNextPage then "toomany"
    else
      ([$contexts.nodes[] | select(. != null)]) as $all
      | ([$all[] | select(.isRequired == true)]) as $required
      | (if ($required | length) > 0 then $required else $all end) as $set
      | def failed: if .__typename == "CheckRun"
          then (.conclusion // "") | IN("FAILURE", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED")
          else (.state // "") | IN("FAILURE", "ERROR") end;
        def running: if .__typename == "CheckRun"
          then (.status // "") != "COMPLETED" or (.conclusion // "") == "STALE"
          else (.state // "") | IN("PENDING", "EXPECTED") end;
        if ($set | length) == 0 then "pending"
        elif ($set | any(failed)) then "fail"
        elif ($set | any(running)) then "pending"
        else "pass" end
    end'
checks=
while IFS="$tab" read -r number owner name sha pr_url; do
  [ -n "$number" ] || continue
  if word=$(gh api graphql -f query="$checks_query" -f owner="$owner" -f name="$name" -F n="$number" --jq "$checks_jq" 2>&1) &&
    case $word in fail | pending | pass | toomany) true ;; *) false ;; esac; then
    [ "$word" = toomany ] && echo "github-merge-ready: $pr_url has more than 100 checks, so its state is not read; the PR is kept" >&2
    checks="$checks$pr_url$tab$sha$tab$word$newline"
  else
    echo "github-merge-ready: cannot read the checks of $pr_url: $(printf '%s' "$word" | head -n 1)" >&2
  fi
done <<EOF_NEED
$need
EOF_NEED
GM_CHECKS=$checks
export GM_CHECKS

# Step 3: the lines, as strings (gh prints strings as they are). Control characters leave the title as spaces.
# shellcheck disable=SC2016 # the program's $variables are jq's
if ! gh api graphql --paginate -f query="$search_query" -f q="$search" --jq "$jq_common"'
  (env.GM_CHECKS | split("\n") | map(select(length > 0) | split("\t") | {((.[0] + "\t" + .[1])): .[2]}) | add // {}) as $checks
  | def clean: gsub("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]"; " ") | gsub(" +"; " ");
    candidates
  | (env.GM_PREFIX + .url) as $key
  | sha as $sha
  | ($checks[.url + "\t" + $sha] // "unknown") as $word
  | (if .mergeable == "CONFLICTING" then "conflict"
      elif .mergeable != "MERGEABLE" then null
      elif rollup == null or rollup == "SUCCESS" or $word == "pass" then "ready"
      elif $word == "fail" then "ci"
      else null end) as $why
  | if $why == "ready" then empty
    elif $why == null or (validSha | not) then {keep: $key}
    else
      ($sha + ":" + $why) as $trigger
      | (env.GM_COMMAND) as $command
      | {
          key: $key,
          version: $trigger,
          supersede: true,
          group: ("pr:" + .url),
          autoDone: true,
          title: ("Merge-ready #" + (.number | tostring) + " " + (((.title // "") | clean)[0:300]) + " (" + $why + ")"),
          prompt: (if $command != "" then $command + " " + .url + " --trigger " + $trigger
            else "Make my PR " + .url + " merge-ready. It targets " + (if ((.baseRefName // "") | test("^[A-Za-z0-9_./+-]+$")) then .baseRefName else "its base branch" end) + ". Trigger: head " + $sha + ", reason: "
              + (if $why == "conflict" then "it has merge conflicts with its base."
                else "a required check failed (all checks when its base requires none)." end)
              + "\n\nWork in a worktree for that PR, never in this checkout: use the repository'"'"'s own worktree tooling as its CLAUDE.md describes, or `git worktree add` if it has none."
              + (if $why == "conflict" then "\nRebase the branch onto its base, resolve the conflicts, run the checks the repository documents and push."
                else "\nFind out why the failing check failed. If the failure is flaky or an infrastructure error, rerun the check; otherwise fix the cause, run the checks the repository documents and push." end)
              + "\nNever merge the PR."
              + "\nIf the PR'"'"'s head is already newer than " + $sha + " and no longer has this problem, change nothing and end the task in Done without asking." end),
          dir: .dir
        }
    end
  | tojson'; then
  echo "github-merge-ready: the search failed" >&2
  exit 1
fi
