#!/usr/bin/env node

// Imports CSV output from prs.js, pr-comments.js, pr-reviews.js, workflows.js, tickets.js, comments.js and transitions.js into a local DuckDB file.
// Tables github_prs, github_pr_comments, github_pr_reviews, github_workflow_runs, jira_tickets, jira_comments and jira_status_transitions are recreated on each import.
//
// Usage:
//   node import.js [--db <path>] [--prs <prs.csv>] [--comments <comments.csv>]

const { spawn } = require("child_process");
const { readFileSync, existsSync } = require("fs");
const path = require("path");

function usage(message) {
  if (message) console.error(`Error: ${message}\n`);
  console.error(
    "Usage: node import.js [--db <path>] [--prs <prs.csv>] [--comments <comments.csv>] [--reviews <reviews.csv>] [--workflows <workflows.csv>] [--tickets <tickets.csv>] [--jira-comments <jira-comments.csv>] [--jira-transitions <jira-transitions.csv>]",
  );
  console.error("  --reviews   CSV from pr-reviews.js, loaded into github_pr_reviews");
  console.error("  --workflows CSV from workflows.js, loaded into github_workflow_runs");
  console.error("  --tickets   CSV from tickets.js, loaded into jira_tickets");
  console.error("  --jira-comments    CSV from comments.js, loaded into jira_comments");
  console.error("  --jira-transitions CSV from transitions.js, loaded into jira_status_transitions");
  console.error("  --db        DuckDB file (default: $DUCKDB_PATH or ./github.duckdb)");
  console.error("  --prs       CSV from prs.js, loaded into github_prs");
  console.error("  --comments  CSV from pr-comments.js, loaded into github_pr_comments");
  process.exit(1);
}

function parseArgs(argv) {
  const opts = {
    db: process.env.DUCKDB_PATH || path.join(__dirname, "github.duckdb"),
    prs: null,
    comments: null,
    reviews: null,
    workflows: null,
    tickets: null,
    "jira-comments": null,
    "jira-transitions": null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") usage();
    if (
      arg === "--db" ||
      arg === "--prs" ||
      arg === "--comments" ||
      arg === "--reviews" ||
      arg === "--workflows" ||
      arg === "--tickets" ||
      arg === "--jira-comments" ||
      arg === "--jira-transitions"
    ) {
      const value = argv[++i];
      if (!value) usage(`${arg} requires a value`);
      opts[arg.slice(2)] = value;
    } else {
      usage(`unknown argument "${arg}"`);
    }
  }
  if (
    !opts.prs &&
    !opts.comments &&
    !opts.reviews &&
    !opts.workflows &&
    !opts.tickets &&
    !opts["jira-comments"] &&
    !opts["jira-transitions"]
  ) {
    usage("provide --prs, --comments, --reviews, --workflows, --tickets, --jira-comments and/or --jira-transitions");
  }
  for (const key of ["prs", "comments", "reviews", "workflows", "tickets", "jira-comments", "jira-transitions"]) {
    if (opts[key]) {
      opts[key] = path.resolve(opts[key]);
      if (!existsSync(opts[key])) usage(`file not found: ${opts[key]}`);
    }
  }
  opts.db = path.resolve(opts.db);
  return opts;
}

const lit = (value) => `'${String(value).replace(/'/g, "''")}'`;
const ident = (value) => `"${String(value).replace(/"/g, '""')}"`;

// prs.js emits "a, b, c" with no quoting, so split on commas and trim.
const PRS_COLUMNS = [
  { name: "pr_id", type: "VARCHAR", required: false },
  { name: "repo", type: "VARCHAR", required: true },
  { name: "pr_num", type: "BIGINT", required: true },
  { name: "pr_author", type: "VARCHAR", required: true },
  { name: "created_date", type: "DATE", required: true },
  { name: "time_until_first_review_seconds", type: "BIGINT", required: true },
  { name: "review_count", type: "INTEGER", required: true },
  { name: "change_request_count", type: "INTEGER", required: true },
  { name: "comment_count", type: "INTEGER", required: true },
  { name: "review_comment_ai", type: "INTEGER", required: false },
  { name: "pr_diff_plus", type: "BIGINT", required: false },
  { name: "pr_diff_minus", type: "BIGINT", required: false },
  { name: "lead_time_to_master_seconds", type: "BIGINT", required: false },
];

function prsSql(file) {
  const firstLine = readFileSync(file, "utf-8").split("\n", 1)[0];
  const header = firstLine.split(",").map((h) => h.trim());
  const missing = PRS_COLUMNS.filter(
    (c) => c.required && !header.includes(c.name),
  ).map((c) => c.name);
  if (missing.length) {
    console.error(`Error: ${file} is missing column(s): ${missing.join(", ")}`);
    process.exit(1);
  }

  const columns = header.map((h) => `${lit(h)}: 'VARCHAR'`).join(", ");
  const select = PRS_COLUMNS.map((c) =>
    header.includes(c.name)
      ? `CAST(NULLIF(trim(${ident(c.name)}), '') AS ${c.type}) AS ${ident(c.name)}`
      : `CAST(NULL AS ${c.type}) AS ${ident(c.name)}`,
  ).join(",\n  ");

  return `
BEGIN;
CREATE OR REPLACE TABLE github_prs AS
SELECT
  ${select}
FROM read_csv(${lit(file)}, delim=',', header=false, skip=1, quote='',
  columns={${columns}});
COMMIT;`;
}

