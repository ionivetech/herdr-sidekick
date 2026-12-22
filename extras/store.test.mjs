// node extras/store.test.mjs — ui.js localStore: never reads or writes another mod's storage, never loses a write.
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../mods/git-panel/ui.js", import.meta.url), "utf8");
const { localStore } = await import("data:text/javascript," + encodeURIComponent(src.slice(src.indexOf("export function localStore"), src.indexOf("// Width of a list | detail split"))));

const mem = (o = {}) => ({ o, get length() { return Object.keys(o).length; }, key: (i) => Object.keys(o)[i], getItem: (k) => o[k] ?? null, setItem: (k, v) => { o[k] = String(v); }, removeItem: (k) => { delete o[k]; } });
const mine = mem({ "notes.v1": "old", gone: "x" }), other = mem({ "notes.v1": "theirs" });
const ticks = [], tick = () => ticks.forEach((f) => f());
globalThis.localStorage = mine;
const s = localStore({ timer: { every: (_ms, f) => ticks.push(f) } });

// the host has switched to another mod's store
globalThis.localStorage = other;
assert.equal(s.getItem("notes.v1"), "old");
s.setItem("notes.v1", "new"); s.removeItem("gone"); tick();
assert.equal(s.getItem("notes.v1"), "new");
assert.deepEqual(other.o, { "notes.v1": "theirs" });
// back in our own context: the timer writes what was held
globalThis.localStorage = mine; tick();
assert.equal(mine.o["notes.v1"], "new"); assert.ok(!("gone" in mine.o));
// normally: written at once, and read through (another copy of this mod may write too)
s.setItem("a", 1); assert.equal(mine.o.a, "1");
mine.o.a = "2"; assert.equal(s.getItem("a"), "2");
console.log("store: ok");
