#!/usr/bin/env bash
set -eu

# Bun keeps module mocks for the life of the process. Isolate shared test files.
for suite in agent/extensions/*/; do
  mapfile -t files < <(git ls-files -- "${suite}*.test.ts")
  ((${#files[@]})) || continue
  if [[ $suite == agent/extensions/_shared/ ]]; then
    for file in "${files[@]}"; do bun test "./$file"; done
  else
    args=()
    [[ ! -f ${suite}test-preload.ts ]] || args+=(--preload "./${suite}test-preload.ts")
    bun test "${args[@]}" "${files[@]/#/./}"
  fi
done
