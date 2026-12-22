#!/bin/sh
# Maintainer only: refresh this repo from the copies you edit in ~/.config/herdr-app.
set -eu
SRC="${HERDR_HOME:-$HOME/.config/herdr-app}"; here=$(cd "$(dirname "$0")/.." && pwd)
# ui.js (the design system) lives in git-panel; every other mod gets the same copy
for m in requests api-docs code-editor devtools notes scratch quick-open projects ai-usage tabs-graph; do cp "$SRC/mods/git-panel/ui.js" "$SRC/mods/$m/ui.js"; done
cp "$SRC/mods/requests/lib.js" "$SRC/mods/api-docs/reqlib.js"
cp "$SRC/mods/git-panel/syntax.js" "$SRC/mods/code-editor/syntax.js"
for m in requests ai-usage api-docs code-editor devicons devtools git-panel notes projects quick-open pane-header scratch tabs-graph; do
  rsync -a --delete --exclude '*.d.ts' --exclude jsconfig.json --exclude .DS_Store "$SRC/mods/$m/" "$here/mods/$m/"
done
cp "$SRC/layouts/main-graph.json" "$here/layouts/sidekick.json"
echo "synced; review with: git status"
