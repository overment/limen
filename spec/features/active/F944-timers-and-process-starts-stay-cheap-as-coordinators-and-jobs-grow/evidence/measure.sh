#!/bin/sh
# Four wake-hook sessions, one after another, on fresh APFS clones of a pristine replica; prints one JSON line each.
#   1 cold, no index    a fresh clone reads cold; the first session saves `.limen/jobs-index` (a hook that has one)
#   2 warm, index       the same clone again
#   3 warm, no index    the same clone without the index
#   4 cold, index       a fresh clone of that clone with times kept (cp -p), and the index session 3 saved
# Usage: measure.sh HOOK PRISTINE TAB [SECONDS]. HOOK is `<checkout>/hook/wake.ts`. Make PRISTINE with the rsync line in
# `audit.md` (add --exclude evidence), then copy `spec/` and create `.agents/limen/` in it. Never use a live plant.
set -eu
hook=$1 pristine=$2 tab=$3 seconds=${4:-65}
here=$(cd "$(dirname "$0")" && pwd)
scratch=$(mktemp -d /tmp/limen-hook-cost.XXXXXX)
run() {
	env -u LIMEN_JOB -u HERDR_ENV -u HERDR_PANE_ID LIMEN_HOME="$scratch/home" LIMEN_HERDR=0 HERDR_TAB_ID="$tab" \
		node --no-warnings "$here/hook-cost.mts" "$hook" "$1" "$seconds" | sed "s|\"project\":\"[^\"]*\"|\"session\":\"$2\"|"
}
cp -c -R "$pristine" "$scratch/a"
run "$scratch/a" "1 cold, no index"
run "$scratch/a" "2 warm, index"
rm -f "$scratch/a/.limen/jobs-index"
run "$scratch/a" "3 warm, no index"
cp -c -p -R "$scratch/a" "$scratch/b"
run "$scratch/b" "4 cold, index"
rm -rf "$scratch"
