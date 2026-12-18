import { settings } from "herdr";
import { mix, vivid } from "./ui.js";

// A light, one-line-at-a-time highlighter so a diff reads like an editor: keywords, strings, comments,
// numbers, calls, types, and keys in YAML/JSON. It is not a parser.
// shortcut: it sees one line at a time, so a block comment or a multi-line string that began on an earlier
// line is not coloured; upgrade by feeding it the whole file when that starts to matter.

const words = (s) => new Set(s.split(/\s+/).filter(Boolean));
const LIT = words("true false nil null None True False undefined NaN iota self this");
const KW = {
  go: words("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var"),
  js: words("as async await break case catch class const continue debugger default delete do else enum export extends finally for from function if implements import in instanceof interface let new of package private protected public readonly return static super switch throw try type typeof var void while with yield declare namespace abstract keyof"),
  py: words("and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case"),
  rs: words("as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return static struct super trait type unsafe use where while"),
  c: words("auto break case catch char class const continue default delete do double else enum explicit extern final float for friend goto if implements import inline int interface long namespace new override package private protected public return short signed sizeof static struct super switch template this throw throws try typedef union unsigned using var virtual void volatile while fun val object when is in null abstract"),
  sh: words("if then else elif fi for while until do done case esac in function select return exit export local readonly set unset source alias"),
  rb: words("alias and begin break case class def defined do else elsif end ensure for if in module next not or redo rescue retry return self super then undef unless until when while yield"),
  sql: words("select from where and or not insert into values update set delete create alter drop table index join left right inner outer on group by order having limit offset as distinct union null is in like between case when then else end primary key foreign references default"),
};
// ext -> [keyword set, line comment, quote chars, kind]
const LANG = {
  go: [KW.go, "//", '"`\''], js: [KW.js, "//", "\"`'"], ts: [KW.js, "//", "\"`'"], tsx: [KW.js, "//", "\"`'"], jsx: [KW.js, "//", "\"`'"], mjs: [KW.js, "//", "\"`'"], cjs: [KW.js, "//", "\"`'"],
  py: [KW.py, "#", "\"'"], rs: [KW.rs, "//", '"'], java: [KW.c, "//", "\"'"], kt: [KW.c, "//", "\"'"], swift: [KW.c, "//", '"'], c: [KW.c, "//", "\"'"], h: [KW.c, "//", "\"'"], cc: [KW.c, "//", "\"'"], cpp: [KW.c, "//", "\"'"], cs: [KW.c, "//", "\"'"], php: [KW.c, "//", "\"'"],
  sh: [KW.sh, "#", "\"'"], bash: [KW.sh, "#", "\"'"], zsh: [KW.sh, "#", "\"'"], rb: [KW.rb, "#", "\"'"], sql: [KW.sql, "--", "\"'"],
  yaml: [new Set(), "#", "\"'", "yaml"], yml: [new Set(), "#", "\"'", "yaml"], toml: [new Set(), "#", "\"'", "yaml"], json: [new Set(), "", '"', "json"], jsonc: [new Set(), "//", '"', "json"],
  css: [new Set(), "", "\"'", "css"], scss: [new Set(), "//", "\"'", "css"], mod: [KW.go, "//", '"'],
};
const NAMED = { Makefile: "sh", Dockerfile: "sh", ".env": "sh", ".gitignore": "sh" };

// "internal/app/config.go" -> "go" (or null: no highlighting)
export function langOf(path) {
  const name = (path ?? "").slice((path ?? "").lastIndexOf("/") + 1);
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  return LANG[ext] ? ext : NAMED[name] ?? null;
}

const NUM = /^(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)/;
const WORD = /^[A-Za-z_$][\w$]*/;
const cache = new Map();