function commentsSql(file) {
  const header = readFileSync(file, "utf-8")
    .split("\n", 1)[0]
    .split(",")
    .map((h) => h.trim());
  const expected = [
    "pr_id",
    "pr_author",
    "comment_author",
    "comment_created_at",
    "comment",
  ];
  const missing = expected.filter((c) => !header.includes(c));
  if (missing.length || header.length !== expected.length) {
    console.error(
      `Error: ${file} header must be: ${expected.join(",")} (got: ${header.join(",")})`,
    );
    process.exit(1);
  }

  const columns = header.map((h) => `${lit(h)}: 'VARCHAR'`).join(", ");
  return `
BEGIN;
CREATE OR REPLACE TABLE github_pr_comments AS
SELECT
  pr_id,
  regexp_extract(pr_id, '^(.+)#(\\d+)$', 1) AS repo,
  CAST(regexp_extract(pr_id, '^(.+)#(\\d+)$', 2) AS BIGINT) AS pr_num,
  pr_author,
  comment_author,
  CAST(comment_created_at AS TIMESTAMPTZ) AS comment_created_at,
  comment
FROM read_csv(${lit(file)}, delim=',', header=true, quote='"', escape='"',
  columns={${columns}});
COMMIT;`;
}

function reviewsSql(file) {
  const header = readFileSync(file, "utf-8")
    .split("\n", 1)[0]
    .split(",")
    .map((h) => h.trim());
  const expected = [
    "pr_id",
    "pr_author",
    "reviewer",
    "state",
    "submitted_at",
  ];
  if (
    header.length !== expected.length ||
    expected.some((c) => !header.includes(c))
  ) {
    console.error(
      `Error: ${file} header must be: ${expected.join(",")} (got: ${header.join(",")})`,
    );
    process.exit(1);
  }

  const columns = header.map((h) => `${lit(h)}: 'VARCHAR'`).join(", ");
  return `
BEGIN;
CREATE OR REPLACE TABLE github_pr_reviews AS
SELECT
  pr_id,
  regexp_extract(pr_id, '^(.+)#(\\d+)$', 1) AS repo,
  CAST(regexp_extract(pr_id, '^(.+)#(\\d+)$', 2) AS BIGINT) AS pr_num,
  pr_author,
  reviewer,
  state,
  CAST(submitted_at AS TIMESTAMPTZ) AS submitted_at
FROM read_csv(${lit(file)}, delim=',', header=true, quote='"', escape='"',
  columns={${columns}});
COMMIT;`;
}

function workflowsSql(file) {
  const header = readFileSync(file, "utf-8")
    .split("\n", 1)[0]
    .split(",")
    .map((h) => h.trim());
  const expected = [
    "repo",
    "workflow_report_alias",
    "workflow_run",
    "workflow_name",
    "run_started_at",
    "run_ended_at",
    "workflow_status",
    "duration_seconds",
  ];
  if (
    header.length !== expected.length ||
    expected.some((c) => !header.includes(c))
  ) {
    console.error(
      `Error: ${file} header must be: ${expected.join(",")} (got: ${header.join(",")})`,
    );
    process.exit(1);
  }

  const columns = header.map((h) => `${lit(h)}: 'VARCHAR'`).join(", ");
  return `
BEGIN;
CREATE OR REPLACE TABLE github_workflow_runs AS
SELECT
  repo,
  workflow_report_alias,
  CAST(workflow_run AS BIGINT) AS workflow_run,
  workflow_name,
  CAST(NULLIF(run_started_at, '') AS TIMESTAMPTZ) AS run_started_at,
  CAST(NULLIF(run_ended_at, '') AS TIMESTAMPTZ) AS run_ended_at,
  workflow_status,
  CAST(NULLIF(duration_seconds, '') AS BIGINT) AS duration_seconds
FROM read_csv(${lit(file)}, delim=',', header=true, quote='"', escape='"',
  columns={${columns}});
COMMIT;`;
}

