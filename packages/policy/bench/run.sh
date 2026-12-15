#!/usr/bin/env bash
# Runs every bench suite on node (repo's pnpm-managed Node), bun and deno (from nixpkgs via nix).
# Usage: pnpm -F @slayers/policy bench            (all runtimes)
#        bench/run.sh node bun                     (subset)
# Writes results/<runtime>/<suite>.{txt,json} and results/summary.md.
set -euo pipefail
cd "$(dirname "$0")/.."
BENCH=bench
OUT=$BENCH/results
RUNTIMES=("${@:-node bun deno}")
read -r -a RUNTIMES <<<"${RUNTIMES[*]}"
SUITES=(policy roles http)
NIX_PKGS=(nixpkgs#bun nixpkgs#deno)

mkdir -p "$OUT"
NODE_BIN=$(pnpm exec node -p 'process.execPath')

run_in() { # runtime, file
  case "$1" in
    node) "$NODE_BIN" "$2" ;;
    bun) nix shell "${NIX_PKGS[@]}" -c bun run "$2" ;;
    deno) nix shell "${NIX_PKGS[@]}" -c deno run --allow-all --sloppy-imports "$2" ;;
  esac
}

{
  echo "date: $(date -Iseconds)"
  echo "src sha256: $(cat src/Policy.ts src/HttpPolicy.ts | sha256sum | cut -c1-16)"
  echo "node: $("$NODE_BIN" --version)"
  echo "bun: $(nix shell "${NIX_PKGS[@]}" -c bun --version)"
  echo "deno: $(nix shell "${NIX_PKGS[@]}" -c deno --version | head -1)"
  lscpu | grep -E 'Model name|^CPU\(s\)|max MHz'
} | tee "$OUT/env.txt"

for rt in "${RUNTIMES[@]}"; do
  for suite in "${SUITES[@]}"; do
    echo "=== $rt / $suite"
    BENCH_OUT="$OUT/$rt" run_in "$rt" "$BENCH/$suite.bench.ts" 2>&1 | tee "$OUT/$rt.$suite.txt" \
      || echo "!!! $rt / $suite failed (see $OUT/$rt.$suite.txt)"
  done
done

"$NODE_BIN" "$BENCH/summarize.ts" "$OUT" | tee "$OUT/summary.md"
