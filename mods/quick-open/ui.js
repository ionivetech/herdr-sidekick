// Sidekick design system. One copy in every mod of the workspace; edit it here
// (git-panel) and run extras/sync-from-live.sh, which copies it to the others.
//
// Principles
//   1. Quiet by default: no borders around things already grouped by space, no ALL-CAPS,
//      no badges for plain numbers. Secondary actions appear on hover or live in a ⋯ menu.
//   2. One primary action per view, in the accent colour. Everything else is neutral.
//   3. Colour means state only: green added/done, yellow modified/pending, red removed/danger.
//   4. Text in three steps: foreground (what it is), muted (what it says), dim (where/when).
//   5. Feedback for every action: a spinner where you clicked, a toast when it lands.
//
// Colour roles (palette() below; every mod renders with palette(theme()))
//   primary   filled blue: the ONE main action of a view (Commit, Save, New note). Text on it: white.
//   secondary neutral soft fill, foreground text: other buttons.
//   ghost     no fill, muted text → foreground on hover: icon buttons, row actions.
//   accent    blue text: links, selected tab underline, focus. Same hue as primary, lighter on dark.
//   ai        violet: everything an agent/AI does (sparkle, review agent changes, send to agent).
//   success / warning / danger / info: state only (added, modified, removed, running).
//   Text on any filled colour is picked by contrast (onColor), never guessed; all pairs ≥ 4.5:1.
//
// Tokens (use these, never a stray number)
//   type     11 meta · 12.5 body · 12 mono · 13 panel title · 15 tab title · 17 hero (doc pages only)
//            weight: medium for emphasis, semibold only for titles
//   space    4 / 8 / 12 / 16 / 24 · gutter 14 in panels, 16 in big tabs
//   rows     28 list · 24 dense/code · 32 in big tabs · controls 24 (sm) / 28 (md) · headers 50
//   radius   6 controls · 10 cards, popovers, popups
//   icons    14 UI · 16 file type · 12 inline (chevrons)
//   colour   yellow = modified or warning only; tags, read-only, counts are neutral pills.
//            A colour that means something always comes with a glyph or a word (sev(), pill()).
//
// Patterns (components below)
//   lists        listKeys(): ↑↓ Home End move, Enter opens, Esc leaves; actions show on the selected row too
//   destructive  confirm(): one click arms, the button turns red "Confirm…", the second click acts;
//                anything quick to redo instead does it at once and offers undoBar()
//   states       state(): loading / empty / error, error always with Retry
//   depth        float() for anything that floats (shadow_lg + hairline); banners shadow_xs; ONE hairline `line`
//   selection    sel(el, on, focused): inset rounded pill; accent tint while the list holds the keyboard
//   room         openBig(): ⤢ "Open in a tab" in a panel header; split(): list | detail you can drag or fold
import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { home, run, exec, window, settings, keys, shared, setShared, notify } from "herdr";

export const G = 14; // the panel's left/right gutter: everything lines up on it
export const TYPE = { meta: 11, body: 12.5, mono: 12, title: 13, tab: 15, hero: 17 };
export const GT = 16; // gutter in big tabs
export const ROW = { list: 28, dense: 24, big: 32 };
export const RADIUS = { control: 6, card: 10 };
export const ICO = { ui: 14, file: 16, inline: 12 };
// Design-system icons (severity, maximize…) live with ui.js in git-panel, so every mod can use them.
export const DS = (n) => `mods/git-panel/icons/${n}.svg`;

// localStorage that stays in this mod. Herdr picks the store at call time, and a continuation that init() started
// without first waiting on the host (await null, a cached shellKind) runs under ANOTHER mod's store, as does all
// that follows it. So: a marker tells whether the current store is ours; if not, serve reads from memory and hold
// writes for a timer registered here, which always runs as us. Call it in init(), before any await.
export function localStore(cx) {
  let me = localStorage.getItem("sk.id");
  if (!me) localStorage.setItem("sk.id", (me = `${Date.now()}.${Math.random()}`));
  const ours = () => localStorage.getItem("sk.id") === me;
  const mem = new Map(), dirty = new Set();
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); mem.set(k, localStorage.getItem(k)); }
  const flush = () => {
    if (!dirty.size || !ours()) return;
    for (const k of dirty) if (mem.has(k)) localStorage.setItem(k, mem.get(k)); else localStorage.removeItem(k);
    dirty.clear();
  };
  cx.timer.every(500, flush);
  return {
    getItem: (k) => {
      if (!ours()) return mem.get(k) ?? null;
      flush();
      const v = localStorage.getItem(k);
      if (v === null) mem.delete(k); else mem.set(k, v);
      return v;
    },
    setItem: (k, v) => { mem.set(k, String(v)); dirty.add(k); flush(); },
    removeItem: (k) => { mem.delete(k); dirty.add(k); flush(); },
  };
}

