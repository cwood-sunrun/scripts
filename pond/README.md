# Pond

A local datalake for analyzing data from github and jira.

Assumes atlassian twg cli and github cli are installed.

Pulls prs, pr comments, workflow runs, and jira tickets based on configuration and given date.

Assumes [duckdb](https://duckdb.org/) is installed.

## Config files

All config files live in this directory and are required by `collect.sh`.

### `repos.txt` (used by `prs.js`, and by extension `pr-comments.js` and `pr-reviews.js`)

Newline-delimited `owner/repo` entries. Blank lines are ignored.

```
my-org/service-a
my-org/service-b
```

### `workflows.json` (used by `workflows.js`)

Maps each repo to the workflows to report on. Keys are repos; each value maps a GitHub workflow name to the alias used in the output (`workflow_report_alias`).

```json
{
  "my-org/service-a": {
    "Deploy": "deploy",
    "Test and lint": "quality"
  }
}
```

### `jira.config.json` (used by `tickets.js`, requires `twg`)

The Jira project key and the assignee emails to include. Both `project` and a non-empty `users` list are required.

```json
{
  "project": "ABC",
  "users": ["person@example.com", "other@example.com"]
}
```

## Usage

```
./collect.sh 2026-11-01
```

Then:
```
duckdb --ui github.duckdb
```

Optional environment variables: `DUCKDB_PATH`, `OUTPUT_DIR`, `GH_CONCURRENCY`, `JIRA_CONCURRENCY`.
