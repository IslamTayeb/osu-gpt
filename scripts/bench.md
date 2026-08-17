# Benchmark protocol

Everything is measured through the app's own records: `node scripts/bench-report.mjs`
prints one row per Slurm batch from `.data/store.json` + mirrored job logs.
No extra instrumentation — per-item `seconds`/`precision` come from the
`osugpt: ITEM {...}` lines batch_inference.py already emits.

## Rules

- **Warm audio cache.** Never let a download ride in a timed run: all bench
  tracks below are pre-cached (`.data/cache/audio`). If a set changes, run it
  once, discard, rerun.
- **Queue wait is reported separately** from wall time; compare compute columns
  across runs and note queue conditions (bf16 waits are bimodal: seconds when
  idle, 20 min–2 h at peak).
- Fixed generation params: the app's saved `generationDefaults` (difficulty 6.6,
  AR 9.5, OD 8.8, CS 4, HP 5.3, seed 999) with model v32.
- `OSUGPT_PRECISION=<fp16|fp32|bf16>` on the dev server forces ` precision=<v>`
  onto the sbatch line for A/B runs (bench-only escape hatch; unset = policy).

## Track sets (all pre-cached, Spotify liked songs)

- **SET3** (~9.7 audio-min): `43Dy6IPB12ymQeb2G8ptPO` Marwan Pablo — Lelly Yah (188s),
  `4Zv2NRAUtDNh8sjlqqhO3j` Migos — Need It (196s), `0zqy3ss4CwD6u4QPksS0nI` Drake — 8 Out Of 10 (196s)
- **SET8** (~25 audio-min): SET3 + `33E2bU4xRVvjuc6Y4dtk5k` Nate Smith — PEARL (231s),
  `0PyJRNmJvJJ5OmffwQf5we` Jack Harlow — State Fair (195s), `7eT3tkvBJIJwqYjv31c9CR` SERAPHINE NOIR — Cyberbird (173s),
  `4KDNRh9Oor80z3XIxdWlui` Young Thug — Bubbly (165s), `08QUYTMO6gZDCKQFTCXBbz` ridgeclub — do i clench my fists? (153s)
- **SET16** (~40.5 audio-min): all 16 cached tracks.

## Run matrix

| # | Measurement | Setup |
|---|---|---|
| 1 | Baseline: SET3 on fast-start (2080, fp16 pre-change) | current code, `gpuProfile=fast-start` |
| 2 | Baseline: SET8 on fast-start | current code |
| 3 | Baseline: single song on bf16 profile (A5000-class) | current code, off-peak |
| 4 | 2080 fp32 (post-change policy) vs fp16 | SET3 twice: normal run, then dev server restarted with `OSUGPT_PRECISION=fp16` |
| 5 | Time-to-first-map, streaming vs not | any post-streaming batch: "first map" column vs "wall" column (pre-streaming, first map ≡ wall) |
| 6 | N=16, 1 vs 2 concurrent batches | SET16 with `maxConcurrentBatches` 1, then 2 |

## Results

### Baseline (before changes) — captured 2026-08-15

Code state: web at pre-optimization HEAD (2080s forced to fp16), Mapperatorinator
at `4c0b573e`. Serial queue, serial audio fetch (cache warm), download at batch end.

| submitted (UTC) | gres | ok/items | queue wait | wall | first map | model load | per-item generate | slurm id |
|---|---|---|---|---|---|---|---|---|
| 2026-08-16 01:42 | 2080/scavenger-gpu | 3/3 | 29s | 7m05s | 7m00s | 22s | 87.1s 75.7s 26.1s | 52395504 |
| 2026-08-16 01:54 | 2080/scavenger-gpu | 8/8 | 43s | 7m40s | 7m24s | — | 55.1s 76.1s 26.1s 23.2s 33.4s (3 of 8 records lost to log mirroring) | 52395784 |

Reading: **first map ≈ wall** in both rows — nothing lands until the batch ends.
SET3 per-item sum 189s over 9.7 audio-min ≈ **19.5 s/audio-min at fp16** on a 2080.
The 8-song batch cost only 35s more wall than the 3-song batch (startup amortized).

### After (all changes live) — captured 2026-08-15

Code state: web with parallel audio (3-way + prefetch), streaming per-item
download+import, adaptive concurrent batches (K=2 default), fp32 policy on
2080s; Mapperatorinator at `98b99594` (per-item isolation + star measurement).