// Width of a list | detail split, remembered per key in `store` (localStore). Keep the object on the view; u.split() draws it.
export function splitState(store, key, w = 320) {
  const saved = +(store.getItem(`split:${key}`) ?? NaN);
  return { store, key, w: Number.isFinite(saved) ? saved : w, drag: false, folded: store.getItem(`split:${key}:fold`) === "1" };
}

// Keyboard for a list held on a view: `holder.sel` is the selected index (null: none yet).
// Put the returned handler on the list's root (with track_focus) or on the box that filters it.
// ↑↓ move (wrapping), Home/End jump, Enter calls onEnter(index), Esc calls onEscape. Returns true when it used the key.
export function listKeys(holder, count, { onEnter, onEscape, onMove } = {}) {
  return (e, cx) => {
    const k = e.keystroke, n = typeof count === "function" ? count() : count;
    let used = true;
    if (k === "escape") { if (onEscape) onEscape(cx); else used = false; }
    else if (!n) used = false;
    else if (k === "down") holder.sel = holder.sel == null ? 0 : (holder.sel + 1) % n;
    else if (k === "up") holder.sel = holder.sel == null ? n - 1 : (holder.sel + n - 1) % n;
    else if (k === "home") holder.sel = 0;
    else if (k === "end") holder.sel = n - 1;
    else if (k === "enter" && holder.sel != null) onEnter?.(holder.sel, cx);
    else used = false;
    if (!used) return false;
    if (k !== "enter" && k !== "escape") onMove?.(holder.sel, cx);
    cx.stop_propagation?.(); cx.notify(); return true;
  };
}

