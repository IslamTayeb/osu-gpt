import { getRuntime, prefetchJobAudio, runJobBatch } from "../jobs";
import { readStore } from "../store";
import { GenerationJob } from "../types";
import { hasFreeTarget } from "./dcc";
import {
  DCC_BATCH_SIZE,
  DEFAULT_GPU_PROFILE,
  GPU_PROFILES,
  maxBatchAudioMinutes,
} from "./gpuProfiles";

/**
 * A small in-process queue. Before this, submitting a selection fired one
 * inference process per track simultaneously, which would happily try to run
 * hundreds at once.
 */
const pending: GenerationJob[] = [];
let inFlight = 0;
let dispatching = false;

export function enqueueJobs(jobs: GenerationJob[]) {
  pending.push(...jobs);
  void dispatch();
}

/** maxConcurrentBatches clamped to its supported range, shared with dispatch. */
function concurrentSlots(): number {
  return Math.min(4, Math.max(1, readStore().settings.maxConcurrentBatches ?? 2));
}

/** Group consecutive jobs that share a runtime so they ride in one batch. */
function takeNextBatch(): GenerationJob[] {
  const runtimeId = pending[0].runtime;
  const runtime = getRuntime(runtimeId);
  const limit = Math.max(1, runtime?.batchSize ?? 1);

  // Cap the batch by audio length as well as by count: a batch that cannot
  // finish inside its Slurm walltime gets killed mid-run, losing every map
  // in it, so long songs ride in smaller groups.
  const store = readStore();
  const profile = GPU_PROFILES[store.settings.gpuProfile] ?? GPU_PROFILES[DEFAULT_GPU_PROFILE];
  const minutesBudget = maxBatchAudioMinutes(profile);
  const minutesOf = (job: GenerationJob) =>
    (store.tracks.find((track) => track.id === job.trackId)?.durationMs ?? 210_000) / 60_000;

  // The batched decoder runs in lockstep: a batch's wall time is set by its
  // LONGEST song and by the capture tier its row count pads up to (graph
  // sizes 2/4/8 on a 2080, 4/8/16 on bf16 cards) — not by how many rows ride.
  // Two consequences, applied to the dcc runtime only:
  //  - When the whole run fits one batch, splitting it evenly across the
  //    concurrent slots drops both halves a capture tier (~30% cheaper steps,
  //    fewer GPU-seconds). Splitting a larger run would not (halves stay in
  //    the top tier), so it keeps the greedy size and the small leftover
  //    batch becomes a feature: its maps finish first.
  //  - Sorting the run longest-first groups similar lengths together, so the
  //    leftover batch holds the shortest songs — the first maps to arrive.
  let size = limit;
  if (runtimeId === "dcc") {
    let runLength = 0;
    while (runLength < pending.length && pending[runLength].runtime === runtimeId) {
      runLength += 1;
    }
    if (runLength <= limit) {
      // Divide by the slots still open, not the total: after the first batch
      // dispatches (inFlight 1), the remainder belongs to the slots that are
      // left, or a 2-song tail would split into two 1-song jobs.
      const openSlots = Math.max(1, concurrentSlots() - inFlight);
      size = Math.max(1, Math.ceil(runLength / openSlots));
    }
    const run = pending.splice(0, runLength);
    run.sort((a, b) => minutesOf(b) - minutesOf(a));
    pending.unshift(...run);
  }

  const batch: GenerationJob[] = [];
  let batchMinutes = 0;
  while (pending.length > 0 && batch.length < size && pending[0].runtime === runtimeId) {
    const next = minutesOf(pending[0]);
    // Always take at least one, even an over-long song: better to attempt it
    // than to wedge the queue on a track that can never be scheduled.
    if (batch.length > 0 && batchMinutes + next > minutesBudget) break;
    batchMinutes += next;
    batch.push(pending.shift()!);
  }
  return batch;
}

/**
 * Launch batches into free slots. Up to maxConcurrentBatches ride at once on
 * the cluster — but a second batch is only dispatched when another free GPU
 * actually exists at that moment, so on a busy cluster everything degrades to
 * one serial job stream instead of queueing behind our own submission. Local
 * runs stay strictly serial (one GPU, one process).
 *
 * Re-triggered by enqueueJobs and by every batch completion; a fan-out
 * declined for lack of a free card is retried at the next of those moments.
 */
async function dispatch() {
  if (dispatching) return;
  dispatching = true;
  try {
    for (;;) {
      if (pending.length === 0) break;
      const settings = readStore().settings;
      const isLocal = pending[0].runtime === "local";
      const max = isLocal ? 1 : concurrentSlots();
      if (inFlight >= max) break;
      if (!isLocal && inFlight >= 1) {
        const free = await hasFreeTarget(settings.gpuProfile);
        // inFlight may have dropped while we awaited; only the fan-out case
        // needs a free card.
        if (!free && inFlight >= 1) break;
      }
      const batch = takeNextBatch();
      inFlight += 1;
      void runJobBatch(batch)
        .catch((error) => {
          // runJobBatch records per-job failures itself; anything reaching
          // here died before that machinery, so make it visible.
          console.error("osugpt-queue: batch crashed before job bookkeeping:", error);
        })
        .finally(() => {
          inFlight -= 1;
          void dispatch();
        });
    }
    // Warm the audio cache for whatever still waits, so the next batch's
    // fetch phase is a cache hit.
    prefetchJobAudio(pending.slice(0, DCC_BATCH_SIZE));
  } finally {
    dispatching = false;
  }
}

export function queueDepth() {
  return pending.length;
}
