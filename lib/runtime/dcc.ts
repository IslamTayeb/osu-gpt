import fs from "node:fs";
import path from "node:path";
import { FALLBACK_TARGET, loadPin, parseGpuAvail, Pin } from "./dccConfig";
import {
  DCC_BATCH_SIZE,
  DEFAULT_GPU_PROFILE,
  GPU_PROFILES,
  GpuProfileId,
  toSlurmWalltime,
  walltimeSecFor,
} from "./gpuProfiles";
import { buildGeneratorParams } from "../generatorConfig";

import { collectArtifacts, exportArtifacts, setJobState } from "../jobs";
import { readStore } from "../store";
import { DccJobMeta, GenerationJob } from "../types";
import { rsyncDown, rsyncUp, ssh, sshReachable, shq } from "./ssh";
import { GenerationRuntime, JobContext } from "./types";

/** Above this many pending jobs, a partition's "free" GPU is likely already claimed. */
const QUEUE_CONGESTED = 25;

/**
 * Cards we picked in the last 90s. gpuavail's snapshot does not see a job that
 * was just submitted (or is still mid-sbatch), so concurrent batches would all
 * "find" the same lone free card. Subtracting recent picks keeps them apart.
 */
const RECENT_PICK_TTL_MS = 90_000;
const recentPicks: { partition: string; gres: string; at: number }[] = [];

/** Serializes the pick-GPU → sbatch window across concurrent batches. */
let submitChain: Promise<unknown> = Promise.resolve();

function notePick(target: { partition: string; gres: string }) {
  const cutoff = Date.now() - RECENT_PICK_TTL_MS;
  while (recentPicks.length > 0 && recentPicks[0].at < cutoff) recentPicks.shift();
  recentPicks.push({ ...target, at: Date.now() });
}

async function readGpuAvailability(host: string) {
  const output = await ssh(
    host,
    "gpuavail -m -p gpu-common 2>/dev/null; echo ::SPLIT::; gpuavail -m -p scavenger-gpu 2>/dev/null; " +
      "echo ::SPLIT::; squeue -p gpu-common --states=PD -h | wc -l; " +
      "squeue -p scavenger-gpu --states=PD -h | wc -l",
    { timeoutMs: 30_000 },
  );
  const [common, scavenger, queues] = output.split("::SPLIT::");
  const byPartition: Record<string, Map<string, number>> = {
    "gpu-common": parseGpuAvail(common ?? ""),
    "scavenger-gpu": parseGpuAvail(scavenger ?? ""),
  };
  const [commonPending = 0, scavengerPending = 0] = (queues ?? "")
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((value) => Number.isFinite(value));

  const cutoff = Date.now() - RECENT_PICK_TTL_MS;
  for (const pick of recentPicks) {
    if (pick.at < cutoff) continue;
    const counts = byPartition[pick.partition];
    const current = counts?.get(pick.gres);
    if (counts && current !== undefined) counts.set(pick.gres, current - 1);
  }

  return {
    byPartition,
    pending: {
      "gpu-common": commonPending,
      "scavenger-gpu": scavengerPending,
    } as Record<string, number>,
  };
}

async function pickTarget(host: string, profileId: GpuProfileId, log: (line: string) => void) {
  const profile = GPU_PROFILES[profileId] ?? GPU_PROFILES[DEFAULT_GPU_PROFILE];
  try {
    const { byPartition, pending } = await readGpuAvailability(host);

    // gpuavail is a snapshot and races with everyone else's submissions, so a
    // "free" GPU on a partition with a deep backlog often means queueing behind
    // it. Prefer an uncongested partition first, then accept any free GPU.
    const free = (candidate: { partition: string; gres: string }) =>
      (byPartition[candidate.partition]?.get(candidate.gres) ?? 0) > 0;
    const chosen =
      profile.targets.find((c) => free(c) && pending[c.partition] <= QUEUE_CONGESTED) ??
      profile.targets.find(free) ??
      // Nothing in the preferred class is free; a 2080 beats waiting.
      [FALLBACK_TARGET].find(free);

    if (chosen) {
      log(
        `Free GPU found: ${chosen.gres} on ${chosen.partition} ` +
          `(${pending[chosen.partition]} jobs already queued there).`,
      );
      return chosen;
    }
    log(
      `No free GPUs right now — queueing on gpu-common 2080 behind ${pending["gpu-common"]} jobs.`,
    );
  } catch (error) {
    log(
      `Could not read GPU availability (${error instanceof Error ? error.message : error}); ` +
        `queueing on gpu-common 2080.`,
    );
  }
  return FALLBACK_TARGET;
}