// "#rrggbb" mixed `k` of the way from base to accent; falls back to base for other formats.
export function mix(base, accent, k) {
  const rgb = (c) => (/^#[0-9a-f]{6}/i.test(c ?? "") ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : null);
  const a = rgb(base), b = rgb(accent);
  return a && b ? `#${a.map((v, i) => Math.round(v + (b[i] - v) * k).toString(16).padStart(2, "0")).join("")}` : base;
}

// WCAG relative luminance / contrast for "#rrggbb".
const lum = (h) => { const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
export const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
// Text colour for a filled background: white or ink, whichever reads better.
export const onColor = (bg) => (!/^#[0-9a-f]{6}/i.test(bg ?? "") ? "#ffffff" : contrast(bg, "#ffffff") >= contrast(bg, "#0b1220") ? "#ffffff" : "#0b1220");

// The workspace palette over Herdr's theme: Herdr keeps the neutrals (surfaces, borders, text),
// we set clear, saturated roles. Light themes get darker hues so text still passes 4.5:1.
// Roles come from the person's Herdr theme (graphite by default), never fixed hex: the panels match the
// terminals and the sidebar. primary = theme accent (one main action per view); success/warning/danger/info/ai =
// the theme's green/yellow/red/cyan/magenta. Text on a filled button is picked by contrast (onColor).
// Theme ANSI colours are often pastel; state colours are pushed to a clear, saturated version of the same hue.
const hsl = (c) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255), mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  const s = d ? d / (1 - Math.abs(2 * l - 1)) : 0, h = !d ? 0 : mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; return [h * 60, s, l]; };
const hex = (h, s, l) => { const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l), f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return `#${[0, 8, 4].map((n) => Math.round(f(n) * 255).toString(16).padStart(2, "0")).join("")}`; };
export function vivid(c, dark, bg = dark ? "#1e1e1e" : "#ffffff") {
  if (!/^#[0-9a-f]{6}/i.test(c ?? "")) return c;
  const [h, s] = hsl(c);
  // as saturated as it gets while text in it still reads (≥ 4.5:1) on the background
  let l = dark ? 0.6 : 0.42, out = hex(h, Math.max(s, 0.72), l);
  while (contrast(out, bg) < 4.5 && l > 0.15 && l < 0.85) { l += dark ? 0.02 : -0.02; out = hex(h, Math.max(s, 0.72), l); }
  return out;
}
// Code colours, one set for the file editor and every diff. Dark: One Dark Pro (VS Code): purple keywords, green strings,
// blue functions, yellow types, orange numbers, cyan operators, red variables and keys. Light: the palette's roles.
export function codeColors(t) {
  if (settings().dark !== false) return { kw: "#c678dd", str: "#98c379", com: "#7f848e", fn: "#61afef", type: "#e5c07b", num: "#d19a66", op: "#56b6c2", var: "#e06c75", prop: "#e06c75", punct: "#abb2bf" };
  return { kw: t.ai, str: t.success, com: t.dim, fn: vivid(t.ansi4, false, t.background), type: t.warning, num: t.warning, op: null, var: null, prop: t.danger, punct: null };
}

export function palette(t) {
  const bg = /^#[0-9a-f]{6}/i.test(t.surface ?? "") ? t.surface.slice(0, 7) : /^#[0-9a-f]{6}/i.test(t.background ?? "") ? t.background.slice(0, 7) : null;
  const dark = bg ? lum(bg) < 0.3 : true, v = (c) => vivid(c, dark, bg ?? undefined);
  const P = {
    primary: t.accent, accent: t.accent, ai: v(t.ansi5), success: v(t.ansi2), warning: v(t.ansi3),
    danger: v(t.ansi1), danger_fill: v(t.ansi1), info: v(t.ansi6), pink: v(t.ansi13 ?? t.ansi5),
  };
  return { ...t, ...P, on_primary: onColor(P.primary), on_danger: onColor(P.danger_fill) };
}

// Components bound to the theme and a mod's icon folder: ui(theme(), (n) => `mods/x/icons/${n}.svg`).
export function ui(t0, iconPath) {
  const t = t0.on_primary ? t0 : palette(t0);
  const tone = { accent: t.accent, success: t.success, warning: t.warning, danger: t.danger, info: t.info, ai: t.ai };
  const soft = mix(t.surface, t.foreground, 0.055); // quiet fill for fields and secondary buttons
  const softer = mix(t.surface, t.foreground, 0.1);
  // three surfaces + ONE hairline: everything else is spacing or elevation (shadow), not another grey
  const cardBg = mix(t.surface, t.foreground, 0.03), line = mix(t.surface, t.foreground, 0.085), cardLine = line;
  const onAccent = t.on_primary;
  const ico = (name, size = 14) => svg(iconPath(name)).size(size).flex_none();

  // variant: primary | secondary | ghost | danger. label null = icon-only (give `tip`).
  const button = (id, label, onClick, { variant = "secondary", size = "md", icon, loading = false, disabled = false, grow = false, tip, active = false, kbd } = {}) => {
    const h = size === "sm" ? 24 : 28, only = !label, off = disabled || loading;
    const quiet = disabled && variant === "primary"; // a primary that cannot run yet should not shout
    // danger is a filled red only when it is the confirm step ("solid"); otherwise a red-tinted secondary
    const bg = quiet ? soft : variant === "primary" ? t.primary : variant === "danger-solid" ? t.danger_fill : variant === "danger" ? soft : variant === "ghost" ? null : soft;
    const fg = quiet ? t.dim : variant === "primary" ? t.on_primary : variant === "danger-solid" ? t.on_danger : variant === "danger" ? t.danger : variant === "ghost" ? t.muted : t.foreground;
    const hov = variant === "primary" ? mix(t.primary, "#ffffff", 0.1) : variant === "danger-solid" ? mix(t.danger_fill, "#ffffff", 0.1) : variant === "danger" ? softer : softer;
    return h_flex().id(id).h(h).when(only, (el) => el.w(h)).when(!only, (el) => el.px(size === "sm" ? 9 : 12))
      .gap(6).rounded(RADIUS.control).items_center().justify_center().flex_none().text_size(size === "sm" ? TYPE.meta : TYPE.body).font_medium()
      .when(grow, (el) => el.flex_1().min_w(0))
      .when(!!bg || active, (el) => el.bg(active ? softer : bg)).text_color(active ? t.foreground : fg)
      .when(off && !quiet, (el) => el.opacity(disabled ? 0.38 : 0.8))
      .when(!off, (el) => el.cursor_pointer().hover((s) => s.bg(hov).text_color(variant === "ghost" ? t.foreground : fg)).on_click((e, cx) => { cx.stop_propagation?.(); onClick(cx, e); }))
      .when(!!tip, (el) => el.tooltip(tip))
      .when(!!icon || loading, (el) => el.child(loading ? ico("refresh", 13).spin(800) : ico(icon, size === "sm" ? 13 : 14)))
      .when(!only, (el) => el.child(div().min_w(0).truncate().child(label)))
      .when(!!kbd, (el) => el.child(div().flex_none().text_size(TYPE.meta).opacity(0.55).child(kbd)));
  };
  const iconButton = (id, icon, onClick, opts = {}) => button(id, null, onClick, { variant: "ghost", size: "sm", icon, ...opts });

  // A small text link (secondary actions inside rows and headings).
  const link = (id, label, onClick, { color, tip } = {}) => div().id(id).flex_none().text_size(TYPE.meta).font_medium().cursor_pointer()
    .text_color(color ?? t.accent).hover((s) => s.opacity(0.75)).when(!!tip, (el) => el.tooltip(tip))
    .on_click((e, cx) => { cx.stop_propagation?.(); onClick(cx, e); }).child(label);

  const dot = (color, size = 6) => div().flex_none().w(size).h(size).rounded(size / 2).bg(color);
  const kbd = (text) => div().flex_none().px(5).h(18).rounded(4).flex().items_center().bg(softer).text_size(TYPE.meta).text_color(t.dim).child(text);
  // For numbers that must stand out (ahead/behind); plain counts are just dim text (`count`).
  const badge = (text, color = t.dim) => div().flex_none().px(6).h(18).rounded(9).flex().items_center().text_size(TYPE.meta).font_medium()
    .bg(softer).text_color(color).child(text);
  const count = (n) => div().flex_none().text_size(TYPE.meta).text_color(t.dim).child(String(n));

  // Panel top: title + one dim line of context, actions on the right. `onTitle` makes the title a picker (▾).
  const header = ({ title, subtitle, tip, id = "hdr", actions = [], onTitle, titleTip, lead, titlePopover }) =>
    h_flex().flex_none().h(50).pl(G).pr(8).gap(8).items_center()
      .when(!!lead, (el) => el.child(lead))
      .child(v_flex().id(id).flex_1().min_w(0).gap(1).when(!!tip, (el) => el.tooltip(tip))
        .child((() => {
          // `titlePopover(el)` turns the title into a dropdown trigger (the popover owns the click)
          const row = h_flex().id(`${id}-t`).max_w_full().min_w(0).gap(5).items_center()
            .when(!!onTitle || !!titlePopover, (el) => el.cursor_pointer().hover((s) => s.opacity(0.75)).when(!!titleTip, (e) => e.tooltip(titleTip)))
            .when(!!onTitle, (el) => el.on_click((_e, cx) => onTitle(cx)))
            .child(div().min_w(0).truncate().font_semibold().text_size(TYPE.title).text_color(t.foreground).child(title))
            .when(!!onTitle || !!titlePopover, (el) => el.child(ico("chevron-down", 12).text_color(t.dim)));
          return titlePopover ? h_flex().w_full().min_w(0).overflow_hidden().child(titlePopover(row)) : row;
        })())
        .when(!!subtitle, (el) => el.child(div().w_full().truncate().text_size(TYPE.meta).text_color(t.dim).child(subtitle))))
      .child(h_flex().flex_none().gap(2).items_center().children(actions));

  // A hairline that becomes a pulsing accent line while something runs.
  const progress = (active) => div().flex_none().h(2).w_full().bg(active ? t.primary : t.surface)
    .when(active, (el) => el.loop("opacity", { from: 0.25, to: 1, period: 900 }));

  // Text tabs with an underline. items: [{ id, label, count?, tip? }]; `extra` sits on the right.
  // View switch: a pill group (quiet track, the active one raised). Extra icon buttons sit on the right.
  // Segmented control that fills the row: tabs share the width, so it reads the same narrow or wide;
  // labels truncate only when the panel is very narrow. Extras (icon buttons) sit on the right.
  const tabs = (items, active, onSelect, idp = "tab", extra = []) => h_flex().flex_none().px(G).pb(8).gap(6).items_center()
    .child(h_flex().flex_1().min_w(0).max_w(480).gap(2) // in a wide tab the segments stay a compact group
      .children(items.map((it) => {
        const on = it.id === active;
        return h_flex().id(`${idp}-${it.id}`).flex_1().min_w(0).h(24).px(8).gap(5).items_center().justify_center().rounded(RADIUS.control).cursor_pointer().when(!!it.tip, (el) => el.tooltip(it.tip))
          .when(on, (el) => el.bg(mix(t.surface, t.accent, 0.16))).text_size(TYPE.body).font_medium().text_color(on ? t.accent : t.muted).hover((s) => s.text_color(on ? t.accent : t.foreground).bg(on ? mix(t.surface, t.accent, 0.2) : soft))
          .on_click((_e, cx) => onSelect(it.id, cx))
          .child(div().min_w(0).truncate().child(it.label)).when(it.count > 0, (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.dim).child(String(it.count))));
      })))
    .children(extra.map((e) => e.flex_none()));
  const segmented = tabs; // old name

  // Group heading: sentence case, dim, count, an action on the right; `open` puts a fold chevron first.
  // `strong`: a heading that has to stand out from its rows (bold, foreground, the count in a pill)
  const section = (title, { count: n, action, id, onClick, open, strong } = {}) => h_flex().id(id ?? `sec-${title}`).flex_none().h(ROW.list).px(G).gap(6).items_center()
    .when(!!onClick, (el) => el.cursor_pointer().on_click((_e, cx) => onClick(cx)))
    .when(open !== undefined, (el) => el.child(ico(open ? "chevron-down" : "chevron-right", ICO.inline).text_color(t.dim)))
    .child(div().flex_none().text_size(strong ? TYPE.body : TYPE.meta).when(!!strong, (x) => x.font_semibold()).when(!strong, (x) => x.font_medium()).text_color(strong ? t.foreground : t.dim).child(String(title)))
    .when(n != null, (el) => el.child(div().text_size(TYPE.meta).text_color(t.dim).when(!!strong, (x) => x.px(6).rounded(8).bg(soft).text_color(t.muted)).child(String(n))))
    .child(div().flex_1()).when(!!action, (el) => el.child(action));

  // Nothing to show: one calm line, one hint, maybe one action.
  const empty = ({ icon, title, body, cta }) => v_flex().flex_1().min_h(0).px(28).py(36).gap(6).items_center().justify_center()
    .when(!!icon, (el) => el.child(div().mb(4).text_color(t.dim).child(ico(icon, 20))))
    .child(div().font_medium().text_size(TYPE.body).text_color(t.foreground).text_center().child(title))
    .when(!!body, (el) => el.child(div().max_w(260).text_center().whitespace_normal().text_size(TYPE.meta).text_color(t.dim).child(body)))
    .when(!!cta, (el) => el.child(div().pt(8).child(cta)));

  // A message card. kind: info | success | warning | danger. Tinted, no border.
  const banner = (kind, text, actions = [], { id = `bn-${kind}`, onClick, title } = {}) => {
    const c = tone[kind] ?? t.accent;
    // neutral card; only the dot (and a title) carry the colour
    return h_flex().id(id).flex_none().mx(G).mb(10).pl(12).pr(8).py(9).gap(10).items_center().rounded(RADIUS.card).bg(cardBg).border_1().border_color(line).shadow_xs()
      .when(!!onClick, (el) => el.cursor_pointer().on_click((_e, cx) => onClick(cx)))
      .child(dot(c, 7))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .when(!!title, (el) => el.child(div().font_semibold().text_size(TYPE.body).text_color(t.foreground).child(title)))
        .child(div().whitespace_normal().text_size(title ? TYPE.meta : TYPE.body).text_color(title ? t.muted : kind === "danger" ? c : t.foreground).child(text)))
      .children(actions);
  };

  // A borderless field on a soft fill.
  const field = (InputEl, state, { icon = "search", trailing = [], h = 30 } = {}) => h_flex().flex_none().h(h).gap(7).pl(10).pr(5).items_center()
    .rounded(RADIUS.control).bg(soft)
    .when(!!icon, (el) => el.child(ico(icon, 13).text_color(t.dim)))
    .child(InputEl.new(state).flex_1().min_w(0).h_full().text_size(TYPE.body).text_color(t.foreground))
    .children(trailing);

  // An on/off switch with its label; the knob slides.
  const toggle = (id, label, on, onFlip, { tip } = {}) => h_flex().id(id).flex_none().gap(8).items_center().cursor_pointer().text_size(TYPE.meta)
    .text_color(on ? t.foreground : t.muted).hover((s) => s.text_color(t.foreground)).when(!!tip, (el) => el.tooltip(tip))
    .on_click((_e, cx) => onFlip(cx))
    .child(div().relative().flex_none().w(26).h(16).rounded(8).bg(on ? t.primary : softer)
      .child(div().absolute().top(2).left(on ? 12 : 2).w(12).h(12).rounded(6).bg(on ? onAccent : t.muted).transition("left", { duration: 140, easing: "ease-out" })))
    .when(!!label, (el) => el.child(label));

  // Menu items: [{ id, label, icon?, hint?, on?, danger?, ai?, disabled?, tip?, onClick } | { sep: true } | { title }]
  const menuList = (id, items, close, w = 240) => v_flex().id(id).w(w).p(5).rounded(RADIUS.card).bg(t.popover ?? t.raised).border_1().border_color(line).shadow_lg()
    .children(items.map((it, i) => it.sep ? div().h(1).my(4).mx(6).bg(t.border)
      : it.title ? div().px(9).pt(6).pb(3).text_size(TYPE.meta).font_semibold().text_color(t.dim).child(it.title)
      : h_flex().id(`${id}-${it.id ?? i}`).h(ROW.list).px(9).gap(9).items_center().rounded(RADIUS.control).text_size(TYPE.body)
        .text_color(it.danger ? t.danger : t.foreground).when(!!it.disabled, (el) => el.opacity(0.38))
        .when(!it.disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { close(cx); it.onClick(cx); }))
        .when(!!it.tip, (el) => el.tooltip(it.tip))
        .child(it.icon ? ico(it.icon, 14).text_color(it.danger ? t.danger : it.ai ? t.ai : t.muted) : div().w(14))
        .child(div().flex_1().min_w(0).truncate().child(it.label))
        .when(it.on !== undefined, (el) => el.child(it.on ? ico("check", 13).text_color(t.accent) : div()))
        .when(!!it.hint, (el) => el.child(div().flex_none().text_size(TYPE.meta).text_color(t.dim).child(it.hint)))));

  // A surface pinned to its trigger (Herdr's Popover: outside click and Escape close it, kept inside the window).
  // `open`/`setOpen(v, cx)` hold the state; anchor "top_right" opens below the trigger, right edges aligned.
  const popover = (id, trigger, content, open, setOpen, { anchor = "top_right" } = {}) => Popover.new(id).anchor(anchor)
    .open(!!open).on_open_change((v, cx) => setOpen(v, cx)).trigger(trigger).content(div().pt(4).child(content));
  // A ⋯ / icon button that opens a menu right under itself.
  const dropdown = (id, icon, items, open, setOpen, { tip, w = 240, anchor = "top_right", label } = {}) =>
    popover(id, h_flex().id(`${id}-btn`).h(24).when(!label, (el) => el.w(24)).when(!!label, (el) => el.px(8).gap(5)).flex_none().rounded(RADIUS.control).items_center().justify_center().cursor_pointer()
      .bg(open ? softer : t.surface).text_color(open ? t.foreground : t.muted).hover((s) => s.bg(softer).text_color(t.foreground)).when(!!tip && !open, (el) => el.tooltip(tip))
      .child(ico(icon, 14)).when(!!label, (el) => el.child(div().text_size(TYPE.meta).font_medium().child(label))),
    menuList(`${id}-menu`, items, (cx) => setOpen(false, cx), w), open, setOpen, { anchor });

  // A group of rows on its own rounded card, so sections never run into each other.
  // A group of rows ended by a hairline divider, so sections never run into each other.
  const card = (children, { id, pad = 4 } = {}) => v_flex().when(!!id, (el) => el.id(id)).flex_none().py(pad).border_b(1).border_color(cardLine).children(children.filter(Boolean));

  // ---- patterns ------------------------------------------------------------------------------
  const dsIco = (name, size = ICO.ui) => svg(DS(name)).size(size).flex_none();
  // Severity / state glyph, so colour never carries meaning alone. kind: error | warning | info | success
  const sev = (kind, size = 13) => dsIco(kind === "error" ? "error" : kind === "warning" ? "warning" : kind === "success" ? "check" : "info", size)
    .text_color(kind === "error" ? t.danger : kind === "warning" ? t.warning : kind === "success" ? t.success : t.info);
  // A neutral label pill (tags, read-only, kinds). `color` only when it means a state.
  const pill = (text, { color, tip, id } = {}) => div().when(!!id, (el) => el.id(id)).flex_none().px(6).h(18).rounded(9).flex().items_center()
    .text_size(TYPE.meta).font_medium().bg(soft).text_color(color ?? t.muted).when(!!tip, (el) => el.tooltip(tip)).child(text);
  // The row background for a selected / hovered list row.
  const rowSel = mix(t.surface, t.foreground, 0.08);
  // A selected row is an inset rounded pill (Linear/Zed), not a full-width bar; with the keyboard on the list
  // it takes the accent tint. Use: u.sel(el, on, focused) on a row that already has its own px.
  const rowFocus = mix(t.surface, t.accent, 0.16);
  const sel = (el, on, focused = false) => el.mx(6).rounded(RADIUS.control).when(on, (x) => x.bg(focused ? rowFocus : rowSel));
  // Floating surface (popover body, hover card, find bar): one look everywhere.
  const float = (el) => el.rounded(RADIUS.card).bg(t.popover ?? t.raised).border_1().border_color(line).shadow_lg();
  // loading | empty | error in one place; errors always offer Retry.
  const state = ({ kind = "empty", icon, title, body, retry, cta }) => kind === "loading"
    ? v_flex().flex_1().min_h(0).px(28).py(36).gap(8).items_center().justify_center()
      .child(dsIco("refresh", 16).text_color(t.dim).spin(900)).child(div().text_size(TYPE.meta).text_color(t.dim).child(title ?? "Loading…"))
    : empty({ icon: kind === "error" ? null : icon, title, body, cta: kind === "error" && retry ? button("state-retry", "Retry", retry, { size: "sm", icon: "refresh" }) : cta });
  // Destructive action, one pattern everywhere: first click arms it (red "Confirm …"), the second acts.
  // `armed` / `setArmed(bool, cx)` live on the view; arming twice elsewhere disarms this one.
  const confirm = (id, label, armed, setArmed, onConfirm, { icon, tip, size = "sm" } = {}) => armed
    ? h_flex().flex_none().gap(4).items_center()
      .child(button(`${id}-yes`, `Confirm ${label.toLowerCase()}`, (cx) => { setArmed(false, cx); onConfirm(cx); }, { variant: "danger-solid", size, tip }))
      .child(iconButton(`${id}-no`, null, (cx) => setArmed(false, cx), { tip: "Cancel" }).child(dsIco("close", 12)))
    : button(id, label, (cx) => setArmed(true, cx), { variant: "danger", size, icon, tip });
  // After a quick destructive action: "<text> · Undo" (keep it ~8 s, then drop it).
  const undoBar = (text, onUndo, { id = "undo-bar" } = {}) => banner("info", text, [link(`${id}-undo`, "Undo", onUndo)], { id });
  // ⤢ for a panel header: the same view, big, as a main-area tab.
  // the big tab takes over, so the side panel closes
  const openBig = (id, onClick, tip = "Open in a tab") => button(id, null, (cx) => { onClick(cx); run("layout.hide", { id: "panel" }); }, { variant: "ghost", size: "sm", tip }).child(dsIco("maximize", 13));
  // list | detail you can drag (the bar) or fold (double-click the bar, or a header button calling st.folded = !st.folded).
  const split = (id, st, left, right, { min = 200, max = 720 } = {}) => {
    const save = () => { st.store.setItem(`split:${st.key}`, String(Math.round(st.w))); st.store.setItem(`split:${st.key}:fold`, st.folded ? "1" : "0"); };
    return h_flex().id(id).size_full().min_w(0)
      .on_mouse_move((e, cx) => { if (!st.drag) return; if (e.pressed_button !== "left") { st.drag = false; save(); return; } st.w = Math.max(min, Math.min(max, e.local_position.x)); cx.notify(); })
      .on_mouse_up("left", () => { if (st.drag) { st.drag = false; save(); } })
      .when(!st.folded, (el) => el.child(div().flex_none().h_full().w(st.w).min_w(0).child(left)))
      .child(div().id(`${id}-bar`).flex_none().w(5).h_full().cursor_col_resize().flex().justify_center()
        .hover((x) => x.bg(soft)).tooltip(st.folded ? "Double-click to show the list" : "Drag to resize · double-click to fold")
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation?.(); if (e.click_count === 2) { st.folded = !st.folded; save(); cx.notify(); } else if (!st.folded) st.drag = true; })
        .child(div().w(1).h_full().bg(t.border)))
      .child(div().flex_1().min_w(0).h_full().child(right));
  };

  return { t, palette, onColor, tone, line, rowFocus, sel, float, sev, pill, rowSel, state, confirm, undoBar, openBig, split, dsIco, soft, softer, cardBg, cardLine, ico, button, iconButton, link, dot, kbd, badge, count, header, progress, tabs, segmented, section, empty, banner, field, toggle, menuList, popover, dropdown, card, G };
}

