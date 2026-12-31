#!/usr/bin/env bash
# Local patches to Over9k's Herdr mods, one per mod in herdr/over9k/.
#   over9k.sh apply          patch the installed mods; safe to run again
#   over9k.sh save [commit]  rewrite the patches from the installed mods
# `save` compares with the upstream commit in herdr/over9k/BASE, or with
# [commit], which then becomes BASE. See herdr/README.md.
set -euo pipefail

upstream=https://github.com/herunan/herdr-over9k
patches=$(cd "$(dirname "$0")/over9k" && pwd)
mods="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods"
[ -d "$mods/over9k" ] || { echo "  . Over9k not installed, skipped"; exit 0; }

apply() {
  # -C2: two matching lines around a change are enough, so a patch survives an
  # upstream edit close by.
  local bad=0 patch mod
  cd "$mods"
  for patch in "$patches"/*.patch; do
    mod=$(basename "$patch" .patch)
    if git apply --reverse --check "$patch" 2>/dev/null; then
      echo "  . $mod"
    elif git apply -C2 --check "$patch" 2>/dev/null; then
      git apply -C2 --whitespace=nowarn "$patch"
      echo "  + $mod"
    else
      echo "  ! $mod does not fit the installed version, left as it is:"
      git apply -C2 --check "$patch" 2>&1 | sed 's/^/      /' || true
      bad=1
    fi
  done
  return "$bad"
}

save() {
  local base=${1:-$(cat "$patches/BASE")} tmp mod name
  tmp=$(mktemp -d)
  # shellcheck disable=SC2064  # expanded now: tmp is local
  trap "rm -rf '$tmp'" EXIT
  git init -q "$tmp"
  cd "$tmp"
  git config core.fileMode false
  git fetch -q --depth 1 "$upstream" "$base"
  base=$(git rev-parse FETCH_HEAD)
  git checkout -q FETCH_HEAD -- over9k/mods
  cd over9k/mods
  # Herdr writes the two excluded files into every mod itself.
  for mod in over9k*/; do
    [ -d "$mods/$mod" ] || continue
    rsync -a --exclude __pycache__ --exclude .DS_Store \
      --exclude gpui-kit.d.ts --exclude jsconfig.json "$mods/$mod" "$mod"
  done
  git add -A .
  rm -f "$patches"/*.patch
  for mod in over9k*/; do
    name=${mod%/}
    git diff --cached --quiet FETCH_HEAD -- "$mod" && continue
    git diff --cached --src-prefix=a/ --dst-prefix=b/ --no-color --no-ext-diff --relative FETCH_HEAD -- "$mod" > "$patches/$name.patch"
    echo "  + $name.patch"
  done
  echo "$base" > "$patches/BASE"
}

case "${1:-}" in
  apply) apply ;;
  save) shift; save "$@" ;;
  *) echo "usage: over9k.sh apply | save [commit]" >&2; exit 2 ;;
esac
