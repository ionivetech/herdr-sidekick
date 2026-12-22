// Space switcher, like an editor's "open recent": pinned folders, open spaces and recent folders.
// A click goes to the space that already shows that folder, else opens a new space there.
// Recent folders are recorded by the top bar (tabs-graph) whenever the shown space or its folder changes.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { theme, props, closeOverlay, spaces, panes, run, exec, home, readTextFile, writeTextFile, pickFolder, notify, shared } from "herdr";
import { ui, mix, palette, TYPE, RADIUS, shx, unix, fwd } from "./ui.js";

// Space avatar, the same as the sidebar's (mods/spaces) and the top bar's: stored colour, first letter or emoji.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
const avatar = (id, name) => {
  const c = (shared("space.colors") ?? {})[id] ?? "ansi6";
  return h_flex().size(18).flex_none().rounded(5).bg(c.startsWith("#") ? c : MARK[c] ?? "#22a99a").items_center().justify_center()
    .text_size(10.5).font_bold().text_color("#ffffff").child(EMOJI.exec(name ?? "")?.[0] ?? ([...(name ?? "?")][0]?.toUpperCase() ?? "?"));
};

const DIR = () => `${home()}/.local/share/herdr-notes`;
export const RECENT = () => `${DIR()}/recent-projects.json`;
const PINS = () => `${DIR()}/pinned-spaces.json`;
const tilde = (p) => { const h = fwd(home()); return p === h || p.startsWith(h + "/") ? `~${p.slice(h.length)}` : p; };
const isAbs = (p) => /^(\/|[A-Za-z]:\/)/.test(p);
const folderOf = (s) => fwd(s.folder) || fwd(home());
const base = (p) => p.replace(/\/+$/, "").split("/").pop() || p;

async function readJson(path) {
  const text = await readTextFile(path).catch(() => null);
  try { return { text, list: JSON.parse(text ?? "[]") }; } catch { return { text, list: [] }; }
}

// Read, change, write only if nobody wrote in between (the top bar writes recent too); one retry.
async function editJson(path, change) {
  for (let i = 0; i < 2; i++) {
    const { text, list } = await readJson(path);
    if (text === null) await unix("mkdir", ["-p", DIR()]).catch(() => {});
    try { await writeTextFile(path, JSON.stringify(change(Array.isArray(list) ? list : [])), text); return true; } catch { /* stale: read again */ }
  }
  return false;
}

// Goes to the space showing this folder (its own folder, or a terminal inside it), else opens one.
export function openFolder(path) {
  const all = spaces(), ps = panes();
  const hit = all.find((s) => !s.machine && fwd(s.folder) === path)
    ?? all.find((s) => !s.machine && ps.some((p) => p.terminal && p.cwd && (fwd(p.cwd) === path || fwd(p.cwd).startsWith(`${path}/`)) && s.tabs.some((t) => t.id === p.tab)));
  if (hit) run("space.select", { id: hit.id }); else run("space.new", { folder: path });
}

