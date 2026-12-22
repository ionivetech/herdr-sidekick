import { div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, panes, spaces, shared, setShared, run, theme, settings, window, notify, appHome, writeTextFile, readTextFile } from "herdr";
import { palette, ui, GT, TYPE, ICO, RADIUS, ROW as UROW, unix, shx } from "./ui.js";
import { partialPatch, parseConflicts, resolveConflict } from "./patch.js";
import { parseDiff, hunkLabel, CODE, CODE_ROW, CODE_LH } from "./difftext.js";
import { langOf, codeColors, pieces, spanOf, BUDGET } from "./syntax.js";
import { fileIcon } from "./lib.js";
import { friendly, markerFiles, saveForUndo, stateOf, undoDiscard } from "./guard.js";
import { startComment, commentBar } from "./comments.js";

export { parseDiff };

// A read-only diff in its own Herdr tab, like VS Code's diff editor: side by side (or unified),
// line numbers, red/green lines, hunk headers. Opened from the Git panel for a working-tree file,
// a staged file, or a file of a commit/stash. Changed lines can be picked (gutter click, shift for a
// range) and staged/unstaged alone. A conflicted file (kind "conflict") shows its blocks to resolve.

const REG = "git-panel.diffs";
// G: a line-number gutter (its first BAR px are the change bar); SIGN: the unified +/− column; TOOLBAR: a big tab's top bar
const G = 56, CW = CODE.cw, ROW = CODE_ROW, CAP = 600, BAR = 3, SIGN = 14, TOOLBAR = 40;
const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
const msgOf = friendly;

const keyOf = (s) => [s.kind, s.ref ?? "", s.path].join("|");

// A tab id is only trusted when that tab really holds a pane of the given mod.
const liveTab = (id, mod) => !!id && panes().some((p) => p.tab === id && p.mod === mod);

// The tab this copy lives in: by its pane id, else the one fresh tab with this name that holds only this mod.
function findOwnTab(mod, paneId, name, taken) {
  const ps = panes();
  const own = paneId && ps.find((p) => p.pane === paneId && p.mod === mod);
  if (own) return own.tab;
  const cand = spaces().flatMap((s) => s.tabs ?? []).filter((t) => t.name === name && !taken.includes(t.id)
    && ps.some((p) => p.tab === t.id && p.mod === mod) && !ps.some((p) => p.tab === t.id && p.mod !== mod));
  return cand.length === 1 ? cand[0].id : null;
}

// Opens the diff for `spec` as a Herdr tab, or selects the tab that already shows it.
export function openDiff(spec) {
  const id = shared(REG)?.[keyOf(spec)];
  if (liveTab(id, "git-panel")) run("tab.select", { id });
  else run("tab.new", { name: spec.title, mod: "git-panel", props: { diff: spec } });
}

// Opens a file in the code-editor mod's tab (or selects the one that has it); `line` (1-based) moves the cursor there.
export function openInEditor(root, on, path, line) {
  const id = (shared("code-editor.open") ?? {})[path];
  if (line) setShared("code-editor.goto", { ...(shared("code-editor.goto") ?? {}), [path]: { line, n: Date.now() } });
  if (liveTab(id, "code-editor")) run("tab.select", { id });
  else run("tab.new", { name: baseName(path), mod: "code-editor", props: { file: path, root, on, line: line ?? null } });
}