// -> [[text, role|null], ...]; roles: kw str com fn type num prop
export function tokens(lang, line) {
  const spec = LANG[lang] ?? LANG[NAMED[lang]];
  if (!spec || !line || line.length > 400) return [[line ?? "", null]];
  const key = `${lang}\0${line}`, hit = cache.get(key);
  if (hit) return hit;
  const [kw, com, quotes, kind] = spec, out = [];
  let plain = "", i = 0;
  const flush = () => { if (plain) { out.push([plain, null]); plain = ""; } };
  const push = (text, role) => { flush(); out.push([text, role]); };
  let rest = line;
  // YAML / TOML: `key:` / `key =` at the start of the line
  if (kind === "yaml") {
    const m = /^(\s*(?:-\s+)?)([^\s:#"'=\[][^:#=]*?)(\s*[:=])(?=\s|$)/.exec(line);
    if (m) { plain = m[1]; push(m[2], "prop"); plain = m[3]; i = m[0].length; }
  }
  while (i < line.length) {
    const c = line[i];
    if (com && line.startsWith(com, i) && (com !== "#" || i === 0 || /\s/.test(line[i - 1]))) { push(line.slice(i), "com"); i = line.length; break; }
    if (spec[1] !== "" && (kw === KW.go || kw === KW.js || kw === KW.c || kw === KW.rs) && line.startsWith("/*", i)) {
      const e = line.indexOf("*/", i + 2), end = e < 0 ? line.length : e + 2; push(line.slice(i, end), "com"); i = end; continue;
    }
    if (quotes.includes(c)) {
      let j = i + 1;
      while (j < line.length && line[j] !== c) j += line[j] === "\\" ? 2 : 1;
      const end = Math.min(j + 1, line.length), text = line.slice(i, end);
      // JSON: a string followed by ":" is a key
      push(text, kind === "json" && /^\s*:/.test(line.slice(end)) ? "prop" : "str"); i = end; continue;
    }
    if (/\d/.test(c) && (i === 0 || !/[\w$]/.test(line[i - 1]))) { const m = NUM.exec(line.slice(i)); if (m) { push(m[0], "num"); i += m[0].length; continue; } }
    if (/[A-Za-z_$]/.test(c)) {
      const w = WORD.exec(line.slice(i))[0], after = line.slice(i + w.length), prev = i > 0 ? line[i - 1] : "";
      let role = null;
      if (LIT.has(w)) role = "num";
      else if (kw.has(w) && prev !== ".") role = "kw";
      else if (/^\s*\(/.test(after)) role = "fn";
      else if (/^[A-Z][A-Z0-9_]{2,}$/.test(w)) role = "num";
      else if (/^[A-Z]/.test(w)) role = "type";
      if (role) push(w, role); else plain += w;
      i += w.length; continue;
    }
    plain += c; i++;
  }
  flush();
  if (cache.size > 4000) cache.clear();
  cache.set(key, out);
  return out;
}

// Colours for the roles: halfway between the palette's vivid colours (strong) and the theme's own ANSI colours
// (pale), so a long diff is easy on the eyes. PALE is the share of the theme's own colour: 0 = vivid, 1 = pale.
const PALE = 0.5;
export function codeColors(t) {
  const dark = settings().dark !== false;
  const c = (vividColor, own) => mix(vividColor, own ?? vividColor, PALE);
  return { kw: c(t.ai, t.ansi5), str: c(t.success, t.ansi2), com: t.dim, fn: c(vivid(t.ansi4, dark, t.background), t.ansi4), type: c(t.warning, t.ansi3), num: c(t.info, t.ansi6), prop: c(t.danger, t.ansi1) };
}

// The pieces to draw for one line: syntax tokens cut at the changed-word range [a, b) -> [{ text, color, hot }]
export function pieces(lang, raw, range, colors) {
  const out = [];
  let pos = 0;
  const add = (text, color, hot) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.color === color && last.hot === hot) last.text += text; else out.push({ text, color, hot });
  };
  for (const [text, role] of tokens(lang, raw)) {
    const color = role ? colors[role] : null, end = pos + text.length;
    if (!range) add(text, color, false);
    else {
      const [a, b] = range, x = Math.max(a, pos), y = Math.min(b, end);
      if (x >= y) add(text, color, false);
      else { add(text.slice(0, x - pos), color, false); add(text.slice(x - pos, y - pos), color, true); add(text.slice(y - pos), color, false); }
    }
    pos = end;
  }
  return out;
}
