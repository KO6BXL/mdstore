#!/bin/bash
# Real-player test. ERASES THE DISC. Usage: test/hardware.sh --erase-disc
[ "$1" = --erase-disc ] || { echo "This erases the disc. Pass --erase-disc to run it."; exit 1; }
set -e
M="node $(dirname "$(readlink -f "$0")")/../mdstore.cjs"; T=$(mktemp -d); cd "$T"
step() { echo "== $* [${SECONDS}s]"; }
mkdir -p in/docs; echo "hello minidisc" > in/tiny.txt
head -c 200000 /dev/urandom > in/middle.bin; seq 1 60000 > "in/docs/números.txt"; head -c 500000 /dev/urandom > in/big.bin
step format; $M format --yes; $M ls
step put; $M put in/tiny.txt in/middle.bin in/docs; $M ls
step "delete middle, then write a file larger than the gap"; $M rm middle.bin; $M put --verify in/big.bin; $M ls
step rename; $M mv docs papers
step get; $M get --all -o out; $M ls
cmp in/tiny.txt out/tiny.txt; cmp in/big.bin out/big.bin; cmp "in/docs/números.txt" out/papers/n*.txt
step "ALL OK"; rm -r "$T"
