#!/usr/bin/env bash
set -eu
cd -- "$(dirname -- "$0")"

# Tests against an old Pi install fail for the wrong reasons.
bun -e '
const { devDependencies } = await Bun.file("package.json").json();
const stale = [];
for (const [name, wanted] of Object.entries(devDependencies)) {
  const file = Bun.file(`node_modules/${name}/package.json`);
  const installed = await file.exists() ? (await file.json()).version : "missing";
  if (installed !== wanted) stale.push(`${name}: ${installed}, expected ${wanted}`);
}
if (stale.length) {
  console.error(`${stale.join("\n")}\nRun: bun install --frozen-lockfile`);
  process.exit(1);
}'

failed=()
run() { "$@" || failed+=("${*: -1}"); }

ran_tests=false
for suite in agent/extensions/*/; do
  tests=$(git ls-files -- "${suite}*.test.ts" "${suite}*.test.mjs")
  [[ -n $tests ]] || continue
  ran_tests=true
  files=()
  while IFS= read -r file; do
    case $file in
      *.test.mjs) run node --experimental-transform-types --no-warnings "./$file" ;;
      *.test.ts) files+=("./$file") ;;
    esac
  done <<< "$tests"
  ((${#files[@]})) || continue
  # Bun keeps module mocks for the life of the process. Isolate shared test files.
  if [[ $suite == agent/extensions/_shared/ ]]; then
    for file in "${files[@]}"; do run bun test "$file"; done
  else
    args=()
    [[ ! -f ${suite}test-preload.ts ]] || args+=(--preload "./${suite}test-preload.ts")
    bun test "${args[@]}" "${files[@]}" || failed+=("$suite")
  fi
done
if [[ $ran_tests == false ]]; then
  echo 'No tracked extension tests found.' >&2
  exit 1
fi
if ((${#failed[@]})); then
  printf '\nFailed:\n' >&2
  printf '  %s\n' "${failed[@]}" >&2
  exit 1
fi
