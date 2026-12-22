import { div, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle, ScrollHandle } from "gpui-base";
import { exec, panes, spaces, run, theme, window } from "herdr";
import { DiffTab } from "./diff.js";
import { palette, ui, splitState, listKeys, GT, TYPE, ROW, ICO, RADIUS, localStore } from "./ui.js";
import { fileIcon } from "./lib.js";

// Compare with any branch, like a pull request before you open it: every file that differs between the
// merge base with that branch and your working tree (commits and uncommitted edits), as a list on the
// left and the file's diff on the right, in one big tab. Read-only. New files git doesn't track yet are listed too (status U), as all-added diffs.
// Conflicts: `git merge-tree` merges the branch into HEAD in memory (nothing is touched) and names the files
// that would conflict; an uncommitted edit to a file the branch also changed is flagged as "may conflict".

const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
const tabName = (root) => `Compare · ${baseName(root)}`;
const MAIN = ["main", "master", "develop", "development", "staging"]; // listed first

export function openCompare(root, on) {
  const name = tabName(root);
  const tab = spaces().flatMap((s) => s.tabs ?? []).find((t) => t.name === name && panes().some((p) => p.tab === t.id && p.mod === "git-panel"));
  if (tab) run("tab.select", { id: tab.id }); else run("tab.new", { name, mod: "git-panel", props: { compare: { root, on: on ?? null } } });
}

export class CompareTab {
  init(cx, p) {
    this.store = localStore(cx);
    this.root = p.compare.root; this.on = p.compare.on;
    this.base = this.store.getItem(`compare.base:${this.root}`); this.bases = []; this.q = ""; this.mb = null;
    this.find = InputState.new({ placeholder: "Find a branch…" });
    this.find.on("change", (_e, cx) => { this.q = this.find.value(); this.pick.sel = null; cx.notify(); });
    this.find.on("submit", (_e, cx) => { if (this.pick.sel != null) return; const b = this.shownBases()[0]; if (b) this.useBase(b, cx); }); // Enter on a picked row is listKeys' job
    this.st = splitState(this.store, "compare", 340); this.kb = cx.focus_handle(); this.list = { sel: null }; this.pick = { sel: null }; this.scroll = VirtualListScrollHandle.new(); this.pickScroll = ScrollHandle.new(); this.ahead = 0; this.files = null; this.sel = null; this.diff = null; this.error = null; this.menu = false; this.loading = true;
    cx.spawn(async (cx) => { await this.detect(); await this.load(cx); });
    cx.timer.every(3000, (cx) => this.tick(cx));
  }

  // Follows the work while an agent edits: the file list reloads when HEAD or the numbers change, the open diff when its text does.
  // Only while this is the tab you are looking at.
  tick(cx) {
    if (this.loading || this.ticking || !this.mb || this.menu || window()?.active === false) return;
    if (spaces().find((s) => s.active)?.tabs?.find((t) => t.active)?.name !== tabName(this.root)) return;
    this.ticking = true;
    cx.spawn(async (cx) => {
      try {
        const [h, n, o] = await Promise.all([this.git(["rev-parse", "HEAD"]), this.git(["diff", "--numstat", "--no-renames", this.mb]), this.git(["ls-files", "--others", "--exclude-standard", "-z"])]);
        if (this.sig !== h.stdout + n.stdout + o.stdout) await this.load(cx);
        else if (this.diff && await this.diff.load()) cx.notify();
      } finally { this.ticking = false; }
    });
  }

