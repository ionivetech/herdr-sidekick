// ---- pure: outline symbols by per-language regex (extras/self-check.mjs loads this file) -------
// Each rule: [regex on one line, kind, name group]. Leading indentation makes a symbol one level deeper.
const ID = "[A-Za-z_$][\\w$]*";
const NOT_METHOD = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with", "else", "do", "try", "new", "await", "typeof", "super", "constructor"]);
const RULES = {
  js: [
    [new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${ID})`), "function", 1],
    [new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?class\\s+(${ID})`), "class", 1],
    [new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:interface|type|enum)\\s+(${ID})`), "type", 1],
    [new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+(${ID})\\s*(?::[^=]+)?=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*(?::[^=]+)?=>|${ID}\\s*=>)`), "function", 1],
    [new RegExp(`^export\\s+(?:declare\\s+)?(?:const|let|var)\\s+(?!enum\\b)(${ID})`), "variable", 1],
    [new RegExp(`^\\s+(?:(?:public|private|protected|static|async|get|set|readonly|override)\\s+)*\\*?(#?${ID})\\s*\\([^)]*\\)\\s*(?::[^{]*)?\\{\\s*(?:\\}\\s*)?$`), "method", 1],
  ],
  go: [[/^func\s+\([^)]*\)\s*([A-Za-z_]\w*)/, "method", 1], [/^func\s+([A-Za-z_]\w*)/, "function", 1], [/^type\s+([A-Za-z_]\w*)/, "type", 1]],
  python: [[/^\s*class\s+(\w+)/, "class", 1], [/^\s*(?:async\s+)?def\s+(\w+)/, "function", 1]],
  ruby: [[/^\s*(?:class|module)\s+([\w:]+)/, "class", 1], [/^\s*def\s+((?:self\.)?[\w?!=]+)/, "function", 1]],
  rust: [
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+(\w+)/, "function", 1],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type|union)\s+(\w+)/, "type", 1],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)/, "class", 1],
    [/^\s*impl(?:<[^>]*>)?\s+([^{]+?)\s*(?:where\b[^{]*)?\{?\s*$/, "class", 1],
  ],
  java: [
    [/^\s*(?:[@\w]+\s+)*(?:class|interface|enum|record|object)\s+(\w+)/, "class", 1],
    [/^\s+(?:(?:public|private|protected|static|final|abstract|synchronized|native|override|async|virtual|internal)\s+)+[\w<>[\],.? ]*?\b(\w+)\s*\([^;]*$/, "method", 1],
  ],
  kotlin: [
    [/^\s*(?:[@\w]+\s+)*(?:class|interface|object|enum\s+class|data\s+class|sealed\s+class)\s+(\w+)/, "class", 1],
    [/^\s*(?:[\w@]+\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.<>]+\.)?(\w+)\s*\(/, "function", 1],
  ],
  generic: [[/^\s*(?:export\s+|public\s+|private\s+|static\s+|pub\s+)*(?:function|def|fn|func|sub|proc|class|struct|interface|module|trait|type)\s+([A-Za-z_][\w.:]*)/, "function", 1]],
};

// text → [{ name, kind, line (1-based), depth }]; scans at most `maxLines` lines and keeps `max` symbols.
export function symbolsOf(text, lang, { maxLines = 20000, max = 2000 } = {}) {
  const out = [], lines = text.split("\n", maxLines);
  if (lang === "markdown") {
    let fence = false;
    lines.forEach((l, i) => {
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      const m = !fence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
      if (m && out.length < max) out.push({ name: m[2], kind: "heading", line: i + 1, depth: m[1].length - 1 });
    });
    return out;
  }
  const rules = RULES[lang] ?? RULES.generic;
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const l = lines[i];
    if (l.length > 400 || !l.trim() || /^\s*(\/\/|#(?!\[)|\*|\/\*|--)/.test(l)) continue; // minified lines and comments
    for (const [rx, kind, g] of rules) {
      const m = rx.exec(l);
      if (!m || (kind === "method" && NOT_METHOD.has(m[g]))) continue;
      const indent = l.length - l.trimStart().length;
      out.push({ name: m[g].trim(), kind, line: i + 1, depth: indent ? 1 : 0 });
      break;
    }
  }
  return out;
}
// The first quoted route path on a line ("/users/:id", '/orders'), or null.
export const routeAt = (line) => /(["'`])(\/[\w\-.:{}*<>][\w\-./:{}*<>]*)\1/.exec(line)?.[2] ?? null;
// ---- end pure ----
