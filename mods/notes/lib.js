// Pure note logic, plus the scratch Trash script (no imports, so extras/notes.test.mjs runs it in node).
export const KEEP_DAYS = 7, TRASH_DAYS = 30;
const DAY = 86400000;

// Stored spaces that are not open now (closed, or a remote machine that is offline) and still hold notes.
export const archived = (all, live) => Object.keys(all).filter((id) => !live.has(id) && all[id]?.length);

// Moves a space's notes into `to`. Branch tags go: that branch may not exist there, which would hide them.
export function restore(all, from, to) {
  if (from === to || !all[from]) return;
  all[to] = [...(all[to] ?? []), ...all[from].map(({ b, ...it }) => it)];
  delete all[from];
}

// Puts removed [note, index] pairs back without touching notes added since.
export function putBack(list, removed) {
  for (const [it, i] of removed) list.splice(Math.min(i, list.length), 0, it);
  return list;
}

// shared("notes.add") = {n, space, t, ask?, q?: [the same shape]} → the notes not taken yet, or null.
// Text from another mod may be typed into a terminal later, so control characters are dropped.
export function incoming(m, last, now = Date.now()) {
  const fresh = (Array.isArray(m?.q) ? m.q : [m]).filter((x) => x && x.n > last && now - x.n < DAY && x.space && x.t);
  if (!fresh.length) return null;
  const items = fresh.map((x) => {
    const t = String(x.t).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim().slice(0, x.ask ? 4000 : 500);
    return { space: x.space, note: x.ask ? { t, d: false, ask: true } : { t, d: false } };
  }).filter((x) => x.note.t);
  return { n: Math.max(...fresh.map((x) => x.n)), items };
}

export const isLong = (t) => t.length > 200 || t.split("\n").length > 3;
export const preview = (t) => (isLong(t) ? `${t.split("\n").slice(0, 3).join("\n").slice(0, 200).trimEnd()}…` : t);

export function toMarkdown(all, nameOf) {
  return Object.entries(all).filter(([, l]) => l?.length).map(([id, l]) =>
    `## ${nameOf(id)}\n\n${l.map((x) => `- [${x.d ? "x" : " "}] ${x.t.replace(/\n/g, "\n  ")}${x.b ? ` (${x.b})` : ""}`).join("\n")}`).join("\n\n");
}

export const draftText = (items) => (items.length === 1 ? items[0].t : items.map((x) => `- ${x.t.replace(/\n/g, "\n  ")}`).join("\n"));

export const expiring = (t, now = Date.now()) => now - t > (KEEP_DAYS - 2) * DAY;

// Scratch files untouched for KEEP_DAYS move to "<dir>-trash" (one line printed per file), and leave it
// TRASH_DAYS later. The same text is in scratch/lib.js (mods cannot import each other; the test compares them).
export const SWEEP_SH = `d=$1; t="$d-trash"; [ -d "$d" ] || exit 0
mkdir -p "$t" && chmod 700 "$t" || exit 1
find "$d" -maxdepth 1 -type f -mtime +${KEEP_DAYS} -exec sh -c 't=$1; shift; for f; do n="$t/$(date +%Y%m%d%H%M%S)-$$-\${f##*/}"; mv "$f" "$n" && touch "$n" && echo moved; done' _ "$t" {} +
find "$t" -maxdepth 1 -type f -mtime +${TRASH_DAYS} -delete; true`;
export const TRASH_SH = 't="$1-trash"; mkdir -p "$t" && chmod 700 "$t" || exit 1; n="$t/$(date +%Y%m%d%H%M%S)-$$-${2##*/}"; mv "$2" "$n" && touch "$n"';
