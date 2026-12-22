import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { exec, shared, setShared, agents, panes, spaces, notify, run, theme, settings, appHome, writeTextFile, window } from "herdr";
import { parseDiff, openInEditor, codeLook } from "./diff.js";
import { hunkLabel, CODE, CODE_ROW, CODE_LH } from "./difftext.js";
import { langOf, codeColors, pieces, spanOf, BUDGET } from "./syntax.js";
import { ICON, baseName, fileIcon, parseStatus } from "./lib.js";
import { isSecretFile, friendly } from "./guard.js";
import { startComment, commentBar } from "./comments.js";
import { palette, ui, listKeys, splitState, GT, TYPE, ROW, ICO, RADIUS, shx, unix, localStore } from "./ui.js";

// Review what an agent changed, like Cursor's "Review changes":
// when an agent in a git repo starts working, a snapshot of the working tree (tracked + untracked files,
// .gitignore respected) is kept as the baseline. Everything since then is listed per file and per hunk:
// Accept moves the baseline forward (the change stays), Revert puts the baseline's text back in your files.
// Accept all ends the review. The baseline is a git tree object; your index, branches and stash are never touched.
// With no recorded agent turn, the review compares against the last commit instead.

export const KEY = "git-panel.review"; // { [repoTop]: { base, at, agent } }
// Rows drawn per step. 3000 rows ran past the host's render budget ("interrupted") on a large new file.
// shortcut: rows are not virtualized, so many "Show more" presses can still hit it; use a virtual list if that matters.
const STEP = 600;
const EMPTY = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const msgOf = friendly;

// The working tree as a tree object, through a throwaway index (a copy of the real one, so it is fast).
// Files named like secrets (guard.js) are left out, so no copy of them lands in .git/objects; the tab names them.
const SNAP = 'cd "$1" || exit 1; shift; g=$(git rev-parse --absolute-git-dir) || exit 1; t=$(mktemp -u "$g/herdr-idx.XXXXXX"); [ -f "$g/index" ] && cp "$g/index" "$t"; GIT_INDEX_FILE="$t" git -c core.fsmonitor=false add -A -- . "$@" >/dev/null 2>&1; GIT_INDEX_FILE="$t" git write-tree; s=$?; rm -f "$t"; exit $s';
// Applies a patch file to a tree, giving the new tree.
const ONTO = 't=$(mktemp -u); GIT_INDEX_FILE="$t" git read-tree "$1" && GIT_INDEX_FILE="$t" git apply --cached --recount --whitespace=nowarn "$2" && GIT_INDEX_FILE="$t" git write-tree; s=$?; rm -f "$t"; exit $s';

// The changed or new files that stay out of a snapshot; null when git cannot say (then nothing is snapshotted).
export async function secretChanges(top) {
  const r = await exec("git", ["-c", "core.fsmonitor=false", "--no-optional-locks", "status", "--porcelain=v2", "-z", "--no-renames", "--untracked-files=all"], { cwd: top, timeout: 30000 }).catch(() => null);
  return r?.code === 0 ? parseStatus(r.stdout).files.map((f) => f.path).filter(isSecretFile) : null;
}

export async function snapshotTree(top, hidden) {
  hidden ??= await secretChanges(top);
  if (!hidden) return null;
  const r = await shx(["-c", SNAP, "_", top, ...hidden.map((p) => `:(exclude,literal)${p}`)], { timeout: 60000 }).catch(() => null);
  return r?.code === 0 ? r.stdout.trim() : null;
}
const reviews = () => shared(KEY) ?? {};
const setReview = (top, v) => { const all = { ...reviews() }; if (v) all[top] = v; else delete all[top]; setShared(KEY, all); };
export const pending = (top) => reviews()[top] ?? null;
// A finished review keeps its baseline (marked done) so the list stays empty until the next agent turn.
export const open_ = (top) => { const b = pending(top); return b && !b.done ? b : null; };

async function repoOf(a) {
  if (a.address.includes("/")) return null; // an agent on another machine: not here
  const cwd = panes().find((p) => p.pane === a.pane)?.cwd;
  if (!cwd) return null;
  const r = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
  return r?.code === 0 ? r.stdout.trim() : null;
}

