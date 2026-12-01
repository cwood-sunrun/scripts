#!/usr/bin/env node

// Reads the CSV output of prs.js (stdin or a file path) and prints a CSV of
// all submitted reviews for each PR that has reviews.
//
// Output columns: repo, pr_num, pr_author, reviewer, state, submitted_at
//
// Usage:
//   node prs.js repos.txt 2026-11-01 | node pr-reviews.js
//   node pr-reviews.js prs-output.csv

const { readFileSync, existsSync } = require("fs");
const path = require("path");
const { GhQueue } = require("./lib/gh-queue");

const concurrency = Number.parseInt(process.env.GH_CONCURRENCY ?? "6", 10);
const gh = new GhQueue({
  concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 6,
});

const REQUIRED_COLUMNS = ["repo", "pr_num", "pr_author", "review_count"];

function usage() {
  console.error("Usage: node pr-reviews.js [prs-csv-file]");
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
      reviewCount: Number.parseInt(cols[idx.review_count], 10),
    }))
    .filter((pr) => pr.repo && pr.number && pr.reviewCount > 0);
}

// RFC 4180 field escaping.
function csvField(value) {
  const s = String(value ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvRow(fields) {
  return fields.map(csvField).join(",");
}

// Submitted (non-pending) reviews, oldest first. Includes every reviewer.
async function fetchReviews(pr) {
  const reviews = await gh.ndjson([
    "api",
    "--paginate",
    `repos/${pr.repo}/pulls/${pr.number}/reviews`,
    "--jq",
    ".[]",
  ]);
  return reviews
    .filter((r) => r.state !== "PENDING" && r.submitted_at)
    .sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at));
}

async function main() {
  const prs = parsePRs(await readInput());

  const perPR = await Promise.all(
    prs.map(async (pr) => {
      try {
        return await fetchReviews(pr);
      } catch (err) {
        console.error(
          `Error fetching reviews for ${pr.repo}#${pr.number}: ${err.message}`,
        );
        return [];
      }
    }),
  );
  await gh.onIdle();

  console.log(
    csvRow(["repo", "pr_num", "pr_author", "reviewer", "state", "submitted_at"]),
  );
  prs.forEach((pr, i) => {
    for (const r of perPR[i]) {
      console.log(
        csvRow([
          pr.repo,
          pr.number,
          pr.author,
          r.user?.login ?? "unknown",
          r.state,
          r.submitted_at,
        ]),
      );
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
