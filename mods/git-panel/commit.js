import { div, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { exec, panes, spaces, run, theme, notify } from "herdr";
import { DiffTab } from "./diff.js";
import { palette, ui, splitState, listKeys, GT, TYPE, ROW, ICO } from "./ui.js";
import { ICON, baseName, fileIcon } from "./lib.js";

// A commit or a stash in its own big tab, opened from the Git panel's History or Stashed list:
// message and changed files on the left, the picked file's diff on the right (an embedded DiffTab).
// spec: { root, on, kind: "commit" | "stash", ref (the commit or stash hash), title?, subject, author?, when }

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false"];
const SEP = "\x1f";
const msgOf = (r) => (r.stderr || r.stdout || `git exited ${r.code}`).trim().split("\n").slice(-4).join("\n");
const DONE = { "Checking out": "Checked out", "Cherry-picking": "Cherry-picked", Reverting: "Reverted" };
const label = (s) => (s.kind === "commit" ? s.ref.slice(0, 7) : s.title ?? "stash");
const tabName = (s) => { const sub = s.subject ?? ""; return `${label(s)} · ${sub.length > 40 ? `${sub.slice(0, 39)}…` : sub}`; };

// Opens the commit as a tab, or selects the tab that already shows it.
export function openCommit(spec) {
  const name = tabName(spec);
  const tab = spaces().flatMap((s) => s.tabs ?? []).find((t) => t.name === name && panes().some((p) => p.tab === t.id && p.mod === "git-panel"));
  if (tab) run("tab.select", { id: tab.id }); else run("tab.new", { name, mod: "git-panel", props: { commit: spec } });
}

export class CommitTab {
  init(cx, p) {
    this.s = p.commit; this.files = null; this.error = null; this.note = null; this.busy = null; this.menu = false;
    this.diff = null; this.diffPath = null; this.list = { sel: null };
    this.st = splitState("commit", 360); this.kb = cx.focus_handle(); this.scroll = VirtualListScrollHandle.new();
    cx.spawn(async (cx) => this.load(cx));
  }

  git(args, read = true) {
    return exec("git", ["-c", "core.fsmonitor=false", ...(read ? READ : []), ...args], { cwd: this.s.root, on: this.s.on, timeout: 30000 }).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
  }

  // Who/when/message and the files it changed, with +/− counts.
  async load(cx) {
    const s = this.s;
    this.files = null; this.error = null; cx.notify();
    try {
      let base = s.kind === "stash" ? `${s.ref}^1` : null;
      if (s.kind === "commit") {
        const [meta, par] = await Promise.all([this.git(["show", "-s", `--format=%H${SEP}%an${SEP}%aI${SEP}%B`, s.ref]), this.git(["rev-list", "--parents", "-n", "1", s.ref])]);
        if (meta.code === 0) { const [h, a, d, ...b] = meta.stdout.split(SEP); this.full = h; this.author = a; this.date = d?.replace("T", " ").slice(0, 16); this.message = b.join(SEP).trim(); }
        base = par.stdout.trim().split(/\s+/)[1] ?? (await this.git(["hash-object", "-t", "tree", "/dev/null"], false)).stdout.trim(); // a root commit: against the empty tree
      }
      const [ns, nm] = await Promise.all([
        // -z: names with quotes, backslashes or tabs come through raw instead of C-quoted
        this.git(["diff", "--no-renames", "-z", "--name-status", base, s.ref]),
        this.git(["diff", "--no-renames", "-z", "--numstat", base, s.ref]),
      ]);
      if (ns.code !== 0) throw new Error(msgOf(ns));
      const counts = new Map(nm.stdout.split("\0").filter(Boolean).map((l) => { const [a, d, ...p] = l.split("\t"); return [p.join("\t"), { add: a === "-" ? null : +a, del: d === "-" ? null : +d }]; }));
      this.base = base;
      const parts = ns.stdout.split("\0"), files = [];
      for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) files.push({ status: parts[i][0], path: parts[i + 1], ...(counts.get(parts[i + 1]) ?? {}) });
      this.files = files;
      if (files.length) this.select(0, cx);
    } catch (e) { this.error = String(e?.message ?? e); this.files = []; }
    cx.notify();
  }

  select(i, cx) {
    const f = this.files?.[i];
    if (!f) return;
    this.list.sel = i;
    if (this.diffPath === f.path) return;
    const s = this.s;
    this.diffPath = f.path; this.diff = new DiffTab();
    this.diff.init(cx, { embedded: true, diff: { root: s.root, on: s.on, kind: s.kind, ref: s.ref, base: this.base, path: f.path, status: f.status, label: label(s), title: `${baseName(f.path)} · ${label(s)}` } });
    cx.notify();
  }

  act(name, args, cx) {
    if (this.busy) return;
    this.busy = name; this.note = null; cx.notify();
    cx.spawn(async (cx) => {
      const r = await this.git(args, false);
      if (r.code === 0) notify({ title: `${DONE[name] ?? name} ${label(this.s)}`, level: "success", timeout: 2500 }); else this.note = msgOf(r);
      this.busy = null; cx.notify();
    });
  }

  render(cx) {
    const t = palette(theme()), u = ui(t, ICON), s = this.s, files = this.files ?? [];
    const adds = files.reduce((n, f) => n + (f.add ?? 0), 0), dels = files.reduce((n, f) => n + (f.del ?? 0), 0);
    const busy = !!this.busy, focused = this.kb.is_focused();
    const actions = s.kind !== "commit" ? [] : [
      u.iconButton("copy-hash", "copy", (cx) => { cx.write_to_clipboard(this.full || s.ref); notify({ title: "Copied", body: this.full || s.ref, level: "info", timeout: 1500 }); }, { tip: "Copy the commit hash" }),
      u.dropdown("more-commit", "more", [
        { id: "co", label: "Check out this commit", icon: "branch", disabled: busy, tip: "Look at the project as it was (detached HEAD)", onClick: (cx) => this.act("Checking out", ["switch", "--detach", s.ref], cx) },
        { id: "pick", label: "Cherry-pick onto the current branch", icon: "plus", disabled: busy, onClick: (cx) => this.act("Cherry-picking", ["cherry-pick", s.ref], cx) },
        { id: "rev", label: "Revert (new commit)", icon: "undo", disabled: busy, onClick: (cx) => this.act("Reverting", ["revert", "--no-edit", s.ref], cx) },
      ], this.menu, (o, cx) => { this.menu = o; cx.notify(); }, { tip: "More", w: 280 }),
    ];
    const header = u.header({
      title: div().min_w(0).truncate().text_size(TYPE.tab).child((this.message ?? s.subject ?? "").split("\n")[0]),
      subtitle: [this.author ?? s.author, this.date ?? s.when, label(s)].filter(Boolean).join(" · "), tip: this.full ?? s.ref, id: "cm-hdr", actions,
    });
    const body = (this.message ?? "").split("\n").slice(1).join("\n").trim();

    const row = (f, i) => {
      const slash = f.path.lastIndexOf("/"), name = f.path.slice(slash + 1), dir = slash >= 0 ? f.path.slice(0, slash) : "", on = this.list.sel === i;
      const color = f.status === "A" ? t.success : f.status === "D" ? t.danger : t.warning;
      return u.sel(h_flex().id(`cf-${f.path}`).h(ROW.big).px(GT - 6).gap(8).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), on, focused)
        .child(image(fileIcon(f.path)).size(ICO.file).flex_none())
        .child(div().flex_shrink_0().max_w("60%").truncate().when(on, (el) => el.font_medium()).child(name))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(dir))
        .when(f.add > 0, (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.success).child(`+${f.add}`)))
        .when(f.del > 0, (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.danger).child(`−${f.del}`)))
        .child(div().flex_none().w(14).text_center().font_medium().text_size(TYPE.meta).text_color(color).child(f.status));
    };
    const list = this.files === null ? u.state({ kind: "loading", title: "Reading the commit…" })
      : this.error ? u.state({ kind: "error", title: "Could not read this commit", body: this.error, retry: (cx) => { cx.spawn(async (cx) => this.load(cx)); } })
      : !files.length ? u.state({ title: "No file changes", body: "An empty or merge commit." })
      : div().flex_1().min_h(0).relative()
        .on_mouse_down("left", () => this.kb.focus())
        .child(v_virtual_list("cm-files", files.length, ROW.big, (i) => files[i]?.path ?? String(i), (range) => files.slice(range.start, range.end).map((f, n) => row(f, range.start + n)))
          .on_item_click((key, cx) => this.select(files.findIndex((f) => f.path === key), cx))
          .track_scroll(this.scroll).absolute().inset_0())
        .child(Scrollbar.vertical("cm-files").absolute().inset_0());

    const left = v_flex().size_full().bg(t.surface).track_focus(this.kb)
      .on_key_down(listKeys(this.list, () => files.length, { onEnter: (i, cx) => this.select(i, cx), onMove: (i, cx) => { this.scroll.scroll_to_item(i); this.select(i, cx); } }))
      .child(div().relative().flex_none().mb(6).child(header).child(div().absolute().bottom(0).left(0).right(0).child(u.progress(busy))))
      .when(!!this.note, (el) => el.child(div().h(8).flex_none()).child(u.banner("danger", this.note, [u.iconButton("cm-note-x", "close", (cx) => { this.note = null; cx.notify(); }, { tip: "Dismiss" })], { id: "cm-note" })))
      .when(!!body, (el) => el.child(div().id("cm-msg").flex_none().max_h(160).px(GT).pb(10).overflow_y_scrollbar()
        .child(div().text_size(TYPE.body).text_color(t.muted).whitespace_normal().child(body))))
      .when(files.length > 0, (el) => el.child(u.section("Files", { count: files.length, action: h_flex().gap(6)
        .child(div().text_size(TYPE.meta).text_color(t.success).child(`+${adds}`)).child(div().text_size(TYPE.meta).text_color(t.danger).child(`−${dels}`)) })))
      .child(list);
    const right = this.diff ? this.diff.render(cx) : div().size_full().bg(t.background);
    return div().id("commit-tab").size_full().bg(t.background).text_color(t.foreground).text_size(TYPE.body)
      .child(u.split("cm-split", this.st, left, right, { min: 240, max: 640 }));
  }
}