| run | gres | ok/items | queue wait | wall | first map | per-item generate |
|---|---|---|---|---|---|---|
| SET3 fp32 (52396051) | 2080 | 3/3 | ~30s | 7m01s | **2m25s** | 94.4 / 105.1 / 44.2 s |
| SET3 fp16 A/B (forced) | 2080 | 3/3 | ~30s | — | ~2m | 25.9 / 74.7 / 56.1 s |
| Single song bf16 (52396205) | a5000 | 1/1 | 28s | 2m10s | 2m10s | 53.2 s |
| SET16, K=2 (52396281+52396308) | 2×2080 | 16/16 | 42/28s | **11m30s total** | **2m38s** | fp32, 27.6 s/audio-min |
| SET16, K=1 (52396513+52396794) | 1×2080 | 16/16 | 31/30s | 22m19s total | 2m20s | fp32, ~27 s/audio-min |

### Before → after readings

- **Time-to-first-map (the headline):** baseline 8-song batch = 7m24s (nothing
  lands until the Slurm job ends). Now = **~2–2.5 min**, then one map every
  ~1–2 min — streaming settles each item the poll tick after its record appears.
- **16 songs end-to-end:** 22m19s serial → **11m30s with two concurrent
  batches** (1.94× — near-linear, second free 2080 fully utilized).
- **2080 precision:** fp16 → fp32 (policy: correctness; upstream never
  validated fp16 numerics). Cost measured: fp32 = 25.1 s/audio-min vs fp16 =
  16.2 s/audio-min on SET3 (fp16 1.56× faster). `OSUGPT_PRECISION=fp16` on the
  dev server flips it back for experiments; small fp16 sample showed no
  corruption, so revisiting the policy later is cheap.
- **Audio phase:** serial → 3-way parallel + prefetch of the next batch while
  the current one computes (observed live when a LUFS-drift re-fetch hit).
- **Calibration:** measured fp32 27.6 s/audio-min ≈ the profile's 29 —
  fast-start numbers stay as they are.

### Difficulty conditioning (requested vs achieved SR)

All runs requested `difficulty=6.6`. Achieved (rosu-pp, n=23): mean ≈ 5.0★,
typical range 3.2–5.9★, occasional overshoot (8.43★) and one degenerate outlier
(15.41★ Drake map that did not reproduce on rerun — same seed, CUDA-graph
nondeterminism). The `difficulty` argument is a conditioning embedding, not a
constraint; the model generates what it thinks the audio supports. Levers that
push SR up: request higher than wanted (e.g. 8 → land ~6), add descriptors
("tech", "streams"), set `cfgScale` > 1 (classifier-free guidance is off by
default). Every result now records `stars` + `requestedDifficulty`.

## Engine batching (Phase 1: server gather / Phase 2 spike) — 2026-08-16

Setup: `bash scripts/engine-bench.sh <items> <concurrency> <gres> <label>` — 8
copies of the calibration song (3:07) through `batch_inference.py`, sequential
(c1) vs 8 worker threads gathering through the in-process server (c8, stock
generate; graph loops disabled under concurrency after the two-server
capture/RNG poison was found and fixed in `7c948484`).

| run | wall (8 songs) | vs c1 | quality |
|---|---|---|---|
| c1-2080 (fp32, batch-1 graph) | 719.3s (89.9s/song) | — | 8× 4.49★ deterministic |
| c8-2080 (fp32, gathered stock) | 878.2s | **+22% slower** | stars 4.2–5.7 ✓ |
| c1-a5000 (bf16, batch-1 graph) | 307.3s (38.4s/song) | — | 8× 4.49★ deterministic |
| c8-a5000 (bf16, gathered stock) | 549.7s | **+79% slower** | **degenerate** (0.14–19.98★) |

**Phase 1 verdict: gather ships default-off (`concurrency: 1`).** The stock
generate loop's per-step host overhead eats the batching gain (2080 histogram
showed heavy fragmentation: 190 single-row batches beside the 106 8-row ones),
and bf16 gathered stock produced corrupt maps (fp32-on-a5000 probe pending to
separate bf16 numerics from structural padding bugs). The driver, server
hardening, and observability stay — they are Phase 2's foundation.

**Phase 2 spike (2a): GO on both cards.** Batch-N CUDA-graph replay:

| batch | 2080 fp32 (1024 / 2560) | per-row | A5000 bf16 (1024 / 2560) | per-row |
|---|---|---|---|---|
| 1 | 5.42 / 7.98 ms | 7.98 ms | 2.03 / 2.99 ms | 2.99 ms |
| 4 | 6.26 / 9.30 ms | 2.33 ms | 2.32 / 3.32 ms | 0.83 ms |
| 8 | 8.61 / 13.02 ms | **1.63 ms** | 2.68 / 3.85 ms | **0.48 ms** |

batch-8 costs 1.59–1.63× batch-1 on the 2080 (**~5× per-row**) and only
1.29–1.32× on the A5000 (**~6.2× per-row**) — both far inside the 2× kill
criterion. The lockstep batched-graph decoder (Phase 2b-2d) replaces stock
generate for gathered batches and is where the engine win actually lives.

**Phase 2 gate runs (lockstep batched graph decoder, `9d224acb`):**