  git(args) { return exec("git", ["-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args], { cwd: this.root, on: this.on, timeout: 30000 }).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) })); }

  // Every local and remote branch: main lines first, then the most recently committed. Starts on the last
  // branch picked for this repo, else origin's HEAD.
  async detect() {
    const [refs, head, cur] = await Promise.all([
      this.git(["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads", "refs/remotes"]),
      this.git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]), this.git(["branch", "--show-current"])]);
    const name = (r) => r.replace(/^[^/]+\//, ""), rank = (r) => { const k = MAIN.indexOf(r.includes("/") ? name(r) : r); return k < 0 ? MAIN.length : k; };
    this.bases = refs.stdout.split("\n").filter((r) => r && !r.endsWith("/HEAD") && r !== cur.stdout.trim())
      .map((r, i) => [r, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([r]) => r);
    const def = head.code === 0 ? head.stdout.trim() : null;
    if (!this.bases.includes(this.base)) this.base = def ?? this.bases[0] ?? null;
  }

  shownBases() {
    const w = this.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return this.bases.filter((b) => w.every((x) => b.toLowerCase().includes(x)));
  }

  useBase(b, cx) {
    this.base = b; this.menu = false; this.pick.sel = null; this.store.setItem(`compare.base:${this.root}`, b);
    cx.spawn(async (cx) => this.load(cx));
  }

  async load(cx) {
    this.loading = true; cx.notify();
    if (!this.base) { this.error = "No other branch to compare with."; this.loading = false; cx.notify(); return; }
    const mb = await this.git(["merge-base", this.base, "HEAD"]);
    if (mb.code !== 0) { this.error = `No common history with ${this.base}.`; this.loading = false; cx.notify(); return; }
    this.mb = mb.stdout.trim();
    const hd = await this.git(["rev-parse", "HEAD"]);
    const [ns, st, ah, mt, theirs, dirty, other] = await Promise.all([this.git(["diff", "--name-status", "--no-renames", this.mb]), this.git(["diff", "--numstat", "--no-renames", this.mb]), this.git(["rev-list", "--count", `${this.mb}..HEAD`]),
      this.git(["merge-tree", "--write-tree", "--name-only", "--no-messages", this.base, "HEAD"]), this.git(["diff", "--name-only", "--no-renames", this.mb, this.base]), this.git(["diff", "--name-only", "--no-renames", "HEAD"]), this.git(["ls-files", "--others", "--exclude-standard", "-z"])]);
    // exit 1 = conflicts: the first line is the merged tree, the rest the conflicted paths (git 2.38+; older git: no flags)
    const hard = new Set(mt.code === 1 ? mt.stdout.split("\n").slice(1).filter(Boolean) : []);
    const changedThere = new Set(theirs.stdout.split("\n").filter(Boolean));
    const soft = new Set(dirty.stdout.split("\n").filter((f) => f && changedThere.has(f) && !hard.has(f)));
    if (ns.code !== 0) { this.error = (ns.stderr || "git diff failed").trim(); this.loading = false; cx.notify(); return; }
    const num = new Map(st.stdout.split("\n").filter(Boolean).map((l) => { const [a, d, ...p] = l.split("\t"); return [p.join("\t"), { adds: a, dels: d }]; }));
    this.files = ns.stdout.split("\n").filter(Boolean).map((l) => { const [s, ...p] = l.split("\t"), path = p.join("\t"); return { status: s[0], path, conflict: hard.has(path) ? "hard" : soft.has(path) ? "soft" : null, ...(num.get(path) ?? { adds: "-", dels: "-" }) }; })
      .sort((a, b) => (a.conflict === "hard" ? 0 : a.conflict ? 1 : 2) - (b.conflict === "hard" ? 0 : b.conflict ? 1 : 2)); // conflicts first
    // files git doesn't track yet (not ignored): all lines added. Counts come from one `git grep --no-index -c`.
    const fresh = other.stdout.split("\0").filter(Boolean).slice(0, 300);
    if (fresh.length) {
      const cnt = new Map((await this.git(["grep", "--no-index", "-c", "", "--", ...fresh])).stdout.split("\n").filter(Boolean).map((l) => { const k = l.lastIndexOf(":"); return [l.slice(0, k), l.slice(k + 1)]; }));
      this.files.push(...fresh.map((path) => ({ status: "U", path, conflict: null, adds: cnt.get(path) ?? "-", dels: "0" })));
    }
    this.conflicts = this.files.filter((f) => f.conflict === "hard").length; this.maybe = this.files.filter((f) => f.conflict === "soft").length;
    this.ahead = +ah.stdout.trim() || 0; this.error = null; this.loading = false; this.sig = hd.stdout + st.stdout + other.stdout;
    const keep = this.files.find((f) => f.path === this.sel?.path) ?? this.files[0];
    // the same file stays open as it is (scroll and all); its diff just reloads in place
    if (keep && this.diff && keep.path === this.sel?.path && keep.status === this.sel.status) { this.sel = keep; this.list.sel = this.files.indexOf(keep); await this.diff.load(); }
    else if (keep) this.select(keep, cx, true); else { this.sel = null; this.diff = null; }
    cx.notify();
  }

  select(f, cx, reload = false) {
    this.list.sel = this.files?.indexOf(f) ?? null;
    if (!reload && this.sel?.path === f.path) return;
    this.sel = f; this.diff = new DiffTab();
    this.diff.init(cx, { embedded: true, diff: f.status === "U" ? { kind: "files", a: "/dev/null", b: f.path, path: f.path, root: this.root, on: this.on, status: "A", title: f.path, label: "new file" } : { kind: "worktree", ref: this.mb, path: f.path, root: this.root, on: this.on, status: f.status, title: f.path, label: `vs ${this.base}` } });
    cx.notify();
  }

  render(cx) {
    const t = palette(theme()), u = ui(t, (n) => `mods/git-panel/icons/${n}.svg`), files = this.files ?? [], focused = this.kb.is_focused();
    const color = (s) => (s === "A" || s === "U" ? t.success : s === "D" ? t.danger : t.warning);
    // branch picker: a search box over every branch, scrolling; ↑↓ Enter pick, Esc closes
    const shown = this.shownBases().slice(0, 300);
    const picker = u.float(v_flex().w(340).p(5))
      .on_key_down(listKeys(this.pick, () => this.shownBases().slice(0, 300).length, { onEnter: (i, cx) => { const b = this.shownBases()[i]; if (b) this.useBase(b, cx); }, onEscape: (cx) => { this.menu = false; }, onMove: (i) => this.pickScroll.scroll_to_item(i) }))
      .child(u.field(Input, this.find, { icon: "search" }))
      .child(v_flex().id("cmp-bases").mt(4).max_h(360).overflow_y_scrollbar().track_scroll(this.pickScroll).children(shown.map((b, i) => h_flex().id(`cmp-b-${b}`).flex_none().h(ROW.list).px(9).gap(8).items_center().rounded(RADIUS.control).cursor_pointer()
        .when(this.pick.sel === i, (el) => el.bg(u.rowSel)).hover((x) => x.bg(u.rowSel)).on_click((_e, cx) => this.useBase(b, cx))
        .child(u.ico("branch", ICO.ui).text_color(t.dim)).child(div().flex_1().min_w(0).truncate().child(b)).when(b === this.base, (el) => el.child(u.ico("check", ICO.ui).text_color(t.accent))))))
      .when(!shown.length, (el) => el.child(div().px(9).py(8).text_color(t.dim).child("No branch matches.")));
    // conflicts sit in the header's subtitle as one pill (glyph + words, never colour alone)
    const conflictPill = !!this.files && (this.conflicts > 0 || this.maybe > 0) && u.pill(h_flex().gap(4).items_center().child(u.sev(this.conflicts ? "error" : "warning", ICO.inline))
      .child([this.conflicts ? `${this.conflicts} would conflict` : "", this.maybe ? `${this.maybe} may conflict` : ""].filter(Boolean).join(" · ")),
      { color: this.conflicts ? t.danger : t.warning, id: "cmp-conf", tip: [this.conflicts ? `${this.conflicts} file${this.conflicts > 1 ? "s" : ""} would conflict when merging ${this.base}` : "", this.maybe ? `${this.maybe} may conflict: your uncommitted edits touch files ${this.base} changed too` : ""].filter(Boolean).join("\n") });
    const sub = this.files ? `${this.ahead} commit${this.ahead === 1 ? "" : "s"} · ${files.length} file${files.length === 1 ? "" : "s"}, uncommitted edits included` : this.loading ? "Loading…" : "";
    const head = u.header({
      title: div().min_w(0).truncate().text_size(TYPE.tab).child(`Compare with ${this.base ?? "…"}`), titleTip: this.menu ? null : "Compare with another branch", id: "cmp-hdr",
      titlePopover: (el) => u.popover("cmp-base", el, picker, this.menu, (v, cx) => { this.menu = v; if (v) cx.timer.after(30, () => this.find.focus?.()); cx.notify(); }, { anchor: "top_left" }),
      subtitle: conflictPill ? h_flex().min_w(0).gap(6).items_center().child(div().flex_shrink_1().min_w(0).truncate().child(sub)).child(conflictPill) : sub,
      actions: [u.iconButton("cmp-refresh", "refresh", (cx) => cx.spawn(async (cx) => this.load(cx)), { tip: "Refresh", loading: this.loading })],
    });
    const row = (f, i) => {
      const on = this.list.sel === i, slash = f.path.lastIndexOf("/");
      return u.sel(h_flex().id(`cmp-${f.path}`).h(ROW.big).px(GT - 6).gap(8).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), on, focused)
        .tooltip(!f.conflict ? f.path : f.conflict === "hard" ? `${f.path}\nWould conflict when merging ${this.base}: both sides changed the same lines.` : `${f.path}\nMay conflict: your uncommitted edit, and ${this.base} changed this file too.`)
        .child(image(fileIcon(f.path)).size(ICO.file).flex_none())
        .child(div().flex_shrink_0().max_w("60%").truncate().when(on, (el) => el.font_medium()).child(f.path.slice(slash + 1)))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(slash > 0 ? f.path.slice(0, slash) : ""))
        .when(!!f.conflict, (el) => el.child(u.sev(f.conflict === "hard" ? "error" : "warning", ICO.ui)))
        // git counts no lines for binary files ("-")
        .when(f.adds === "-", (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.dim).child("binary")))
        .when(f.adds !== "-", (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.success).child(`+${f.adds}`)).child(div().flex_none().text_size(TYPE.meta).text_color(t.danger).child(`−${f.dels}`)))
        .child(div().flex_none().w(14).text_center().text_size(TYPE.meta).font_medium().text_color(color(f.status)).child(f.status));
    };
    const list = div().flex_1().min_h(0).relative().on_mouse_down("left", () => this.kb.focus())
      .child(v_virtual_list("cmp-files", files.length, ROW.big, (i) => files[i]?.path ?? String(i), (range) => files.slice(range.start, range.end).map((f, n) => row(f, range.start + n)))
        .on_item_click((key, cx) => { const f = files.find((x) => x.path === key); if (f) this.select(f, cx); })
        .track_scroll(this.scroll).absolute().inset_0())
      .child(Scrollbar.vertical("cmp-files").absolute().inset_0());
    const left = v_flex().size_full().bg(t.surface).track_focus(this.kb)
      .on_key_down(listKeys(this.list, () => (this.files ?? []).length, { onEnter: (i, cx) => this.select(this.files[i], cx), onMove: (i, cx) => { this.scroll.scroll_to_item(i); this.select(this.files[i], cx); } }))
      .child(div().relative().flex_none().mb(6).child(head).child(div().absolute().bottom(0).left(0).right(0).child(u.progress(this.loading))))
      .child(this.error ? u.state({ kind: "error", title: "Could not compare", body: this.error, retry: (cx) => { cx.spawn(async (cx) => this.load(cx)); } })
        : !this.files ? u.state({ kind: "loading", title: "Comparing…" })
        : !files.length ? u.state({ icon: "check", title: `Nothing differs from ${this.base}` }) : list);
    const right = this.diff ? this.diff.render(cx) : div().size_full().bg(t.background).flex().child(u.state({ kind: this.loading ? "loading" : "empty", title: this.loading ? "Loading…" : "Pick a file." }));
    return div().id("compare-tab").size_full().bg(t.background).text_color(t.foreground).text_size(TYPE.body)
      .child(u.split("cmp-split", this.st, left, right, { min: 240, max: 720 }));
  }
}
