#!/usr/bin/env node

// Usage: node transitions.js <YYYY-MM-DD>
// Lists status transitions for the same Jira issues that tickets.js returns, as CSV:
// key,transition_from_status,transition_to_status,transition_date

const { fail, twg, writeCsv, parseSince, fetchIssues, mapLimit } = require("./jira-common");

const concurrency = Number.parseInt(process.env.JIRA_CONCURRENCY ?? "6", 10) || 6;

async function changelog(key) {
  const entries = [];
  let after;
  do {
    const args = ["changelog", "query", "--issue-id", key];
    if (after) args.push("--after", after);
    const page = await twg(args);
    entries.push(...(Array.isArray(page.data) ? page.data : (page.data?.items ?? [])));
    after = page.pageInfo?.hasNextPage ? page.pageInfo.nextCursor : undefined;
  } while (after);
  return entries;
}

async function main() {
  const since = parseSince(process.argv, "transitions.js");
  const keys = (await fetchIssues(since)).map((issue) => issue.key);
  const histories = await mapLimit(keys, concurrency, changelog);

  const rows = [["key", "transition_from_status", "transition_to_status", "transition_date"]];
  keys.forEach((key, i) => {
    const transitions = [];
    for (const entry of histories[i]) {
      for (const item of entry.items ?? []) {
        if (item.fieldId === "status" || item.field === "status") {
          transitions.push([key, item.fromString, item.toString, entry.created]);
        }
      }
    }
    transitions.sort((a, b) => Date.parse(a[3]) - Date.parse(b[3]));
    rows.push(...transitions);
  });
  writeCsv(rows);
}

main().catch((err) => fail(err.stack || String(err)));
