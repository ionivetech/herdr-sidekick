// AI usage: how much of the Claude and Codex limits (5-hour and weekly windows) is used, and when they reset.
// Reads local files only; no network, no credentials:
//   Claude  ~/.claude/herdr-usage.json, which the statusline snippet in the README writes
//   Codex   the newest ~/.codex/sessions/**/rollout-*.jsonl (Codex records its rate limits there)
// Nothing is shown for a tool you do not use. Refreshes every 20 s while the window is in front.

import { View, div, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, HoverCard, Popover } from "gpui-base";
import { exec, readTextFile, home, theme, window } from "herdr";
import { palette, ui, mix, TYPE, RADIUS, shx, localStore } from "./ui.js";

const CODEX = `d="$HOME/.codex/sessions"; [ -d "$d" ] || exit 3
l=$(find "$d" -name 'rollout-*.jsonl' -type f -mtime -10 -exec sh -c 'for f; do stat -c "%Y %n" "$f" 2>/dev/null || stat -f "%m %N" "$f"; done' _ {} + 2>/dev/null | sort -rn | head -1)
[ -n "$l" ] || exit 4
echo "\${l%% *}"
tail -c 400000 "\${l#* }" | grep -oE '"primary":\\{[^}]*\\}(,"secondary":\\{[^}]*\\})?' | tail -1`;

