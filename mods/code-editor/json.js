// JSON preview: flatten a parsed value into tree rows. Containers start open to depth 1;
// `open`/`shut` hold the paths the user flipped.
export function jsonRows(value, open, shut, max = 4000) {
  const rows = [];
  const walk = (v, key, path, depth) => {
    if (rows.length >= max) return;
    const box = v !== null && typeof v === "object", arr = Array.isArray(v);
    const n = box ? (arr ? v.length : Object.keys(v).length) : 0;
    const isOpen = box && (open.has(path) || (depth < 1 && !shut.has(path)));
    rows.push({ key, path, depth, box, arr, n, open: isOpen, v: box ? null : v });
    if (isOpen) for (const [k, c] of arr ? v.map((c, i) => [i, c]) : Object.entries(v)) walk(c, k, `${path}/${k}`, depth + 1);
  };
  walk(value, null, "$", 0);
  return { rows, cut: rows.length >= max };
}

// self-check: node code-editor/json.js
if (typeof process !== "undefined" && process.argv?.[1]?.endsWith("json.js") || process.argv?.[1]?.endsWith("json.mjs")) {
  const v = { a: 1, b: [true, null, { c: "x" }] };
  let r = jsonRows(v, new Set(), new Set()).rows;
  console.assert(r.length === 3 && r[2].key === "b" && !r[2].open && r[2].n === 3, "depth-1 default");
  r = jsonRows(v, new Set(["$/b"]), new Set()).rows;
  console.assert(r.length === 6 && r[5].box && r[5].n === 1, "open child");
  r = jsonRows(v, new Set(), new Set(["$"])).rows;
  console.assert(r.length === 1 && !r[0].open, "shut root");
  console.log("json.js ok");
}