/**
 * The queue's fan-out gate: is a target card (or the fallback 2080) free right
 * now, after discounting our own recent submissions? Errs on "no" — dispatching
 * a second batch onto a busy cluster would just queue it behind the first.
 */
let freeTargetCache: { at: number; profileId: GpuProfileId; free: boolean } | null = null;

export async function hasFreeTarget(profileId: GpuProfileId): Promise<boolean> {
  const cached = freeTargetCache;
  if (cached && cached.profileId === profileId && Date.now() - cached.at < 20_000) {
    return cached.free;
  }
  const profile = GPU_PROFILES[profileId] ?? GPU_PROFILES[DEFAULT_GPU_PROFILE];
  try {
    const { byPartition } = await readGpuAvailability(loadPin().dcc.sshHost);
    const free = [...profile.targets, FALLBACK_TARGET].some(
      (candidate) => (byPartition[candidate.partition]?.get(candidate.gres) ?? 0) > 0,
    );
    freeTargetCache = { at: Date.now(), profileId, free };
    return free;
  } catch {
    return false;
  }
}

function buildManifest(contexts: JobContext[], remoteDir: string) {
  return {
    // Songs decode concurrently through the driver's in-process server, whose
    // batched graph decoder runs their windows as one full-width forward.
    // Measured on the heterogeneous 8-song set: 36% faster than sequential.
    concurrency: Math.min(8, contexts.length),
    items: contexts.map((ctx) => ({
      id: ctx.job.id,
      audio_path: `${remoteDir}/audio/${ctx.job.id}.mp3`,
      output_path: `${remoteDir}/out/${ctx.job.id}`,
      overrides: hydraOverridesToManifest(ctx),
    })),
  };
}

/**
 * The batch driver takes per-item values as a plain object rather than Hydra
 * strings, so reuse the same sparse param builder and unwrap it.
 */
function hydraOverridesToManifest(ctx: JobContext): Record<string, unknown> {
  const params = buildGeneratorParams(ctx.job.generatorParams, ctx.track);
  const overrides: Record<string, unknown> = {};
  const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    overrides[snake(key)] = value;
  }
  overrides.export_osz = true;
  return overrides;
}

function buildSbatch(options: {
  pin: Pin;
  partition: string;
  gres: string;
  remoteDir: string;
  modelVersion: string;
  itemCount: number;
  walltime: string;
}) {
  const { pin, partition, gres, remoteDir, modelVersion } = options;
  return `#!/bin/bash
#SBATCH --job-name=osugpt-${options.itemCount}
#SBATCH --account=${pin.dcc.account}
#SBATCH --partition=${partition}
#SBATCH --gres=gpu:${gres}:1
# GPU-bound workload: modest CPU/RAM asks backfill into scheduler gaps faster
# and leave more of the shared node for everyone else.
#SBATCH --cpus-per-task=4
#SBATCH --mem=24G
#SBATCH --time=${options.walltime}
#SBATCH --requeue
#SBATCH --open-mode=append
#SBATCH --output=${remoteDir}/slurm.log
set -euo pipefail
export PATH="${pin.dcc.env}/bin:$PATH"
export HF_HOME=${pin.dcc.hfHome}
export TOKENIZERS_PARALLELISM=false
export OSUGPT_BATCH_MANIFEST=${remoteDir}/manifest.json
cd ${pin.dcc.repo}
echo "osugpt: host=$(hostname) gres=${gres} commit=$(git rev-parse --short HEAD)"
python batch_inference.py -cn ${modelVersion}${precisionOverride()}
echo "osugpt: BATCH_DONE"
`;
}

/**
 * Precision policy lives in inference.py: bf16 where the card supports it,
 * fp32 otherwise (fp16's numerics were never validated on this model, which is
 * why upstream reverted its automatic fallback). OSUGPT_PRECISION exists only
 * so benchmarks can force a value; leave it unset in normal use.
 */
function precisionOverride(): string {
  const forced = process.env.OSUGPT_PRECISION;
  return forced ? ` precision=${forced}` : "";
}

