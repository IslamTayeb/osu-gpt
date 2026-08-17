#!/usr/bin/env node
/**
 * Bench report: one markdown row per Slurm batch, from data the app already
 * records (store.json + mirrored job logs). Read-only; no cluster access.
 *
 *   node scripts/bench-report.mjs [--since 2026-08-15]
 *
 * Columns: submit time, gres, items, queue wait, wall time, time-to-first-map
 * (first job finishedAt − submittedAt; before streaming landed this equals the
 * wall time, which is exactly the before/after being measured), model-load
 * seconds and per-item generate seconds parsed from `osugpt:` log lines.
 */
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const sinceArg = process.argv.indexOf("--since");
const since = sinceArg > -1 ? Date.parse(process.argv[sinceArg + 1]) : 0;

const store = JSON.parse(fs.readFileSync(path.join(root, ".data/store.json"), "utf8"));

const batches = new Map();
for (const job of store.jobs ?? []) {
  if (!job.dcc?.slurmJobId) continue;
  const key = job.dcc.slurmJobId;
  if (!batches.has(key)) batches.set(key, []);
  batches.get(key).push(job);
}

/** Parse `osugpt: ITEM {...}` + `osugpt: MODEL_LOAD_SECONDS=...` from a job log.
 *  streamLogs mirrors every slurm.log line into every job's log, so identical
 *  lines across a batch are the same event — dedupe by raw line content. */
function parseLogs(jobs) {
  const itemLines = new Set();
  let modelLoad = null;
  for (const job of jobs) {
    const logPath = path.join(root, ".data/artifacts", job.id, "job.log");
    if (!fs.existsSync(logPath)) continue;
    for (const raw of fs.readFileSync(logPath, "utf8").split("\n")) {
      const line = raw.replace(/^\[[^\]]+\]\s*/, "");
      if (line.startsWith("osugpt: ITEM ")) itemLines.add(line.slice("osugpt: ITEM ".length));
      const load = line.match(/^osugpt: MODEL_LOAD_SECONDS=([\d.]+)/);
      if (load) modelLoad = Number(load[1]);
    }
  }
  const items = [];
  for (const json of itemLines) {
    try {
      const record = JSON.parse(json);
      // Skip the model-load meta record — it has no per-item id/seconds.
      if (typeof record.id === "string") items.push(record);
    } catch { /* partial tail line */ }
  }
  items.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return { items, modelLoad };
}

const secs = (ms) => (ms >= 0 && Number.isFinite(ms) ? Math.round(ms / 1000) : null);
const fmt = (s) => (s === null ? "—" : s >= 120 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`);

const rows = [];
for (const [slurmJobId, jobs] of batches) {
  const submittedAt = Date.parse(jobs[0].dcc.submittedAt ?? jobs[0].createdAt);
  if (submittedAt < since) continue;
  const started = jobs.map((j) => Date.parse(j.startedAt)).filter(Number.isFinite);
  const finishedAll = jobs.map((j) => Date.parse(j.finishedAt)).filter(Number.isFinite);
  const finishedOk = jobs.filter((j) => j.status === "completed")
    .map((j) => Date.parse(j.finishedAt)).filter(Number.isFinite);
  const { items, modelLoad } = parseLogs(jobs);
  // Prefer the result records stored on the jobs (complete); fall back to the
  // mirrored log lines (lossy: only the last 40 lines of each poll tick).
  const stored = jobs
    .filter((j) => j.clusterResult?.seconds !== undefined)
    .map((j) => j.clusterResult);
  const source = stored.length >= items.length ? stored : items;
  const perItem = source
    .map((i) => `${i.seconds}s${i.precision ? `@${i.precision}` : ""}${i.stars ? ` ${i.stars}★` : ""}`)
    .join(" ");
  rows.push({
    submittedAt,
    row: [
      new Date(submittedAt).toISOString().replace("T", " ").slice(0, 16),
      `${jobs[0].dcc.gres}/${jobs[0].dcc.partition}`,
      `${jobs.filter((j) => j.status === "completed").length}/${jobs.length}`,
      fmt(started.length ? secs(Math.min(...started) - submittedAt) : null),
      fmt(finishedAll.length === jobs.length ? secs(Math.max(...finishedAll) - submittedAt) : null),
      fmt(finishedOk.length ? secs(Math.min(...finishedOk) - submittedAt) : null),
      modelLoad === null ? "—" : `${Math.round(modelLoad)}s`,
      perItem || "—",
      slurmJobId,
    ],
  });
}

rows.sort((a, b) => a.submittedAt - b.submittedAt);
const header = ["submitted (UTC)", "gres", "ok/items", "queue wait", "wall", "first map", "model load", "per-item generate", "slurm id"];
console.log(`| ${header.join(" | ")} |`);
console.log(`|${header.map(() => "---").join("|")}|`);
for (const { row } of rows) console.log(`| ${row.join(" | ")} |`);
if (rows.length === 0) console.log("\n_No Slurm batches found in store.json (jobs may have been pruned)._");
