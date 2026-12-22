#!/bin/sh
# Installs the layout and its mods into your Herdr config folder.
# Anything with the same name is moved to a timestamped backup folder first; nothing is deleted.
set -eu
DEST="${HERDR_APP_HOME:-${HERDR_HOME:-$HOME/.config/herdr-app}}"
[ -d "$DEST/mods" ] || { echo "Herdr config folder not found: $DEST (set HERDR_APP_HOME to change it)"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
stamp=$(date +%Y%m%d-%H%M%S)
backup="$DEST/.backup-sidekick-$stamp"
put() { # src dst
  if [ -e "$2" ]; then mkdir -p "$backup"; mv "$2" "$backup/$(basename "$2")"; echo "backed up $(basename "$2")"; fi
  # copy beside it, then rename in one step: a running Herdr that saw main.js before mod.json would pin the mod into the layout
  rm -rf "$2.installing"; cp -R "$1" "$2.installing"; mv "$2.installing" "$2"
}
for m in "$here"/mods/*/; do put "${m%/}" "$DEST/mods/$(basename "$m")"; done
mkdir -p "$DEST/layouts"
for l in "$here"/layouts/*.json; do put "$l" "$DEST/layouts/$(basename "$l")"; done
# Shortcuts: our bindings go into keys.json; a key you already use stays yours (a copy of the old file goes to the backup folder first).
keys="$DEST/keys.json"
# macOS keys use Cmd; Linux (and Git Bash on Windows) get Ctrl/Alt ones
case "$(uname -s)" in Darwin) snippet="$here/extras/keys-snippet.json" ;; *) snippet="$here/extras/keys-windows-linux.json" ;; esac
if [ ! -f "$keys" ]; then
  echo "keys.json not found: start Herdr once, then run ./install.sh again for the shortcuts."
elif ! command -v python3 >/dev/null 2>&1; then
  echo "python3 not found: merge $(basename "$snippet") into $keys by hand for the shortcuts."
else
  mkdir -p "$backup"; cp "$keys" "$backup/keys.json"
  python3 - "$keys" "$snippet" <<'PY'
import json, sys
path, snip = sys.argv[1], sys.argv[2]
keys, ours = json.load(open(path)), json.load(open(snip))
for section, binds in ours.items():
    g = keys.setdefault(section, {})
    for k, v in binds.items():
        if g.get(k) not in (None, v): print(f"shortcut {k} kept as {g[k]} (Sidekick would use it for {v}; rebind by hand if you want)")
        else: g[k] = v
json.dump(keys, open(path, "w"), indent=2, ensure_ascii=False); open(path, "a").write("\n")
PY
  echo "shortcuts added to keys.json"
fi
echo
echo "Installed. Next:"
echo "  1. In Herdr, open Settings and choose the layout 'sidekick'."
echo "  2. Optional: Claude limits in the status bar (see extras/claude-statusline-snippet.sh)."
[ -d "$backup" ] && echo "Your previous copies are in $backup"
