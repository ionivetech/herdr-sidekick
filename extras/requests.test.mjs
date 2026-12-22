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

// ---- redaction: nothing secret reaches disk (dummy values, each marked D<n>) ----------------------
const leaks = (r) => JSON.stringify(L.redact(L.newRequest(r))).match(/D\d+x/g);
for (const [what, r] of Object.entries({
  "query names": { url: "https://h/x?sessionid=D1x&sig=D2x&pwd=D3x&key=D4x#access_token=D5x" },
  "userinfo": { url: "https://me:D1x@h/x" },
  "session and signature headers": { headers: "Session: D1x\nX-Session-Id: D2x\nX-Signature: D3x\n# Cookie: D4x" },
  "form body": { body: "user=a&password=D1x&client_secret=D2x" },
  "form body with spaces": { body: "password=two words D1x" },
  "json numbers, lists, objects": { body: '{"password": "D1x", "token": ["D2x"], "api key": "D3x", "a": {"secret": {"v": "D4x"}}}' },
  "half-typed json": { body: '{"password":"D1x' },
  "xml": { body: "<a><password>D1x</password></a>" },
  docs: { docs: "password: D1x\nsend Bearer abcD2x9999\nsk-live-D3x0123456789abcdef" },
  "vars, desc, tests": { vars: "session: D1x", desc: { "headers:A": "token=D2x" }, tests: "json data.token = D3x" },
  "history url": { history: [{ url: "http://h/?token=D1x" }] },
  "auth": { auth: { type: "basic", token: "D1x", pass: "D2x" } },
  "no-save switch": { body: "my data D1x", noBody: true },
})) is(leaks(r), null, `redact leaks: ${what}`);
is(L.redact(L.newRequest({ body: '{"pin":1234,"n":2}' })).body, '{"pin":"","n":2}', "a dropped number keeps the JSON valid");
const vars = L.newRequest({ url: "http://h/?token={{T}}&page=2", headers: "Authorization: Bearer {{T}}\nAccept: a", body: '{"password":"{{P}}","n":1}', docs: "the key idea" });
const kept = L.redact(vars);
is([kept.url, kept.headers, kept.body, kept.docs], [vars.url, vars.headers, vars.body, vars.docs], "variables and ordinary text stay");
is(L.redact(L.redact(base)), L.redact(base), "redact twice is redact once");
const store = new Map([["requests.v1:/r", JSON.stringify([{ name: "old", body: "password=D1x", history: [{ url: "http://h/?sig=D2x" }] }])], ["requests.v1:/r:open", "{}"], ["other", "password=1"]]);
L.resanitize({ get length() { return store.size; }, key: (i) => [...store.keys()][i], getItem: (k) => store.get(k), setItem: (k, v) => store.set(k, v) });
is([store.get("requests.v1:/r").match(/D\dx/g), store.get("other")], [null, "password=1"], "stored data is redacted again on load");
// the store: one shared value, and old per-view localStorage data moves into it
const fake = (m) => ({ get length() { return m.size; }, key: (i) => [...m.keys()][i], getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) });
let box = { "requests.store": { "requests.v1:/r": JSON.stringify([{ id: "a", name: "kept" }]) } };
const shelf = L.sharedStore((k) => box[k], (k, v) => (box = { ...box, [k]: v }));
const local = new Map([["requests.v1:/r", JSON.stringify([{ id: "a", name: "stale" }, { id: "b", body: "password=D1x" }])], ["requests.v1:/r:open", "{}"], ["split:x", "1"]]);
L.migrate(fake(local), shelf);
is([JSON.parse(shelf.getItem("requests.v1:/r")).map((r) => r.name), shelf.getItem("requests.v1:/r").match(/D1x/), shelf.getItem("requests.v1:/r:open"), [...local.keys()]], [["kept", ""], null, "{}", ["split:x"]], "migrate");
shelf.removeItem("requests.v1:/r");
is([shelf.getItem("requests.v1:/r"), shelf.length], [null, 1], "store removes");
is([L.isBlank(L.newRequest({ name: "Untitled" })), L.isBlank(L.newRequest({ name: "Untitled", url: "h" }))], [true, false], "untouched request");

