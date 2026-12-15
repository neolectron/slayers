#!/usr/bin/env bash
# Usage: scripts/test-effect-version.sh <effect-version> [package...]
#
# Proves the lower bound of the `effect` peer ranges: pins effect, @effect/platform-node(-shared)
# and @effect/vitest to <effect-version> in the pnpm catalog (and the override), installs, then
# typechecks the shipped source of each given package and runs its tests (every publishable one by default).
#
# It edits pnpm-workspace.yaml and pnpm-lock.yaml in place. CI runs it on a throwaway checkout;
# locally, revert with `git checkout pnpm-workspace.yaml pnpm-lock.yaml && pnpm install`.
set -euo pipefail

version="${1:?usage: $0 <effect-version> [package...]}"
shift
cd "$(dirname "$0")/.."

if [[ $# -gt 0 ]]; then
  packages=("$@")
else
  packages=(@slayers/policy @slayers/tail-sampling @slayers/effect-kysely @slayers/effect-debug)
fi
deps=(effect @effect/platform-node @effect/platform-node-shared @effect/vitest)

for dep in "${deps[@]}"; do
  # The catalog entry and the overrides entry: 2-space indented, quoted or not.
  re="^(  '?${dep}'?): .*$"
  grep -Eq "$re" pnpm-workspace.yaml || { echo "no entry for $dep in pnpm-workspace.yaml" >&2; exit 2; }
  sed -E -i.bak "s|$re|\1: $version|" pnpm-workspace.yaml && rm pnpm-workspace.yaml.bak
done

echo "== effect $version: pnpm install"
pnpm install --no-frozen-lockfile >/dev/null

installed="$(node -p "require('./packages/policy/node_modules/effect/package.json').version")"
[[ "$installed" == "$version" ]] || { echo "expected effect $version, got $installed" >&2; exit 2; }

failed=0
results=()
# What a consumer compiles is the shipped source (tsconfig.build.json), not the tests, which may
# use other workspace packages with higher floors.
run_task() {
  case "$2" in
    typecheck) pnpm -F "$1" exec tsc -p tsconfig.build.json --noEmit ;;
    test) pnpm -F "$1" run test ;;
  esac
}

for pkg in "${packages[@]}"; do
  for task in typecheck test; do
    log="$(mktemp)"
    if run_task "$pkg" "$task" >"$log" 2>&1; then
      results+=("PASS  $pkg $task")
    else
      results+=("FAIL  $pkg $task")
      failed=1
      echo "---- $pkg $task (effect $version): first errors" >&2
      grep -E -m 15 'error|Error|FAIL|×' "$log" >&2 || tail -n 15 "$log" >&2
    fi
    rm -f "$log"
  done
done

echo "== effect $version results"
printf '%s\n' "${results[@]}"
exit "$failed"
