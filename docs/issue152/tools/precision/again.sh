set -eu
export TDOM_MAX_CHECKPOINTS=8 TEX64_SKIP_LOCAL_DEPLOY=1
cd "$(dirname "$0")"/..
series=$1
python3 -u precision/guarded.py collect "$series" b196 b128 farm
python3 -u precision/judge.py run judge "$series" b196 b128 farm
python3 -u precision/judge.py run repeat "$series" b196 b128
python3 precision/report.py "$series" > "precision/$series/report.md"
