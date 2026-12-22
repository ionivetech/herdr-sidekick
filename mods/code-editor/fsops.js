import { exec, setShared } from "herdr";
import { msg } from "./common.js";
import { shx } from "./ui.js";

// File operations for the explorer's popups. Nothing here overwrites an existing path.
// The path's nearest existing folder (source and target alike) must really be inside the project ("$0"): a symlinked folder can point anywhere.
const inside = (v) => `r=$(cd "$0" && pwd -P) || exit 1; d=$(dirname "${v}"); while [ ! -d "$d" ]; do d=$(dirname "$d"); done; d=$(cd "$d" && pwd -P); case "$d/" in "$r"/*) ;; *) echo "Not done: that path leads outside the project (through a symlink)." >&2; exit 1;; esac; `;
export const SH = {
  newFile: inside("$1") + '[ ! -e "$1" ] && mkdir -p "$(dirname "$1")" && : > "$1"',
  newDir: inside("$1") + '[ ! -e "$1" ] && mkdir -p "$1"',
  // "$1" -ef "$2": a case-only rename (foo → Foo) on a case-insensitive disk is the same file, not a clash
  move: inside("$1") + inside("$2") + '[ -e "$1" ] && { [ ! -e "$2" ] || [ "$1" -ef "$2" ]; } && mkdir -p "$(dirname "$2")" && mv -- "$1" "$2"',
  trash: inside("$1") + 't="$HOME/.Trash/$(basename "$1")"; [ -e "$t" ] && t="$t.$(date +%s)"; mv -- "$1" "$t"',
  remove: inside("$1") + 'rm -r -- "$1"',
};

// A user-typed path under the project root; never absolute, never with ".." (split on \ too: Windows reads it as a separator).
export function target(root, value) {
  const r = value.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (/^[A-Za-z]:/.test(r) || r.startsWith("\\")) return null; // C:\x or \\server: absolute on Windows
  if (!r || r.split(/[\\/]/).some((x) => x === ".." || x === "." || x === "") || /[\n\0]/.test(r)) return null;
  return `${root}/${r}`;
}

export async function sh(script, args, on, root = "x") {
  try {
    const r = await shx(["-c", script, root, ...args], { on, timeout: 60000 });
    return r.code === 0 ? null : (r.stderr || "Not done: the target already exists, the source is missing, or the path is invalid.").trim();
  } catch (e) { return msg(e); }
}

// Tells every explorer copy to reload its tree.
export const bump = () => setShared("code-editor.tick", Date.now());
