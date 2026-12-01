#!/usr/bin/env node

const { readFileSync, existsSync } = require("fs");
const path = require("path");
const { GhQueue } = require("./lib/gh-queue");

const concurrency = Number.parseInt(process.env.GH_CONCURRENCY ?? "6", 10);
const gh = new GhQueue({
  concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 6,
});

function fetchPRsSince(repo, sinceDate) {
  return gh.json([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "all",
    "--search",
    `created:>=${sinceDate}`,
    "--json",
    "number,title,url,createdAt,author,isDraft,additions,deletions,mergedAt,baseRefName,headRefName",
    "--limit",
    "200",
  ]);
}

const DEVELOP = "develop";
const DIRECT_BASES = ["master", "main"];

// Release PRs (develop -> master/main) merged since the date, oldest merge first.
async function fetchReleaseMerges(repo, sinceDate) {
  const perBase = await Promise.all(
    DIRECT_BASES.map((base) =>
      gh.json([
        "pr",
        "list",
        "--repo",
        repo,
        "--base",
        base,
        "--state",
        "merged",
        "--search",
        `merged:>=${sinceDate}`,
        "--json",
        "number,mergedAt,headRefName",
        "--limit",
        "200",
      ]),
    ),
  );
  return perBase
    .flat()
    .filter((pr) => pr.headRefName === DEVELOP && pr.mergedAt)
    .sort((a, b) => new Date(a.mergedAt) - new Date(b.mergedAt));
}

// Lead time (ms) from PR creation until the change reached master/main, or null.
// - Merged directly into master/main: until that merge.
// - Merged into develop: until the first release PR merged at or after it
//   (same method as time-to-master.js).
function leadTimeToMasterMs(pr, releaseMerges) {
  if (!pr.mergedAt) return null;
  const createdAt = new Date(pr.createdAt);
  const mergedAt = new Date(pr.mergedAt);

  if (DIRECT_BASES.includes(pr.baseRefName)) return mergedAt - createdAt;

  if (pr.baseRefName === DEVELOP) {
    const release = releaseMerges.find((r) => new Date(r.mergedAt) >= mergedAt);
    return release ? new Date(release.mergedAt) - createdAt : null;
  }
  return null;
}

// Runs a paginated `gh api` call and returns all array items.
function ghApiPaginated(endpoint) {
  return gh.ndjson(["api", "--paginate", endpoint, "--jq", ".[]"]);
}

// Submitted (non-pending) reviews not authored by the PR author, oldest first.
async function fetchReviews(repo, prNumber, prAuthor) {
  const reviews = await ghApiPaginated(`repos/${repo}/pulls/${prNumber}/reviews`);
  return reviews
    .filter((r) => r.state !== "PENDING" && r.submitted_at)
    .filter((r) => r.user?.login !== prAuthor)
    .sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at));
}

// AI comments: body contains CURSOR_AUTOMATION_ID, or authored by bugbot.
function isAiComment(comment) {
  const login = comment.user?.login ?? "";
  return (
    (comment.body ?? "").includes("CURSOR_AUTOMATION_ID") ||
    /bugbot/i.test(login) ||
    /^cursor(\[bot\])?$/i.test(login)
  );
}

// Inline review comment counts: total not authored by the PR author, and AI comments.
async function fetchReviewCommentCounts(repo, prNumber, prAuthor) {
  const comments = await ghApiPaginated(`repos/${repo}/pulls/${prNumber}/comments`);
  return {
    commentCount: comments.filter((c) => c.user?.login !== prAuthor).length,
    aiCommentCount: comments.filter(isAiComment).length,
  };
}

// Milliseconds between start and end, excluding Saturdays and Sundays (local time).
function weekdayDurationMs(start, end) {
  if (end <= start) return 0;
  let total = 0;
  let cursor = new Date(start);
  while (cursor < end) {
    const nextMidnight = new Date(
      cursor.getFullYear(),
      cursor.getMonth(),
      cursor.getDate() + 1,
    );
    const segmentEnd = nextMidnight < end ? nextMidnight : end;
    const day = cursor.getDay();
    if (day !== 0 && day !== 6) total += segmentEnd - cursor;
    cursor = segmentEnd;
  }
  return total;
}