// Folder shown with ~ for the home folder, on any OS and any home path.
export const tilde = (p0) => { const h = fwd(home()), p = fwd(p0); return p && h && (p === h || p.startsWith(h + "/")) ? "~" + p.slice(h.length) : p ?? ""; };

// ---- Platforms: macOS, Linux and Windows (native or WSL) ----------------------------------
// Every script here is POSIX sh. On Windows it runs in the WSL distro when Herdr uses one,
// else in Git for Windows' sh.exe (Git is needed anyway), found once per mod.
export const osName = () => window()?.platform ?? "macos";
export const isMac = () => osName() === "macos";
let shellP = null;
async function findShell() {
  if (osName() !== "windows") return { cmd: "sh", pre: [], kind: "posix" };
  const tries = [{ cmd: "sh", pre: [], kind: "posix" }];
  const distro = settings()?.wsl;
  if (distro) tries.push({ cmd: "wsl.exe", pre: ["-d", String(distro), "-e", "sh"], kind: "wsl" });
  const w = await exec("where", ["git"], { timeout: 5000 }).catch(() => null);
  for (const g of (w?.stdout ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
    const root = g.replace(/\\(cmd|bin|mingw64\\bin)\\git\.exe$/i, "");
    if (root !== g) tries.push({ cmd: `${root}\\bin\\sh.exe`, pre: [], kind: "git" });
  }
  tries.push({ cmd: "C:\\Program Files\\Git\\bin\\sh.exe", pre: [], kind: "git" });
  for (const t of tries) if ((await exec(t.cmd, [...t.pre, "-c", "exit 7"], { timeout: 8000 }).catch(() => null))?.code === 7) return t;
  return { cmd: "sh", pre: [], kind: "missing" }; // calls then fail with "not found", shown where they are used
}
// Which shell scripts get here: "posix" (macOS, Linux, or Windows with sh on PATH), "wsl", "git" (Git for Windows), "missing".
export const shellKind = async (on) => (on ? "posix" : (await (shellP ??= findShell())).kind);
// Windows paths: Herdr gives C:\x, Git's sh wants /c/x, WSL wants /mnt/c/x. Mod code uses C:/x everywhere
// (Windows, git and MSYS all take forward slashes); fwd() brings any of those forms to it. Elsewhere a no-op.
export const fwd = (p, on) => typeof p !== "string" || on || osName() !== "windows" ? p
  : p.replace(/\\/g, "/").replace(/^\/(?:mnt\/)?([a-zA-Z])(?=\/|$)/, (_, d) => `${d}:`).replace(/^[a-z]:/, (m) => m.toUpperCase()).replace(/^([A-Z]:)$/, "$1/");
const toSh = (a, kind) => typeof a === "string" && /^[A-Za-z]:[\\/]/.test(a) ? `${kind === "wsl" ? "/mnt/" : "/"}${a[0].toLowerCase()}${a.slice(2).replace(/\\/g, "/")}` : a;
// exec("sh", args, opts) that works on every platform; another machine (`on`) uses its own sh.
// On Windows, drive paths in args become the shell's own form, so dirname / pwd -P / case compare alike.
export async function shx(args, opts = {}) {
  if (opts?.on) return exec("sh", args, opts);
  const s = await (shellP ??= findShell());
  return exec(s.cmd, [...s.pre, ...(osName() === "windows" ? args.map((a) => toSh(a, s.kind)) : args)], opts);
}
// The shell as a terminal argv (for tab.new), e.g. ["sh"] or ["wsl.exe", "-d", "Ubuntu", "-e", "sh"].
export const shellArgv = async () => { const s = await (shellP ??= findShell()); return s.kind === "posix" ? ["/bin/sh"] : [s.cmd, ...s.pre]; };
// A Unix tool (rm, mkdir, ls, test…) through that shell, so Windows has it too.
export const unix = (prog, args = [], opts = {}) => shx(["-c", 'exec "$0" "$@"', prog, ...args], opts);
// Opens a file or URL in its default app.
export function openExternal(target) {
  const o = osName();
  return (o === "macos" ? exec("open", [target]) : o === "windows" ? exec("explorer.exe", [target]) : exec("xdg-open", [target])).catch(() => null);
}

// "cmd-shift-p" → "⇧⌘P" on macOS, "Ctrl+Shift+P" elsewhere (off macOS the mods read Ctrl as cmd).
const KEYNAME = { enter: "↵", escape: "Esc", space: "Space", up: "↑", down: "↓", left: "←", right: "→", backspace: "⌫", tab: "Tab", ".": ".", "/": "/" };
export function keyLabel(ks) {
  if (!ks) return "";
  const parts = String(ks).split(" ")[0].split("-");
  let k = parts.pop(); if (k === "") { parts.pop(); k = "-"; }
  const key = KEYNAME[k] ?? (k.length === 1 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1));
  const has = (m) => parts.includes(m);
  if (isMac()) return `${has("ctrl") ? "⌃" : ""}${has("alt") ? "⌥" : ""}${has("shift") ? "⇧" : ""}${has("cmd") ? "⌘" : ""}${key}`;
  const mods = [has("cmd") || has("ctrl") ? "Ctrl" : null, has("alt") ? "Alt" : null, has("shift") ? "Shift" : null].filter(Boolean);
  return [...mods, key === "↵" ? "Enter" : key].join("+");
}
// The label of the key keys.json binds to `action` ("" when none), so hints match the person's keys.
export function keyOf(action) {
  const b = (keys?.() ?? []).find((x) => x.action === action && x.section === "global") ?? (keys?.() ?? []).find((x) => x.action === action);
  return b ? keyLabel(b.keys) : "";
}


