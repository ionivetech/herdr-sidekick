// Scratch notes: plain files under ~/.local/share/herdr-notes/scratch (never in a project, so never committed).
// The code-editor mod autosaves any file in that folder.
import { exec, home, run, shared, panes, spaces } from "herdr";
import { shx, unix } from "./ui.js";

export const dir = () => `${home()}/.local/share/herdr-notes/scratch`;
const OURS = /^[\w.-]+$/; // names we create or accept: no slashes, no spaces

// Newest first: { name, path, t, title }. The title is the first non-empty line, without Markdown marks.
export async function listNotes(q = "") {
  const script = `cd "$1" 2>/dev/null || exit 0
for f in *; do [ -f "$f" ] || continue
  m=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f"); h=$(grep -m1 -v '^[[:space:]]*$' "$f" 2>/dev/null | cut -c1-140 | tr '\\t' ' ')
  printf '%s\\t%s\\t%s\\n' "$m" "$f" "$h"; done | sort -rn | head -n 300
[ -n "$2" ] && { printf '\\n--\\n'; grep -ilF -- "$2" * 2>/dev/null | head -n 300; }; true`;
  const r = await shx(["-c", script, "_", dir(), q.length >= 2 ? q : ""], { timeout: 8000 }).catch(() => null);
  const [list, hits = ""] = (r?.stdout ?? "").split("\n--\n");
  const inBody = new Set(hits.split("\n").filter(Boolean));
  return list.split("\n").filter(Boolean).map((l) => {
    const [m, name, head = ""] = l.split("\t");
    return { name, path: `${dir()}/${name}`, t: +m * 1000, title: head.replace(/^#+\s*/, "").replace(/^[-*]\s+(\[.\]\s*)?/, "").trim() || name, body: inBody.has(name) };
  }).filter((n) => OURS.test(n.name));
}

export function openNote(n, line = null) {
  const id = (shared("code-editor.open") ?? {})[n.path], space = spaces().find((s) => s.active);
  if (id && panes().some((x) => x.tab === id && x.mod === "code-editor")) run("tab.select", { id });
  else run("tab.new", { name: n.title.slice(0, 28) || n.name, mod: "code-editor", props: { file: n.path, root: dir(), on: null, line }, ...(space ? { space: space.id } : {}) });
}

export const slug = (title) => title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "note";

// Creates "<slug>.md" (or "<slug>-2.md" …) with the title as its heading, and opens it below the heading.
export async function createNote(title) {
  const t = title.trim().slice(0, 200), d = new Date(), z = (x) => String(x).padStart(2, "0");
  const base = t ? slug(t) : `note-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}`;
  const script = 'mkdir -p "$1" && cd "$1" || exit 1; n="$2.md"; i=2; while [ -e "$n" ]; do n="$2-$i.md"; i=$((i+1)); done; { [ -n "$3" ] && printf "%s\\n\\n" "$3"; true; } > "$n" && echo "$n"';
  const r = await shx(["-c", script, "_", dir(), base, t ? `# ${t}` : ""], { timeout: 5000 }).catch(() => null);
  if (r?.code !== 0) return null;
  const name = r.stdout.trim(), n = { name, path: `${dir()}/${name}`, t: Date.now(), title: t || name };
  openNote(n, t ? 3 : 1);
  return n;
}

export async function deleteNote(n) {
  if (!OURS.test(n.name)) return;
  const id = (shared("code-editor.open") ?? {})[n.path];
  if (id && panes().some((x) => x.tab === id && x.mod === "code-editor")) run("tab.close", { id, confirmed: true });
  await shx(["-c", TRASH_SH, "_", dir(), n.path]).catch(() => {});
}

// Scratch notes are temporary: untouched for KEEP_DAYS they move to "<dir>-trash", and leave it TRASH_DAYS later.
export const KEEP_DAYS = 7, TRASH_DAYS = 30;
// The same scripts are in notes/lib.js (mods cannot import each other; extras/notes.test.mjs compares them).
export const SWEEP_SH = `d=$1; t="$d-trash"; [ -d "$d" ] || exit 0
mkdir -p "$t" && chmod 700 "$t" || exit 1
find "$d" -maxdepth 1 -type f -mtime +${KEEP_DAYS} -exec sh -c 't=$1; shift; for f; do n="$t/$(date +%Y%m%d%H%M%S)-$$-\${f##*/}"; mv "$f" "$n" && touch "$n" && echo moved; done' _ "$t" {} +
find "$t" -maxdepth 1 -type f -mtime +${TRASH_DAYS} -delete; true`;
export const TRASH_SH = 't="$1-trash"; mkdir -p "$t" && chmod 700 "$t" || exit 1; n="$t/$(date +%Y%m%d%H%M%S)-$$-${2##*/}"; mv "$2" "$n" && touch "$n"';
// Returns how many files were moved.
export const sweep = async () => ((await shx(["-c", SWEEP_SH, "_", dir()]).catch(() => null))?.stdout ?? "").split("\n").filter(Boolean).length;
export const keepNote = (n) => unix("touch", ["--", n.path]).catch(() => {});
export const left = (t) => { const d = Math.ceil(KEEP_DAYS - (Date.now() - t) / 86400000); return d <= 1 ? "to Trash tomorrow" : `kept ${d} more days`; };
export const expiring = (t) => Date.now() - t > (KEEP_DAYS - 2) * 86400000;

export const ago = (t) => { const s = Math.max(0, (Date.now() - t) / 1000); return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };
