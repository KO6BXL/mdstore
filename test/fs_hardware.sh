#!/bin/bash
# Mount test on the real player. Adds and removes one folder; leaves other files alone.
M="node $(dirname "$(readlink -f "$0")")/../mdstore.cjs"; set -e
T=$(mktemp -d); m=$T/disc; D=$m/mdstore-test; step() { echo "== $* [${SECONDS}s]"; }
trap 'echo FAILED; $M status; tail -20 ~/.cache/mdstore/mount.log' ERR
step mount; $M mount "$m"; ls -la "$m"
step "copy in"; mkdir "$D"; head -c 400000 /dev/urandom > "$T/r"; cp "$T/r" "$D/random.bin"; echo hello > "$D/note.txt"; $M status
step unmount; $M umount; step remount; $M mount "$m"; ls -l "$D"
step "read and edit"; cmp "$T/r" "$D/random.bin"; echo world >> "$D/note.txt"; mv "$D/random.bin" "$D/renamed.bin"
$M umount; step remount; $M mount "$m"; [ "$(cat "$D/note.txt")" = $'hello\nworld' ]; ls -l "$D"
step "clean up"; rm -r "$D"; $M umount; step "ALL OK"; rm -r "$T"