const reposFile = process.argv[2];
const sinceDate = process.argv[3];

if (!reposFile || !sinceDate) {
  console.error(
    "Usage: node time-until-first-review.js <repos-file> <since-date>",
  );
  console.error(
    "  <repos-file>   Newline-delimited file of owner/repo entries",
  );
  console.error("  <since-date>   Date in YYYY-MM-DD format");
  process.exit(1);
}

if (!/^\d{4}-\d{2}-\d{2}$/.test(sinceDate)) {
  console.error(
    `Error: invalid date format "${sinceDate}", expected YYYY-MM-DD`,
  );
  process.exit(1);
}

const resolvedPath = path.resolve(reposFile);

if (!existsSync(resolvedPath)) {
  console.error(`Error: file not found: ${resolvedPath}`);
  process.exit(1);
}

const repos = readFileSync(resolvedPath, "utf-8")
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean);

async function processPR(repo, pr, releaseMerges) {
  const author = pr.author?.login ?? "unknown";

  const reviews = await fetchReviews(repo, pr.number, author);
  const { commentCount, aiCommentCount } = reviews.length
    ? await fetchReviewCommentCounts(repo, pr.number, author)
    : { commentCount: 0, aiCommentCount: 0 };

  const createdAt = new Date(pr.createdAt);
  let waitTime = null;
  let reviewedAt = null;

  if (reviews.length) {
    reviewedAt = new Date(reviews[0].submitted_at);
    waitTime = weekdayDurationMs(createdAt, reviewedAt);
  }

  return {
    repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author,
    createdAt,
    reviewedAt,
    waitTime,
    reviewCount: reviews.length,
    changeRequestCount: reviews.filter((r) => r.state === "CHANGES_REQUESTED")
      .length,
    commentCount,
    aiCommentCount,
    diffPlus: pr.additions ?? 0,
    diffMinus: pr.deletions ?? 0,
    leadTime: leadTimeToMasterMs(pr, releaseMerges),
  };
}

async function processRepo(repo) {
  let prs;
  let releaseMerges = [];
  try {
    [prs, releaseMerges] = await Promise.all([
      fetchPRsSince(repo, sinceDate),
      fetchReleaseMerges(repo, sinceDate).catch((err) => {
        console.error(
          `Warning: could not fetch release PRs for ${repo}: ${err.message}`,
        );
        return [];
      }),
    ]);
  } catch (err) {
    console.error(`Error fetching PRs for ${repo}: ${err.message}`);
    return [];
  }

  const settled = await Promise.all(
    prs
      .filter((pr) => !pr.isDraft)
      .map(async (pr) => {
        try {
          return await processPR(repo, pr, releaseMerges);
        } catch (err) {
          console.error(
            `Error fetching reviews for ${repo}#${pr.number}: ${err.message}`,
          );
          return null;
        }
      }),
  );
  return settled.filter(Boolean);
}

async function main() {
  const results = (await Promise.all(repos.map(processRepo))).flat();
  await gh.onIdle();

  // Completion order is nondeterministic; sort for stable output.
  results.sort((a, b) => a.createdAt - b.createdAt);

  const reviewed = results.filter((r) => r.waitTime !== null);

  console.log(
    "repo, pr_num, pr_author, created_date, time_until_first_review_seconds, review_count, change_request_count, comment_count, review_comment_ai, pr_diff_plus, pr_diff_minus, lead_time_to_master_seconds",
  );
  for (const pr of reviewed) {
    const createdDate = pr.createdAt.toISOString().slice(0, 10);
    console.log(
      `${pr.repo}, ${pr.number}, ${pr.author}, ${createdDate}, ${Math.floor(pr.waitTime / 1_000)}, ${pr.reviewCount}, ${pr.changeRequestCount}, ${pr.commentCount}, ${pr.aiCommentCount}, ${pr.diffPlus}, ${pr.diffMinus}, ${pr.leadTime === null ? "" : Math.floor(pr.leadTime / 1_000)}`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
