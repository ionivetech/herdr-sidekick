// Pure text helpers for the diff tab (no Herdr imports; extras/self-check.mjs loads this file as is).

// A patch of only the selected changed lines of a one-file `git diff` (`sel`: raw line indexes into
// text.split("\n")). Staging (reverse false, a worktree diff): unselected '+' lines go, unselected '-'
// lines become context. Unstaging (reverse true, a staged diff, applied with `git apply --cached -R`):
// unselected '-' lines go, unselected '+' lines become context. Hunk counts and starts are recomputed,
// so plain `git apply` takes it. Returns null when nothing is selected.
export function partialPatch(text, sel, reverse = false) {
  const L = text.split("\n"), first = L.findIndex((l) => l.startsWith("@@"));
  if (first < 0) return null;
  const drop = reverse ? "-" : "+", out = [];
  let head = L.slice(0, first).filter((l) => !l.startsWith("index ")), delta = 0, oldUsed = false, newUsed = false;
  for (let i = first; i < L.length;) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(L[i]);
    if (!m) { i++; continue; }
    let e = i + 1;
    while (e < L.length && !L[e].startsWith("@@") && !L[e].startsWith("diff ")) e++;
    const body = [];
    let oc = 0, nc = 0, picked = false;
    for (let j = i + 1; j < e; j++) {
      const c = L[j], s = c[0], mark = L[j + 1]?.startsWith("\\") ? [L[j + 1]] : [];
      if (s === " ") { body.push(c, ...mark); oc++; nc++; }
      else if (s !== "-" && s !== "+") continue; // "\ No newline" rides with its line; "" ends the text
      else if (sel.has(j)) { body.push(c, ...mark); picked = true; if (s === "-") oc++; else nc++; }
      else if (s === drop) continue;
      else if (mark.length && L.slice(j + 2, e).some((x, k) => (x[0] === "-" || x[0] === "+") && sel.has(j + 2 + k))) {
        // a last line without newline cannot stay context when selected lines follow it: it gains the newline
        body.push(`-${c.slice(1)}`, mark[0], `+${c.slice(1)}`); oc++; nc++;
      } else { body.push(` ${c.slice(1)}`, ...mark); oc++; nc++; }
    }
    i = e;
    if (!picked) continue;
    // the side that matches the index is fixed; the other side's start moves by the earlier hunks' net change
    const [fs, fc, vc] = reverse ? [+m[3], nc, oc] : [+m[1], oc, nc];
    const vs = fs + delta + (fc === 0 ? 1 : 0) - (vc === 0 ? 1 : 0);
    delta += vc - fc;
    out.push(reverse ? `@@ -${vs},${oc} +${fs},${nc} @@${m[5]}` : `@@ -${fs},${oc} +${vs},${nc} @@${m[5]}`, ...body);
    oldUsed ||= oc > 0; newUsed ||= nc > 0;
  }
  if (!out.length) return null;
  // a new/deleted-file header only holds while that side stays empty; otherwise it is a plain change
  const minus = head.find((l) => l.startsWith("--- ")), plus = head.find((l) => l.startsWith("+++ "));
  if (oldUsed && minus === "--- /dev/null" && plus) head = head.filter((l) => !l.startsWith("new file mode")).map((l) => (l === minus ? plus.replace(/^\+\+\+ ("?)b\//, "--- $1a/") : l));
  if (newUsed && plus === "+++ /dev/null" && minus) head = head.filter((l) => !l.startsWith("deleted file mode")).map((l) => (l === plus ? minus.replace(/^--- ("?)a\//, "+++ $1b/") : l));
  return `${head.join("\n")}\n${out.join("\n")}\n`;
}

// Conflict blocks of a file with merge markers: { lines (each keeps its own ending), blocks:
// [{ start, end, ours: {label, lines}, base: {label, lines} | null, theirs: {label, lines} }] }.
// Markers must start a line and match the opening run's length (git lengthens them for nested
// conflicts), so marker-like text of another size, or an unclosed "<<<<<<<", stays plain text.
export function parseConflicts(text) {
  const lines = text.split(/(?<=\n)/), bare = (l) => l.replace(/\r?\n$/, ""), blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(<{7,})(?: (.*))?$/.exec(bare(lines[i]));
    if (!m) continue;
    const n = m[1].length, re = (ch) => new RegExp(`^\\${ch}{${n}}(?: (.*))?$`);
    const bar = re("|"), eq = new RegExp(`^={${n}}$`), end = re(">");
    const b = { start: i, end: -1, ours: { label: m[2] ?? "", lines: [] }, base: null, theirs: { label: "", lines: [] } };
    let sec = b.ours.lines, stage = 0; // 0 ours, 1 base, 2 theirs
    for (let j = i + 1; j < lines.length; j++) {
      const x = bare(lines[j]); let k;
      if (stage === 0 && (k = bar.exec(x))) { b.base = { label: k[1] ?? "", lines: [] }; sec = b.base.lines; stage = 1; }
      else if (stage < 2 && eq.test(x)) { sec = b.theirs.lines; stage = 2; }
      else if (stage === 2 && (k = end.exec(x))) { b.theirs.label = k[1] ?? ""; b.end = j; break; }
      else sec.push(lines[j]);
    }
    if (b.end < 0) continue;
    blocks.push(b); i = b.end;
  }
  return { lines, blocks };
}

// The text with conflict block `idx` replaced by "ours", "theirs" or "both" (ours then theirs).
export function resolveConflict(text, idx, choice) {
  const { lines, blocks } = parseConflicts(text), b = blocks[idx];
  if (!b) return text;
  const pick = choice === "ours" ? b.ours.lines : choice === "theirs" ? b.theirs.lines : [...b.ours.lines, ...b.theirs.lines];
  return [...lines.slice(0, b.start), ...pick, ...lines.slice(b.end + 1)].join("");
}
