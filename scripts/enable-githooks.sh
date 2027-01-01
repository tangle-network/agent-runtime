#!/usr/bin/env sh
# Turn on this repo's Git hooks after install. CI stays as it is, and so does
# any clone where Git already finds a core.hooksPath at any level: system,
# global, an included file or the clone itself. A failed core.hooksPath write
# warns and leaves install successful, so a missing hook setup is visible.
set -eu

if [ -n "${CI:-}" ]; then
  exit 0
fi

if git config core.hooksPath >/dev/null 2>&1; then
  exit 0
fi

if git config core.hooksPath .githooks; then
  exit 0
fi

printf 'prepare: could not set core.hooksPath to .githooks. Local Git hooks are off. Run: git config core.hooksPath .githooks\n' >&2
exit 0
