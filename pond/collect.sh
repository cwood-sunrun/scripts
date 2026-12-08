#!/usr/bin/env bash
#
# Collect PR, PR comment, workflow run, and Jira ticket, comment, and status transition data since a date and import it into DuckDB.
#
# Usage: ./collect.sh <since-date>      (YYYY-MM-DD)
#
# Configuration files (in this directory):
#   repos.txt        newline-delimited owner/repo entries (for prs.js)
#   workflows.json   workflow config (for workflows.js)
#   jira.config.json project and assignee emails (for tickets.js, comments.js, transitions.js; requires twg)
#
# Environment:
#   DUCKDB_PATH      DuckDB file (default: ./github.duckdb)
#   OUTPUT_DIR       Where CSVs are written (default: ./output/<since-date>)
#   GH_CONCURRENCY   Max concurrent gh processes (default: 6)
#
# Data is collected from <since-date> through now. Each import replaces the
# github_prs, github_pr_comments, github_pr_reviews, github_workflow_runs, jira_tickets, jira_comments, and
# jira_status_transitions tables.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  echo "Usage: $(basename "$0") <since-date>   (YYYY-MM-DD)" >&2
  exit 1
}

# True when $1 is a real calendar date in YYYY-MM-DD form.
valid_date() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 1
  local normalized
  if normalized="$(date -j -f '%Y-%m-%d' "$1" '+%Y-%m-%d' 2>/dev/null)"; then
    : # BSD/macOS date
  elif normalized="$(date -d "$1" '+%Y-%m-%d' 2>/dev/null)"; then
    : # GNU date
  else
    return 1
  fi
  [[ "$normalized" == "$1" ]]
}

[[ $# -eq 1 ]] || usage
SINCE="$1"
valid_date "$SINCE" || {
  echo "Error: invalid date \"$SINCE\", expected a real date as YYYY-MM-DD" >&2
  usage
}

REPOS_FILE="$SCRIPT_DIR/repos.txt"
WORKFLOWS_FILE="$SCRIPT_DIR/workflows.json"
JIRA_CONFIG_FILE="$SCRIPT_DIR/jira.config.json"
for f in "$REPOS_FILE" "$WORKFLOWS_FILE" "$JIRA_CONFIG_FILE"; do
  [[ -f "$f" ]] || {
    echo "Error: missing config file: $f" >&2
    exit 1
  }
done

for cmd in node gh duckdb twg; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "Error: required command not found: $cmd" >&2
    exit 1
  }
done

OUTPUT_DIR="${OUTPUT_DIR:-$SCRIPT_DIR/output/$SINCE}"
DB_PATH="${DUCKDB_PATH:-$SCRIPT_DIR/github.duckdb}"
mkdir -p "$OUTPUT_DIR"

PRS_CSV="$OUTPUT_DIR/prs.csv"
COMMENTS_CSV="$OUTPUT_DIR/pr-comments.csv"
REVIEWS_CSV="$OUTPUT_DIR/pr-reviews.csv"
WORKFLOWS_CSV="$OUTPUT_DIR/workflows.csv"
TICKETS_CSV="$OUTPUT_DIR/tickets.csv"
JIRA_COMMENTS_CSV="$OUTPUT_DIR/jira-comments.csv"
JIRA_TRANSITIONS_CSV="$OUTPUT_DIR/jira-transitions.csv"

echo "==> Collecting PRs since $SINCE" >&2
node "$SCRIPT_DIR/prs.js" "$REPOS_FILE" "$SINCE" >"$PRS_CSV"

echo "==> Collecting PR comments" >&2
node "$SCRIPT_DIR/pr-comments.js" "$PRS_CSV" >"$COMMENTS_CSV"

echo "==> Collecting PR reviews" >&2
node "$SCRIPT_DIR/pr-reviews.js" "$PRS_CSV" >"$REVIEWS_CSV"

echo "==> Collecting workflow runs since $SINCE" >&2
node "$SCRIPT_DIR/workflows.js" "$WORKFLOWS_FILE" "$SINCE" >"$WORKFLOWS_CSV"

echo "==> Collecting Jira tickets since $SINCE" >&2
node "$SCRIPT_DIR/tickets.js" "$SINCE" >"$TICKETS_CSV"

echo "==> Collecting Jira comments since $SINCE" >&2
node "$SCRIPT_DIR/comments.js" "$SINCE" >"$JIRA_COMMENTS_CSV"

echo "==> Collecting Jira status transitions since $SINCE" >&2
node "$SCRIPT_DIR/transitions.js" "$SINCE" >"$JIRA_TRANSITIONS_CSV"

echo "==> Importing into $DB_PATH" >&2
node "$SCRIPT_DIR/import.js" \
  --db "$DB_PATH" \
  --prs "$PRS_CSV" \
  --comments "$COMMENTS_CSV" \
  --reviews "$REVIEWS_CSV" \
  --workflows "$WORKFLOWS_CSV" \
  --tickets "$TICKETS_CSV" \
  --jira-comments "$JIRA_COMMENTS_CSV" \
  --jira-transitions "$JIRA_TRANSITIONS_CSV"

echo "==> Done. CSVs are in $OUTPUT_DIR" >&2
