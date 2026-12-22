import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, agents, run, openOverlay, theme, window, shared, setShared, layout, settings, nextCommand, notify, exec, home, readTextFile, writeTextFile } from "herdr";
import { palette, ui, mix, TYPE, RADIUS, ICO, unix, keyOf, fwd, localStore } from "./ui.js";

// Space avatar, the same as the sidebar's (mods/spaces): the colour stored in shared("space.colors"), the first letter or emoji.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
export const avatar = (s, size = 18) => {
  const c = (shared("space.colors") ?? {})[s.id] ?? "ansi6", name = s.name ?? "?";
  return h_flex().size(size).flex_none().rounded(5).bg(c.startsWith("#") ? c : MARK[c] ?? "#22a99a").items_center().justify_center()
    .text_size(10.5).font_bold().text_color("#ffffff").child(EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?"));
};

// Palette entries (mod.json) arrive here as tabs-graph.<command>.
const PANELS = { "panel-graph": "graph", "git-commit": "graph", "git-branch": "graph", "git-compare": "graph", "git-stage-all": "graph", "git-push": "graph", "panel-editor": "editor", "panel-dev": "dev", "dev-task": "dev", "panel-notes": "notes", "notes-add": "notes", "panel-api": "api" };
// Stage all and push go to the Git panel, which asks first and leaves secret-looking files out.
const GIT = { "git-pull": ["pull", "--ff-only"], "git-fetch": ["fetch", "--all", "--prune"] };
const why = (r) => { const s = `${r.stderr}\n${r.stdout}`, l = s.split("\n").find((x) => /^(fatal|error):/.test(x)) ?? s.trim().split("\n").pop();
  return /fast-forward|divergent/i.test(s) ? "Your branch and the remote have diverged: use Pull in the Git panel." : l.replace(/^(fatal|error):\s*/, "").replace(/:\/\/[^/@\s]+@/g, "://***@"); };
const KEYS = { graph: "graph", editor: "editor", dev: "dev", notes: "notes", api: "api" }; // panel → the tabs-graph.panel-<x> command bound in keys.json
const panelKey = (id) => (KEYS[id] ? keyOf(`tabs-graph.panel-${KEYS[id]}`) : "");
const STATUS = { working: "working", blocked: "waiting for you", done: "done" };

// The shown space's working folder: the focused terminal's, else any of its terminals'.
function cwd() {
  const s = spaces().find((x) => x.active);
  if (!s) return null;
  const ids = new Set(s.tabs.map((t) => t.id)), mine = panes().filter((p) => p.terminal && p.cwd && ids.has(p.tab));
  return { dir: fwd((mine.find((p) => p.focused) ?? mine[0])?.cwd ?? s.folder ?? null, s.machine), on: s.machine };
}

// Recent projects for the Projects popup: the repo root (else the folder) of the shown space, newest first.
const RECENT = () => `${home()}/.local/share/herdr-notes/recent-projects.json`;
async function remember(dir) {
  const r = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], { cwd: dir, timeout: 3000 }).catch(() => null);
  const path = fwd(r?.code === 0 ? r.stdout.trim() : dir);
  if (!path || path === fwd(home()) || path === "/") return;
  const old = await readTextFile(RECENT()).catch(() => null);
  let list = [];
  try { list = JSON.parse(old ?? "[]"); } catch { list = []; }
  if (list[0]?.path === path) return;
  const next = JSON.stringify([{ path, t: Date.now() }, ...list.filter((x) => x?.path !== path)].slice(0, 30));
  if (old === null) await unix("mkdir", ["-p", RECENT().replace(/\/[^/]+$/, "")]).catch(() => {});
  await writeTextFile(RECENT(), next, old).catch(() => {}); // stale snapshot: another write won, skip this one
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Tabs extends View {
  init(_p, cx) {
    this.store = localStore(cx);
    this.tabScroll = ScrollHandle.new(); this.shownActive = null; // keeps the active tab in view
    this.pressed = null; this.hotTab = null; this.segW = {};
    this.panels = JSON.parse(this.store.getItem("panels") ?? "{}");
    cx.spawn(async (cx) => { for (;;) { this.command(await nextCommand()); cx.notify(); } });
    // recent folders for the space switcher: checked on a beat, not while drawing
    cx.timer.every(1500, () => { const s = spaces().find((x) => x.active), here = s && !s.machine ? cwd()?.dir : null; if (here && here !== this.lastDir) { this.lastDir = here; remember(here); } });
  }

  command(c) {
    // palette entries (mod.json "…-open") only open; the keyboard shortcuts (keys.json) toggle
    const only = c.endsWith("-open");
    if (only) c = c.slice(0, -5);
    const GITCMD = { "git-commit": "commit", "git-branch": "switch-branch", "git-compare": "compare", "git-stage-all": "stage-all", "git-push": "push" };
    if (GITCMD[c]) setShared("git.command", { cmd: GITCMD[c], n: Date.now() }); // the Git panel acts on it
    // panel-* shortcuts toggle: the panel already showing closes
    const root = layout(), panel = find(root, "panel");
    if (!only && c.startsWith("panel-") && panel && !panel.hidden && find(root, "panel-body")?.active === PANELS[c]) { run("layout.hide", { id: "panel" }); return; }
    if (PANELS[c]) {
      run("layout.select", { stack: "panel-body", child: PANELS[c] }); run("layout.show", { id: "panel" });
      if (c.startsWith("panel-")) setShared("panel.focus", { id: PANELS[c], n: Date.now() }); // the panel focuses its list
      return;
    }
    // project search lives in the Explorer: flag it (the Explorer reads it when shown), then show that panel
    if (c === "find") { setShared("code-editor.find", { text: "", n: Date.now() }); run("layout.select", { stack: "panel-body", child: "editor" }); run("layout.show", { id: "panel" }); return; }
    const args = GIT[c], w = cwd();
    if (!args) return;
    if (!w?.dir) { notify({ title: "No folder", body: "Open a terminal in a git project first.", level: "warning" }); return; }
    // GIT_TERMINAL_PROMPT=0: a remote asking for a password fails instead of hanging the exec
    unix("env", ["GIT_TERMINAL_PROMPT=0", "git", ...args], { cwd: w.dir, on: w.on, timeout: 120000 })
      .then((r) => notify(r.code === 0 ? { title: `git ${args[0]} done`, level: "success", timeout: 3000 } : { title: `git ${args[0]} failed`, body: why(r), level: "error" }))
      .catch((e) => notify({ title: `git ${args[0]} failed`, body: String(e), level: "error" }));
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    this.store.setItem("panels", JSON.stringify(this.panels));
  }

  // The shown space and its ⌘ number; the popover lists every space with its number to switch.
  render() {
    const t = palette(theme()), u = ui(t, (n) => `mods/git-panel/icons/${n}.svg`);
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const act = shown.find((x) => x.active)?.id ?? null;
    if (act !== this.shownActive) { this.shownActive = act; const i = shown.findIndex((x) => x.id === act); if (i >= 0) this.tabScroll.scroll_to_item(i); }
    const here = space && !space.machine ? cwd()?.dir : null;
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action, tip) => div().id(id).size(28).flex_none().flex().items_center().justify_center().rounded(RADIUS.control).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).tooltip(tip).child(label);
    const item = (c, i) => {
      const program = panes().find(p => p.tab === c.id && p.program?.agent)?.program ?? panes().find(p => p.tab === c.id)?.program;
      const name = /^tb\d+$/.test(c.name) ? program?.name ?? "Terminal" : c.name;
      // Quiet tabs: no borders; the active one is a lifted card. The close slot is always there (shown on the
      // active or hovered tab), so hovering never changes a tab's width.
      const showX = c.active || this.hotTab === c.id;
      return h_flex().id(`tab-${c.id}`).h(28).pl(10).pr(4).gap(7).rounded(RADIUS.control).items_center().flex_none().text_size(TYPE.body)
        .when(c.active, el => el.bg(t.raised).shadow_xs()).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(c.active ? t.raised : t.hover).text_color(t.foreground))
        .on_hover((h, cx) => { const v = h ? c.id : this.hotTab === c.id ? null : this.hotTab; if (v !== this.hotTab) { this.hotTab = v; cx.notify(); } })
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(ICO.ui).text_color(t.muted) : image(program.icon).size(ICO.ui)))
        .tooltip(i < 9 && keyOf(`tab.select:${i + 1}`) ? `${name}  ${keyOf(`tab.select:${i + 1}`)}` : name)
        .child(div().max_w(this.narrow ? 110 : 180).truncate().child(c.zoomed ? `${name} Z` : name))
        // one dot per agent in the tab: working pulses in accent, waiting is warning, done is success until looked at
        .children(agents().filter(a => a.tab === c.id && STATUS[a.status]).map(a => div().id(`ag-${a.address}`).size(6).flex_none().rounded(3)
          .bg(a.status === "working" ? t.accent : a.status === "blocked" ? t.warning : t.success)
          .when(a.status === "working", el => el.loop("opacity", { from: 0.35, to: 1, period: 1200 }))
          .tooltip(`${a.pane_name ?? a.program?.name ?? "Agent"}: ${STATUS[a.status]}`)))
        .child(showX ? div().id(`close-${c.id}`).size(20).flex_none().rounded(RADIUS.control).flex().items_center().justify_center().text_color(t.dim).hover(s => s.bg(c.active ? t.hover : mix(t.hover, t.foreground, 0.06)).text_color(t.foreground)).tooltip(`Close tab  ${keyOf("tab.close")}`.trim()).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(ICO.inline)) : div().size(20).flex_none());
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    // Herdr's own Files and Changes panels are not part of this layout; they only show if a layout still has them.
    const has = (id) => !!body?.children?.some?.((c) => c.id === id);
    const enabled = ["graph", "editor", "dev", "notes", ...["api", "files", "changes"].filter(has)];
    this.syncPanel(space, panel, body, enabled);
    // Narrow window: panel buttons drop their labels (the tooltip keeps the name).
    const probs = Object.entries(shared("devtools.problems") ?? {}).filter(([root]) => here && (here === root || here.startsWith(`${root}/`))).sort((a, b) => b[0].length - a[0].length)[0]?.[1];
    const bad = id => id === "dev" && !!probs && probs.errors + probs.warnings > 0;
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      const probTip = bad(id) ? ` · ${probs.errors} errors, ${probs.warnings} warnings` : "";
      // a segment of the shared segmented control (ui.js tabs): the open panel is the raised pill
      // the open one sits on the sliding pill drawn behind the group (below); each segment reports its width for it
      return h_flex().id(`panel-${id}`).h(28).when(this.narrow, el => bad(id) ? el.px(6) : el.w(28)).when(!this.narrow, el => el.px(9)).gap(6).flex_none().items_center().justify_center().rounded(RADIUS.control).tooltip(`${on ? `Hide ${label}` : label}${panelKey(id) ? `  ${panelKey(id)}` : ""}${probTip}`)
        .text_size(TYPE.body).font_medium().text_color(on ? t.accent : t.muted)
        .when(!on, el => el.hover(s => s.text_color(t.foreground).bg(t.hover))).when(on, el => el.hover(s => s.text_color(t.accent))).on_mouse_down("left", stop)
        .on_size_change((z, cx) => { const w = z.width / (settings().zoom || 1); if (Math.abs((this.segW[id] ?? 0) - w) > 0.5) { this.segW[id] = w; cx.notify(); } })
        .on_click(() => {
          if (on) run("layout.hide", { id: "panel" });
          else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
        }).child(svg(icon).size(ICO.ui)).when(!this.narrow, (el) => el.child(label))
        // Dev: what the last Problems check found here, glyph + count so colour is not the only signal
        .when(bad(id), (el) => el.child(h_flex().flex_none().gap(3).items_center().text_size(TYPE.meta).text_color(t.muted)
          .when(probs.errors > 0, (b) => b.child(u.sev("error", ICO.inline)).child(String(probs.errors)))
          .when(probs.warnings > 0, (b) => b.child(u.sev("warning", ICO.inline)).child(String(probs.warnings)))));
    };
    const tool = (id, icon, tip, action) => div().id(id).size(28).flex_none().flex().items_center().justify_center().rounded(RADIUS.control).text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_mouse_down("left", stop).on_click(action).child(svg(icon).size(ICO.ui));
    // where the open panel's segment is, from the measured widths (gap 2 between segments)
    const order = ["files", "changes", "graph", "editor", "dev", "notes", "api"].filter((id) => ["graph", "editor", "dev", "notes"].includes(id) || enabled.includes(id));
    const openId = panel && !panel.hidden ? body?.active : null, at = order.indexOf(openId);
    const pill = at >= 0 && order.slice(0, at + 1).every((id) => this.segW[id]) ? { left: order.slice(0, at).reduce((a, id) => a + this.segW[id] + 2, 0), width: this.segW[openId] } : null;
    return h_flex().id("tabs-root").size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_size_change((z, cx) => { const n = z.width / (settings().zoom || 1) < 900; if (n !== this.narrow) { this.narrow = n; cx.notify(); } })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
      // The shown space as a picker, like an editor's project name: opens Projects right under itself.
      .child(h_flex().id("project").h(28).pl(5).pr(7).gap(7).flex_none().items_center().rounded(RADIUS.control).text_size(TYPE.body).text_color(t.foreground)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", (e, cx) => { stop(e, cx); const p = e.position, l = e.local_position; this.under = e.bounds ? { x: e.bounds.x, y: e.bounds.y + e.bounds.height + 4 } : l ? { x: p.x - l.x, y: p.y - l.y + 32 } : p; }).tooltip(`Switch space  ${keyOf("mod.open:projects")}`.trim())
        .on_click(() => openOverlay({ mod: "projects", kind: "popup", width: 460, height: 420, at: this.under ?? "pointer" }))
        .child(space ? avatar(space) : svg("mods/projects/icons/folder.svg").size(ICO.ui).text_color(t.dim))
        .child(div().max_w(this.narrow ? 120 : 200).truncate().font_semibold().child(space?.name ?? "No space"))
        .when(!this.narrow && !!space?.branch, el => el.child(div().max_w(140).truncate().text_color(t.dim).child(space.branch)))
        .child(svg("mods/tabs-graph/icons/chevron-down.svg").size(ICO.inline).text_color(t.dim)))
      .child(div().w(1).h(16).mx(8).flex_none().bg(t.border))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scroll().track_scroll(this.tabScroll)
        // when the strip gets narrower (panel buttons grow, window resized) the active tab is brought back into view
        .on_size_change((z, cx) => { if (Math.abs(z.width - (this.stripW ?? 0)) > 1) { this.stripW = z.width; this.shownActive = null; cx.notify(); } }).children(shown.map(item)))
      .child(div().w(6).flex_none())
      .child(tool("tab-new", "mods/notes/icons/plus.svg", keyOf("tab.new") ? `New tab…  (${keyOf("tab.new")}: terminal)` : "New tab…", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      .child(div().w(8).flex_none())
      .child(tool("qo", "mods/quick-open/icons/search.svg", `Go to file  ${keyOf("mod.open:quick-open")}`.trim(), () => run("mod.open", { name: "quick-open" })))
      .child(tool("sc", "mods/notes/icons/notes.svg", `Scratch notes  ${keyOf("mod.open:scratch")}`.trim(), () => run("mod.open", { name: "scratch" })))
      .child(div().w(12).flex_none())
      // One segmented switch for the right panel (ui.js tabs look); clicking the open one hides the panel.
      .child(h_flex().relative().flex_none().gap(2).items_center()
        // the active pill slides between segments (left/width animate); hidden until widths are measured
        .when(pill !== null, el => el.child(div().id("panel-pill").absolute().top(0).h(28).left(pill.left).w(pill.width).rounded(RADIUS.control)
          .bg(mix(t.chrome ?? t.surface, t.accent, 0.18)).transition("left", { duration: 160 }).transition("width", { duration: 160 })))
        .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .child(panelButton("graph", "Git", "mods/git-panel/graph.svg"))
        .child(panelButton("editor", "Explorer", "mods/code-editor/file.svg"))
        .child(panelButton("dev", "Dev", "mods/devtools/icons/terminal.svg"))
        .child(panelButton("notes", "Notes", "mods/notes/icons/notes.svg"))
        .when(enabled.includes("api"), el => el.child(panelButton("api", "API", "mods/api-docs/icons/api.svg"))))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs-graph/win-min.svg").size(16) : "−", () => run("window.minimize"), "Minimize"))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs-graph/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize"), w.maximized ? "Restore" : "Maximize"))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs-graph/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"), "Close window")));
  }
}
