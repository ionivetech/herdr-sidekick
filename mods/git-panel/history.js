import { div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { exec, panes, spaces, run, theme, settings } from "herdr";
import { palette, ui, splitState, listKeys, GT, TYPE, ROW, localStore } from "./ui.js";
import { ICON, baseName, readHistory } from "./lib.js";
import { graphKit, avatar } from "./graph.js";
import { CommitTab } from "./commit.js";

// The History, big: every commit with its graph on the left, the picked commit on the right (a CommitTab:
// message, files, and the picked file's diff). Opened from ⤢ in the Git panel's History.
// spec: { root, on, hash? (the commit to start on) }

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false"];
const STEP = 300, MORE = { more: true };
const tabName = (root) => `History · ${baseName(root)}`;

export function openHistory(root, on, hash) {
  const name = tabName(root);
  const tab = spaces().flatMap((s) => s.tabs ?? []).find((t) => t.name === name && panes().some((p) => p.tab === t.id && p.mod === "git-panel"));
  if (tab) run("tab.select", { id: tab.id }); else run("tab.new", { name, mod: "git-panel", props: { history: { root, on: on ?? null, hash: hash ?? null } } });
}

export class HistoryTab {
  init(cx, p) {
    this.store = localStore(cx);
    this.root = p.history.root; this.on = p.history.on ?? null; this.want = p.history.hash ?? null;
    this.commits = null; this.limit = STEP; this.error = null; this.loading = true; this.detail = null; this.detailHash = null; this.w = 0;
    this.st = splitState(this.store, "history", 440); this.kb = cx.focus_handle(); this.list = { sel: null }; this.scroll = VirtualListScrollHandle.new();
    cx.spawn(async (cx) => this.load(cx));
  }

  git(args) { return exec("git", ["-c", "core.fsmonitor=false", ...READ, ...args], { cwd: this.root, on: this.on, timeout: 30000 }).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) })); }

  async load(cx) {
    this.loading = true; cx.notify();
    const c = await readHistory((a) => this.git(a), this.limit);
    this.loading = false;
    if (!c) { this.error = "Could not read the history (is this still a git repo?)"; cx.notify(); return; }
    this.error = null; this.commits = c;
    const keep = this.detailHash ?? this.want; this.want = null;
    if (c.length) this.select(Math.max(0, c.findIndex((x) => x.hash === keep)), cx);
    cx.notify();
  }

  // The right side follows the selection (click or ↑↓).
  select(i, cx) {
    const c = this.commits?.[i];
    if (!c) return;
    this.list.sel = i;
    if (this.detailHash === c.hash) return;
    this.detailHash = c.hash; this.detail = new CommitTab();
    this.detail.init(cx, { store: this.store, commit: { root: this.root, on: this.on, kind: "commit", ref: c.hash, subject: c.subject, author: c.author, when: c.when } });
    cx.notify();
  }

  more(cx) { this.limit += STEP; cx.spawn(async (cx) => this.load(cx)); }

  render(cx) {
    const t = palette(theme()), u = ui(t, ICON), all = this.commits ?? [], H = ROW.big;
    const items = all.length >= this.limit ? [...all, MORE] : all;
    const gk = graphKit(t, u, all, H), focused = this.kb.is_focused();
    const row = (c, i) => {
      const on = this.list.sel === i;
      if (c === MORE) return u.sel(h_flex().id("hs-more").h(H).px(GT - 6).items_center().cursor_pointer(), on, focused).child(div().text_size(TYPE.meta).text_color(t.accent).child("Load older commits"));
      const head = c.refs.some((r) => r.startsWith("HEAD"));
      return u.sel(h_flex().id(`hs-${i}`).h(H).pl(2).pr(10).gap(8).items_center().cursor_pointer().hover((s) => s.bg(u.rowSel)), on, focused)
        .tooltip(`${c.subject}\n${c.author} · ${c.when} ago · ${c.short}`)
        .child(gk.cell(c)).children(gk.refs(c, 2))
        .child(div().flex_1().min_w(60).truncate().text_color(head || on ? t.foreground : t.muted).when(on, (el) => el.font_medium()).child(c.subject))
        .child(avatar(t, c.author, 16))
        .child(div().flex_none().w(28).text_right().text_size(TYPE.meta).text_color(t.dim).child(c.when));
    };
    const header = u.header({
      title: div().min_w(0).truncate().text_size(TYPE.tab).child("History"), id: "hs-hdr", tip: this.root,
      subtitle: this.commits ? `${baseName(this.root)} · ${all.length}${items.length > all.length ? "+" : ""} commits, every branch` : "Loading…",
      actions: [u.iconButton("hs-refresh", "refresh", (cx) => cx.spawn(async (cx) => this.load(cx)), { tip: "Read the history again", loading: this.loading })],
    });
    const list = div().flex_1().min_h(0).relative().on_mouse_down("left", () => this.kb.focus())
      .child(v_virtual_list("hs-rows", items.length, H, (i) => String(i), (range) => items.slice(range.start, range.end).map((c, n) => row(c, range.start + n)))
        .on_item_click((key, cx) => { const i = +key; if (items[i] === MORE) this.more(cx); else this.select(i, cx); })
        .track_scroll(this.scroll).absolute().inset_0())
      .child(Scrollbar.vertical("hs-rows").absolute().inset_0());
    const left = v_flex().size_full().bg(t.surface).track_focus(this.kb)
      .on_key_down(listKeys(this.list, () => items.length, {
        onEnter: (i, cx) => { if (items[i] === MORE) this.more(cx); else this.select(i, cx); },
        onMove: (i, cx) => { this.scroll.scroll_to_item(i); if (items[i] !== MORE) this.select(i, cx); },
      }))
      .child(div().relative().flex_none().mb(6).child(header).child(div().absolute().bottom(0).left(0).right(0).child(u.progress(this.loading))))
      .child(this.error ? u.state({ kind: "error", title: "Could not read the history", body: this.error, retry: (cx) => cx.spawn(async (cx) => this.load(cx)) })
        : !this.commits ? u.state({ kind: "loading", title: "Reading the history…" })
        : !all.length ? u.state({ icon: "branch", title: "No commits yet" }) : list);
    const right = this.detail ? this.detail.render(cx) : div().size_full().bg(t.background).flex().child(u.state({ kind: this.loading ? "loading" : "empty", title: this.loading ? "Loading…" : "Pick a commit." }));
    // B9: the list gives way to the commit and its diff in a narrow tab
    const max = this.w ? Math.max(280, Math.round(this.w * 0.55)) : 900;
    if (this.w && this.w < 1200) this.st.w = Math.min(this.st.w, Math.max(280, Math.round(this.w * 0.36)));
    return div().id("history-tab").size_full().min_w(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(TYPE.body)
      .on_size_change((z, cx) => { const w = z.width / (settings().zoom || 1); if (Math.abs(w - this.w) > 20) { this.w = w; cx.notify(); } })
      .child(u.split("hs-split", this.st, left, right, { min: 280, max }));
  }
}
