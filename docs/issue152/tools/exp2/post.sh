set -eu
cd "$Z"
bash runpure.sh
nice -n 10 node verified.mjs 196
nice -n 10 node verified.mjs 128
python3 metrics.py
nice -n 10 node publish.mjs
