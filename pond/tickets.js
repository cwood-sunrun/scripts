#!/usr/bin/env node

// Usage: node tickets.js <YYYY-MM-DD>
// Lists Jira issues in the configured project, assigned to the configured users,
// created on or after the given date, as CSV: key,issue_type,title,status,assignee,created_at,resolved_at

const { fail, writeCsv, parseSince, fetchIssues } = require("./jira-common");

async function main() {
  const since = parseSince(process.argv, "tickets.js");
  const issues = await fetchIssues(since);

  const rows = [["key", "issue_type", "title", "status", "assignee", "created_at", "resolved_at"]];
  for (const issue of issues) {
    const f = issue.fields ?? issue;
    rows.push([
      issue.key,
      f.issuetype?.name,
      f.summary,
      f.status?.name,
      f.assignee?.emailAddress ?? f.assignee?.displayName,
      f.created,
      f.resolutiondate,
    ]);
  }
  writeCsv(rows);
}

main().catch((err) => fail(err.stack || String(err)));
