// Shared look helpers for the git panel and the diff tab.

export const ICON = (n) => `mods/git-panel/icons/${n}.svg`;
export const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);

// "#rrggbb" mixed `k` of the way from base to accent; falls back to base for other formats.
export function tint(base, accent, k) {
  const rgb = (c) => (/^#[0-9a-f]{6}/i.test(c ?? "") ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)) : null);
  const a = rgb(base), b = rgb(accent);
  return a && b ? `#${a.map((v, i) => Math.round(v + (b[i] - v) * k).toString(16).padStart(2, "0")).join("")}` : base;
}

// A stable colour and initials for an author name.
export const initials = (name) => (name || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?";
export function colorFor(t, name) {
  const dark = !/^#[0-9a-f]{6}/i.test(t.background ?? "") || parseInt(t.background.slice(1, 3), 16) < 128;
  const palette = [t.ansi1, t.ansi2, t.ansi3, t.ansi4, t.ansi5, t.ansi6, t.ansi9, t.ansi10, t.ansi12, t.ansi13].map((c) => vivid(c, dark, t.background)); // clear avatar hues, not the theme's pastels
  let h = 0;
  for (const ch of name || "?") h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}

// File icons: the shared icon set (mods/devicons).
import { icon } from "./resolve.js";
import { vivid } from "./ui.js";
export const fileIcon = (path) => icon(path, false, false);

// `git status --porcelain=v2 -z --branch --no-renames` → { oid, name, upstream, ahead, behind, files:[{x,y,path}] }.
// One process gives the branch, the HEAD commit and the files (v2 carries the commit id the panel used to ask for separately).
export function parseStatus(out) {
  const r = { oid: "", name: "", upstream: null, ahead: 0, behind: 0, gone: false, files: [] };
  let ab = false;
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    if (rec[0] === "#") {
      const [k, ...v] = rec.slice(2).split(" "), val = v.join(" ");
      if (k === "branch.oid") r.oid = val === "(initial)" ? "" : val;
      else if (k === "branch.head") r.name = val === "(detached)" ? `HEAD (detached at ${r.oid.slice(0, 7)})` : val;
      else if (k === "branch.upstream") r.upstream = val;
      else if (k === "branch.ab") { ab = true; }
      if (k === "branch.ab") { const m = /\+(\d+) -(\d+)/.exec(val); if (m) { r.ahead = +m[1]; r.behind = +m[2]; } }
    } else if (rec[0] === "?") r.files.push({ x: "?", y: "?", path: rec.slice(2) });
    else if (rec[0] === "1") r.files.push({ x: rec[2] === "." ? " " : rec[2], y: rec[3] === "." ? " " : rec[3], path: rec.split(" ").slice(8).join(" "), hi: rec.split(" ")[7] });
    else if (rec[0] === "u") r.files.push({ x: rec[2], y: rec[3], path: rec.split(" ").slice(10).join(" ") });
  }
  // an upstream with no ahead/behind line was deleted on the remote: treat the branch as unpublished
  if (r.upstream && !ab) { r.gone = true; r.upstream = null; }
  return r;
}

// "8m", "3h", "2d", "5w", "4mo", "2y" from a unix time.
export const ago = (sec) => {
  const d = Math.max(0, Date.now() / 1000 - sec);
  return d < 3600 ? `${Math.max(1, Math.floor(d / 60))}m` : d < 86400 ? `${Math.floor(d / 3600)}h` : d < 604800 ? `${Math.floor(d / 86400)}d` : d < 2629800 ? `${Math.floor(d / 604800)}w` : d < 31557600 ? `${Math.floor(d / 2629800)}mo` : `${Math.floor(d / 31557600)}y`;
};

// Every branch, tag and remote, newest first, with graph lanes (layoutGraph); null when git fails.
// `git(args)` runs git in the repo (the panel's read-only flags are its own business).
export async function readHistory(git, limit) {
  const SEP = "\x1f";
  const r = await git(["log", "--branches", "--tags", "--remotes", "HEAD", "--date-order", `-n${limit}`, "--no-color", `--format=%H${SEP}%P${SEP}%an${SEP}%ct${SEP}%D${SEP}%s`]);
  if (r.code !== 0) return null;
  const commits = r.stdout.split("\n").filter(Boolean).map((line) => {
    const [hash, parents, author, ct, refs, subject] = line.split(SEP);
    return { hash, short: hash.slice(0, 7), parents: parents ? parents.split(" ") : [], author, when: ago(+ct), refs: refs ? refs.split(", ") : [], subject };
  });
  layoutGraph(commits).forEach((g, i) => { commits[i].g = g; });
  return commits;
}

// Commit graph lanes, like VS Code / GitLens: commits newest first with their parents → per row
// { lane, color, top: [lane hashes at the row's top], edges: [[fromLane, toLane, half]] } where half is
// "top" (row top → dot) , "bottom" (dot → row bottom) or "through" (straight past the row).
export function layoutGraph(commits) {
  let lanes = []; // the hash each lane waits for
  const out = [];
  for (const c of commits) {
    let lane = lanes.indexOf(c.hash), fresh = false; // fresh: a branch tip, nothing above it
    if (lane < 0) { lane = lanes.indexOf(null); if (lane < 0) lane = lanes.length; lanes[lane] = c.hash; fresh = true; }
    const edges = [];
    lanes.forEach((h, j) => {
      if (h === null || h === undefined) return;
      if (h === c.hash) { if (!(fresh && j === lane)) edges.push([j, lane, "top"]); } // this lane ends in the commit (j ≠ lane: a branch merging in)
      else edges.push([j, j, "through"]);
    });
    lanes = lanes.map((h) => (h === c.hash ? null : h));
    const ps = c.parents ?? [];
    if (ps.length) lanes[lane] = ps[0];
    for (const p of ps.slice(1)) {
      let k = lanes.indexOf(p);
      if (k < 0) { k = lanes.indexOf(null); if (k < 0) k = lanes.length; lanes[k] = p; }
      edges.push([lane, k, "bottom"]);
    }
    if (ps.length) edges.push([lane, lane, "bottom"]);
    while (lanes.length && (lanes[lanes.length - 1] === null || lanes[lanes.length - 1] === undefined)) lanes.pop();
    out.push({ lane, edges, width: Math.max(lane + 1, ...edges.map((e) => Math.max(e[0], e[1]) + 1)) });
  }
  return out;
}
