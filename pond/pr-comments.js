#!/usr/bin/env node

// Reads the CSV output of prs.js (stdin or a file path) and prints a CSV of
// all inline review comments for each PR that has comments.
//
// Usage:
//   node prs.js repos.txt 2026-11-01 | node pr-comments.js
//   node pr-comments.js prs-output.csv

const { readFileSync, existsSync } = require("fs");
const path = require("path");
const { GhQueue } = require("./lib/gh-queue");

const concurrency = Number.parseInt(process.env.GH_CONCURRENCY ?? "6", 10);
const gh = new GhQueue({
  concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 6,
});

const REQUIRED_COLUMNS = ["repo", "pr_num", "pr_author", "comment_count"];

function usage() {
  console.error("Usage: node pr-comments.js [prs-csv-file]");
  console.error(
    "  Reads prs.js CSV output from [prs-csv-file], or stdin when omitted.",
  );
  process.exit(1);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

async function readInput() {
  const file = process.argv[2];
  if (file) {
    const resolved = path.resolve(file);
    if (!existsSync(resolved)) {
      console.error(`Error: file not found: ${resolved}`);
      process.exit(1);
    }
    return readFileSync(resolved, "utf-8");
  }
  if (process.stdin.isTTY) usage();
  return readStdin();
}

// prs.js emits comma + space separated values with no quoting.
function parsePRs(text) {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    console.error("Error: empty input");
    process.exit(1);
  }

  const header = lines[0].split(",").map((h) => h.trim());
  const idx = Object.fromEntries(header.map((name, i) => [name, i]));
  const missing = REQUIRED_COLUMNS.filter((c) => !(c in idx));
  if (missing.length) {
    console.error(`Error: input is missing column(s): ${missing.join(", ")}`);
    process.exit(1);
  }

  return lines
    .slice(1)
    .map((line) => line.split(",").map((v) => v.trim()))
    .map((cols) => ({
      repo: cols[idx.repo],
      number: cols[idx.pr_num],
      author: cols[idx.pr_author],
      commentCount: Number.parseInt(cols[idx.comment_count], 10),
    }))
    .filter((pr) => pr.repo && pr.number && pr.commentCount > 0);
}

// RFC 4180 field escaping.
function csvField(value) {
  const s = String(value ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvRow(fields) {
  return fields.map(csvField).join(",");
}

async function fetchComments(pr) {
  const comments = await gh.ndjson([
    "api",
    "--paginate",
    `repos/${pr.repo}/pulls/${pr.number}/comments`,
    "--jq",
    ".[]",
  ]);
  return comments.sort(
    (a, b) => new Date(a.created_at) - new Date(b.created_at),
  );
}

async function main() {
  const prs = parsePRs(await readInput());

  const perPR = await Promise.all(
    prs.map(async (pr) => {
      try {
        return await fetchComments(pr);
      } catch (err) {
        console.error(
          `Error fetching comments for ${pr.repo}#${pr.number}: ${err.message}`,
        );
        return [];
      }
    }),
  );
  await gh.onIdle();

  console.log(
    csvRow([
      "pr_id",
      "pr_author",
      "comment_author",
      "comment_created_at",
      "comment",
    ]),
  );
  prs.forEach((pr, i) => {
    for (const c of perPR[i]) {
      console.log(
        csvRow([
          `${pr.repo}#${pr.number}`,
          pr.author,
          c.user?.login ?? "unknown",
          c.created_at,
          c.body,
        ]),
      );
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
