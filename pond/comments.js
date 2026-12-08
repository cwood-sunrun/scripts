#!/usr/bin/env node

// Usage: node comments.js <YYYY-MM-DD>
// Lists comments on the same Jira issues that tickets.js returns, as CSV:
// key,comment_id,author,comment,created_date

const { fail, twg, writeCsv, parseSince, fetchIssues } = require("./jira-common");

const BATCH_SIZE = 20;

// Flatten an Atlassian Document Format body (or plain string) to text.
function adfToText(node) {
  if (node == null) return "";
  if (typeof node === "string") return node;
  switch (node.type) {
    case "text":
      return node.text ?? "";
    case "hardBreak":
      return "\n";
    case "mention":
      return node.attrs?.text ?? "";
    case "emoji":
      return node.attrs?.text ?? node.attrs?.shortName ?? "";
    case "inlineCard":
    case "blockCard":
      return node.attrs?.url ?? "";
  }
  const inner = (node.content ?? []).map(adfToText).join("");
  const block = ["paragraph", "heading", "listItem", "codeBlock", "blockquote", "tableRow"];
  return block.includes(node.type) ? inner + "\n" : inner;
}

const commentText = (body) => adfToText(body).replace(/\n+$/, "");

// `get` returns { items: [{ ok, data }] } for several keys, but a bare array
// (or object) of issues when given one key; handle both.
function extractIssues(response) {
  const data = response.data;
  if (Array.isArray(data?.items)) {
    return data.items.filter((i) => i.ok !== false).map((i) => i.data);
  }
  return Array.isArray(data) ? data : data ? [data] : [];
}

async function main() {
  const since = parseSince(process.argv, "comments.js");
  const keys = (await fetchIssues(since)).map((issue) => issue.key);

  const rows = [["key", "comment_id", "author", "comment", "created_date"]];
  for (let i = 0; i < keys.length; i += BATCH_SIZE) {
    const batch = keys.slice(i, i + BATCH_SIZE);
    const response = await twg([
      "get", ...batch, "--comments", "--fields", "summary", "--strict",
    ]);
    const byKey = new Map(extractIssues(response).map((issue) => [issue.key, issue]));
    for (const key of batch) {
      const issue = byKey.get(key);
      if (!issue) fail(`No data returned for ${key}`);
      for (const c of issue.comments ?? []) {
        rows.push([
          key,
          c.id,
          c.author?.emailAddress ?? c.author?.displayName,
          commentText(c.body),
          c.created,
        ]);
      }
    }
  }
  writeCsv(rows);
}

main().catch((err) => fail(err.stack || String(err)));