// ---- Handing text to an agent ----------------------------------------------------------------
// Secrets and personal data are masked before any text leaves the panel it came from.
export function maskSecrets(text) {
  return String(text ?? "")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key masked]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/g, "$1 ***")
    .replace(/\b(eyJ[\w-]{8,}\.[\w-]+\.[\w-]+|sk-[\w-]{12,}|gh[pousr]_\w{20,}|AKIA[0-9A-Z]{16}|xox[abpr]-[\w-]{10,})/g, "***")
    .replace(/(:\/\/)[^/@\s:]+:[^/@\s]+@/g, "$1***@")
    .replace(/((?:authorization|token|secret|passw(?:or)?d|pwd|api[-_]?key|cookie|session(?:[-_]?id)?|signature|private[-_]?key)[\w-]*["']?\s*[:=]\s*["']?)(?!\*\*\*|Bearer |Basic |\{\{|\$)[^\s"'&,;]+/gi, "$1***")
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, "[email]")
    .replace(/(?<![\w.])(\+\d[\d -]{8,16}\d|\d{10,17})(?![\w.])/g, "[number]"); // phone, NIK, card, account
}
// Puts `text` in the space's Notes with the send choice open: nothing reaches an agent without that click.
export function toAgent(text, space) {
  const item = { n: Date.now(), space, t: maskSecrets(text).slice(0, 4000), ask: true };
  // the last ten wait in a queue, so a second one is not lost while Notes is not on screen
  setShared("notes.add", { ...item, q: [...(shared("notes.add")?.q ?? []).slice(-9), item] });
  notify({ title: "Added to Notes", body: "Open Notes and choose where to send it", level: "info", timeout: 2500 });
}
