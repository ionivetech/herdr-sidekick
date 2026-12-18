// A small YAML reader for API description files (no dependency). Covers what OpenAPI / Swagger files use:
// block mappings and sequences, plain / 'single' / "double" scalars (also over several lines), flow [ ] { },
// | and > block scalars with chomping, comments, --- , anchors (&a), aliases (*a) and merge keys (<<).
// shortcut: no tags (!!str), complex keys (? ) or multi-document streams; an API file has none of these.

export function parseYaml(src) {
  const lines = src.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").split("\n");
  const anchors = {};
  let i = 0;
  const indentOf = (l) => l.length - l.trimStart().length;
  const isBlank = (l) => /^\s*(#.*)?$/.test(l);
  const skip = () => { while (i < lines.length && (isBlank(lines[i]) || /^(---|\.\.\.)(\s.*)?$/.test(lines[i]))) i++; };

  // Cuts a trailing comment: a # after whitespace, outside quotes.
  function strip(t) {
    let q = null;
    for (let k = 0; k < t.length; k++) {
      const c = t[k];
      if (q) { if (c === "\\" && q === '"') k++; else if (c === q) q = null; }
      else if ((c === '"' || c === "'") && (k === 0 || /[\s[{,:]/.test(t[k - 1]))) q = c;
      else if (c === "#" && (k === 0 || /\s/.test(t[k - 1]))) return t.slice(0, k).trimEnd();
    }
    return t.trimEnd();
  }

  // "key: rest" -> { key, rest }, else null. Keys may be quoted.
  function keyOf(t) {
    let key, after;
    if (t[0] === '"' || t[0] === "'") {
      const end = closeQuote(t, 0);
      if (end < 0) return null;
      key = scalar(t.slice(0, end + 1)); after = t.slice(end + 1).trimStart();
      if (after[0] !== ":" || (after.length > 1 && !/\s/.test(after[1]))) return null;
      return { key: String(key), rest: after.slice(1).trim() };
    }
    if (t[0] === "[" || t[0] === "{" || t.startsWith("- ") || t === "-") return null;
    const m = /:(\s|$)/.exec(t);
    if (!m) return null;
    return { key: t.slice(0, m.index).trim(), rest: t.slice(m.index + 1).trim() };
  }

  function closeQuote(t, from) {
    const q = t[from];
    for (let k = from + 1; k < t.length; k++) {
      if (q === '"' && t[k] === "\\") { k++; continue; }
      if (t[k] === q) { if (q === "'" && t[k + 1] === "'") { k++; continue; } return k; }
    }
    return -1;
  }

  function scalar(s) {
    s = s.trim();
    if (s === "" || s === "~" || s === "null" || s === "Null" || s === "NULL") return null;
    if (s[0] === '"') {
      const body = s.slice(1, s.lastIndexOf('"'));
      try { return JSON.parse(`"${body.replace(/\\'/g, "'").replace(/\\x([0-9a-fA-F]{2})/g, "\\u00$1").replace(/\t/g, "\\t")}"`); } catch { return body; }
    }
    if (s[0] === "'") return s.slice(1, s.lastIndexOf("'")).replace(/''/g, "'");
    if (s[0] === "*") return anchors[s.slice(1)] ?? null;
    if (s[0] === "[" || s[0] === "{") return flow(s);
    if (/^(true|True|TRUE)$/.test(s)) return true;
    if (/^(false|False|FALSE)$/.test(s)) return false;
    // numbers only when they read back the same ("1.0" and "007" stay text, so versions and codes look as written)
    if (/^[-+]?(\d+(\.\d+)?|\.\d+)([eE][-+]?\d+)?$/.test(s) && String(Number(s)) === s) return Number(s);
    return s;
  }

  // [a, b, {c: d}] and {a: b, c: [d]}
  function flow(s) {
    let k = 0;
    const ws = () => { while (k < s.length && /\s/.test(s[k])) k++; };
    const value = (stops) => {
      ws();
      if (s[k] === "[") { k++; const a = []; for (;;) { ws(); if (s[k] === "]") { k++; return a; } if (k >= s.length) return a; a.push(value(",]")); ws(); if (s[k] === ",") k++; } }
      if (s[k] === "{") {
        k++; const o = {};
        for (;;) {
          ws(); if (s[k] === "}") { k++; return o; } if (k >= s.length) return o;
          const key = value(":,}"); ws();
          if (s[k] === ":") { k++; o[String(key)] = value(",}"); } else o[String(key)] = null;
          ws(); if (s[k] === ",") k++;
        }
      }
      if (s[k] === '"' || s[k] === "'") { const e = closeQuote(s, k); const v = scalar(s.slice(k, e < 0 ? s.length : e + 1)); k = e < 0 ? s.length : e + 1; return v; }
      let j = k;
      while (j < s.length && !stops.includes(s[j]) && !(s[j] === ":" && stops.includes(":") && /[\s,}]/.test(s[j + 1] ?? " "))) j++;
      const v = scalar(s.slice(k, j)); k = j; return v;
    };
    return value("");
  }

  // Joins the following lines while brackets or a quote are still open.
  function complete(rest) {
    const open = (t) => {
      let depth = 0, q = null;
      for (let k = 0; k < t.length; k++) {
        const c = t[k];
        if (q) { if (c === "\\" && q === '"') k++; else if (c === q) { if (q === "'" && t[k + 1] === "'") k++; else q = null; } }
        else if (c === '"' || c === "'") q = c; else if (c === "[" || c === "{") depth++; else if (c === "]" || c === "}") depth--;
      }
      return depth > 0 || q !== null;
    };
    if (!/^["'[{]/.test(rest)) return rest;
    while (open(rest) && i < lines.length) rest += (rest.startsWith('"') || rest.startsWith("'") ? " " : "") + lines[i++].trim();
    return rest;
  }

  // | or > text: lines indented deeper than `parent`.
  function block(header, parent) {
    const fold = header[0] === ">", chomp = header.includes("-") ? "strip" : header.includes("+") ? "keep" : "clip";
    const out = [];
    let bi = null;
    while (i < lines.length) {
      const l = lines[i];
      if (l.trim() === "") { out.push(""); i++; continue; }
      const d = indentOf(l);
      if (d <= parent) break;
      bi ??= d;
      if (d < bi) break;
      out.push(l.slice(bi)); i++;
    }
    let trail = 0;
    while (out.length && out[out.length - 1] === "") { out.pop(); trail++; }
    // the blank lines that ended the block belong to what follows: step back over them
    i -= trail;
    let text;
    if (!fold) text = out.join("\n");
    else {
      text = "";
      for (let k = 0; k < out.length; k++) {
        const l = out[k], prev = out[k - 1];
        if (k === 0) text = l;
        else if (l === "") text += "\n";
        else if (prev === "" || /^\s/.test(l) || /^\s/.test(prev)) text += (prev === "" ? "" : "\n") + l;
        else text += " " + l;
      }
    }
    if (chomp === "strip" || !out.length) return text;
    return text + "\n" + (chomp === "keep" ? "\n".repeat(trail) : "");
  }

  // A value after "key:" (or "- "), with `d` the indent of the line it sits on.
  function value(rest, d) {
    const a = /^&(\S+)\s*(.*)$/.exec(rest);
    if (a) { const v = value(a[2], d); anchors[a[1]] = v; return v; }
    if (rest === "") {
      skip();
      if (i >= lines.length) return null;
      const nd = indentOf(lines[i]), t = lines[i].trim();
      if (nd > d) return node(nd);
      if (nd === d && (t.startsWith("- ") || t === "-")) return seq(d); // "key:\n- item" at the key's own indent
      return null;
    }
    if (rest[0] === "|" || rest[0] === ">") return block(rest, d);
    if (/^["'[{]/.test(rest)) return scalar(strip(complete(rest)));
    // a plain scalar may go on over more-indented lines
    let s = rest;
    while (i < lines.length && lines[i].trim() !== "" && indentOf(lines[i]) > d && !lines[i].trim().startsWith("#")) s += " " + strip(lines[i++].trim());
    return scalar(s);
  }

  function map(d) {
    const o = {};
    for (;;) {
      skip();
      if (i >= lines.length || indentOf(lines[i]) !== d) break;
      const t = strip(lines[i].trim());
      const kv = keyOf(t);
      if (!kv) break;
      i++;
      const v = value(kv.rest, d);
      if (kv.key === "<<") for (const src of Array.isArray(v) ? v : [v]) { if (src && typeof src === "object") for (const k of Object.keys(src)) if (!(k in o)) o[k] = src[k]; }
      else o[kv.key] = v;
    }
    return o;
  }

  function seq(d) {
    const a = [];
    for (;;) {
      skip();
      if (i >= lines.length || indentOf(lines[i]) !== d) break;
      const raw = lines[i], t = raw.trim();
      if (!(t.startsWith("- ") || t === "-")) break;
      const content = strip(t.slice(1).trimStart());
      if (content === "") { i++; a.push(value("", d)); continue; }
      // "- key: v" or "- - x": the item is a mapping / sequence that starts on this line
      const d2 = d + (raw.trimStart().length - t.slice(1).trimStart().length);
      if (keyOf(content) || content.startsWith("- ")) { lines[i] = " ".repeat(d2) + t.slice(1).trimStart(); a.push(node(d2)); continue; }
      i++;
      a.push(value(content, d));
    }
    return a;
  }

  function node(d) {
    skip();
    if (i >= lines.length) return null;
    const t = strip(lines[i].trim());
    if (t.startsWith("- ") || t === "-") return seq(d);
    if (keyOf(t)) return map(d);
    i++;
    return value(t, d - 1);
  }

  skip();
  return i < lines.length ? node(indentOf(lines[i])) : null;
}

export function parseSpec(text, path) {
  return /\.json$/i.test(path) ? JSON.parse(text) : parseYaml(text);
}