function ticketsSql(file) {
  const header = readFileSync(file, "utf-8")
    .split("\n", 1)[0]
    .split(",")
    .map((h) => h.trim());
  const expected = ["key", "issue_type", "title", "status", "assignee", "created_at", "resolved_at"];
  if (
    header.length !== expected.length ||
    expected.some((c) => !header.includes(c))
  ) {
    console.error(
      `Error: ${file} header must be: ${expected.join(",")} (got: ${header.join(",")})`,
    );
    process.exit(1);
  }

  const columns = header.map((h) => `${lit(h)}: 'VARCHAR'`).join(", ");
  return `
BEGIN;
CREATE OR REPLACE TABLE jira_tickets AS
SELECT
  key,
  regexp_extract(key, '^(.+)-\\d+$', 1) AS project,
  NULLIF(issue_type, '') AS issue_type,
  title,
  status,
  NULLIF(assignee, '') AS assignee,
  CAST(NULLIF(created_at, '') AS TIMESTAMPTZ) AS created_at,
  CAST(NULLIF(resolved_at, '') AS TIMESTAMPTZ) AS resolved_at
FROM read_csv(${lit(file)}, delim=',', header=true, quote='"', escape='"',
  columns={${columns}});
COMMIT;`;
}

function jiraCommentsSql(file) {
  const header = readFileSync(file, "utf-8")
    .split("\n", 1)[0]
    .split(",")
    .map((h) => h.trim());
  const expected = ["key", "comment_id", "author", "comment", "created_date"];
  if (
    header.length !== expected.length ||
    expected.some((c) => !header.includes(c))
  ) {
    console.error(
      `Error: ${file} header must be: ${expected.join(",")} (got: ${header.join(",")})`,
    );
    process.exit(1);
  }

  const columns = header.map((h) => `${lit(h)}: 'VARCHAR'`).join(", ");
  return `
BEGIN;
CREATE OR REPLACE TABLE jira_comments AS
SELECT
  key,
  regexp_extract(key, '^(.+)-\\d+$', 1) AS project,
  CAST(comment_id AS BIGINT) AS comment_id,
  NULLIF(author, '') AS author,
  comment,
  CAST(NULLIF(created_date, '') AS TIMESTAMPTZ) AS created_date
FROM read_csv(${lit(file)}, delim=',', header=true, quote='"', escape='"',
  columns={${columns}});
COMMIT;`;
}

function jiraTransitionsSql(file) {
  const header = readFileSync(file, "utf-8")
    .split("\n", 1)[0]
    .split(",")
    .map((h) => h.trim());
  const expected = [
    "key",
    "issue_type",
    "transition_from_status",
    "transition_to_status",
    "transition_date",
  ];
  if (
    header.length !== expected.length ||
    expected.some((c) => !header.includes(c))
  ) {
    console.error(
      `Error: ${file} header must be: ${expected.join(",")} (got: ${header.join(",")})`,
    );
    process.exit(1);
  }

  const columns = header.map((h) => `${lit(h)}: 'VARCHAR'`).join(", ");
  return `
BEGIN;
CREATE OR REPLACE TABLE jira_status_transitions AS
SELECT
  key,
  regexp_extract(key, '^(.+)-\\d+$', 1) AS project,
  NULLIF(issue_type, '') AS issue_type,
  NULLIF(transition_from_status, '') AS transition_from_status,
  NULLIF(transition_to_status, '') AS transition_to_status,
  CAST(NULLIF(transition_date, '') AS TIMESTAMPTZ) AS transition_date
FROM read_csv(${lit(file)}, delim=',', header=true, quote='"', escape='"',
  columns={${columns}});
COMMIT;`;
}

function runDuckDb(db, sql) {
  return new Promise((resolve, reject) => {
    const child = spawn("duckdb", [db, "-csv"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      if (err.code === "ENOENT") {
        reject(
          new Error("duckdb CLI not found on PATH (try: brew install duckdb)"),
        );
      } else {
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`duckdb exited with code ${code}\n${stderr.trim()}`));
    });
    child.stdin.end(sql);
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const statements = [".bail on"];
  const summaries = [];
  if (opts.prs) {
    statements.push(prsSql(opts.prs));
    summaries.push("github_prs");
  }
  if (opts.comments) {
    statements.push(commentsSql(opts.comments));
    summaries.push("github_pr_comments");
  }
  if (opts.reviews) {
    statements.push(reviewsSql(opts.reviews));
    summaries.push("github_pr_reviews");
  }
  if (opts.workflows) {
    statements.push(workflowsSql(opts.workflows));
    summaries.push("github_workflow_runs");
  }
  if (opts.tickets) {
    statements.push(ticketsSql(opts.tickets));
    summaries.push("jira_tickets");
  }
  if (opts["jira-comments"]) {
    statements.push(jiraCommentsSql(opts["jira-comments"]));
    summaries.push("jira_comments");
  }
  if (opts["jira-transitions"]) {
    statements.push(jiraTransitionsSql(opts["jira-transitions"]));
    summaries.push("jira_status_transitions");
  }
  for (const table of summaries) {
    statements.push(`SELECT '${table}' AS table_name, count(*) AS rows FROM ${table};`);
  }

  const output = await runDuckDb(opts.db, statements.join("\n"));
  console.error(`Imported into ${opts.db}`);
  process.stdout.write(output);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