export default class Projects extends View {
  init(_p, cx) {
    this.q = ""; this.at = null; this.recent = null; this.pins = []; this.hot = null;
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Search spaces or paste a path…" });
    this.input.on("change", (_e, cx) => { this.q = this.input.value(); this.at = null; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.enter(cx));
    this.input.focus(); cx.timer.after(400, () => this.input.focus());
    cx.spawn(async (cx) => { await this.load(); cx.notify(); });
  }

  // Recent and pinned folders, only those that still exist.
  async load() {
    const [rec, pin] = await Promise.all([readJson(RECENT()), readJson(PINS())]);
    const paths = (l) => (Array.isArray(l) ? l : []).map((r) => (typeof r === "string" ? r : r?.path)).filter((p) => typeof p === "string").map((p) => fwd(p)).filter(isAbs);
    const all = [...new Set([...paths(rec.list), ...paths(pin.list)])];
    const r = all.length ? await shx(["-c", 'for d; do [ -d "$d" ] && printf "%s\\n" "$d"; done; true', "_", ...all], { timeout: 5000 }).catch(() => null) : null;
    const live = new Set((r?.stdout ?? "").split("\n").filter(Boolean).map((p) => fwd(p.trim())));
    this.recent = paths(rec.list).filter((p) => live.has(p));
    this.pins = paths(pin.list).filter((p) => live.has(p));
  }

  // Flat list of { head } section titles and selectable rows.
  rows() {
    const words = this.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const match = (r) => words.every((w) => `${r.name} ${r.path}`.toLowerCase().includes(w));
    const seen = new Set(), out = [];
    const section = (head, items) => {
      const hits = items.filter((r) => r.path && !seen.has(r.path) && match(r));
      hits.forEach((r) => seen.add(r.path));
      if (hits.length) out.push({ head }, ...hits);
    };
    const local = spaces().filter((s) => !s.machine), pinned = new Set(this.pins);
    const space = (s) => ({ kind: "space", id: s.id, path: folderOf(s), name: s.name, sub: [s.branch, tilde(folderOf(s))].filter(Boolean).join(" · "), on: s.active, pinned: pinned.has(folderOf(s)) });
    const folder = (p, recent) => ({ kind: "folder", path: p, name: base(p), sub: tilde(p), pinned: pinned.has(p), recent });
    section("Pinned", this.pins.map((p) => { const s = local.find((x) => folderOf(x) === p); return s ? space(s) : folder(p, false); }));
    section("Open spaces", local.map(space));
    section("Recent", (this.recent ?? []).map((p) => folder(p, true)));
    const typed = this.q.trim();
    if (/^([~/]|[A-Za-z]:[\\/])/.test(typed)) out.push({ head: "Path" }, { kind: "path", path: fwd(typed.replace(/^~(?=[\\/]|$)/, home())), name: `Open ${typed}`, sub: "as a new space" });
    out.push({ head: "" }, { kind: "pick", path: null, name: "Open folder…", sub: "choose with the system picker" });
    return out;
  }

  close() { closeOverlay(props().overlay); }

  async go(r) {
    if (!r) return;
    if (r.kind === "space") { this.close(); return run("space.select", { id: r.id }); }
    if (r.kind === "folder") { this.close(); return openFolder(r.path); }
    if (r.kind === "path") {
      const ok = await unix("test", ["-d", r.path]).then((x) => x.code === 0).catch(() => false);
      if (!ok) return notify({ title: "No such folder", body: tilde(r.path), level: "warning" });
      this.close(); return openFolder(r.path.replace(/\/+$/, "") || "/");
    }
    if (r.kind === "pick") {
      const p = await pickFolder({ prompt: "Open as a new space" }).catch(() => null);
      if (p) { this.close(); openFolder(p); }
    }
  }

  enter(cx) {
    const pick = this.rows().filter((r) => !("head" in r));
    cx.spawn(async () => this.go(pick[this.at]));
  }

  togglePin(r, cx) {
    const on = !r.pinned;
    this.pins = on ? [r.path, ...this.pins] : this.pins.filter((p) => p !== r.path);
    cx.notify();
    cx.spawn(async () => editJson(PINS(), (l) => (on ? [r.path, ...l.filter((p) => p !== r.path)] : l.filter((p) => p !== r.path))));
  }

  // Herdr itself asks before a space with something running goes; a recent folder just leaves the list.
  remove(r, cx) {
    if (r.kind === "space") return run("space.close", { id: r.id });
    this.recent = this.recent.filter((p) => p !== r.path); cx.notify();
    cx.spawn(async () => editJson(RECENT(), (l) => l.filter((x) => (x?.path ?? x) !== r.path)));
  }

  render() {
    const t = palette(theme()), u = ui(t, (n) => `mods/projects/icons/${n}.svg`), all = this.rows();
    const pickable = all.filter((r) => !("head" in r));
    // Opens on the shown space; typing starts again at the first hit.
    if (this.at === null) this.at = this.q.trim() ? 0 : Math.max(0, pickable.findIndex((r) => r.on));
    this.at = Math.max(0, Math.min(this.at, pickable.length - 1));
    const sel = u.rowSel, line = u.line;
    // selected row: neutral fill + a 2 px accent bar on the left
    const bar = () => div().absolute().left(0).top(10).w(2).h(16).rounded(1).bg(t.accent);
    const list = v_flex().id("pj-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).px(6).py(4);
    const childOf = []; // pickable index -> child index, for scrolling the selection into view
    const foot = v_flex().flex_none().px(6).py(4); // "Open folder…" stays put under the scrolling list
    let i = -1, k = 0;
    all.forEach((r) => {
      if ("head" in r) {
        if (r.head) { list.child(u.section(r.head, { id: `pj-h-${k}` }).px(10).mt(4)); k++; }
        return;
      }
      const n = ++i, on = n === this.at, id = `pj-${n}`, show = on || this.hot === id;
      const canPin = r.kind === "space" || r.kind === "folder", canRemove = r.kind === "space" || r.recent;
      if (r.kind !== "pick") childOf[n] = k++;
      (r.kind === "pick" ? foot : list).child(h_flex().id(id).relative().flex_none().h(36).pl(10).pr(6).gap(10).items_center().rounded(RADIUS.control).cursor_pointer().when(on, (el) => el.bg(sel)).hover((x) => x.bg(on ? sel : t.hover))
        .on_hover((h, cx) => { if (h) this.hot = id; else if (this.hot === id) this.hot = null; cx.notify(); })
        .on_click((_e, cx) => { this.at = n; cx.spawn(async () => this.go(r)); })
        .when(on, (el) => el.child(bar()))
        // open spaces wear their avatar; folders (recent, pinned, typed) keep the folder icon
        .child(r.kind === "space" ? avatar(r.id, r.name) : u.ico(r.kind === "pick" || r.kind === "path" ? "plus" : "folder", 14).text_color(r.kind === "pick" ? t.accent : t.dim))
        .child(div().flex_none().max_w(200).truncate().font_medium().text_color(r.kind === "pick" ? t.accent : t.foreground).child(r.name))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(r.sub ?? ""))
        .when(!!r.on, (el) => el.child(u.ico("check", 13).text_color(t.accent)))
        // pinned rows keep their pin visible; the other actions show on hover or selection
        .when(canPin && (show || r.pinned), (el) => el.child(u.iconButton(`${id}-pin`, "pin", (cx) => this.togglePin(r, cx), { tip: r.pinned ? "Unpin" : "Pin to top", active: r.pinned })))
        .when(canRemove && show, (el) => el.child(u.iconButton(`${id}-x`, "x", (cx) => this.remove(r, cx), { tip: r.kind === "space" ? "Close space" : "Remove from recent" }))));
    });
    const hint = (k, label) => h_flex().gap(6).items_center().child(u.kbd(k)).child(label);
    // Popup chrome shared with Go to file and Scratch: 52 px input header, hairline, list, 32 px hint footer.
    return v_flex().id("pj").size_full().bg(t.surface).text_color(t.foreground).text_size(TYPE.title).rounded(RADIUS.card + 2).overflow_hidden()
      .on_key_down((e, cx) => {
        const k = e.keystroke, n = pickable.length;
        if (k === "escape") return this.close();
        if (!n) return;
        if (k === "down") this.at = (this.at + 1) % n; else if (k === "up") this.at = (this.at + n - 1) % n; else return;
        if (childOf[this.at] != null) this.scroll.scroll_to_item(childOf[this.at]); cx.notify();
      })
      .child(h_flex().flex_none().h(52).pl(16).pr(10).gap(10).items_center()
        .child(u.ico("search", 16).text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(TYPE.tab).text_color(t.foreground)))
      .child(div().flex_none().h(1).bg(line))
      .child(this.recent === null ? u.state({ kind: "loading", title: "Loading spaces…" }) : list)
      .child(div().flex_none().h(1).bg(line)).child(foot)
      .child(h_flex().flex_none().h(32).px(16).gap(16).items_center().bg(mix(t.surface, t.foreground, 0.03)).text_size(TYPE.meta).text_color(t.dim)
        .child(hint("↵", "open")).child(hint("↑↓", "move")).child(hint("~/path", "open a folder")).child(hint("esc", "close")));
  }
}
