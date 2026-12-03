#!/bin/sh
# Review requests as intake lines: a script for `board intake` that prints one JSON line per pull request.
#
#   github-reviews.sh owner/name=dir [owner/name=dir ...]
#
# Register it, and the intake unit (board setup --enable) runs it every 10 minutes. Register it with `--close open`: a review that
# is queued, waiting or running is no longer wanted when the PR was merged, the request moved to a teammate, or you submitted your
# review, and the task's own work never makes the request go away (a staged pending draft does not remove it):
#
#   board intake add github-reviews --every 10m --close open -- ~/.local/bin/github-reviews.sh acme/app=~/workspace/acme/app
#
# For every open, non-draft PR in those repositories that asks for your review (review-requested:@me), it checks live that the
# PR is still open and not a draft, and that the request still stands:
# the PR's reviewRequests must still name you, or a team you are a member of (when the membership cannot be read, any team request
# counts as yours). A PR without such a request prints nothing, which is how a request that GitHub's search index still shows,
# or one that moved to a teammate, loses its task. A PR whose newest review-request change (a request made or withdrawn) is less
# than 10 minutes old is only kept, so a team request that a rotation replaces within minutes never makes a task. Of the rest, a
# PR whose head commit is at least 10 minutes old gets a schedule line: the PR URL as the key, the head sha as the version,
# `/review-pr <url> --auto` as the prompt, and `dir` (the repository's checkout on this machine; `~` is expanded, and the
# directory must be one that `board dirs` lists). The board makes one task per PR, and a new head sends a task that waits in
# Needs me or is Done back to Todo. With `"supersede": true` a new head also replaces a review that is queued, waiting or running
# (a running one is stopped first), so the review of a stale commit does not run; that needs a board server that lists
# `task.supersede`. A PR that is listed but skipped (its head or its request is too new, or gh gave no readable head or time)
# prints `{"keep": <key>}`, so its task is not closed. When the script ends with exit code 0, the intake unit closes the task of
# every key it did not print. When the search fails the script exits 1, and nothing is closed.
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
owners=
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
  owner=$(printf '%s' "${repo%%/*}" | tr '[:upper:]' '[:lower:]')
  case "$newline$owners" in *"$newline$owner$newline"*) ;; *) owners="$owners$owner$newline" ;; esac
  search="$search repo:$repo"
done

# The teams you are a member of, one "org/slug" per line, from the owners of the repositories. An owner whose teams cannot be read
# (no read:org scope, a user account, more than 100 teams) is listed in GR_NO_TEAMS: a team request in it counts as yours.
teams=
no_teams=
if me=$(gh api user --jq .login 2>/dev/null) && [ -n "$me" ]; then
  # shellcheck disable=SC2016 # the query's $variables are GraphQL's
  teams_query='query($org: String!, $login: String!) {
    organization(login: $org) { teams(userLogins: [$login], first: 100) { pageInfo { hasNextPage } nodes { slug } } }
  }'
  teams_jq='.data.organization.teams | (.nodes[].slug), (if .pageInfo.hasNextPage then "?" else empty end)'
  while IFS= read -r owner; do
    [ -n "$owner" ] || continue
    if slugs=$(gh api graphql -f query="$teams_query" -f org="$owner" -f login="$me" --jq "$teams_jq" 2>/dev/null) &&
      ! printf '%s\n' "$slugs" | grep -qx '?'; then
      while IFS= read -r slug; do
        [ -n "$slug" ] && teams="$teams$owner/$(printf '%s' "$slug" | tr '[:upper:]' '[:lower:]')$newline"
      done <<EOF_SLUGS
$slugs
EOF_SLUGS
    else
      echo "github-reviews: cannot read your teams in $owner; a team request there counts as yours" >&2
      no_teams="$no_teams$owner$newline"
    fi
  done <<EOF_OWNERS
$owners
EOF_OWNERS
else
  echo "github-reviews: cannot read your GitHub login; a team request counts as yours" >&2
  no_teams=$owners
fi

GR_AGENT=${BOARD_AGENT:-reviewer}
GR_LANE=${BOARD_LANE:-reviews}
GR_PREFIX=${KEY_PREFIX-}
GR_SETTLE=$settle_seconds
GR_NOW=$(date +%s)
GR_DIRS=$dirs
GR_TEAMS=$teams
GR_NO_TEAMS=$no_teams
export GR_AGENT GR_LANE GR_PREFIX GR_SETTLE GR_NOW GR_DIRS GR_TEAMS GR_NO_TEAMS

# The jq program: one line per PR, as a string (gh prints strings as they are). A PR that is not open, is a draft, or no longer requests you,
# or a team of yours, prints nothing. One whose head is not a sha, whose commit or request-change time cannot be read, or that is younger than
# GR_SETTLE in either, gets a keep line. Control characters leave the title as spaces.
# shellcheck disable=SC2016 # the program's $variables are jq's
jq_program='
  (env.GR_NOW | tonumber) as $now
  | (env.GR_SETTLE | tonumber) as $settle
  | (env.GR_DIRS | split("\n") | map(select(length > 0) | split("\t") | {(.[0] | ascii_downcase): .[1]}) | add) as $dirs
  | (env.GR_TEAMS | split("\n") | map(select(length > 0))) as $teams
  | (env.GR_NO_TEAMS | split("\n") | map(select(length > 0))) as $noTeams
  | (.data.viewer.login // "" | ascii_downcase) as $me
  | def requested:
      [.reviewRequests.nodes[]?.requestedReviewer | select(. != null)]
      | any(
          if .__typename == "User" then (.login // "" | ascii_downcase) == $me
          elif .__typename == "Team" then
            ((.organization.login // "" | ascii_downcase) as $org
              | (.slug // "" | ascii_downcase) as $slug
              | ($teams | index($org + "/" + $slug)) != null or ($noTeams | index($org)) != null)
          else false end);
    .data.search.nodes[]
  | select(.url != null)
  | (.url | capture("^https://github.com/(?<repo>[^/]+/[^/]+)/pull/[0-9]+$")?) as $pr
  | select($pr != null and $dirs[$pr.repo | ascii_downcase] != null)
  | (env.GR_PREFIX + .url) as $key
  | (try (.commits.nodes[-1].commit.committedDate | fromdateiso8601) catch null) as $committed
  | (.headRefOid // "") as $sha
  | (.timelineItems.nodes // [] | last) as $change
  | (if $change == null then 0 else (try ($change.createdAt | fromdateiso8601) catch null) end) as $changed
  | if $me == "" then
      {keep: $key}
    elif .state != "OPEN" or .isDraft != false or (requested | not) then
      empty
    elif ($sha | test("^[0-9a-f]{7,64}$") | not) or $committed == null or ($now - $committed) < $settle
      or $changed == null or ($now - $changed) < $settle then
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
    viewer { login }
    search(query: $q, type: ISSUE, first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest {
        url number state isDraft headRefOid title author { login }
        commits(last: 1) { nodes { commit { committedDate } } }
        reviewRequests(first: 100) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug organization { login } } } } }
        timelineItems(last: 1, itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT]) {
          nodes { ... on ReviewRequestedEvent { createdAt } ... on ReviewRequestRemovedEvent { createdAt } }
        }
      } }
    }
  }' \
  -f q="$search" \
  --jq "$jq_program"; then
  echo "github-reviews: the search failed" >&2
  exit 1
fi
