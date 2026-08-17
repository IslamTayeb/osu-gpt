#!/bin/bash
# Engine bench: N copies of the calibration song through batch_inference.py
# with a given concurrency, on a given card. Usage:
#
#   bash scripts/engine-bench.sh <items> <concurrency> <gres> [label]
#   bash scripts/engine-bench.sh 8 8 2080 c8
#   bash scripts/engine-bench.sh 8 1 2080 c1
#   bash scripts/engine-bench.sh 8 8 a5000 a5000-c8
#
# Audio must already be at /work/imt11/osugpt-bench/ (rsync'd by the first
# run). Results: /work/imt11/osugpt-bench/<label>/manifest.results.jsonl and
# slurm.log (gathered-rows histogram + MODEL_LOAD_SECONDS + per-item records).
set -euo pipefail
ITEMS=${1:?items}
CONC=${2:?concurrency}
GRES=${3:?gres}
LABEL=${4:-"n${ITEMS}-c${CONC}-${GRES}"}

ssh -o BatchMode=yes dcc 'bash -s' <<REMOTE
set -euo pipefail
BENCH=/work/imt11/osugpt-bench/$LABEL
rm -rf \$BENCH && mkdir -p \$BENCH
AUDIO=/work/imt11/osugpt-bench/spotify-43Dy6IPB12ymQeb2G8ptPO.mp3
python3 - <<PY
import json
items = [{
    "id": f"bench-{i}",
    "audio_path": "\$AUDIO",
    "output_path": f"\$BENCH/out/bench-{i}",
    "overrides": {"difficulty": 6.6, "approach_rate": 9.5, "overall_difficulty": 8.8,
                   "circle_size": 4, "hp_drain_rate": 5.3, "seed": 999, "export_osz": True,
                   "title": f"Bench {i}", "artist": "Bench"},
} for i in range($ITEMS)]
json.dump({"concurrency": $CONC, "items": items}, open("\$BENCH/manifest.json", "w"), indent=1)
PY
sbatch --parsable <<SB
#!/bin/bash
#SBATCH --job-name=osugpt-bench-$LABEL
#SBATCH --account=romerolab
#SBATCH --partition=scavenger-gpu
#SBATCH --gres=gpu:$GRES:1
#SBATCH --cpus-per-task=8
#SBATCH --mem=48G
#SBATCH --time=00:45:00
#SBATCH --output=\$BENCH/slurm.log
set -euo pipefail
export PATH="/hpc/group/romerolab/imt11/envs/mapperatorinator/bin:\\\$PATH"
export HF_HOME=/work/imt11/Mapperatorinator/cache/huggingface
export TOKENIZERS_PARALLELISM=false
export OSUGPT_BATCH_MANIFEST=\$BENCH/manifest.json
cd /hpc/group/romerolab/imt11/projects/Mapperatorinator
echo "osugpt: host=\\\$(hostname) commit=\\\$(git rev-parse --short HEAD) label=$LABEL"
python batch_inference.py -cn v32
SB
REMOTE
