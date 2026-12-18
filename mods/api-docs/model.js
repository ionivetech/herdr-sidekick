// OpenAPI 3.x and Swagger 2.0 as one simple shape for the viewer. Pure: no Herdr calls, so self-check can load it.

export const METHODS = ["get", "post", "put", "patch", "delete", "head", "options", "trace"];

// Follows a local "#/a/b" $ref. External refs ("other.yaml#/x") are kept as { $ext } so the viewer can name them.
export function deref(spec, node, seen = new Set()) {
  let n = node, name = null;
  for (let hops = 0; n && typeof n === "object" && typeof n.$ref === "string" && hops < 20; hops++) {
    const ref = n.$ref;
    if (!ref.startsWith("#/")) return { node: { $ext: ref }, name: ref.split("/").pop(), cycle: false };
    if (seen.has(ref)) return { node: n, name: ref.split("/").pop(), cycle: true };
    name = ref.split("/").pop().replace(/~1/g, "/").replace(/~0/g, "~");
    let t = spec;
    for (const part of ref.slice(2).split("/")) t = t?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
    n = t;
  }
  return { node: n ?? {}, name, cycle: false };
}

export function model(spec) {
  if (!spec || typeof spec !== "object" || !(spec.openapi || spec.swagger)) return null;
  const v2 = !!spec.swagger;
  const servers = v2 ? (spec.host ? [`${(spec.schemes ?? ["https"])[0]}://${spec.host}${spec.basePath ?? ""}`] : spec.basePath ? [spec.basePath] : [])
    : (spec.servers ?? []).map((s) => s?.url).filter(Boolean);
  const ops = [];
  for (const [path, item0] of Object.entries(spec.paths ?? {})) {
    const item = deref(spec, item0).node;
    if (!item || typeof item !== "object") continue;
    for (const method of METHODS) {
      const op = item[method];
      if (!op || typeof op !== "object") continue;
      ops.push({ key: `${method} ${path}`, method, path, op, shared: item.parameters ?? [], tag: (op.tags ?? [])[0] ?? "default", summary: op.summary ?? "", id: op.operationId ?? "", deprecated: !!op.deprecated });
    }
  }
  const schemas = Object.keys((v2 ? spec.definitions : spec.components?.schemas) ?? {}).sort((a, b) => a.localeCompare(b));
  const tagOrder = (spec.tags ?? []).map((t) => t?.name).filter(Boolean);
  const tags = [...new Set([...tagOrder, ...ops.map((o) => o.tag)])].filter((t) => ops.some((o) => o.tag === t));
  return { v2, title: spec.info?.title ?? "", version: spec.info?.version != null ? String(spec.info.version) : "", description: spec.info?.description ?? "", servers, ops, tags, schemas, tagInfo: Object.fromEntries((spec.tags ?? []).filter((t) => t?.name).map((t) => [t.name, t.description ?? ""])) };
}

// Parameters of an operation (path-level ones first, overridden by the operation's own), dereferenced.
export function params(spec, o) {
  const all = new Map();
  for (const p0 of [...(o.shared ?? []), ...(o.op.parameters ?? [])]) {
    const p = deref(spec, p0).node;
    if (p?.name) all.set(`${p.in}:${p.name}`, p);
  }
  return [...all.values()];
}

// [{ type, schema, example }] for the request (OpenAPI requestBody, or a Swagger 2 "in: body" parameter).
export function requestBodies(spec, o) {
  if (o.op.requestBody) {
    const rb = deref(spec, o.op.requestBody).node;
    return { required: !!rb.required, description: rb.description ?? "", contents: contents(rb.content) };
  }
  const body = params(spec, o).find((p) => p.in === "body");
  if (body) return { required: !!body.required, description: body.description ?? "", contents: [{ type: (o.op.consumes ?? spec.consumes ?? ["application/json"])[0], schema: body.schema, example: null }] };
  const form = params(spec, o).filter((p) => p.in === "formData");
  if (form.length) return { required: form.some((p) => p.required), description: "", contents: [{ type: "form", schema: { type: "object", required: form.filter((p) => p.required).map((p) => p.name), properties: Object.fromEntries(form.map((p) => [p.name, p])) }, example: null }] };
  return null;
}

export function responses(spec, o) {
  return Object.entries(o.op.responses ?? {}).map(([code, r0]) => {
    const r = deref(spec, r0).node;
    const list = r.content ? contents(r.content) : r.schema ? [{ type: (o.op.produces ?? spec.produces ?? ["application/json"])[0], schema: r.schema, example: r.examples ? Object.values(r.examples)[0] : null }] : [];
    return { code, description: r.description ?? "", contents: list, headers: Object.keys(r.headers ?? {}) };
  });
}

function contents(c) {
  return Object.entries(c ?? {}).map(([type, m]) => ({ type, schema: m?.schema ?? null, example: m?.example ?? (m?.examples ? firstExample(m.examples) : null) }));
}
const firstExample = (ex) => { const e = Object.values(ex)[0]; return e && typeof e === "object" && "value" in e ? e.value : e; };

// A short type label: "string<uuid>", "Pet[]", "enum", "oneOf"…
export function typeLabel(spec, s0) {
  if (!s0 || typeof s0 !== "object") return "";
  if (s0.$ref) { const r = deref(spec, s0); return r.node?.$ext ? r.name : r.name ?? "object"; }
  const s = s0;
  if (s.type === "array") return `${typeLabel(spec, s.items) || "any"}[]`;
  if (s.oneOf) return "one of";
  if (s.anyOf) return "any of";
  if (s.allOf) return s.allOf.length === 1 ? typeLabel(spec, s.allOf[0]) : "all of";
  const t = Array.isArray(s.type) ? s.type.filter((x) => x !== "null").join(" | ") : s.type ?? (s.properties ? "object" : "");
  return `${t}${s.format ? `<${s.format}>` : ""}${s.nullable || (Array.isArray(s.type) && s.type.includes("null")) ? "?" : ""}`;
}

// The children of a schema as [{ name, schema, required }]; allOf parts are merged in.
export function children(spec, s0) {
  const { node: s } = deref(spec, s0);
  if (!s || typeof s !== "object") return [];
  if (s.type === "array" && s.items) { const it = deref(spec, s.items).node; return children(spec, it).length ? [{ name: "[ ]", schema: s.items, required: false }] : []; }
  if (s.oneOf || s.anyOf) return (s.oneOf ?? s.anyOf).map((v, k) => ({ name: `#${k + 1}`, schema: v, required: false }));
  const out = [], req = new Set(s.required ?? []);
  for (const part of s.allOf ?? []) for (const c of children(spec, part)) out.push(c);
  for (const [name, schema] of Object.entries(s.properties ?? {})) out.push({ name, schema, required: req.has(name) });
  if (s.additionalProperties && typeof s.additionalProperties === "object") out.push({ name: "{key}", schema: s.additionalProperties, required: false });
  return out;
}

// The line of `path` (and of its method under it) in the file's text, for "Open in file".
export function lineOf(text, path, method) {
  const lines = text.split("\n"), esc = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const at = lines.findIndex((l) => new RegExp(`^\\s*["']?${esc}["']?\\s*:`).test(l));
  if (at < 0) return 1;
  if (!method) return at + 1;
  const ind = lines[at].length - lines[at].trimStart().length;
  for (let k = at + 1; k < lines.length; k++) {
    const l = lines[k], d = l.length - l.trimStart().length;
    if (l.trim() && d <= ind) break;
    if (new RegExp(`^\\s*["']?${method}["']?\\s*:`, "i").test(l)) return k + 1;
  }
  return at + 1;
}
