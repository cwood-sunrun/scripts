#!/usr/bin/env node

// Usage: node tickets.js <YYYY-MM-DD>
// Lists Jira issues in the configured project, assigned to the configured users,
// created on or after the given date, as CSV: key,title,status,assignee,created_at,resolved_at

const { readFileSync } = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");

const run = promisify(execFile);
const MAX_BUFFER = 256 * 1024 * 1024;
const concurrency = Number.parseInt(process.env.JIRA_CONCURRENCY ?? "6", 10) || 6;

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function acli(args) {
  try {
    const { stdout } = await run("acli", ["jira", "workitem", ...args], {
      maxBuffer: MAX_BUFFER,
    });
    return JSON.parse(stdout);
  } catch (err) {
    if (err.code === "ENOENT") {
      fail("acli not found. Install it and run `acli jira auth login`.");
    }
    fail(`acli ${args[0]} failed: ${(err.stderr || err.message).trim()}`);
  }
}

const quote = (value) => `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

function csvCell(value) {
  const s = value == null ? "" : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const since = process.argv[2];
  if (!since || !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    fail("Usage: node tickets.js <YYYY-MM-DD>");
  }

  const config = JSON.parse(
    readFileSync(path.join(__dirname, "jira.config.json"), "utf8"),
  );
  const { project, users } = config;
  if (!project) fail("jira.config.json is missing `project`");
  if (!Array.isArray(users) || users.length === 0) {
    fail("jira.config.json `users` is empty; add assignee emails");
  }

  const jql =
    `project = ${quote(project)} AND assignee in (${users.map(quote).join(", ")}) ` +
    `AND created >= ${quote(since)} ORDER BY created ASC`;

  // `search --fields` can't return created/resolutiondate, so search for keys
  // and then fetch the dates with `view`.
  const found = await acli(["search", "--jql", jql, "--paginate", "--json"]);
  const keys = found.map((issue) => issue.key);

  const issues = await mapLimit(keys, concurrency, (key) =>
    acli(["view", key, "--json", "--fields", "summary,status,assignee,created,resolutiondate"]),
  );

  const rows = [["key", "title", "status", "assignee", "created_at", "resolved_at"]];
  issues.forEach((issue, i) => {
    const f = issue.fields ?? {};
    rows.push([
      issue.key ?? keys[i],
      f.summary,
      f.status?.name,
      f.assignee?.emailAddress ?? f.assignee?.displayName,
      f.created,
      f.resolutiondate,
    ]);
  });

  process.stdout.write(rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n");
}

main().catch((err) => fail(err.stack || String(err)));
