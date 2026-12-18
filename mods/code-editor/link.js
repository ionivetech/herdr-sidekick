// Cmd-click on a path in a terminal (an error trace, `file.js:42:7`, a path an agent printed) opens it:
// a file in an Explorer tab at that line, a folder in the Explorer tree. Paths an agent prints relative
// to the repo root (or as a tail like `src/app.ts`) are found in the repo when they don't exist as written.
// Binaries, remote terminals and anything not found fall back to Herdr's usual opener.
import { exec } from "herdr";
import { openFile, revealInExplorer } from "./common.js";
import { shx, fwd } from "./ui.js";

const BINARY = /\.(zip|gz|tgz|bz2|xz|7z|rar|dmg|pkg|exe|dll|so|dylib|o|a|class|jar|bin|iso|mp3|mp4|m4a|mov|avi|mkv|wav|flac|ogg|webm|ttf|otf|woff2?|psd|ai|sketch|fig|xls|xlsx|ppt|pptx|key|numbers|sqlite|db|app)$/i;

// Prints "f <abs>" or "d <abs>" for the first match: as written (relative to cwd), at the repo root,
// then any tracked or untracked file in the repo whose path ends with it.
const FIND = `p="$1"; cd "$2" 2>/dev/null || cd /
hit() { [ -d "$1" ] && { echo "d $1"; exit 0; }; [ -f "$1" ] && { echo "f $1"; exit 0; }; }
case "$p" in /*) hit "$p";; *) hit "$PWD/$p";; esac
case "$p" in /*) exit 1;; esac
top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 1
hit "$top/$p"
f=$(cd "$top" && git -c core.quotepath=false ls-files -co --exclude-standard -- "*/$p" 2>/dev/null | head -n 1)
[ -n "$f" ] && hit "$top/$f"
exit 1`;

// "a/src/x.ts:12:3" → "src/x.ts"; also file:// URIs, quotes, `#L5-L9` anchors and git's a/ b/ prefixes.
export function clean(raw) {
  let p = String(raw ?? "").trim().replace(/^["'`(<\[]+|["'`)>\],.;:]+$/g, "");
  if (p.startsWith("file://")) { try { p = decodeURIComponent(p.replace(/^file:\/\/(localhost)?/, "")).replace(/^\/([A-Za-z]:)/, "$1"); } catch {} }
  p = p.replace(/#L\d+.*$/, "").replace(/(:\d+(-\d+)?)+$/, "").replace(/^\.\//, "");
  if (/^[ab]\/./.test(p) && !p.startsWith("/")) p = p.slice(2);
  return p;
}

export async function handleLink({ link, source }) {
  if (link.kind !== "file" || source?.machine) return "pass"; // remote files: Herdr's own opener
  const want = fwd(link.path ?? clean(link.raw));
  if (!want || BINARY.test(want)) return "pass";
  const cwd = fwd(source?.cwd) ?? "/";
  let r = await shx(["-c", FIND, "_", want, cwd], { timeout: 8000 }).catch(() => null);
  if (r?.code !== 0 && link.raw && clean(link.raw) !== want) r = await shx(["-c", FIND, "_", clean(link.raw), cwd], { timeout: 8000 }).catch(() => null);
  const out = r?.code === 0 ? r.stdout.trim() : "";
  if (!out) return "pass";
  const kind = out[0], path = fwd(out.slice(2));
  if (kind === "d") revealInExplorer(path);
  else if (!BINARY.test(path)) openFile(fwd(source?.cwd) ?? path.slice(0, path.lastIndexOf("/")), null, path, link.line ?? null, source?.space ?? undefined);
  else return "pass";
  return "handled";
}