type ResultRecord = {
  id: string;
  status: "completed" | "failed";
  error?: string;
  seconds: number;
  precision?: string;
  attn_implementation?: string;
  seed?: number;
  stars?: number | null;
  requested_difficulty?: number | null;
};

function clusterResultOf(result: ResultRecord) {
  return {
    seconds: result.seconds,
    precision: result.precision,
    attnImplementation: result.attn_implementation,
    seed: result.seed,
    stars: result.stars ?? undefined,
    requestedDifficulty: result.requested_difficulty ?? undefined,
  };
}

async function readResults(host: string, remoteDir: string): Promise<ResultRecord[]> {
  const raw = await ssh(
    host,
    `cat ${shq(`${remoteDir}/manifest.results.jsonl`)} 2>/dev/null || true`,
  );
  return raw
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .flatMap((line) => {
      try {
        const record = JSON.parse(line) as ResultRecord;
        // The driver also emits a "meta" header record (no id) and could be
        // mid-append when we read: keep only complete per-item records.
        return typeof record.id === "string" && typeof record.status === "string"
          ? [record]
          : [];
      } catch {
        return [];
      }
    });
}

/** Mirror the remote slurm log into each job's local log, tracking byte offsets. */
async function streamLogs(
  host: string,
  remoteDir: string,
  offset: number,
  contexts: JobContext[],
) {
  const output = await ssh(
    host,
    `tail -c +${offset + 1} ${shq(`${remoteDir}/slurm.log`)} 2>/dev/null || true`,
  );
  if (!output) return offset;
  // Progress bars use \r; keep only completed lines so logs stay readable.
  const lines = output.replace(/\r/g, "\n").split("\n").filter((l) => l.trim());
  for (const line of lines.slice(-40)) {
    for (const ctx of contexts) ctx.appendLog(line);
  }
  return offset + Buffer.byteLength(output);
}

