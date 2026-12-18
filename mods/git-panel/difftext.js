// Pure diff-text helpers (no Herdr or gpui imports), so Node can test them:
// test: node --input-type=module -e 'import("./mods/git-panel/difftext.js").then((m) => console.log(m.selfTest()))'

// One code row in every diff view (diff tab, review): 20 px reads like the editor, and 2,500 lines at 24 px is a lot more scrolling.
// Code reads like Zed here: 14 px text on a 2.0 line height (28 px rows). The row's own 2 px top and bottom padding
// sit inside it, so the text line box is 24 px. CW is the width of one mono character at that size.
export const CODE = { size: 14, row: 28, cw: 8.5 };
export const CODE_ROW = CODE.row;
export const CODE_LH = `${CODE.row - 4}px`;

// The changed middle of a removed line `a` and its added counterpart `b`: common prefix and suffix
// stay plain, the rest gets the strong tint. Returns { a: [start, end), b: [start, end) } or null when the
// lines are long or share too little for a highlight to help (it would only be noise).
export function inlineSpan(a, b) {
  if (a == null || b == null || a === b || a.length > 400 || b.length > 400) return null;
  const n = Math.min(a.length, b.length);
  let p = 0, s = 0;
  while (p < n && a[p] === b[p]) p++;
  while (s < n - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  // snap to word edges, so "fo[o]" reads as "[foo]"
  const w = (c) => c != null && /[\w$]/.test(c);
  while (p > 0 && w(a[p - 1]) && (w(a[p]) || w(b[p]))) p--;
  while (s > 0 && w(a[a.length - s]) && (w(a[a.length - s - 1]) || w(b[b.length - s - 1]))) s--;
  if (p + s === 0 || p + s < n * 0.3) return null;
  return { a: [p, a.length - s], b: [p, b.length - s] };
}

// "Lines 120–134" for a hunk band (the new side; a hunk that only removes names the old side).
export function hunkLabel(x) {
  const [from, count] = x.rc > 0 ? [x.r, x.rc] : [x.l, x.lc];
  return count > 1 ? `Lines ${from}–${from + count - 1}` : `Line ${from}`;
}

// Unified diff text -> rows: hunk {l,lc,r,rc,ctx,text,raw} | ctx {l,r,s} | chg {L?,R?} (a removed line paired with
// the added one at the same place in the next run; each side's `k` is its line index in the diff text, what
// partialPatch selects by; `w` is its changed middle, see inlineSpan).
export function parseDiff(text) {
  const lines = text.split("\n"), rows = [];
  let binary = false, adds = 0, dels = 0, i = 0;
  const first = lines.findIndex((l) => l.startsWith("@@")), head = first < 0 ? [] : lines.slice(0, first);
  while (i < lines.length) {
    const ln = lines[i];
    if (/^Binary files /.test(ln) || ln.startsWith("GIT binary patch")) { binary = true; i++; continue; }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(ln);
    if (!m) { i++; continue; }
    let l = +m[1], r = +m[3], dl = [], ad = [];
    const from = i, band = { t: "hunk", l, lc: m[2] == null ? 1 : +m[2], r, rc: m[4] == null ? 1 : +m[4], ctx: m[5].trim(), text: `@@ -${l} +${r} @@ ${m[5]}`.trim(), raw: [] };
    rows.push(band);
    const flush = () => {
      for (let k = 0; k < Math.max(dl.length, ad.length); k++) {
        const sp = dl[k] && ad[k] ? inlineSpan(dl[k].s, ad[k].s) : null;
        if (sp) { dl[k].w = sp.a; ad[k].w = sp.b; }
        rows.push({ t: "chg", L: dl[k], R: ad[k] });
      }
      dl = []; ad = [];
    };
    for (i++; i < lines.length && !lines[i].startsWith("@@") && !lines[i].startsWith("diff "); i++) {
      const c = lines[i];
      if (c[0] === "-") { dl.push({ n: l++, s: c.slice(1), k: i }); dels++; }
      else if (c[0] === "+") { ad.push({ n: r++, s: c.slice(1), k: i }); adds++; }
      else if (c[0] === " ") { flush(); rows.push({ t: "ctx", l: l++, r: r++, s: c.slice(1) }); }
    }
    flush();
    band.raw = lines.slice(from, i).filter((x, k, a) => !(k === a.length - 1 && x === "")); // what `git apply` needs to stage just this hunk
  }
  const longest = rows.reduce((n, x) => Math.max(n, x.s?.length ?? 0, x.L?.s.length ?? 0, x.R?.s.length ?? 0), 0);
  return { rows, binary, adds, dels, longest, head };
}

// Throws on the first failed check; returns "difftext ok".
export function selfTest() {
  const eq = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
  eq(inlineSpan("const x = 1;", "const x = 2;"), { a: [10, 11], b: [10, 11] }, "one digit");
  eq(inlineSpan("foo(bar)", "foo(baz)"), { a: [4, 7], b: [4, 7] }, "snaps to the word");
  eq(inlineSpan("return a;", "return a + b;"), { a: [8, 8], b: [8, 12] }, "pure insertion");
  eq(inlineSpan("abc", "xyz"), null, "nothing shared");
  eq(inlineSpan("same", "same"), null, "identical");
  eq(inlineSpan("a".repeat(401), "b"), null, "too long");
  eq(inlineSpan("  alpha beta gamma", "  totally different words"), null, "too different");
  const d = parseDiff([
    "diff --git a/f b/f", "--- a/f", "+++ b/f",
    "@@ -10,4 +10,5 @@ function main() {", " keep", "-let a = 1;", "-old();", "+let a = 2;", "+fresh();", "+added();", " tail",
  ].join("\n"));
  const h = d.rows[0], chg = d.rows.filter((x) => x.t === "chg");
  eq([h.l, h.lc, h.r, h.rc, h.ctx], [10, 4, 10, 5, "function main() {"], "hunk fields");
  eq(hunkLabel(h), "Lines 10–14", "hunk label");
  eq(hunkLabel({ l: 7, lc: 2, r: 6, rc: 0 }), "Lines 7–8", "removal-only label");
  eq(chg.map((x) => [x.L?.s ?? null, x.R?.s ?? null]), [["let a = 1;", "let a = 2;"], ["old();", "fresh();"], [null, "added();"]], "pairs by index");
  eq([chg[0].L.w, chg[0].R.w], [[8, 9], [8, 9]], "paired span");
  eq([chg[1].L.w, chg[1].R.w], [[0, 3], [0, 5]], "shared suffix only");
  eq(chg[2].R.w, undefined, "unpaired line has no span");
  eq([d.adds, d.dels], [3, 2], "counts");
  return "difftext ok";
}