| run | wall (8 songs) | vs sequential | vs stock gather | quality |
|---|---|---|---|---|
| c8b-2080 (fp32) | 603.7s | **−16%** (719.3s) | −31% (878.2s) | 8/8 clean, 4.12–5.45★ |
| c8b-a5000 (bf16) | 278.4s | **−10%** (307.3s) | −49% (549.7s) | 8/8 done, 7 clean + one 18.4★ outlier (background degenerate rate, not the stock-bf16 corruption) |

The batched loop **fixes bf16 quality** (stock gather corrupted 5 of 8 maps;
the graph path is clean) and beats both baselines — but lands far short of the
replay math. The histogram says why: **drift fragmentation**. Same-length
songs desync as sampled token counts diverge, so mid-run gathers shrink to
2–3 rows ({2: 105, 3: 100} vs {8: 106} on the 2080) and each small gather
pays a full eager prefill. Found and fixed along the way: flash attention
auto-selected under the batched flag broke capture and poisoned the process
RNG (now forces SDPA); all captures serialize against both servers' sampling
via a process-wide read-write lock.

**Standing verdict:** driver `concurrency` stays default-1; opting in
(manifest `"concurrency": 8`) is now strictly better than sequential on both
cards with the batched decoder. The next real lever is de-fragmenting the
gather — window-sync barriers or re-gathering drifted streams — which is
where the remaining ~4× of the replay headroom lives.

## De-fragmentation round (`5ec1a473`) — 2026-08-16

Changes: encoder precompute round-robins across songs (tail re-insert in the
partial-work loop), driver first-wave start barrier, server re-merge holds
(4 s pass-start / 0.4 s interior, live-connection targets, 3 s starvation
guard, single-client exempt), batch-1 residuals routed to the compiled graph
loop, and both graph paths' truncation retries made capture-safe (planned +
retry buckets captured under one exclusive lock; batched retries without a
graph fall to stock and self-heal via a wanted-shapes set).

| run | wall | before | decode histogram | holds |
|---|---|---|---|---|
| defrag-2080 (same-song×8) | **469.1 s** | 604 s | **{8: 105, 7: 1, 1: 1}** (99% full-width; was 25%) | 101 held, 100 merged, 1 timeout, 6.4 s total |
| defrag-a5000 (same-song×8) | **208.8 s** | 278 s | **{8: 106}** — perfect | 2 held, 2.1 s total |
| defrag-hetero (8 real SET8 songs, 2080) | **467.3 s** | ~730 s sequential | {8: 81, 7: 10, …, 1: 30} = 77% rows full-width; single-row tail = last-surviving song on the batch-1 graph loop | 91 held, 90 merged, 0 timeouts |
| defrag-c1-guard (sequential) | 733.8 s | 719 s baseline | — (holds gated off) | none |

Gate scorecard: ≥70% rows in ≥8-row dispatches **passed** (99% / 77%);
merged-ratio ≥0.7 **passed** (0.99 / 0.99); quality band **passed** (stars
4.0–6.2, one 9.6★ background outlier on hetero; c1 still deterministic 8×
4.49); zero RETRY / RNG errors; sequential guard unchanged. The stretch wall
targets (≤420 s / ≤200 s) missed by ~10%: with packing at 99%, the remainder
is lockstep's structural cost — every window runs to its **slowest** row's
token count, so batch-8 pays max-vs-mean skew per window. That is the next
(and much harder) lever, alongside the fixed startup/prefill floor.

**Heterogeneous beat sequential by 36% → web flip-on shipped:** the app's
manifest now sends `concurrency: min(8, items)` ([dcc.ts](../lib/runtime/dcc.ts)
buildManifest), and gpuProfiles carries dual rates — measured concurrent
`secPerAudioMinute` (16 / 8 / 12) for user-facing estimates, the conservative
sequential rate for walltime budgeting so a degraded batch is never killed at
the wall.

**Net effect for 8 songs in one Slurm job on one 2080: ~12 min → ~7.8 min
(hetero), stacking with the app's 2-GPU batch parallelism.**

### Courtesy round footnote — 2026-08-16

Queue now splits tier-aware (even split across open slots only when the whole
run fits one batch — both halves drop a capture tier; larger runs stay greedy
with the small leftover as the early-maps batch) and assigns duration-sorted
(longest together; shortest pair lands first). Jobs ask 4 CPU / 24 GB (was
8 / 48). Verified live: 4 songs → two 2-song jobs, longest pair
[195s+173s] / shortest pair [165s+123s], batch-2 graphs captured at 1.9 GiB,
~240 tok/s aggregate, shortest pair done in **3m21s** wall. One caveat found:
an app-side ssh timeout (120 s) during polling marks a whole batch failed even
when the cluster finished it (maps stay in the remoteDir) — poll-retry
tolerance is a known follow-up.
