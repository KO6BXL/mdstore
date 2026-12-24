#!/bin/bash
# CLI tests on a simulated disc
M="node $(dirname "$(readlink -f "$0")")/../mdstore.cjs"; T=$(mktemp -d); export MDSTORE_FAKE=$T/disc; cd "$T"; F=0
ok() { if "${@:2}" >o 2>&1; then echo "ok   $1"; else echo "FAIL $1"; cat o; F=1; fi; }
no() { if "${@:2}" >o 2>&1; then echo "FAIL $1 (should be refused)"; F=1; else echo "ok   $1 -> $(grep Error o)"; fi; }
mkdir -p d/sub; echo a > d/a.txt; echo b > d/sub/b.txt; echo one > x.txt
ok "put folder" $M put d; ok "put to folder" $M put x.txt --to d/sub
no "duplicate refused" $M put x.txt --to d/sub
echo two > x.txt; ok "force replaces" $M put x.txt --to d/sub --force --verify
ok "get folder" $M get d -o out; ok "contents match" diff -r out/d/a.txt d/a.txt; ok "replacement is the new one" cmp out/d/sub/x.txt x.txt
no "no silent overwrite" $M get d -o out; no "missing file" $M get zzz; no "format needs --yes" $M format
no "mv onto existing" $M mv d/a.txt d/sub/x.txt; ok "mv folder" $M mv d e; ok "rm folder" $M rm e
ok "disc empty" bash -c "$M ls | grep -q Empty"
head -c 170000000 /dev/urandom > huge; no "too big" $M put huge; rm huge
ok "put for damage" $M put x.txt; python3 -c "
import glob;f=glob.glob('$T/disc/*.bin')[0];open(f,'r+b').write(bytes(200000))"
no "damage detected" $M verify
cd /; rm -r "$T"; exit $F
