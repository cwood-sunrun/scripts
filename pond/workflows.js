#!/usr/bin/env node

const fs = require("fs");
const { GhQueue } = require("./lib/gh-queue");

const concurrency = Number.parseInt(process.env.GH_CONCURRENCY ?? "6", 10);
const gh = new GhQueue({
  concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 6,
});

const PER_PAGE = 100;

function showUsage() {
  console.log(`Usage: workflows.js <config.json> <since>

Config JSON format:
  { "owner/repo": { "Workflow Name": "workflow_report_alias" } }

Arguments:
  config.json      Path to the JSON configuration file
  since            Only include runs created on or after this date
                   (YYYY-MM-DD or ISO 8601 timestamp)

Environment:
  GH_CONCURRENCY   Max concurrent gh processes (default: 6)

Output CSV columns:
  repo,workflow_report_alias,workflow_run,workflow_name,run_started_at,run_ended_at,workflow_status,duration_seconds
`);
  process.exit(1);
}

function csv(value) {
  const s = value === undefined || value === null ? "" : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function getWorkflows(repo) {
  const all = [];
  for (let page = 1; ; page++) {
    const { workflows = [] } = await gh.json([
      "api",
      `repos/${repo}/actions/workflows?per_page=100&page=${page}`,
    ]);
    all.push(...workflows);
    if (workflows.length < 100) break;
  }
  return all;
}

async function getRuns(repo, workflowId, since) {
  let runs = [];
  const created = `&created=${encodeURIComponent(`>=${since}`)}`;
  for (let page = 1; ; page++) {
    const { workflow_runs: batch = [] } = await gh.json([
      "api",
      `repos/${repo}/actions/workflows/${workflowId}/runs?per_page=${PER_PAGE}&page=${page}${created}`,
    ]);
    runs = runs.concat(batch);
    if (batch.length < PER_PAGE) break;
  }
  return runs;
}

function durationSeconds(start, end) {
  const s = new Date(start);
  const e = new Date(end);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return "";
  return Math.max(0, Math.floor((e - s) / 1000));
}

function parseArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) showUsage();

  const [configPath, since] = argv;
  if (!configPath || !since) showUsage();
  if (Number.isNaN(new Date(since).getTime())) {
    console.error(`Invalid since date: ${since}`);
    process.exit(1);
  }
  return { configPath, since };
}

async function collectRows(repo, workflows, workflowName, alias, opts) {
  const workflow = workflows.find((w) => w.name === workflowName);
  if (!workflow) {
    console.error(`Workflow not found in ${repo}: ${workflowName}`);
    return [];
  }

  const runs = await getRuns(repo, workflow.id, opts.since);

  const startOf = (r) => r.run_started_at || r.created_at;
  runs.sort((a, b) => new Date(startOf(a)) - new Date(startOf(b)));

  return runs.map((run) => {
    const start = startOf(run);
    const end = run.updated_at;
    return [
      repo,
      alias,
      run.id,
      workflowName,
      start,
      end,
      run.conclusion || run.status,
      durationSeconds(start, end),
    ]
      .map(csv)
      .join(",");
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  let config;
  try {
    config = JSON.parse(fs.readFileSync(opts.configPath, "utf-8"));
  } catch (error) {
    console.error(`Failed to read config ${opts.configPath}: ${error.message}`);
    process.exit(1);
  }

  // Fan out across repos and workflows; GhQueue bounds concurrency.
  const perRepo = await Promise.all(
    Object.entries(config).map(async ([repo, workflowMap]) => {
      try {
        const workflows = await getWorkflows(repo);
        return await Promise.all(
          Object.entries(workflowMap).map(async ([workflowName, alias]) => {
            try {
              return await collectRows(repo, workflows, workflowName, alias, opts);
            } catch (err) {
              console.error(
                `Error fetching runs for ${repo} / ${workflowName}: ${err.message}`,
              );
              return [];
            }
          }),
        );
      } catch (err) {
        console.error(`Error fetching workflows for ${repo}: ${err.message}`);
        return [];
      }
    }),
  );
  await gh.onIdle();

  console.log(
    "repo,workflow_report_alias,workflow_run,workflow_name,run_started_at,run_ended_at,workflow_status,duration_seconds",
  );
  // Output order follows config order, regardless of fetch completion order.
  for (const rows of perRepo.flat()) {
    for (const row of rows) console.log(row);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