// Watches agents: a turn starting takes the baseline (the oldest unreviewed one is kept, so several turns
// add up until you review), a turn ending with changes posts a notification that opens the review.
export function watchAgents(cx) {
  const prev = new Map();
  cx.timer.every(1500, (cx) => {
    const list = agents();
    if (prev.size > list.length + 20) { const live = new Set(list.map((a) => a.address)); for (const k of prev.keys()) if (!live.has(k)) prev.delete(k); } // closed agents
    for (const a of list) {
      const was = prev.get(a.address);
      prev.set(a.address, a.status);
      if (was === undefined || was === a.status) continue;
      if (a.status === "working") cx.spawn(async () => {
        const top = await repoOf(a);
        if (!top || open_(top)) return;
        const base = await snapshotTree(top);
        if (base) setReview(top, { base, at: Date.now(), agent: a.app ?? a.program?.name ?? "Agent" });
      });
      else if (was === "working") cx.spawn(async () => {
        const top = await repoOf(a), b = top && open_(top);
        if (!b) return;
        const cur = await snapshotTree(top);
        if (!cur) return;
        if (cur === b.base) { setReview(top, { ...b, done: true }); return; } // nothing changed: nothing to review
        const st = await exec("git", ["-c", "core.fsmonitor=false", "diff", "--shortstat", b.base, cur], { cwd: top }).catch(() => null);
        notify({ title: `${b.agent} changed ${baseName(top)}`, body: `${(st?.stdout ?? "").trim()}. Click to review.`, level: "info", timeout: 8000, action: { name: "tab.new", args: reviewTabArgs(top) } });
      });
    }
  });
}

const reviewTabArgs = (top) => ({ name: `Review · ${baseName(top)}`, mod: "git-panel", props: { review: { root: top } } });
export function openReview(top) {
  const name = `Review · ${baseName(top)}`;
  const tab = spaces().flatMap((s) => s.tabs ?? []).find((t) => t.name === name && panes().some((p) => p.tab === t.id && p.mod === "git-panel"));
  if (tab) run("tab.select", { id: tab.id }); else run("tab.new", reviewTabArgs(top));
}

// A path as git prints it in a diff header: a trailing TAB when it has spaces, or C-quoted
// ("b/a\"b.txt", octal \303\251 for UTF-8 bytes) when it has quotes, backslashes or control characters.
export function gitPath(p) {
  p = p.replace(/\t$/, "");
  if (!(p.startsWith('"') && p.endsWith('"'))) return p;
  const esc = { n: "\n", t: "\t", '"': '"', "\\": "\\", a: "\x07", b: "\b", f: "\f", r: "\r", v: "\v" };
  const enc = p.slice(1, -1).replace(/\\([0-7]{3})|\\(.)|([^\\])/g, (_, oct, e, c) => oct ? `%${parseInt(oct, 8).toString(16).padStart(2, "0")}` : encodeURIComponent(e ? esc[e] ?? e : c));
  try { return decodeURIComponent(enc); } catch { return p; }
}

