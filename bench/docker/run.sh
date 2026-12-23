#!/usr/bin/env bash
# The overhead benchmark in Docker, each process on cores of its own (see README.md).
#
#   bench/docker/run.sh [run.mjs options]        e.g. --runs 10 --scenarios clean,storm
#   BENCH_LANGS="node python go" bench/docker/run.sh
#
# Environment:
#   BENCH_LANGS   the services to measure, in turn: node, python, go (default: node). Each writes
#                 results/results-<lang>.md and .json.
#   CONFIGS       the setups, as mode@version (default: every mode the language has; for Node,
#                 in both builds). With more than one language, it applies to every one of them.
#   START_COMMIT  the Node code to compare against (default 380757d, before the latency work)
#   APP_CPUS / AGENT_CPUS / COLLECTOR_CPUS / LOADGEN_CPUS   the cores of each container
# Needs Docker with Compose v2 and BuildKit, and git.
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash on Windows: leave container paths alone
cd "$(dirname "$0")"

BENCH_LANGS="${BENCH_LANGS:-node}"
for lang in $BENCH_LANGS; do
  case "$lang" in
    node | python | go) ;;
    *) echo "BENCH_LANGS: unknown language '$lang' (node, python, go)" >&2; exit 2 ;;
  esac
done

START_COMMIT="${START_COMMIT:-380757d}"
rm -rf .versions/start
mkdir -p .versions/start results
git -C ../.. archive "$START_COMMIT" | tar -x -C .versions/start

export VERSION_START="$START_COMMIT"
VERSION_NOW="$(git -C ../.. rev-parse --short HEAD)"
git -C ../.. diff --quiet HEAD -- . ':(exclude)bench/docker/results' || VERSION_NOW="$VERSION_NOW + uncommitted changes"
export VERSION_NOW

docker compose build
docker compose up -d app agent collector
trap 'docker compose down --volumes' EXIT
for lang in $BENCH_LANGS; do
  echo "== $lang ==" >&2
  docker compose run --rm loadgen node run.mjs --docker --lang "$lang" \
    ${CONFIGS:+--configs "$CONFIGS"} --out "/results/results-$lang.md" "$@"
done
