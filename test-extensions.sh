#!/usr/bin/env bash
set -eu
cd -- "$(dirname -- "$0")"

ran_tests=false
for suite in agent/extensions/*/; do
  tests=$(git ls-files -- "${suite}*.test.ts" "${suite}*.test.mjs")
  [[ -n $tests ]] || continue
  ran_tests=true
  files=()
  while IFS= read -r file; do
    case $file in
      *.test.mjs) node --experimental-transform-types --no-warnings "./$file" ;;
      *.test.ts) files+=("./$file") ;;
    esac
  done <<< "$tests"
  ((${#files[@]})) || continue
  # Bun keeps module mocks for the life of the process. Isolate shared test files.
  if [[ $suite == agent/extensions/_shared/ ]]; then
    for file in "${files[@]}"; do bun test "$file"; done
  else
    args=()
    [[ ! -f ${suite}test-preload.ts ]] || args+=(--preload "./${suite}test-preload.ts")
    bun test "${args[@]}" "${files[@]}"
  fi
done
if [[ $ran_tests == false ]]; then
  echo 'No tracked extension tests found.' >&2
  exit 1
fi