export const dccRuntime: GenerationRuntime = {
  id: "dcc",
  batchSize: DCC_BATCH_SIZE,

  async checkReady() {
    const pin = loadPin();
    const reachable = await sshReachable(pin.dcc.sshHost);
    if (!reachable.ok) return reachable;
    try {
      const head = (
        await ssh(pin.dcc.sshHost, `git -C ${shq(pin.dcc.repo)} rev-parse --short HEAD`)
      ).trim();
      if (!pin.sha.startsWith(head) && !head.startsWith(pin.sha)) {
        return {
          ok: true,
          detail: `Cluster checkout is at ${head}, expected ${pin.sha}. Run the sync step.`,
        };
      }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
    return { ok: true };
  },

  async run(contexts) {
    if (contexts.length === 0) return;
    const pin = loadPin();
    const host = pin.dcc.sshHost;
    const batchId = contexts[0].job.id;
    const remoteDir = `${pin.dcc.workDir}/jobs/${batchId}`;
    const log = (line: string) => contexts.forEach((ctx) => ctx.appendLog(line));

    await ssh(host, `mkdir -p ${shq(`${remoteDir}/audio`)} ${shq(`${remoteDir}/out`)}`);

    // Stage audio under the job id so the manifest paths are predictable.
    const stageDir = fs.mkdtempSync(path.join(process.cwd(), ".data", "stage-"));
    try {
      for (const ctx of contexts) {
        fs.copyFileSync(ctx.audioPath, path.join(stageDir, `${ctx.job.id}.mp3`));
      }
      await rsyncUp(
        host,
        fs.readdirSync(stageDir).map((f) => path.join(stageDir, f)),
        `${remoteDir}/audio/`,
      );
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }

    const manifestPath = path.join(process.cwd(), ".data", `manifest-${batchId}.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(buildManifest(contexts, remoteDir), null, 2));
    try {
      await rsyncUp(host, [manifestPath], `${remoteDir}/manifest.json`);
    } finally {
      fs.rmSync(manifestPath, { force: true });
    }

    // Pick-and-submit is serialized across concurrent batches (uploads and
    // polling above/below stay concurrent): two batches reading gpuavail at
    // once would claim the same free card, and notePick only protects picks
    // that have actually reached sbatch.
    const submitted = submitChain
      .catch(() => {})
      .then(async () => {
        const chosen = await pickTarget(host, readStore().settings.gpuProfile, log);

        const settings = readStore().settings;
        const profile = GPU_PROFILES[settings.gpuProfile] ?? GPU_PROFILES[DEFAULT_GPU_PROFILE];
        const walltimeSec = walltimeSecFor(
          profile,
          contexts.map((ctx) => ctx.track.durationMs),
        );
        const script = buildSbatch({
          pin,
          partition: chosen.partition,
          gres: chosen.gres,
          remoteDir,
          modelVersion: contexts[0].job.modelVersion || settings.modelVersion,
          itemCount: contexts.length,
          walltime: toSlurmWalltime(walltimeSec),
        });
        const id = (await ssh(host, "sbatch --parsable", { input: script })).trim();
        notePick(chosen);
        return { target: chosen, slurmJobId: id };
      });
    submitChain = submitted;
    const { target, slurmJobId } = await submitted;
    log(`Submitted Slurm job ${slurmJobId} (${target.gres} on ${target.partition}).`);

    const meta = {
      slurmJobId,
      partition: target.partition,
      gres: target.gres,
      remoteDir,
      requeueCount: 0,
      logOffset: 0,
      submittedAt: new Date().toISOString(),
    };
    for (const ctx of contexts) {
      setJobState(ctx.job.id, { status: "queued", dcc: meta });
    }

    await pollUntilDone(host, remoteDir, contexts, meta);
  },

  /** Re-attach to a Slurm job that outlived the server process. */
  async resume(job: GenerationJob, context: JobContext) {
    if (!job.dcc?.slurmJobId) return;
    context.appendLog(`Reattaching to Slurm job ${job.dcc.slurmJobId} after a restart.`);
    await pollUntilDone(loadPin().dcc.sshHost, job.dcc.remoteDir, [context], { ...job.dcc });
  },

  async cancel(job: GenerationJob) {
    const pin = loadPin();
    if (job.dcc?.slurmJobId) {
      await ssh(pin.dcc.sshHost, `scancel ${shq(job.dcc.slurmJobId)}`).catch(() => {});
    }
  },
};

const TERMINAL = /^(COMPLETED|FAILED|TIMEOUT|CANCELLED|OUT_OF_MEMORY|NODE_FAIL|DEADLINE)/;

/**
 * Download one finished item's outputs, mark the job terminal, and (on
 * success) hand the map to osu!/the export folder immediately. Called from
 * the poll loop as each result record appears, then again from finish() for
 * anything that slipped through. Throws on download errors so the caller can
 * retry on a later tick rather than marking the job failed over a transient
 * ssh hiccup.
 */
async function settleItem(
  host: string,
  remoteDir: string,
  ctx: JobContext,
  result: ResultRecord,
) {
  const localDir = path.join(process.cwd(), ".data", "artifacts", ctx.job.id);
  fs.mkdirSync(localDir, { recursive: true });

  if (result.status === "completed") {
    await rsyncDown(host, `${remoteDir}/out/${ctx.job.id}/`, `${localDir}/`);
    const artifacts = collectArtifacts(ctx.job.id, localDir);
    if (artifacts.length === 0) {
      setJobState(ctx.job.id, {
        status: "failed",
        error: "The cluster reported success but produced no beatmap.",
        finishedAt: new Date().toISOString(),
      });
      return;
    }
    setJobState(ctx.job.id, {
      status: "completed",
      artifacts,
      finishedAt: new Date().toISOString(),
      clusterResult: clusterResultOf(result),
    });
    // Export from the fresh store row (it now carries artifacts + exportedAt
    // bookkeeping); ctx.job is a pre-submit snapshot.
    const fresh = readStore().jobs.find((job) => job.id === ctx.job.id);
    if (fresh?.status === "completed") exportArtifacts(fresh, ctx.track);
  } else {
    setJobState(ctx.job.id, {
      status: "failed",
      error: result.error ?? "The cluster reported failure for this map.",
      finishedAt: new Date().toISOString(),
      clusterResult: clusterResultOf(result),
    });
  }
}

async function pollUntilDone(
  host: string,
  remoteDir: string,
  contexts: JobContext[],
  meta: DccJobMeta,
) {
  // Track live state here: JobContext holds a snapshot taken before submit, so
  // reading job.dcc back off it would lose the Slurm id and reset the log offset.
  const slurmJobId = meta.slurmJobId;
  let started = false;
  // Items already downloaded+settled this invocation. Ids are added only after
  // settleItem succeeds, so a transient rsync failure retries next tick, and
  // finish() reconciles whatever never made it.
  const settled = new Set<string>();

  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 10_000));

    const raw = (
      await ssh(host, `sacct -X -n -P -o State,Reason -j ${shq(slurmJobId)}`)
    ).trim();
    const [state = "", rawReason = ""] = raw.split("\n")[0]?.split("|") ?? [];
    // sacct reports a literal "None" when there is nothing to explain.
    const reason = rawReason === "None" ? "" : rawReason;

    meta.logOffset = await streamLogs(host, remoteDir, meta.logOffset, contexts).catch(
      () => meta.logOffset,
    );
    meta.statusReason = reason;
    meta.lastPolledAt = new Date().toISOString();

    if (state.startsWith("PENDING") || state.startsWith("REQUEUED") || state.startsWith("SUSPENDED")) {
      for (const ctx of contexts) {
        setJobState(ctx.job.id, { status: "queued", dcc: { ...meta } });
      }
      continue;
    }

    if (state.startsWith("PREEMPTED")) {
      meta.requeueCount += 1;
      contexts.forEach((ctx) =>
        ctx.appendLog(`Preempted on ${meta.partition} — requeued (${meta.requeueCount}/3).`),
      );
      if (meta.requeueCount >= 3) {
        await ssh(host, `scancel ${shq(slurmJobId)}`).catch(() => {});
        failAll(contexts, "Preempted three times; give up and retry on gpu-common.");
        return;
      }
      continue;
    }

    if (state.startsWith("RUNNING") || state.startsWith("COMPLETING")) {
      if (!started) {
        started = true;
        for (const ctx of contexts) {
          setJobState(ctx.job.id, {
            status: "running",
            startedAt: new Date().toISOString(),
            dcc: { ...meta },
          });
        }
      }
      // Stream finished maps down as their records appear, so the first song
      // lands in osu! while the rest of the batch is still generating.
      const results = await readResults(host, remoteDir).catch(() => [] as ResultRecord[]);
      for (const result of results) {
        if (settled.has(result.id)) continue;
        const ctx = contexts.find((candidate) => candidate.job.id === result.id);
        if (!ctx) continue;
        try {
          await settleItem(host, remoteDir, ctx, result);
          settled.add(result.id);
        } catch (error) {
          ctx.appendLog(
            `Will retry artifact download: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
      continue;
    }

    if (TERMINAL.test(state)) {
      await finish(host, remoteDir, contexts, state, reason);
      return;
    }
  }
}

/**
 * Reconcile after the Slurm job ends: settle anything the streaming path did
 * not (items that finished between the last poll and termination, download
 * retries, or a whole batch when resuming after a restart), and fail the rest.
 */
async function finish(
  host: string,
  remoteDir: string,
  contexts: JobContext[],
  state: string,
  reason: string,
) {
  const results = await readResults(host, remoteDir).catch(() => [] as ResultRecord[]);
  const byId = new Map(results.map((r) => [r.id, r]));
  const currentJobs = new Map(readStore().jobs.map((job) => [job.id, job]));

  for (const ctx of contexts) {
    const current = currentJobs.get(ctx.job.id);
    // Already settled by the streaming path (or a concurrent reconcile).
    if (current?.finishedAt) continue;

    const result = byId.get(ctx.job.id);
    if (result) {
      try {
        await settleItem(host, remoteDir, ctx, result);
      } catch (error) {
        setJobState(ctx.job.id, {
          status: "failed",
          error: `Could not retrieve results: ${error instanceof Error ? error.message : error}`,
          finishedAt: new Date().toISOString(),
        });
      }
    } else {
      setJobState(ctx.job.id, {
        status: "failed",
        error: `Slurm job ended as ${state}${reason ? ` (${reason})` : ""}.`,
        finishedAt: new Date().toISOString(),
      });
    }
  }

  // Keep failed batches on the cluster for debugging; /work is purged anyway.
  const allDone = contexts.every((ctx) => byId.get(ctx.job.id)?.status === "completed");
  if (allDone) {
    await ssh(host, `rm -rf ${shq(remoteDir)}`).catch(() => {});
  }
}

function failAll(contexts: JobContext[], error: string) {
  for (const ctx of contexts) {
    setJobState(ctx.job.id, { status: "failed", error, finishedAt: new Date().toISOString() });
  }
}


