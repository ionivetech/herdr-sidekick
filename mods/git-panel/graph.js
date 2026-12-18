import { div, PathBuilder } from "gpui-kit";
import { h_flex } from "gpui-base";
import { mix, onColor, TYPE } from "./ui.js";
import { initials, colorFor } from "./lib.js";

// The commit graph's look, shared by the panel's History and the big History tab.
export const MAXL = 6, LW = 11; // lanes drawn (more fold into the last), lane width

// Lane colours: hues that mean no state (yellow = modified, green = added, red = removed), so a branch never reads as a change.
export const laneColors = (t) => [t.accent, t.ai, t.info, t.pink, mix(t.accent, t.ai, 0.5), mix(t.info, t.success, 0.5)];

// A round author avatar: initials on a colour of their own.
export function avatar(t, name, size = 16) {
  const bg = colorFor(t, name);
  return div().flex_none().w(size).h(size).rounded(size / 2).flex().items_center().justify_center().bg(bg).text_color(onColor(bg))
    .text_size(Math.max(8, Math.round(size * 0.5))).font_semibold().child(initials(name));
}

// Drawing helpers for `commits` (with .g from layoutGraph) at row height H.
export function graphKit(t, u, commits, H) {
  const lanes = laneColors(t), cy = H / 2;
  const gw = Math.min(MAXL, commits.reduce((w, c) => Math.max(w, c.g?.width ?? 1), 1)) * LW + 4;
  const x = (i) => i * LW + LW / 2 + 2;
  const line = (x1, y1, x2, y2, color) => {
    const p = PathBuilder.stroke(1.5).move_to(x1, y1);
    (x1 === x2 ? p.line_to(x2, y2) : p.cubic_bezier_to(x2, y2, x1, (y1 + y2) / 2, x2, (y1 + y2) / 2));
    return globalThis.window.paint_path(p.build(), color).absolute().top(0).left(0).size_full();
  };
  const cell = (c) => {
    const g = c.g ?? { lane: 0, edges: [] }, kids = [];
    for (let [a, b2, half] of g.edges) {
      // lanes past the last drawn one fold into it, so every commit keeps its dot and line
      a = Math.min(a, MAXL - 1); b2 = Math.min(b2, MAXL - 1);
      const col = lanes[(half === "bottom" ? b2 : a) % lanes.length];
      if (half === "through") kids.push(line(x(a), 0, x(a), H, col));
      else if (half === "top") kids.push(line(x(a), 0, x(b2), cy, col));
      else kids.push(line(x(a), cy, x(b2), H, col));
    }
    const head = c.refs.some((r) => r.startsWith("HEAD")), col = lanes[g.lane % lanes.length], d = head ? 9 : 7;
    const ln = Math.min(g.lane, MAXL - 1);
    kids.push(div().absolute().left(x(ln) - d / 2).top(cy - d / 2).w(d).h(d).rounded(d / 2).bg(head ? t.surface : col).border(head ? 2 : 0).border_color(col).when(head, (el) => el.shadow_xs()));
    return div().relative().w(gw).h(H).flex_none().children(kids);
  };
  // refs to show: a remote twin of a local branch folds into it (a small dot says "pushed")
  const shown = (refs) => {
    const names = new Set(refs.map((r) => r.replace("HEAD -> ", "")));
    return refs.filter((r) => !(r.includes("/") && !r.startsWith("tag:") && names.has(r.replace(/^[^/]+\//, ""))))
      .map((r) => ({ name: r, synced: refs.some((o) => o !== r && o.includes("/") && o.replace(/^[^/]+\//, "") === r.replace("HEAD -> ", "")) }));
  };
  // HEAD is a state (accent tint); tags and other refs are neutral pills with a tiny branch / tag glyph, remotes dim
  const pill = ({ name: r, synced }) => {
    const head = r.startsWith("HEAD"), tag = r.startsWith("tag:"), remote = !head && !tag && r.includes("/");
    return h_flex().flex_shrink_1().min_w(24).max_w(140).pl(5).pr(6).h(18).gap(3).rounded(9).items_center().text_size(TYPE.meta).font_medium()
      .bg(head ? mix(t.surface, t.accent, 0.22) : u.soft).text_color(head ? t.foreground : remote ? t.dim : t.muted)
      .tooltip(tag ? r.replace("tag: ", "Tag ") : head ? `${r.replace("HEAD -> ", "")} (checked out)` : r)
      .child(u.ico(tag ? "tag" : "branch", 10).text_color(head ? t.accent : t.dim))
      .child(div().min_w(0).truncate().child(r.replace("HEAD -> ", "").replace("tag: ", "")))
      .when(!!synced, (el) => el.child(u.dot(t.dim, 4)));
  };
  const refs = (c, max = 2) => { const r = shown(c.refs); return [...r.slice(0, max).map(pill), ...(r.length > max ? [u.count(`+${r.length - max}`)] : [])]; };
  const headLane = commits.find((c) => c.refs.some((r) => r.startsWith("HEAD")))?.g?.lane ?? 0;
  return { lanes, gw, x, line, cell, refs, headLane };
}