// ---- collection file ------------------------------------------------------------------------------
const mine = [L.newRequest({ id: "a1", name: "A", url: "https://u:D1x@h/?sig=D2x", headers: "X-Api-Key: D3x\nSession: ", body: "password=D4x", auth: { type: "bearer", token: "D5x" }, history: [{ url: "D6x" }] })];
const file = L.exportCollection(mine);
is(file.match(/D\dx/g), null, "export holds no secret");
is(["{{URL_PASSWORD}}", "sig={{SIG}}", "X-Api-Key: {{X_API_KEY}}", "Session: {{SESSION}}", "password={{PASSWORD}}", '"token": "{{TOKEN}}"'].filter((x) => !file.includes(x)), [], "export names the variables");
is([L.importCollection(file, mine).add.length, L.importCollection(file, mine).same], [0, 1], "the same request is not added twice");
is([L.importCollection(file, mine.map((r) => L.redact(r))).same, L.importCollection(file.replace("@h/", "@h/{{OTHER}}"), mine.map((r) => L.redact(r))).add.length], [1, 1], "a stripped saved copy still matches; a new variable does not");
const theirs = L.importCollection(file.replace('"name": "A"', '"name": "B"'), mine).add[0];
is([theirs.name, theirs.id !== "a1"], ["B (imported)", true], "a changed one is added beside, never over");
is([L.importCollection(file, []).add[0].id, L.importCollection('{"requests":[null,{"method":"RM"}]}', []).bad], ["a1", 2], "import validates");
let threw = false; try { L.importCollection('{"x":1}', []); } catch { threw = true; }
is(threw, true, "not a collection");

// ---- assertions -----------------------------------------------------------------------------------
const reply = { code: 200, ms: 40, size: 20, body: '{"data":{"items":[{"id":5,"n":"a b"}]}}' };
is(L.assertions("status = 200\ntime < 500\nbody contains items\njson data.items.0.id = 5\njson $.data.items[0].n = a b\n# off", reply).map((c) => c.ok), [true, true, true, true, true], "assertions pass");
is(L.assertions("status 404\ntime < 10\nbody contains zzz\njson data.items.0.id = \"5\"\njson data.constructor.name = x\nprocess.exit(1)", reply).map((c) => c.ok), [false, false, false, false, false, false], "assertions fail");
is([L.isLocal("http://localhost:3000/a"), L.isLocal("http://127.0.0.1"), L.isLocal("http://[::1]:8/"), L.isLocal("http://localhost.evil.com"), L.isLocal("https://h/localhost")], [true, true, true, false, false], "local url");

// ---- curl forms -----------------------------------------------------------------------------------
const curl = (c) => L.parseCurl(`curl ${c}`);
is(curl("-XPOST http://h").method, "POST", "-XPOST");
is(curl("--header='A: b' --url=http://h").headers, "A: b", "--header=");
const multi = curl("-F file=@/etc/hosts http://h");
is([multi.url, multi.method, multi.body, multi.warnings.length], ["http://h", "POST", "", 1], "-F is not guessed");
const js = curl("--json '{\"a\":1}' http://h");
is([js.method, js.url, js.body, js.headers.includes("application/json")], ["POST", "http://h", '{"a":1}', true], "--json");
const g = curl("-G -d a=1 -d b=2 'http://h/p?z=0'");
is([g.method, g.url, g.params, g.body], ["GET", "http://h/p", "z: 0\na: 1\nb: 2", ""], "-G -d");
const ansi = curl("$'http://h/x' -H $'A: it\\'s'");
is([ansi.url, ansi.headers], ["http://h/x", "A: it's"], "$'…'");
const odd = curl("-sSLk --proxy http://p:1 http://h -d @/etc/hosts");
is([odd.url, odd.body, odd.settings.follow, odd.warnings.length], ["http://h", "", true, 3], "unsupported options are named, files not read");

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
// collections stranded in other mods' stores come back once, redacted; the files are only read
{
  const app = fs.mkdtempSync(`${os.tmpdir()}/req-stray-`);
  fs.mkdirSync(`${app}/data/spaces`, { recursive: true }); fs.mkdirSync(`${app}/data/notes`, { recursive: true });
  const stray = JSON.stringify({ "requests.v1:/r": JSON.stringify([{ id: "s1", name: "stray", url: "http://h?token=Sup3rS3cretValue" }]), other: "1" });
  fs.writeFileSync(`${app}/data/spaces/store.json`, stray); fs.writeFileSync(`${app}/data/notes/store.json`, '{"notes.v1":"{}"}');
  const out = await new Promise((done) => { let s = ""; const p = spawn("sh", ["-c", L.STRAY_SH], { env: { ...process.env, HERDR_APP_HOME: app } }); p.stdout.on("data", (d) => (s += d)); p.on("close", () => done(s)); });
  const m = new Map(), shelf2 = { get length() { return m.size; }, key: (i) => [...m.keys()][i], getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
  L.recover(out, shelf2);
  const got = shelf2.getItem("requests.v1:/r");
  is([JSON.parse(got).map((r) => r.name), /Sup3r/.test(got), fs.readFileSync(`${app}/data/spaces/store.json`, "utf8") === stray], [["stray"], false, true], "recover");
  fs.rmSync(app, { recursive: true });
}
console.log("requests ok");
