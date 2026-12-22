// The Requests mod's pure part, and a real send through the same script it runs.  node extras/requests.test.mjs
import * as L from "../mods/requests/lib.js";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";

const is = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) { console.log(`requests: ${what}: got ${JSON.stringify(a)}`); process.exit(1); } };
is(fs.readFileSync(new URL("../mods/api-docs/reqlib.js", import.meta.url), "utf8"), fs.readFileSync(new URL("../mods/requests/lib.js", import.meta.url), "utf8"), "api-docs/reqlib.js is out of date");
const base = L.newRequest({ method: "POST", url: "{{BASE}}/u", params: "q: a b\n# off: 1", headers: "X-Api-Key: {{KEY}}", body: '{"password":"plain","n":"x\\ny"}', auth: { type: "bearer", token: "literal" } });
is(L.resolve(base, {}).missing.sort(), ["BASE", "KEY"], "missing variables");
const saved = L.redact(base);
is([saved.auth.token, saved.body, saved.headers], ["", '{"password":"","n":"x\\ny"}', "X-Api-Key: {{KEY}}"], "redact");
is(L.redact(L.newRequest({ url: "https://u:p@h/x?token=abc&page=2" })).url, "https://h/x?token=&page=2", "redact url");
is(L.curlCommand(base).includes("'Authorization: Bearer literal'"), true, "curl command auth");
is(L.curlCommand(base).includes('"${BASE}/u?q=a%20b"'), true, "curl command variables");
for (const bad of [{ url: "file:///etc/hosts" }, { url: "http://h", headers: "@/etc/hosts" }]) {
  let threw = false; try { L.curlConfig(L.newRequest(bad)); } catch { threw = true; }
  is(threw, true, `rejects ${JSON.stringify(bad)}`);
}
is(L.fromOperation({ method: "get", path: "/u/{id}", server: "/v1", params: [{ in: "query", name: "page" }] }).url, "{{BASE_URL}}/v1/u/:id", "from operation");
is(L.fromRows(L.toRows("a: 1\n# b: x:y")), "a: 1\n# b: x:y", "table rows round trip");
const withIds = L.newRequest({ url: "http://h/u/:id/o/:oid", path: "id: {{who}}\noid: a b", vars: "who: {{me}}" });
is(L.resolve(withIds, { me: "7" }).req.url, "http://h/u/7/o/a%20b", "path values and request vars");
is(L.resolve(L.newRequest({ url: "http://h:80/u/:id" }), {}).missing, [":id"], "missing path value (a port is not one)");
const pasted = L.parseCurl("curl -sS -X PUT 'https://h/x?a=1%202' \\\n -H 'Authorization: Bearer t' \\ -d '{\"n\":1}' -u me:pw");
is([pasted.method, pasted.url, pasted.params, pasted.headers, pasted.body, pasted.auth.pass], ["PUT", "https://h/x", "a: 1 2", "Authorization: Bearer t", '{"n":1}', "pw"], "parse curl");
is(L.parseCurl("https://h"), null, "not curl");

if (process.platform !== "win32") {
  let got;
  const server = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { got = { method: req.method, url: req.url, key: req.headers["x-api-key"], body: b }; res.writeHead(201, { "x-demo": "1" }); res.end('{"ok":true}'); }); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { req } = L.resolve(base, { BASE: `http://127.0.0.1:${server.address().port}`, KEY: 'k"\\1' });
  const file = `${os.tmpdir()}/req-check-${process.pid}.cfg`;
  fs.writeFileSync(file, L.curlConfig(req), { mode: 0o600 });
  const out = await new Promise((done) => { let s = ""; const p = spawn("sh", ["-c", L.SEND, "_", file]); p.stdout.on("data", (d) => (s += d)); p.on("close", () => done(s)); });
  server.close();
  const res = L.parseResponse(out);
  is(got, { method: "POST", url: "/u?q=a%20b", key: 'k"\\1', body: base.body }, "what the server got");
  is([res.code, res.body, res.headers.includes("x-demo: 1"), fs.existsSync(file)], [201, '{"ok":true}', true, false], "response, and the config is removed");
}
console.log("requests ok");