// "#rrggbb" mixed `k` of the way from base to accent; falls back to base for other formats.
function tint(base, accent, k) {
  const rgb = (c) => (/^#[0-9a-f]{6}/i.test(c ?? "") ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : null);
  const a = rgb(base), b = rgb(accent);
  return a && b ? `#${a.map((v, i) => Math.round(v + (b[i] - v) * k).toString(16).padStart(2, "0")).join("")}` : base;
}

// The colours of a code diff (diff tab and review): a clear line fill, a stronger gutter, a strong word highlight.
export function codeLook(t) {
  const bg = t.background;
  return {
    add: tint(bg, t.success, 0.12), del: tint(bg, t.danger, 0.12), addGut: tint(bg, t.success, 0.17), delGut: tint(bg, t.danger, 0.17),
    addWord: tint(bg, t.success, 0.3), delWord: tint(bg, t.danger, 0.3), none: tint(bg, t.foreground, 0.025), hunk: tint(bg, t.foreground, 0.04),
    num: tint(t.dim, bg, 0.3),
  };
}

// Status letter -> word and colour (colour always comes with the word).
export const statusWord = (t, st) => ({ M: ["Modified", t.warning], A: ["Added", t.success], U: ["New", t.success], D: ["Deleted", t.danger], "!": ["Conflict", t.danger], T: ["Type changed", t.warning] })[st ?? "M"] ?? ["Modified", t.warning];

export class DiffTab {
  init(cx, p) {
    // embedded: drawn inside another tab (Compare), so it is never "the tab that shows this diff"
    this.spec = p.diff; this.paneId = p.pane; this.embedded = !!p.embedded; this.kb = cx.focus_handle(); this.armed = false; this.paneTitle = p.diff.title; this.id = null; this.tries = p.embedded ? Infinity : 0; this.resolveTab();
    this.noteBox = null; this.undo = null; this.sel = new Set(); this.anchor = null; this.lang = langOf(p.diff.path);
    this.mode = null; this.wrap = true; this.full = false; this.limit = CAP; this.width = 1100; this.raw = null; this.parsed = null; this.error = null; this.loading = true;
    if (!p.embedded) cx.timer.every(1000, () => this.resolveTab()); // embedded copies are made per selection: no timer to pile up
    cx.spawn(async (cx) => { await this.load(); this.loading = false; cx.notify(); });
    if (["staged", "unstaged", "untracked", "conflict"].includes(this.spec.kind)) {
      // only while this diff is the tab you are looking at (kind can turn from untracked to unstaged)
      cx.timer.every(3000, (cx) => { if (!this.applying && this.spec.kind !== "untracked" && window()?.active !== false && (!this.id || spaces().find((s) => s.active)?.tabs?.find((t) => t.active)?.id === this.id)) cx.spawn(async (cx) => { if (await this.load()) cx.notify(); }); });
    }
  }

  // Finds which Herdr tab this diff lives in (for "already open"); never renames or closes anything.
  resolveTab() {
    if (this.id || this.tries++ > 8) return;
    this.id = findOwnTab("git-panel", this.paneId, this.paneTitle, Object.values(shared(REG) ?? {}));
    if (this.id) setShared(REG, { ...(shared(REG) ?? {}), [keyOf(this.spec)]: this.id });
  }

  args() {
    const s = this.spec, u = this.full ? "-U99999" : "-U3", base = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "diff", "--no-color", "--no-renames", u];
    if (s.kind === "staged") return [...base, "--cached", "--", s.path];
    if (s.kind === "unstaged") return [...base, "--", s.path];
    if (s.kind === "worktree") return [...base, s.ref, "--", s.path]; // a commit against the working file
    return [...base, s.base, s.ref, "--", s.path]; // commit / stash
  }

  // Returns true when what is shown changed.
  async load() {
    const s = this.spec;
    if (s.kind === "conflict") return this.loadConflict();
    try {
      const r = s.kind === "untracked" || s.kind === "files"
        ? await exec("git", ["-c", "core.fsmonitor=false", "diff", "--no-index", "--no-color", `-U${this.full ? 99999 : 3}`, "--", s.kind === "files" ? s.a : "/dev/null", s.kind === "files" ? s.b : s.path], { cwd: s.root, on: s.on })
        : await exec("git", this.args(), { cwd: s.root, on: s.on });
      if (r.code > 1) { this.error = msgOf(r); return true; }
      this.error = null;
      if (r.stdout === this.raw) return false;
      this.raw = r.stdout; this.parsed = parseDiff(r.stdout); this.limit = CAP; this.sel = new Set(); this.anchor = null;
      return true;
    } catch (e) { this.error = String(e?.message ?? e); return true; }
  }

  // Stages (or unstages) one hunk: a patch of the file header plus that hunk goes to `git apply --cached`.
  applyHunk(h, reverse, cx) {
    const pd = this.parsed;
    if (pd?.head.length) this.applyPatch(`${pd.head.join("\n")}\n${h.raw.join("\n")}\n`, reverse, cx);
  }

  // Stages (or unstages) only the selected lines.
  applyLines(reverse, cx) {
    const p = this.raw && partialPatch(this.raw, this.sel, reverse);
    if (p) this.applyPatch(p, reverse, cx);
  }

  // Throws the selected lines away in the working file: the patch from the file's side (as for unstaging),
  // applied in reverse to the file itself, not the index. Unstaged diffs only.
  discardLines(cx) {
    const p = this.raw && this.spec.kind === "unstaged" && partialPatch(this.raw, this.sel, true);
    this.armed = false;
    if (p) this.applyPatch(p, true, cx, false, true);
  }

  comment(cx) {
    const ys = this.parsed.rows.flatMap((x) => [x.L, x.R]).filter((y) => y && this.sel.has(y.k));
    if (!ys.length) return;
    const nums = ys.map((y) => y.n);
    startComment(this, this.spec.root, { path: this.spec.path, from: Math.min(...nums), to: Math.max(...nums), code: ys.map((y) => y.s).join("\n") }, cx);
  }

  clearSel(cx) { this.sel = new Set(); this.anchor = null; this.armed = false; cx.notify(); }

  sh(script, args) { return shx(["-c", script, "_", ...args], { cwd: this.spec.root, on: this.spec.on, timeout: 30000 }); }

  async undoLast(cx) {
    const undo = this.undo;
    if (!undo || this.applying) return;
    this.undo = null; this.applying = true; cx.notify();
    try { this.note = await undoDiscard((a, b) => this.sh(a, b), undo); } catch (e) { this.note = String(e?.message ?? e); }
    this.raw = null; await this.load(); this.applying = false; cx.notify();
  }

  async applyPatch(patch, reverse, cx, cached = true, keep = false) {
    const s = this.spec;
    if (this.applying) return;
    this.applying = true; cx.notify();
    const tmp = `${appHome()}/.hunk-${Date.now()}.patch`;
    try {
      await writeTextFile(tmp, patch, null);
      const sh = (a, b) => this.sh(a, b), id = String(Date.now());
      this.undo = null;
      if (keep) await saveForUndo(sh, s.path, id); // throws: nothing is discarded without a copy
      const r = await exec("git", ["-c", "core.fsmonitor=false", "apply", ...(cached ? ["--cached"] : []), "--recount", "--whitespace=nowarn", ...(reverse ? ["-R"] : []), tmp], { cwd: s.root });
      this.note = r.code === 0 ? null : msgOf(r);
      if (r.code === 0 && keep) this.undo = { path: s.path, id, after: await stateOf(sh, s.path) };
      if (r.code === 0 && s.kind === "untracked") { // now in the index: from here on it is a working-tree diff
        const reg = { ...(shared(REG) ?? {}) }; delete reg[keyOf(s)];
        this.spec = { ...s, kind: "unstaged", status: "A", label: "Changes" };
        if (this.id) setShared(REG, { ...reg, [keyOf(this.spec)]: this.id });
      }
    } catch (e) { this.note = String(e?.message ?? e); }
    await unix("rm", ["-f", tmp]).catch(() => {});
    this.raw = null; await this.load(); this.applying = false; cx.notify();
  }

  // Gutter click: toggle one changed line; shift-click: select every changed line from the last one clicked.
  pick(k, e, cx) {
    if (e?.modifiers?.shift && this.anchor != null) {
      const [a, b] = [Math.min(this.anchor, k), Math.max(this.anchor, k)];
      for (const x of this.parsed.rows) for (const y of [x.L, x.R]) if (y && y.k >= a && y.k <= b) this.sel.add(y.k);
    } else {
      if (this.sel.has(k)) this.sel.delete(k); else this.sel.add(k);
      this.anchor = k;
    }
    this.armed = false; this.kb.focus(); // Esc clears the pick
    cx.notify();
  }

  // ---- conflicts -------------------------------------------------------------
  // Reads the conflicted file; returns true when what is shown changed.
  async loadConflict() {
    const s = this.spec;
    try {
      const [text, u] = await Promise.all([readTextFile(`${s.root}/${s.path}`, { on: s.on }), exec("git", ["-c", "core.fsmonitor=false", "ls-files", "-u", "--", s.path], { cwd: s.root, on: s.on })]);
      const unmerged = u.code === 0 && u.stdout.trim() !== "";
      if (text === this.ctext && unmerged === this.unmerged && !this.error) return false;
      this.error = null; this.ctext = text; this.unmerged = unmerged;
      this.cparsed = text == null ? null : parseConflicts(text);
      return true;
    } catch (e) { this.error = String(e?.message ?? e); return true; }
  }

  // Writes the file with block `idx` resolved, only if it is still the text this view read.
  async resolve(idx, choice, cx) {
    const s = this.spec, before = this.ctext;
    if (this.applying || before == null) return;
    this.applying = true; cx.notify();
    const next = resolveConflict(before, idx, choice);
    try {
      await writeTextFile(`${s.root}/${s.path}`, next, before);
      this.ctext = next; this.cparsed = parseConflicts(next); this.note = null;
    } catch {
      this.ctext = undefined; await this.loadConflict();
      this.note = "The file changed on disk, so nothing was written. It is reloaded: check the blocks and try again.";
    }
    this.applying = false; cx.notify();
  }

  // `git add` (a missing file: the deletion), which tells git the conflict is resolved.
  async markResolved(cx) {
    const s = this.spec;
    if (this.applying) return;
    this.applying = true; cx.notify();
    try {
      if ((await markerFiles((a, b) => this.sh(a, b), [s.path])).length) { this.note = "It still has conflict markers, so it was not staged."; this.ctext = undefined; await this.loadConflict(); this.applying = false; cx.notify(); return; }
      const r = await exec("git", ["-c", "core.fsmonitor=false", "add", "-A", "--", s.path], { cwd: s.root, on: s.on });
      this.note = r.code === 0 ? null : msgOf(r);
      if (r.code === 0) notify({ title: "Marked resolved", body: s.path, level: "success", timeout: 2000 });
    } catch (e) { this.note = String(e?.message ?? e); }
    await this.loadConflict(); this.applying = false; cx.notify();
  }

  conflictView(t, u, mono) {
    const s = this.spec, cp = this.cparsed, n = cp?.blocks.length ?? 0, canWrite = !s.on; // writeTextFile works on this machine only
    const colW = Math.max(this.width - 14 - G, 120);
    const strip = (text, actions) => h_flex().flex_none().h(TOOLBAR).px(GT).gap(8).items_center().border_b(1).border_color(u.line)
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(text)).children(actions);
    const edit = u.button("c-open", "Open in editor", () => openInEditor(s.root, s.on, `${s.root}/${s.path}`), { size: "sm", tip: "Resolve by hand in the editor" });
    const mark = u.button("c-mark", "Mark resolved", (cx) => this.markResolved(cx), { variant: "primary", size: "sm", loading: this.applying, tip: "Stage the file (git add): git then counts this conflict as resolved" });
    const top = n ? strip(`${n} conflict${n > 1 ? "s" : ""} left${canWrite ? "" : " (on another machine: resolve in the editor)"}`, [edit])
      : !this.unmerged ? strip("Resolved and staged.", [edit])
      : strip(this.ctext == null ? "Deleted on one side. Mark resolved stages the deletion." : "No conflict markers left.", [edit, mark]);
    if (!n) return v_flex().flex_1().min_h(0).child(top);

    const tab = (x) => x.replace(/\r?\n$/, "").replace(/\t/g, "    ");
    const line = (num, text, bg, gutBg, fg) => h_flex().items_stretch().min_h(ROW).w(G + colW)
      .child(div().w(G).min_h(ROW).flex_none().flex().justify_end().pt(2).pr(8).bg(gutBg).text_color(t.dim).child(num == null ? "" : String(num)))
      .child(div().w(colW).min_h(ROW).flex_none().px(6).py(2).overflow_hidden().when(this.wrap, (el) => el.whitespace_normal()).when(!this.wrap, (el) => el.whitespace_nowrap()).bg(bg).text_color(fg ?? t.foreground).child(tab(text)));
    const label = (text, color, bg) => h_flex().h(UROW.dense).w(G + colW).pl(G + 6).gap(6).items_center().bg(bg).text_size(TYPE.meta).text_color(t.dim)
      .child(div().flex_none().w(6).h(6).rounded(3).bg(color)).child(text);
    const sides = [["ours", "Current", t.success], ["base", "Base", t.dim], ["theirs", "Incoming", t.accent]];
    const out = [], ctx = (a, b) => { for (let i = a; i < b; i++) out.push(line(i + 1, cp.lines[i], t.background, t.background, t.muted)); };
    const gap = (k) => out.push(h_flex().h(UROW.dense).w(G + colW).pl(G + 6).gap(6).items_center().text_size(TYPE.meta).text_color(t.dim).child(u.ico("more", ICO.inline)).child(`${k} unchanged lines`));
    let at = 0;
    cp.blocks.forEach((b, bi) => {
      // up to 3 plain lines after the previous block and before this one
      const from = at, to = b.start;
      if (to - from > 7) { if (bi) ctx(from, from + 3); gap(to - from - (bi ? 6 : 3)); ctx(to - 3, to); } else ctx(from, to);
      out.push(h_flex().h(UROW.big).w(G + colW).items_center().px(GT).gap(4).bg(tint(t.background, t.foreground, 0.04)).text_size(TYPE.meta).text_color(t.dim)
        .child(div().flex_none().mr(6).child(`Conflict ${bi + 1} of ${n}`))
        .child(u.button(`c-o-${bi}`, "Accept current", (cx) => this.resolve(bi, "ours", cx), { variant: "ghost", size: "sm", disabled: !canWrite, tip: `Keep ${b.ours.label || "current"} and drop the incoming side` }))
        .child(u.button(`c-t-${bi}`, "Accept incoming", (cx) => this.resolve(bi, "theirs", cx), { variant: "ghost", size: "sm", disabled: !canWrite, tip: `Take ${b.theirs.label || "incoming"} and drop the current side` }))
        .child(u.button(`c-b-${bi}`, "Accept both", (cx) => this.resolve(bi, "both", cx), { variant: "ghost", size: "sm", disabled: !canWrite, tip: "Keep both: current first, then incoming" })));
      for (const [key, name, color] of sides) {
        const sec = b[key];
        if (!sec) continue;
        const bg = key === "base" ? tint(t.background, t.foreground, 0.025) : tint(t.background, color, 0.08), gutBg = key === "base" ? bg : tint(t.background, color, 0.13);
        out.push(label(`${name}${sec.label ? ` · ${sec.label}` : ""}`, color, gutBg));
        for (const x of sec.lines) out.push(line(null, x, bg, gutBg));
        if (!sec.lines.length) out.push(line(null, "(nothing)", bg, gutBg, t.dim));
      }
      at = b.end + 1;
    });
    const rest = cp.lines.length - at;
    if (rest > 3) { ctx(at, at + 3); gap(rest - 3); } else ctx(at, cp.lines.length);
    return v_flex().flex_1().min_h(0).child(top)
      .child(div().id("conflict-scroll").flex_1().min_h(0).overflow_y_scrollbar()
        .child(div().id("conflict-x").overflow_x_scroll().child(v_flex().w(G + colW).font_family(mono).text_size(CODE.size).line_height(CODE_LH).children(out))));
  }

  async close() {
    const reg = { ...(shared(REG) ?? {}) };
    delete reg[keyOf(this.spec)];
    setShared(REG, reg);
  }

  render(cx) {
    const t = palette(theme()), mono = settings().font_family, s = this.spec, pd = this.parsed;
    const root = v_flex().id("diff-tab").size_full().min_w(0).overflow_hidden().relative().bg(t.background).text_color(t.foreground).text_size(TYPE.body)
      .on_size_change((z, cx) => { const w = z.width / (settings().zoom || 1); if (Math.abs(w - this.width) > 40) { this.width = w; cx.notify(); } })
      .track_focus(this.kb).on_key_down((e, cx) => { if (e.keystroke === "escape" && this.sel.size) { this.clearSel(cx); cx.stop_propagation?.(); } });
    const u = ui(t, (n) => `mods/git-panel/icons/${n}.svg`);

    const slash = s.path.lastIndexOf("/"), name = s.path.slice(slash + 1), dir = slash >= 0 ? s.path.slice(0, slash) : "";
    const [word, color] = statusWord(t, s.status);
    const mode = this.mode ?? (this.width >= 900 ? "split" : "unified");
    // Split | Unified: a two-segment pill (quiet track, the active one raised)
    const segs = h_flex().flex_none().p(2).gap(2).rounded(RADIUS.control).bg(u.soft)
      .children([["split", "Split", "Side by side"], ["unified", "Unified", "One column"]].map(([m, label, tip]) => {
        const on = (mode === "split") === (m === "split");
        return div().id(`mode-${m[0]}`).h(20).px(8).flex().items_center().rounded(RADIUS.control - 2).cursor_pointer().text_size(TYPE.meta).font_medium().tooltip(tip)
          .text_color(on ? t.foreground : t.muted).when(on, (el) => el.bg(t.popover ?? t.raised).shadow_xs()).when(!on, (el) => el.hover((x) => x.text_color(t.foreground)))
          .on_click((_e, cx) => { this.mode = m; cx.notify(); }).child(label);
      }));
    const counts = !!pd && !pd.binary && h_flex().flex_none().gap(6).text_size(TYPE.meta).font_medium()
      .child(div().text_color(t.success).child(`+${pd.adds}`)).child(div().text_color(t.danger).child(`−${pd.dels}`));
    // a big tab's top bar: file (icon, bright name, dim folder, status word) on the left, view toggles on the right.
    // Embedded (Commit, Compare) the list beside it already names the file: only counts and toggles.
    const header = h_flex().flex_none().h(TOOLBAR).px(GT).gap(8).items_center().border_b(1).border_color(u.line).bg(t.surface)
      .when(!this.embedded, (el) => el
        .child(image(fileIcon(s.path)).size(ICO.file).flex_none())
        .child(div().flex_shrink_1().min_w(0).max_w("45%").truncate().font_semibold().text_size(TYPE.title).child(name))
        .when(!!dir, (e) => e.child(div().flex_shrink_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(dir)))
        .child(u.pill(word, { color }))
        .when(!!s.label && s.label !== word, (e) => e.child(u.pill(s.label))))
      .when(!!counts, (el) => el.child(counts))
      .child(div().flex_1())
      .when(s.kind !== "conflict", (el) => el.child(segs).child(div().w(1).h(14).mx(2).bg(u.line)))
      .child(u.iconButton("wrap", "wrap", (cx) => { this.wrap = !this.wrap; cx.notify(); }, { active: this.wrap, tip: this.wrap ? "Wrap long lines: on" : "Wrap long lines: off (scroll sideways)" }))
      .when(s.kind !== "conflict", (el) => el.child(u.iconButton("full", "unfold", (cx) => { this.full = !this.full; this.raw = null; cx.spawn(async (cx) => { await this.load(); cx.notify(); }); },
        { active: this.full, tip: this.full ? "Full file: on (click to show only the changed parts)" : "Full file: show the whole file, not only the changed parts" })))
      .when(s.status !== "D", (el) => el.child(u.iconButton("open", "open", () => openInEditor(s.root, s.on, `${s.root}/${s.path}`), { tip: "Open this file in the editor" })))
      .child(u.iconButton("copy", "copy", (cx) => { cx.write_to_clipboard(s.path); notify({ title: "Copied", body: s.path, level: "info", timeout: 1500 }); }, { tip: "Copy the path of this file" }));

    const retry = (cx) => { this.loading = true; this.raw = null; this.ctext = undefined; cx.notify(); cx.spawn(async (cx) => { await this.load(); this.loading = false; cx.notify(); }); };
    if (this.loading) return root.child(header).child(u.state({ kind: "loading", title: "Reading the diff…" }));
    if (this.error) return root.child(header).child(u.state({ kind: "error", title: "Could not read this diff", body: this.error, retry }));
    const noteBar = (el) => el.when(!!this.note, (e) => e.child(div().h(10).flex_none()).child(u.banner("danger", this.note, [u.iconButton("note-x", "close", (cx) => { this.note = null; cx.notify(); }, { tip: "Dismiss" })], { id: "note" })));
    if (s.kind === "conflict") return root.child(header).map(noteBar).child(this.conflictView(t, u, mono));
    if (pd.binary) return root.child(header).child(u.state({ title: "Binary file", body: "No text diff to show." }));
    if (!pd.rows.length) { const back = this.undo && u.undoBar("Lines discarded", (cx) => this.undoLast(cx), { id: "undo-lines" }); return root.child(header).when(!!back, (e) => e.child(back)).child(u.state({ icon: "check", title: "No changes" })); }

    const look = codeLook(t), bg = t.background;
    const split = mode === "split";
    const fit = Math.floor((this.width - 14) / (split ? 2 : 1)) - (split ? G : 2 * G + SIGN); // wrap: the columns fill the tab, long lines fold
    const colW = this.wrap ? Math.max(fit, 120) : Math.max(Math.ceil(pd.longest * CW) + 24, fit);
    const total = split ? 2 * (G + colW) : 2 * G + SIGN + colW;
    const tab = (x) => (x ?? "").replace(/\r$/, "").replace(/\t/g, "    "); // CRLF files: no stray \r glyph
    // A word longer than the column has no place to break; give long runs one (a zero-width space).
    const fold = (x, on) => (on ? x.replace(/(\S{40})(?=\S)/g, "$1\u200b") : x);
    const staged = s.kind === "staged", canStage = (staged || s.kind === "unstaged") && !s.on && pd.head.length > 0;
    const canLines = (canStage || (s.kind === "untracked" && !s.on && pd.head.length > 0)) && !!this.raw;
    const canPick = !!this.raw; // picking also serves comments, in any diff
    const picked = (y) => canPick && !!y && this.sel.has(y.k);
    const on = (y, c) => (picked(y) ? tint(c, t.accent, 0.18) : c); // a picked line's text cell
    // gutter: the change bar (accent when picked), the number (dim), a hairline before the code (`edge`).
    // A changed line's gutter picks it for "Stage N lines".
    const gut = (n, c, y, { side = "", bar = null, edge = false } = {}) => {
      const p = picked(y), b = p && bar !== false ? t.accent : bar;
      const g = h_flex().w(G).min_h(ROW).flex_none().items_stretch().bg(p ? tint(c, t.accent, 0.24) : c)
        .when(edge, (el) => el.border_r(1).border_color(u.line))
        .when(bar !== false, (el) => el.child(div().w(BAR).flex_none().when(!!b, (x) => x.bg(b))))
        .child(div().flex_1().pt(2).pr(8).flex().justify_end().text_color(p ? t.foreground : look.num).child(n == null ? "" : String(n)));
      return canPick && y ? g.id(`g${side}-${y.k}`).cursor_pointer().tooltip(`Pick this line (shift-click: a range), then ${canLines ? "stage or " : ""}comment on the picked lines`)
        .hover((el) => el.bg(tint(c, t.accent, 0.22))).on_click((e, cx) => this.pick(y.k, e, cx)) : g;
    };
    // the changed middle of a paired line gets the strong tint; wrapping, only when the line fits one row (split boxes do not wrap as one text)
    // Syntax colours too, when the line fits one row (a wrapped long line stays plain, as before).
    const cc = codeColors(t);
    let budget = BUDGET;
    const textOf = (y, word) => {
      const raw = y?.s ?? "";
      const fits = !(this.wrap && tab(raw).length * CW > colW - 12), w = y?.w && word && fits ? y.w : null;
      if (this.lang && raw && fits && raw.length <= 400 && budget > 0) {
        const ps = pieces(this.lang, raw.replace(/\r$/, ""), w, cc); budget -= ps.length;
        return h_flex().flex_none().children(ps.map((p) => spanOf(div, p, word, tab(p.text))));
      }
      if (!w) return fold(tab(raw), this.wrap);
      const [a, b] = w;
      return h_flex().flex_none().children([raw.slice(0, a), raw.slice(a, b), raw.slice(b)].map((x, i) => div().flex_none().when(i === 1, (el) => el.bg(word).rounded(2)).child(tab(x))));
    };
    const cell = (content, c) => div().w(colW).min_h(ROW).flex_none().px(6).py(2).overflow_hidden().when(this.wrap, (el) => el.whitespace_normal()).when(!this.wrap, (el) => el.whitespace_nowrap()).bg(c).child(content ?? "");
    const sign = (ch, c, fg) => div().w(SIGN).min_h(ROW).flex_none().pt(2).flex().justify_center().bg(c).text_color(fg).child(ch);
    // hunk band: "Lines 120–134" and git's function context; the stage action stays a quiet ghost
    const band = (x, n) => h_flex().h(UROW.list).w(total).items_center().px(GT).gap(10).bg(look.hunk).text_size(TYPE.meta)
      .child(div().flex_none().font_medium().text_color(t.muted).child(hunkLabel(x)))
      .when(!!x.ctx, (el) => el.child(div().flex_shrink_1().min_w(0).max_w(640).truncate().text_color(t.dim).child(x.ctx)))
      .when(canStage, (el) => el.child(u.button(`hunk-${n}`, staged ? "Unstage hunk" : "Stage hunk", (cx) => this.applyHunk(x, staged, cx), { variant: "ghost", size: "sm", icon: staged ? "minus" : "plus", loading: !!this.applying,
        tip: staged ? "Remove only this block of changes from the next commit" : "Add only this block of changes to the next commit" })));

    const out = [];
    let shown = 0;
    for (const x of pd.rows) {
      if (shown >= this.limit) break;
      if (x.t === "hunk") { out.push(band(x, out.length)); continue; }
      shown++;
      const chg = x.t === "chg";
      if (split) {
        const L = chg ? x.L : { n: x.l, s: x.s }, R = chg ? x.R : { n: x.r, s: x.s };
        const fill = (y, line, gutC) => (!chg ? [bg, bg] : !y ? [look.none, look.none] : [line, gutC]);
        const [lc, lg] = fill(L, look.del, look.delGut), [rc, rg] = fill(R, look.add, look.addGut);
        out.push(h_flex().items_stretch().min_h(ROW).w(total)
          .child(gut(L?.n, lg, chg && L, { side: "l", bar: chg && L ? t.danger : null, edge: true }))
          .child(cell(textOf(L, chg ? look.delWord : null), on(chg && L, lc)))
          .child(gut(R?.n, rg, chg && R, { side: "r", bar: chg && R ? t.success : null, edge: true }))
          .child(cell(textOf(R, chg ? look.addWord : null), on(chg && R, rc))));
      } else if (!chg) {
        out.push(h_flex().items_stretch().min_h(ROW).w(total).child(gut(x.l, bg)).child(gut(x.r, bg, null, { bar: false, edge: true })).child(sign("", bg, t.dim)).child(cell(textOf({ s: x.s }, null), bg)));
      } else {
        if (x.L) out.push(h_flex().items_stretch().min_h(ROW).w(total).child(gut(x.L.n, look.delGut, x.L, { side: "l", bar: t.danger })).child(gut(null, look.delGut, x.L, { side: "r", bar: false, edge: true }))
          .child(sign("−", on(x.L, look.del), t.danger)).child(cell(textOf(x.L, look.delWord), on(x.L, look.del))));
        if (x.R) out.push(h_flex().items_stretch().min_h(ROW).w(total).child(gut(null, look.addGut, x.R, { side: "l", bar: t.success })).child(gut(x.R.n, look.addGut, x.R, { side: "r", bar: false, edge: true }))
          .child(sign("+", on(x.R, look.add), t.success)).child(cell(textOf(x.R, look.addWord), on(x.R, look.add))));
      }
    }
    const more = pd.rows.length > this.limit && shown >= this.limit;
    const n = canPick ? this.sel.size : 0, lines = `${n} line${n === 1 ? "" : "s"}`;
    const notes = commentBar(this, t, u, s.root);
    // picked lines: a floating pill at the bottom centre, only while something is picked
    const pill = n > 0 && !this.noteBox && div().absolute().bottom(notes ? 56 : 16).left(0).right(0).flex().justify_center()
      .child(u.float(h_flex().id("sel-pill").h(UROW.big + 8).pl(14).pr(6).gap(6).items_center().text_size(TYPE.meta))
        .child(div().flex_none().font_medium().text_color(t.foreground).child(`${lines} picked`))
        .child(div().w(1).h(14).mx(2).bg(u.line))
        .when(canLines, (el) => el.child(u.button("sel-apply", staged ? "Unstage" : "Stage", (cx) => this.applyLines(staged, cx), { variant: "primary", size: "sm", loading: !!this.applying,
          tip: staged ? "Take only these lines out of the next commit" : "Add only these lines to the next commit" })))
        .child(u.button("sel-note", "Comment", (cx) => this.comment(cx), { size: "sm", tip: "A comment for the agent on these lines" }))
        .when(s.kind === "unstaged", (el) => el.child(u.confirm("sel-discard", "Discard", this.armed, (v, cx) => { this.armed = v; cx.notify(); }, (cx) => this.discardLines(cx),
          { tip: "Throw these lines away in your file (Undo is offered after)" })))
        .child(u.button("sel-clear", "Esc", (cx) => this.clearSel(cx), { variant: "ghost", size: "sm", tip: "Clear the pick" })));
    const undo = this.undo && u.undoBar("Lines discarded", (cx) => this.undoLast(cx), { id: "undo-lines" });
    return root.child(header).map(noteBar).when(!!undo, (e) => e.child(div().h(10).flex_none()).child(undo))
      .child(div().id("diff-scroll").flex_1().min_h(0).overflow_y_scrollbar()
        .child(div().id("diff-x").overflow_x_scroll()
          .child(v_flex().w(total).font_family(mono).text_size(CODE.size).line_height(CODE_LH).text_color(t.foreground).when(n > 0, (el) => el.pb(72)).children(out)))
        .when(more, (el) => el.child(h_flex().p(10).child(u.button("more", `Show more (${pd.rows.length - this.limit} rows left)`, (cx) => { this.limit += CAP; cx.notify(); }, { variant: "ghost", size: "sm" })))))
      .when(!!pill, (el) => el.child(pill))
      .when(!!notes, (el) => el.child(notes));
  }
}