// Splits `git diff` output into files, each with its own parsed hunks and patch header.
export function splitFiles(text) {
  return text.split(/^(?=diff --git )/m).filter((x) => x.startsWith("diff --git ")).map((chunk) => {
    const m = /^\+\+\+ ("?b\/.*)$/m.exec(chunk) ?? /^--- ("?a\/.*)$/m.exec(chunk) ?? /^diff --git (a\/.*?) b\//.exec(chunk);
    const path = m ? gitPath(m[1]).replace(/^[ab]\//, "") : "?";
    const status = /^new file mode/m.test(chunk) ? "A" : /^deleted file mode/m.test(chunk) ? "D" : "M";
    return { path, status, patch: chunk.endsWith("\n") ? chunk : `${chunk}\n`, ...parseDiff(chunk) };
  });
}

export class ReviewTab {
  init(cx, p) {
    this.store = localStore(cx);
    this.root = p.review.root; this.hidden = []; this.noteBox = null; this.files = null; this.busy = null; this.note = null; this.confirm = null; this.limit = STEP;
    this.kb = cx.focus_handle(); this.list = { sel: null }; this.selPath = null; this.scroll = ScrollHandle.new(); this.st = splitState(this.store, "review", 300);
    this.done = []; // [{ path, how: "accepted" | "reverted" }] files settled as a whole this session, listed under the files
    cx.spawn(async (cx) => { await this.load(); cx.notify(); });
    // Agents keep writing while you read: refresh while this tab is the one on screen.
    cx.timer.every(4000, (cx) => {
      if (this.busy || window()?.active === false) return;
      const mine = panes().find((x) => x.mod === "git-panel" && x.tab === spaces().find((s) => s.active)?.tabs?.find((t) => t.active)?.id);
      if (mine) cx.spawn(async (cx) => { if (await this.load()) cx.notify(); });
    });
  }

  git(args) { return exec("git", ["-c", "core.fsmonitor=false", ...args], { cwd: this.root, timeout: 60000 }); }

  async load() {
    const b = pending(this.root); // a finished review still holds its baseline: what was accepted stays accepted
    let base = b?.base;
    if (!base) { const h = await this.git(["rev-parse", "HEAD^{tree}"]).catch(() => null); base = h?.code === 0 ? h.stdout.trim() : EMPTY; }
    const hidden = (await secretChanges(this.root)) ?? [];
    const sameHidden = hidden.join("\0") === this.hidden.join("\0");
    this.hidden = hidden;
    const cur = await snapshotTree(this.root, hidden);
    if (!cur) { this.note = "Could not read the working tree (is this still a git repo?)"; this.files = []; return true; }
    const r = await this.git(["-c", "core.quotepath=false", "diff", "--no-color", "--no-renames", "--binary", "-U3", base, cur]);
    if (r.code !== 0) { this.note = msgOf(r); this.files = []; return true; }
    if (r.stdout === this.raw && this.base === base && sameHidden) return false;
    this.raw = r.stdout; this.base = base; this.cur = cur; this.files = splitFiles(r.stdout);
    if (b && !b.done && !this.files.length) setReview(this.root, { ...b, done: true }); // everything accepted or reverted
    return true;
  }

  async withPatch(text, fn) {
    const tmp = `${appHome()}/.review-${Date.now()}.patch`;
    try { await writeTextFile(tmp, text, null); return await fn(tmp); } finally { await unix("rm", ["-f", tmp]).catch(() => {}); }
  }

  run(label, job, cx) {
    if (this.busy) return;
    this.busy = label; this.note = null; this.confirm = null; cx.notify();
    cx.spawn(async (cx) => {
      try { const err = await job(); if (err) this.note = err; } catch (e) { this.note = String(e?.message ?? e); }
      this.raw = null; await this.load(); this.busy = null; cx.notify();
    });
  }

  // Accept: the change becomes part of the baseline (it stays in your files and leaves this list).
  // `whole`: the path when the patch is a whole file, so the list can show it as done.
  settled(path, how) { if (path) this.done = [{ path, how }, ...this.done.filter((d) => d.path !== path)].slice(0, 50); }

  accept(patch, cx, whole) {
    this.run("Accepting", () => this.withPatch(patch, async (tmp) => {
      const r = await shx(["-c", ONTO, "_", this.base, tmp], { cwd: this.root, timeout: 60000 });
      if (r.code !== 0) return msgOf(r);
      const prev = pending(this.root);
      setReview(this.root, { base: r.stdout.trim(), at: prev?.at ?? Date.now(), agent: prev?.agent ?? "Changes", done: false });
      this.settled(whole, "accepted");
      return null;
    }), cx);
  }

  // Revert: the baseline's text goes back into your files (new files are deleted, deleted ones come back).
  revert(patch, cx, whole) {
    this.run("Reverting", () => this.withPatch(patch, async (tmp) => {
      const r = await this.git(["apply", "-R", "--recount", "--whitespace=nowarn", tmp]);
      if (r.code === 0) this.settled(whole, "reverted");
      return r.code === 0 ? null : `Could not revert (the file changed again since): ${msgOf(r)}`;
    }), cx);
  }

  acceptAll(cx) {
    const b = pending(this.root);
    this.run("Accepting all", async () => { setReview(this.root, { base: this.cur, at: b?.at ?? Date.now(), agent: b?.agent ?? "Changes", done: true }); return null; }, cx);
  }
  revertAll(cx) { if (this.raw) this.revert(this.raw, cx); }

  // The file on the right: the one picked before (by path), else the same place in the list.
  current() {
    const fs = this.files ?? [];
    let i = fs.findIndex((f) => f.path === this.selPath);
    if (i < 0 && fs.length) i = Math.min(this.list.sel ?? 0, fs.length - 1);
    this.list.sel = i >= 0 ? i : null; this.selPath = fs[i]?.path ?? null;
    return fs[i] ?? null;
  }

  pick(i, cx) { const f = this.files?.[i]; if (!f) return; this.list.sel = i; this.selPath = f.path; this.limit = STEP; this.confirm = null; cx.notify(); }

  render(cx) {
    const t = palette(theme()), u = ui(t, ICON), mono = settings().font_family, b = pending(this.root), files = this.files ?? [];
    const busy = !!this.busy, focused = this.kb.is_focused(), look = codeLook(t);
    const risky = (id, label, key, onClick, tip, size) => u.confirm(id, label, this.confirm === key, (v, cx) => { this.confirm = v ? key : null; cx.notify(); }, onClick, { tip, size });
    const adds = files.reduce((n, f) => n + f.adds, 0), dels = files.reduce((n, f) => n + f.dels, 0);
    const clock = (ms) => { const d = new Date(ms), p = (x) => String(x).padStart(2, "0"); return `${p(d.getHours())}:${p(d.getMinutes())}`; };
    const counts = (a, d) => h_flex().flex_none().gap(6).text_size(TYPE.meta).font_medium().child(div().text_color(t.success).child(`+${a}`)).child(div().text_color(t.danger).child(`−${d}`));

    // one primary in the view: Accept all
    const header = u.header({
      lead: div().flex_none().w(30).h(30).rounded(RADIUS.control).flex().items_center().justify_center().bg(u.soft).text_color(t.ai).child(svg(ICON("compare")).size(ICO.file)),
      title: div().min_w(0).truncate().text_size(TYPE.tab).child(b && !b.done ? `Review ${b.agent} changes` : "Review changes"), id: "rv-hdr",
      subtitle: `${!b ? `${baseName(this.root)} · everything since the last commit (no agent turn recorded)` : b.done ? `${baseName(this.root)} · new changes since your last review` : `${baseName(this.root)} · since ${clock(b.at)}, when the agent started working`}${files.length ? ` · ${files.length} file${files.length > 1 ? "s" : ""} +${adds} −${dels}` : ""}`,
      actions: [
        u.iconButton("rv-refresh", "refresh", (cx) => { this.raw = null; cx.spawn(async (cx) => { await this.load(); cx.notify(); }); }, { tip: "Read the files again" }),
        ...(files.length ? [risky("rev-all", "Revert all", "all", (cx) => this.revertAll(cx), "Put every file back as it was at the start (new files are deleted)")] : []),
        this.confirm === "accept-all"
          ? u.confirm("acc-all", "Accept all", true, (v, cx) => { this.confirm = v ? "accept-all" : null; cx.notify(); }, (cx) => this.acceptAll(cx), { tip: "Finish this review and keep every change" })
          : u.button("acc-all", busy ? `${this.busy}…` : "Accept all", (cx) => { this.confirm = "accept-all"; cx.notify(); }, { variant: "primary", size: "sm", loading: busy, disabled: !files.length, tip: "Keep every change and finish this review (asks first)" }),
      ],
    });
    const top = div().relative().flex_none().mb(6).child(header).child(div().absolute().bottom(0).left(0).right(0).child(u.progress(busy)));
    const note = (el) => el.when(!!this.note, (e) => e.child(u.banner("danger", this.note, [u.iconButton("rv-note-x", "close", (cx) => { this.note = null; cx.notify(); }, { tip: "Dismiss" })], { id: "rv-note" })));
    const hid = this.hidden, left_out = hid.length > 0 && div().flex_none().px(GT).pb(6).whitespace_normal().text_size(TYPE.meta).text_color(t.warning)
      .child(`${hid.length} changed file${hid.length > 1 ? "s" : ""} not shown (the name looks like a secret): ${hid.slice(0, 6).join(", ")}${hid.length > 6 ? ` and ${hid.length - 6} more` : ""}`);
    const page = v_flex().id("review").size_full().bg(t.background).text_color(t.foreground).text_size(TYPE.body).child(top).when(!!left_out, (e) => e.child(left_out)).map(note);
    if (this.files === null) return page.child(u.state({ kind: "loading", title: "Reading changes…" }));
    if (!files.length) return page.child(u.state({ icon: "check", title: "Nothing left to review", body: b ? "Every change was accepted or reverted." : "No changes since the last commit." }));

    // left: the files (↑↓ pick), then what was settled this session
    const f = this.current();
    const fileRow = (x, i) => {
      const on = this.list.sel === i, slash = x.path.lastIndexOf("/");
      return u.sel(h_flex().id(`rf-${i}`).flex_none().h(ROW.big).px(GT - 6).gap(8).items_center().cursor_pointer().hover((s) => s.bg(u.rowSel)), on, focused)
        .tooltip(x.path).on_click((_e, cx) => { this.kb.focus(); this.pick(i, cx); })
        .child(image(fileIcon(x.path)).size(ICO.file).flex_none())
        .child(div().flex_shrink_0().max_w("60%").truncate().when(on, (el) => el.font_medium()).child(baseName(x.path)))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(slash > 0 ? x.path.slice(0, slash) : ""))
        .when(x.status !== "M", (el) => el.child(u.pill(x.status === "A" ? "new" : "deleted", { color: x.status === "A" ? t.success : t.danger })))
        .child(counts(x.adds, x.dels));
    };
    const doneRow = (d, i) => h_flex().id(`rd-${i}`).flex_none().h(ROW.list).px(GT).gap(8).items_center().text_color(t.dim).tooltip(`${d.path}\n${d.how === "accepted" ? "Accepted: the change stays" : "Reverted: back as it was"}`)
      .child(u.ico(d.how === "accepted" ? "check" : "undo", ICO.ui).text_color(d.how === "accepted" ? t.success : t.dim))
      .child(div().flex_1().min_w(0).truncate().child(baseName(d.path))).child(div().flex_none().text_size(TYPE.meta).child(d.how));
    const done = this.done.filter((d) => !files.some((x) => x.path === d.path));
    const left = v_flex().size_full().bg(t.surface).track_focus(this.kb).on_mouse_down("left", () => this.kb.focus())
      .on_key_down(listKeys(this.list, () => (this.files ?? []).length, { onEnter: (i, cx) => this.pick(i, cx), onMove: (i, cx) => this.pick(i, cx) }))
      .child(v_flex().id("rv-files").flex_1().min_h(0).py(4).overflow_y_scrollbar()
        .child(u.section("Changed", { count: files.length }))
        .children(files.map(fileRow))
        .when(done.length > 0, (el) => el.child(div().h(8).flex_none()).child(u.section("Done", { count: done.length })).children(done.map(doneRow))));

    // right: the picked file's hunks; its Accept / Revert in the pane header (secondary), per hunk a quiet ghost
    const slash = f.path.lastIndexOf("/"), fi = this.list.sel;
    const fileBar = h_flex().flex_none().h(40).px(GT).gap(8).items_center().border_b(1).border_color(u.line).bg(t.surface)
      .child(image(fileIcon(f.path)).size(ICO.file).flex_none())
      .child(div().flex_none().max_w("40%").truncate().font_semibold().text_size(TYPE.title).child(baseName(f.path)))
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(slash > 0 ? f.path.slice(0, slash) : ""))
      .when(f.status !== "M", (el) => el.child(u.pill(f.status === "A" ? "new" : "deleted", { color: f.status === "A" ? t.success : t.danger })))
      .child(counts(f.adds, f.dels))
      .when(f.status !== "D", (el) => el.child(u.iconButton(`ro-${fi}`, "open", () => openInEditor(this.root, null, `${this.root}/${f.path}`), { tip: "Open this file in the editor" })))
      .child(risky(`rr-${fi}`, "Revert file", `f:${f.path}`, (cx) => this.revert(f.patch, cx, f.path), "Put this whole file back as it was"))
      .child(u.button(`ra-${fi}`, "Accept file", (cx) => this.accept(f.patch, cx, f.path), { size: "sm", disabled: busy, tip: "Keep every change in this file" }));
    const tab = (x) => (x || " ").replace(/\t/g, "    ");
    const fits = (x) => tab(x).length * CODE.cw < (this.rw ?? 800) - 59 - 14 - 30;
    const lang = langOf(f.path), cc = codeColors(t);
    let budget = BUDGET;
    const text = (y, word) => (lang && y.s && y.s.length <= 400 && budget > 0 && fits(y.s)
      ? (() => { const ps = pieces(lang, y.s.replace(/\r$/, ""), y.w && word ? y.w : null, cc); budget -= ps.length; return h_flex().flex_none().children(ps.map((p) => spanOf(div, p, word, tab(p.text)))); })()
      : !y.w || !fits(y.s) ? tab(y.s).replace(/(\S{80})(?=\S)/g, "$1\u200b")
      : h_flex().flex_none().children([y.s.slice(0, y.w[0]), y.s.slice(...y.w), y.s.slice(y.w[1])].map((x, i) => div().flex_none().when(i === 1, (el) => el.bg(word).rounded(2)).child(tab(x)))));
    const out = [];
    let shown = 0, hi = 0;
    if (f.binary || !f.rows.length) out.push(div().px(GT).py(10).text_color(t.dim).child(f.binary ? "Binary file: accept or revert it as a whole." : "Only the file mode changed."));
    for (const x of f.rows) {
      if (shown > this.limit) break;
      if (x.t === "hunk") {
        const patch = `${f.head.join("\n")}\n${x.raw.join("\n")}\n`, n = hi++;
        out.push(h_flex().flex_none().h(ROW.list).px(GT).gap(8).items_center().bg(look.hunk).text_size(TYPE.meta)
          .child(div().flex_none().font_medium().text_color(t.muted).child(hunkLabel(x)))
          .child(div().flex_1().min_w(0).truncate().font_family(mono).text_color(t.dim).child(x.ctx))
          .child(u.button(`hc-${fi}-${n}`, "Comment", (cx) => startComment(this, this.root, { path: f.path, from: x.r, to: x.r + Math.max(x.rc - 1, 0), code: x.raw.filter((l) => l[0] === "+").map((l) => l.slice(1)).join("\n") }, cx), { variant: "ghost", size: "sm", tip: "A comment for the agent on this block" }))
          .child(u.button(`hr-${fi}-${n}`, "Revert", (cx) => this.revert(patch, cx), { variant: "ghost", size: "sm", disabled: busy, tip: "Undo only this block in your file" }))
          .child(u.button(`ha-${fi}-${n}`, "Accept", (cx) => this.accept(patch, cx), { variant: "ghost", size: "sm", icon: "check", disabled: busy, tip: "Keep only this block" })));
        continue;
      }
      const lines = x.t === "ctx" ? [[" ", { n: x.r, s: x.s }]] : [...(x.L ? [["-", x.L]] : []), ...(x.R ? [["+", x.R]] : [])];
      for (const [sign, y] of lines) {
        shown++;
        const add = sign === "+", del = sign === "-", c = add ? look.add : del ? look.del : t.background;
        out.push(h_flex().flex_none().min_h(CODE_ROW).items_stretch().bg(c).font_family(mono).text_size(CODE.size).line_height(CODE_LH)
          .child(div().w(3).flex_none().when(add || del, (el) => el.bg(add ? t.success : t.danger)))
          .child(div().flex_none().w(56).pt(2).pr(8).text_right().bg(add ? look.addGut : del ? look.delGut : t.background).border_r(1).border_color(u.line).text_color(look.num).child(String(y.n)))
          .child(div().flex_none().w(14).pt(2).text_center().text_color(add ? t.success : del ? t.danger : t.dim).child(add ? "+" : del ? "−" : ""))
          .child(div().flex_1().min_w(0).py(2).pr(GT).whitespace_normal().text_color(sign === " " ? t.muted : t.foreground).child(text(y, add ? look.addWord : look.delWord))));
      }
    }
    if (shown > this.limit) out.push(h_flex().p(10).child(u.button("more", "Show more", (cx) => { this.limit += STEP; cx.notify(); }, { variant: "ghost", size: "sm" })));
    const right = v_flex().size_full().bg(t.background).on_size_change((z, cx) => { if (Math.abs(z.width - (this.rw ?? 0)) > 40) { this.rw = z.width; cx.notify(); } })
      .child(fileBar).child(v_flex().id("rv-hunks").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).pb(24).children(out));
    const notes = commentBar(this, t, u, this.root);
    // B9: in a narrow pane the files go above the diff, so the hunk buttons are not cut off
    const body = this.w > 0 && this.w < 720
      ? v_flex().size_full().min_w(0).child(div().flex_none().w_full().h(180).border_b(1).border_color(u.line).child(left)).child(div().flex_1().min_h(0).w_full().child(right))
      : u.split("rv-split", this.st, left, right, { min: 220, max: 560 });
    return page.on_size_change((z, cx) => { const w = z.width / (settings().zoom || 1); if (Math.abs(w - (this.w ?? 0)) > 20) { this.w = w; cx.notify(); } })
      .child(div().flex_1().min_h(0).child(body)).when(!!notes, (e) => e.child(notes));
  }
}