const PREVIEW = false; // true: cards start open (for taking a screenshot)
const win = (min) => (min >= 1440 ? (min === 10080 ? "wk" : `${Math.round(min / 1440)}d`) : `${Math.round(min / 60)}h`);
// "11:46" today, "5 Dec 09:34" otherwise (done by hand: the runtime ignores toLocaleString options).
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const stamp = (ms) => {
  const d = new Date(ms), n = new Date(), p = (x) => String(x).padStart(2, "0");
  return `${d.toDateString() === n.toDateString() ? "" : `${d.getDate()} ${MON[d.getMonth()]} `}${p(d.getHours())}:${p(d.getMinutes())}`;
};
const left = (at) => {
  const s = at - Date.now() / 1000;
  if (s <= 0) return "reset";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), d = Math.floor(h / 24);
  return d >= 1 ? `${d}d${h % 24}h` : h ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m`;
};

export default class AiUsage extends View {
  init(_p, cx) {
    this.store = localStore(cx);
    this.claude = undefined; this.codex = undefined; this.beat = 0; this.busy = false;
    this.refresh(cx);
    cx.timer.every(20000, (cx) => {
      if (window()?.active === false) return;
      this.beat++;
      this.refresh(cx);
    });
  }

  refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const raw = await readTextFile(`${home()}/.claude/herdr-usage.json`).catch(() => null);
        let c = null;
        try { c = raw ? JSON.parse(raw) : null; } catch {}
        this.claude = c && (c.five_hour || c.seven_day) ? { t: (c.t ?? 0) * 1000, meters: [c.five_hour && { label: "5h", min: 300, pct: c.five_hour.used_percentage, at: c.five_hour.resets_at }, c.seven_day && { label: "wk", min: 10080, pct: c.seven_day.used_percentage, at: c.seven_day.resets_at }].filter(Boolean) } : null;
        if (this.codex === undefined || this.beat % 6 === 0) {
          const r = await shx(["-c", CODEX], { timeout: 10000 }).catch(() => null);
          const [mt, line] = (r?.stdout ?? "").split("\n");
          const m = line && /"primary":\{"used_percent":([\d.]+),"window_minutes":(\d+),"resets_at":(\d+)\}(?:,"secondary":\{"used_percent":([\d.]+),"window_minutes":(\d+),"resets_at":(\d+)\})?/.exec(line);
          this.codex = m ? { t: +mt * 1000, meters: [{ label: win(+m[2]), min: +m[2], pct: +m[1], at: +m[3] }, ...(m[4] ? [{ label: win(+m[5]), min: +m[5], pct: +m[4], at: +m[6] }] : [])] } : null;
        }
        if (this.claude) this.record("Claude", this.claude);
        if (this.codex) this.record("Codex", this.codex);
      } finally { this.busy = false; cx.notify(); }
    });
  }

  // 24 h of the 5-hour window, one point per 15 min, per tool (localStorage "hist:<name>": [[bucket, pct], …]).
  // Claude's numbers only change while its statusline runs, so gaps there mean Claude was idle, not 0 %.
  record(name, d) {
    const m = d?.meters?.[0];
    if (!m || name === "Claude" && (m.min !== 300 || Date.now() - d.t > 20 * 60000)) return; // stale statusline data is not a new point
    const b = Math.floor(Date.now() / 900000), pct = m.at && m.at * 1000 < Date.now() ? 0 : Math.round(m.pct ?? 0);
    let h = [];
    try { h = JSON.parse(this.store.getItem(`hist:${name}`) ?? "[]"); } catch {}
    h = h.filter((x) => Array.isArray(x) && x[0] > b - 96 && x[0] !== b);
    h.push([b, pct]);
    this.store.setItem(`hist:${name}`, JSON.stringify(h.slice(-96)));
  }

  render() {
    const t = palette(theme()), u = ui(t, (n) => `mods/git-panel/icons/${n}.svg`), now = Date.now();
    const state = (m) => (m.at && m.at * 1000 < now ? null : Math.max(0, Math.min(100, Math.round(m.pct ?? 0))));
    // Pace: how much of the window has gone by vs how much of the limit is used.
    const elapsed = (m) => (m.at && m.min ? Math.max(0, Math.min(1, 1 - (m.at - now / 1000) / (m.min * 60))) : null);
    const pace = (m) => {
      const p = state(m), e = elapsed(m);
      if (p === null || e === null) return "on";
      return p > e * 100 + 10 ? "ahead" : p < e * 100 - 20 ? "plenty" : "on";
    };
    const colorOf = (p, pc) => (p >= 90 ? t.danger : p >= 70 || pc === "ahead" ? t.warning : t.success);
    const worstColor = (d) => {
      const ps = d.meters.map((m) => state(m) ?? 0);
      return Math.max(...ps) >= 90 ? t.danger : Math.max(...ps) >= 70 || d.meters.some((m) => pace(m) === "ahead") ? t.warning : t.success;
    };
    const label = (l) => (l === "5h" ? "5-hour window" : l === "wk" ? "Weekly window" : `${l} window`);
    const track = mix(t.chrome ?? t.surface, t.foreground, 0.14);
    // 14 px ring: the track, then the used part clockwise from 12 o'clock (a polyline in % of the box).
    const ring = (p, c) => {
      const r = 39, f = Math.max(0, Math.min(1, p / 100)), P = (x, y) => [`${x.toFixed(2)}%`, `${y.toFixed(2)}%`];
      const arc = (to) => {
        const n = Math.max(2, Math.ceil(48 * to)), b = PathBuilder.stroke(2).move_to(...P(50, 50 - r));
        for (let i = 1; i <= n; i++) { const a = (2 * Math.PI * to * i) / n; b.line_to(...P(50 + r * Math.sin(a), 50 - r * Math.cos(a))); }
        return b.build();
      };
      const paint = (path, col) => globalThis.window.paint_path(path, col).absolute().top(0).left(0).size(14);
      // a plain 14 px block holds the size; the painted layers sit on it (a paint_path alone does not keep a width)
      return div().relative().flex_none().child(div().size(14)).child(paint(arc(1), track)).when(f > 0.005, (el) => el.child(paint(arc(f), c)));
    };
    const spark = (name, c) => {
      let h = [];
      try { h = JSON.parse(this.store.getItem(`hist:${name}`) ?? "[]"); } catch {}
      const b = Math.floor(now / 900000), by = new Map(h.filter((x) => x[0] > b - 96).map((x) => [x[0], x[1]]));
      if (by.size < 3) return null;
      return v_flex().gap(3)
        .child(h_flex().h(20).gap(1).items_end().children(Array.from({ length: 96 }, (_, i) => {
          const v = by.get(b - 95 + i);
          return div().flex_1().h(v == null ? 0 : Math.max(1, Math.round(20 * v / 100))).rounded(1).bg(i === 95 ? c : track);
        })))
        .child(h_flex().text_size(TYPE.meta).text_color(t.dim).child(div().flex_1().child("24 h ago")).child("now"));
    };
    const card = (name, d) => {
      const c0 = worstColor(d);
      return u.float(v_flex().w(280).p(14).gap(14).text_size(TYPE.body).text_color(t.foreground))
        .child(h_flex().items_center().child(div().flex_1().font_semibold().text_size(TYPE.title).child(name)).child(div().text_size(TYPE.meta).text_color(t.dim).child(`updated ${stamp(d.t)}`)))
        .children(d.meters.map((m, i) => {
          const p = state(m), e = elapsed(m), pc = pace(m), c = p === null ? t.dim : colorOf(p, pc);
          const resetAt = m.at ? ` (${stamp(m.at * 1000)})` : "";
          const note = p === null ? "Reset, nothing used yet" : `${pc === "ahead" ? "⚠ Ahead of pace" : pc === "plenty" ? "✓ Plenty left" : "✓ On pace"} · resets ${left(m.at)}${m.min && m.min < 1440 ? resetAt : ""}`;
          return v_flex().gap(6)
            .child(h_flex().items_center().child(div().flex_1().text_color(t.muted).child(label(m.label))).child(div().font_semibold().text_color(c).child(p === null ? "reset" : `${p}%`)))
            .child(div().relative().w_full().h(8)
              .child(div().absolute().top(2).left(0).w_full().h(4).rounded(2).bg(track))
              .child(div().absolute().top(2).left(0).w(`${p ?? 0}%`).h(4).rounded(2).bg(c))
              // where usage would be at an even pace
              .when(e !== null && p !== null, (el) => el.child(div().absolute().top(0).left(`${Math.round(e * 100)}%`).w(1).h(8).bg(t.foreground).opacity(0.6))))
            .child(div().text_size(TYPE.meta).text_color(pc === "ahead" ? t.warning : t.dim).child(note))
            .when(i === 0, (el) => { const s = spark(name, c); return s ? el.child(s) : el; });
        }));
    };
    const chip = (name, d, compact) => {
      const m = d.meters[0], p = state(m) ?? 0, color = worstColor(d);
      const trigger = h_flex().id(`u-${name}`).flex_none().h(22).px(8).gap(6).items_center().rounded(RADIUS.control).hover((x) => x.bg(t.hover))
        .child(ring(p, color))
        .child(div().text_color(t.muted).child(name))
        .child(div().font_medium().text_color(color === t.success ? t.foreground : color).child(`${p}%`))
        .when(!compact && !!m.at, (el) => el.child(div().text_color(t.dim).child(`· ${left(m.at)}`)));
      return (PREVIEW ? Popover.new(`pop-${name}`).default_open(true) : HoverCard.new(`hc-${name}`).open_delay(120)).anchor("bottom_right").trigger(trigger).content(card(name, d));
    };
    const tools = [this.claude && ["Claude", this.claude], this.codex && ["Codex", this.codex]].filter(Boolean);
    const parts = tools.map(([n, d]) => chip(n, d, tools.length > 1)); // two tools in the 260 px block: drop the countdowns
    if (this.claude === null) parts.unshift(div().id("claude-setup").flex_none().px(8).text_color(t.dim).tooltip("Claude usage needs a one-time statusline snippet. See the README, section AI usage.").child("Claude: setup"));
    // same chrome + top hairline as workspace-status, so the status row reads as one bar
    return h_flex().size_full().px(6).gap(2).items_center().justify_end().bg(t.chrome).border_t(1).border_color(t.border).text_size(TYPE.meta).children(parts);
  }
}
