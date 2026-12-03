export type RuntimeType = "local" | "dcc";
export type MusicProvider = "spotify";

/** Config name passed to Mapperatorinator as `-cn <name>`. */
export type ModelVersion = "v32" | "v32-mini" | "v31" | "v30";

/**
 * Only the parameters osu-gpt actually controls. Anything left null is omitted
 * from the Hydra overrides so the model's own inference config wins — v32 ships
 * tuned sampling plus bf16 and the fast decoder loop, and sending defaults for
 * every key (as this once did) silently clobbered all of it.
 */
export type GeneratorParams = {
  // Always sent.
  difficulty?: number | null;
  hpDrainRate?: number | null;
  circleSize?: number | null;
  overallDifficulty?: number | null;
  approachRate?: number | null;
  // Advanced; sent only when set.
  mapperId?: number | null;
  year?: number | null;
  hitsounded?: boolean | null;
  descriptors?: string[] | null;
  negativeDescriptors?: string[] | null;
  cfgScale?: number | null;
  temperature?: number | null;
  topP?: number | null;
  seed?: number | null;
  superTiming?: boolean | null;
  startTime?: number | null;
  endTime?: number | null;
  // Beatmap metadata, derived from the track.
  title?: string | null;
  titleUnicode?: string | null;
  artist?: string | null;
  artistUnicode?: string | null;
  creator?: string | null;
  version?: string | null;
};

export type Track = {
  id: string;
  provider: MusicProvider;
  providerTrackId: string;
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  artworkUrl: string;
  externalUrl: string;
  isrc?: string;
  source: "liked" | "playlist" | "library" | "search";
  sourceLabel: string;
  importedAt: string;
  /** When the user liked/saved the track on Spotify (`added_at`). Absent on
   *  tracks imported before this field existed and on search picks, which
   *  fall back to importedAt for ordering. */
  addedAt?: string;
};

export type Artifact = {
  id: string;
  jobId: string;
  fileName: string;
  storage: "local";
  relativePath?: string;
  sizeBytes: number;
  expiresAt: string;
  createdAt: string;
};

export type DccJobMeta = {
  slurmJobId: string;
  partition: string;
  gres: string;
  remoteDir: string;
  node?: string;
  statusReason?: string;
  requeueCount: number;
  /** Bytes of the remote slurm log already mirrored locally. */
  logOffset: number;
  submittedAt?: string;
  lastPolledAt?: string;
};

export type GenerationJob = {
  id: string;
  trackId: string;
  /** "Artist — Title", stamped at creation so display never depends on paging. */
  trackLabel?: string;
  runtime: RuntimeType;
  modelVersion: ModelVersion;
  generatorParams: GeneratorParams;
  timeoutSec: number;
  status: "queued" | "running" | "completed" | "failed";
  warning?: string;
  error?: string;
  artifacts: Artifact[];
  dcc?: DccJobMeta;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** Set the first time artifacts are exported/imported, so a job streamed
   *  down mid-batch is not exported again when the batch (or a restart's
   *  reconcile pass) finishes. */
  exportedAt?: string;
  /** The cluster's per-item result record (generate seconds, resolved
   *  precision, seed), kept for benchmarking — slurm.log mirroring is lossy. */
  clusterResult?: {
    seconds?: number;
    precision?: string;
    attnImplementation?: string;
    seed?: number;
    /** Actual star rating of the generated map (rosu-pp), vs the requested
     *  one — the difficulty argument only conditions the model. */
    stars?: number;
    requestedDifficulty?: number;
  };
};

export type SpotifyImportStatus = {
  status: "idle" | "running" | "completed" | "failed";
  phase?: string;
  message?: string;
  importedCount?: number;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
};

export type AppSettings = {
  runtime: RuntimeType;
  /** Which cluster GPU class to aim for; see lib/runtime/gpuProfiles.ts. */
  gpuProfile: "fast-start" | "bf16" | "auto";
  /** Hand finished maps straight to osu! (lazer imports .osz on open). */
  openInOsu: boolean;
  /** Where downloaded + normalized full songs are cached. */
  audioCacheDir: string;
  /** Generated .osz files are copied here when set (e.g. the osu! Songs folder). */
  exportDir?: string | null;
  loudnormEnabled: boolean;
  loudnormTargetLufs: number;
  modelVersion: ModelVersion;
  /** How many Slurm batches may run at once (1–4). Above 1, extra batches
   *  are dispatched only when another free GPU actually exists at that
   *  moment, so fanning out never means queueing behind ourselves. */
  maxConcurrentBatches?: number;
  /** Last-used advanced generation params, restored on load. */
  generationDefaults?: GeneratorParams;
  setupCompletedAt?: string;
  spotdlAcknowledgedAt?: string;
  spotifyImport?: SpotifyImportStatus;
};

export type AppStore = {
  settings: AppSettings;
  /**
   * Survives cookie loss so one login lasts. Lives in .data/store.json —
   * local, gitignored, same trust level as the audio cache. Single-user app.
   */
  spotifyRefreshToken?: string;
  tracks: Track[];
  jobs: GenerationJob[];
};
