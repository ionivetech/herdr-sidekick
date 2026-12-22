import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Scrollbar, v_virtual_list, VirtualListScrollHandle, ScrollHandle } from "gpui-base";
import { home, spaces, panes, focused, exec, shared, theme, settings, window, props, notify, run, openOverlay, layout, readTextFile, nextCommand } from "herdr";
import { DiffTab, openDiff, openInEditor } from "./diff.js";
import { tilde, ui as makeUi, mix, G, palette, TYPE, ROW, ICO, RADIUS, listKeys, shx, keyLabel, fwd, localStore } from "./ui.js";
import { ReviewTab, watchAgents, openReview, open_ as reviewOf } from "./review.js";
import { CompareTab, openCompare } from "./compare.js";
import { CommitTab, openCommit } from "./commit.js";
import { HistoryTab, openHistory } from "./history.js";
import { ICON, baseName, fileIcon, parseStatus, ago, readHistory } from "./lib.js";
import { graphKit } from "./graph.js";
import { isConflict, friendly, precheck, markerFiles, stageAllPlan, saveForUndo, stateOf, undoDiscard } from "./guard.js";

// Git panel for the repo of the terminal you are working in, laid out like GitHub Desktop / Zed:
// header (branch ▾ · sync · ⤢ · ⋯) / Changes | History / Staged + Changes list / Stashed (folded) / commit box pinned at the bottom.
// A file clicked anywhere opens a read-only diff in its own Herdr tab (diff.js). Only the git CLI.
// Anything that loses work (discard, drop stash, delete branch, undo commit) asks twice (u.confirm), as do
// push and stage all. A discard can be undone; a commit is checked first (guard.js).
// Never done here: reset --hard, force push, clean -fd.

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false"];
const SEP = "\x1f";
const STEP = 150, NET = 120000, SPACE = 10;
const STATE_SCRIPT = 'd=$(git rev-parse --git-dir) || exit 0; [ -f "$d/MERGE_HEAD" ] && echo merge; [ -d "$d/rebase-merge" ] || [ -d "$d/rebase-apply" ] && echo rebase; [ -f "$d/CHERRY_PICK_HEAD" ] && echo cherry-pick; [ -f "$d/REVERT_HEAD" ] && echo revert; true';

// The focused terminal's folder. When a mod pane (a file or diff tab) has the focus there is none,
// so the last one seen in this space stays.
// Whether this mod's panel is the one on screen (every panel of the layout stays alive, so each one asks before it polls).
function panelShown(id) {
  const find = (n, k) => (n?.id === k ? n : (n?.children ?? []).reduce((f, c) => f ?? find(c, k), null));
  const L = layout(), panel = find(L, "panel"), body = find(L, "panel-body");
  return !panel?.hidden && (!body || body.active === id);
}
const lastBySpace = new Map(); // a file or diff tab has no terminal, so remember each space's folder
function location() {
  const space = spaces().find((s) => s.active), f = focused(), ps = panes(), sid = space?.id;
  const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  // Only trust a pane that really belongs to the shown space (right after a switch the focus can lag).
  const pane = f?.pane ? ps.find((p) => p.pane === f.pane && tabIds.has(p.tab)) : null;
  const cwd = fwd(pane?.cwd || (f?.pane === null ? f.cwd : null), on);
  if (cwd) { lastBySpace.set(sid, { cwd, on }); if (lastBySpace.size > 30) lastBySpace.delete(lastBySpace.keys().next().value); return { cwd, on }; }
  const kept = lastBySpace.get(sid);
  if (kept) return kept;
  const term = ps.find((p) => p.terminal && p.cwd && tabIds.has(p.tab));
  if (term) return { cwd: fwd(term.cwd, on), on };
  return { cwd: fwd(space?.folder, on), on };
}

const CONFLICTS = friendly({ stderr: "CONFLICT" });
const isStaged = (f) => f.x !== " " && f.x !== "?" && !isConflict(f);

export default class GitPanel extends View {
  init(_props, cx) {
    const p = props();
    // pane.go onto this copy (mod.json "focusable") sends "focus": the keyboard goes to the list on screen
    cx.spawn(async (cx) => { for (;;) { if ((await nextCommand()) === "focus") (this.part ?? this).kb?.focus(); cx.notify(); } });
    if (p?.diff) { this.part = new DiffTab(); this.part.init(cx, p); return; }
    if (p?.review) { this.part = new ReviewTab(); this.part.init(cx, p); return; }
    if (p?.compare) { this.part = new CompareTab(); this.part.init(cx, p); return; }
    if (p?.commit) { this.part = new CommitTab(); this.part.init(cx, p); return; }
    if (p?.history) { this.part = new HistoryTab(); this.part.init(cx, p); return; }
    watchAgents(cx); // baselines for "Review agent changes"; runs even while the panel is hidden
    this.store = localStore(cx);
    this.tab = "changes"; this.limit = STEP; this.beat = 0; this.hot = null;
    this.files = []; this.branch = { name: "", upstream: null, ahead: 0, behind: 0 };
    this.commits = []; this.stashes = []; this.stashCount = 0; this.local = []; this.remote = []; this.ops = [];
    this.busy = null; this.error = null; this.confirm = null; this.collapsed = new Set();
    this.includeUntracked = true; this.amend = false; this.lastMsg = ""; this.sig = "";
    this.pending = null; this.checks = null; this.undo = null; this.drafts = new Map(); this.msgRoot = null; this.draftSeen = null;
    this.rebase = this.store.getItem("git.pullRebase") === "1";
    // keyboard: one focus handle for whichever list is on screen; each list keeps its own selection
    this.kb = cx.focus_handle(); this.ch = { sel: null }; this.gr = { sel: null }; this.pk = { sel: null };
    this.chScroll = VirtualListScrollHandle.new(); this.grScroll = VirtualListScrollHandle.new(); this.pkScroll = ScrollHandle.new(); this.chRows = []; this.chSels = []; this.gItems = []; this.pkItems = [];
    const f0 = shared("panel.focus"); this.focusN = f0?.n && Date.now() - f0.n > 3000 ? f0.n : 0; // a fresh one may be why this panel just opened
    cx.timer.every(120, () => { const pf = shared("panel.focus"); if (pf?.id === "graph" && pf.n && pf.n !== this.focusN) { this.focusN = pf.n; this.kb.focus(); } }); // focus may only move from a task, never during render
    this.msg = ""; this.stashMsg = ""; this.branchName = ""; this.filter = "";
    const field = (placeholder, onChange, onSubmit) => {
      const s = InputState.new({ placeholder });
      s.on("change", (_e, cx) => onChange(s.value(), cx));
      if (onSubmit) s.on("submit", (_e, cx) => onSubmit(cx));
      return s;
    };
    this.msgIn = TextareaState.new({ placeholder: `Commit message  (${keyLabel("cmd-enter")} commits)`, rows: 3 });
    this.msgIn.on("change", (_e, cx) => { this.msg = this.msgIn.value(); cx.notify(); });
    this.msgIn.on("submit", (_e, cx) => this.commit(false, cx));
    this.msgIn.on("focus", (_e, cx) => { this.msgFocus = true; cx.notify(); }); // the focus ring
    this.msgIn.on("blur", (_e, cx) => { this.msgFocus = false; cx.notify(); });
    this.stashIn = field("Stash message (optional)", (v) => { this.stashMsg = v; }, (cx) => this.stashPush(cx));
    this.branchIn = field("New branch name", (v, cx) => { this.branchName = v; cx.notify(); }, (cx) => this.createBranch(cx));
    this.filterIn = field("Search message, author or hash", (v, cx) => { this.filter = v.trim().toLowerCase(); cx.notify(); });
    this.refFilter = ""; this.tags = []; this.worktrees = []; this.shut = new Set(["remote", "stash"]); this.picker = false; this.menuOpen = false; this.searching = false; this.commitMenu = false;
    // Branch search runs in git (awk filters the names, head caps them), 200 ms after the last keystroke.
    this.refFilterIn = field("Find or create a branch", (v, cx) => {
      const q = v.trim().toLowerCase(), g = (this.refGen = (this.refGen ?? 0) + 1);
      this.refBusy = true; this.pk.sel = null; cx.notify();
      cx.spawn(async (cx) => {
        await new Promise((r) => cx.timer.after(200, r));
        if (g !== this.refGen || !this.picker) return;
        await this.loadBranches(q);
        if (g === this.refGen) { this.refFilter = q; this.refBusy = false; cx.notify(); }
      });
    }, (cx) => { if (this.pk.sel != null) return; const x = this.local.find((l) => !l.current); if (this.refFilter && x && x.name.toLowerCase() === this.refFilter) { this.switchTo(x, cx); this.closePicker(cx); } });
    this.refresh(cx, true);
    // Follows the terminal you are in within a second; the git status itself reloads every 4s.
    const c0 = shared("git.command"); this.cmdSeen = c0 && Date.now() - c0.n > 3000 ? c0.n : 0; // a fresh one may be why this panel just opened
    cx.timer.every(1000, (cx) => {
      this.paletteCommand(cx);
      this.takeDraft(cx);
      if (this.busy) return;
      if (!panelShown("graph")) { this.away = true; return; } // hidden panel: no git processes at all
      if (this.away) { this.away = false; this.refresh(cx, true); return; }
      // an inactive window does not poll, but a switch of space or folder must not leave the old repo on screen
      if (window()?.active === false) { if (JSON.stringify(location()) !== this.key) this.refresh(cx, true); return; }
      if (JSON.stringify(location()) !== this.key) this.refresh(cx, true);
      else if (++this.beat % 4 === 0) this.refresh(cx);
    });
  }

  close(cx) { return this.part?.close?.(cx); }

  git(args, { read = false, timeout = 30000 } = {}) {
    return exec("git", ["-c", "core.fsmonitor=false", ...(read ? READ : []), ...args], { cwd: this.root, on: this.on, timeout });
  }

  sh(script, args = []) { return shx(["-c", script, "_", ...args], { cwd: this.root, on: this.on, timeout: 30000 }); }

  // ---- loading -------------------------------------------------------------
  refresh(cx, force = false) {
    if (this.loading) { this.again ||= force; return; }
    this.loading = true;
    cx.spawn(async (cx) => {
      try { await this.load(force); this.fatal = null; } catch (e) { this.fatal = String(e?.message ?? e); }
      this.loading = false; cx.notify();
      if (this.again) { this.again = false; this.refresh(cx, true); }
    });
  }

  async load(force) {
    const loc = location(), key = JSON.stringify(loc);
    if (key !== this.key) {
      this.key = key; this.root = null; this.on = loc.on; this.files = []; this.commits = []; this.stashes = []; this.stashCount = 0;
      this.local = []; this.remote = []; this.ops = []; this.sig = ""; this.ch.sel = null; this.gr.sel = null; this.error = null; this.confirm = null;
      this.pending = null; this.checks = null; this.undo = null; this.limit = STEP; this.cwd = loc.cwd; this.remotes = undefined;
    }
    if (!loc.cwd) { this.notRepo = true; return; }
    if (!this.root) {
      // One call gives the repo, its git folder and the shared one (where stashes live), so later polls can read those files without a process.
      let r = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], { cwd: loc.cwd, on: loc.on });
      this.gd = null;
      if (r.code === 0) { const [, dir, common] = r.stdout.split("\n"); if (!loc.on && dir && common) this.gd = { dir, common }; }
      else r = await exec("git", ["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], { cwd: loc.cwd, on: loc.on }); // old git: no --path-format
      this.notRepo = r.code !== 0;
      if (this.notRepo) return;
      this.root = r.stdout.split("\n")[0].trim();
    }
    this.useDraft(`${this.on ?? ""}|${this.root}`);
    const st = await this.git(["status", "--porcelain=v2", "-z", "--branch", "--no-renames", "--untracked-files=all"], { read: true });
    if (st.code !== 0) throw new Error(friendly(st));
    const s = parseStatus(st.stdout);
    this.branch = { name: s.name, upstream: s.upstream, ahead: s.ahead, behind: s.behind, gone: s.gone, detached: !s.oid ? false : s.name.startsWith("HEAD (detached"), unborn: !s.oid };
    if (this.remotes === undefined || force) { const rm = await this.git(["remote"], { read: true }); this.remotes = rm.code === 0 ? rm.stdout.split("\n").filter(Boolean) : []; this.remoteName = this.remotes.includes("origin") ? "origin" : this.remotes[0] ?? null; }
    this.files = s.files;
    let count = 0, ops = [];
    if (this.gd) { // local repo: a few small file reads instead of two more git processes
      const { dir, common } = this.gd, rd = (p) => readTextFile(p).catch(() => null);
      const [stash, merge, rbm, rba, cp, rv] = await Promise.all([rd(`${common}/logs/refs/stash`), rd(`${dir}/MERGE_HEAD`), rd(`${dir}/rebase-merge/head-name`), rd(`${dir}/rebase-apply/next`), rd(`${dir}/CHERRY_PICK_HEAD`), rd(`${dir}/REVERT_HEAD`)]);
      count = stash ? stash.split("\n").filter(Boolean).length : 0;
      ops = [merge !== null && "merge", (rbm !== null || rba !== null) && "rebase", cp !== null && "cherry-pick", rv !== null && "revert"].filter(Boolean);
    } else { // remote machine: ask git
      const [sl, op] = await Promise.all([this.git(["stash", "list", "--format=%gd"], { read: true }), shx(["-c", STATE_SCRIPT], { cwd: this.root, on: this.on })]);
      count = sl.code === 0 ? sl.stdout.split("\n").filter(Boolean).length : 0;
      ops = op.stdout.split("\n").filter(Boolean);
    }
    this.ops = ops;
    const sig = `${s.oid}|${s.name}|${s.upstream}|${s.ahead}|${s.behind}|${count}|${ops.join()}`;
    const changed = sig !== this.sig; this.sig = sig;
    if (count !== this.stashCount) { this.stashCount = count; this.stashes = []; }
    if (this.tab === "changes" && count && (changed || force || !this.stashes.length)) await this.loadStashes();
    if (this.tab === "graph" && (changed || force || !this.commits.length)) await this.loadGraph();
    if (changed || force || Date.now() - (this.wtAt ?? 0) > 5000) await this.loadWorktrees(); // the chips row is always on; worktrees can appear from outside
    if (this.picker && (changed || force)) await this.loadBranches(this.refFilter);
  }

  // The typed message belongs to the repo, not to the folder the terminal is in.
  useDraft(repo) {
    if (repo === this.msgRoot) return;
    if (this.msgRoot) { this.drafts.set(this.msgRoot, this.amend && this.msg === this.lastMsg ? "" : this.msg); this.msg = this.drafts.get(repo) ?? ""; this.msgIn.set_value(this.msg); this.amend = false; }
    this.msgRoot = repo;
  }

  // Notes sends ticked items as a commit message draft: {space, text, n}. It only ever fills an empty box.
  takeDraft(cx) {
    const d = shared("git.draft");
    if (!d?.n || d.n === this.draftSeen) return;
    if (Date.now() - d.n > 600000) { this.draftSeen = d.n; return; }
    if (!this.root || JSON.stringify(location()) !== this.key || (d.space && d.space !== spaces().find((s) => s.active)?.id)) return; // until its repo is loaded
    this.draftSeen = d.n;
    if (this.msg.trim()) notify({ title: "Draft not used", body: "The commit box already has a message", level: "info", timeout: 3000 });
    else { this.msg = String(d.text ?? ""); this.msgIn.set_value(this.msg); this.tab = "changes"; }
    cx.notify();
  }

  async loadStashes() {
    const sl = await this.git(["stash", "list", `--format=%gd${SEP}%ct${SEP}%s${SEP}%H`], { read: true });
    this.stashes = sl.code === 0 ? sl.stdout.split("\n").filter(Boolean).map((l) => { const [ref, ct, subject, hash] = l.split(SEP); return { ref, when: ago(+ct), subject, hash }; }) : [];
  }

  async loadGraph() {
    this.commits = (await readHistory((a) => this.git(a, { read: true }), this.limit)) ?? [];
  }

  // q: a lowercase name filter applied in the shell (awk on the short name), so the panel only gets matches; at most 400 refs.
  async loadBranches(q = "") {
    const BR = 'git --no-optional-locks -c core.fsmonitor=false -c core.quotepath=false for-each-ref --sort=-committerdate "--format=$1" "$3" | awk -F "$(printf \'\\037\')" -v q="$2" \'q == "" || index(tolower($2), q)\' | head -n "$4"';
    const [r, tg] = await Promise.all([
      Promise.all([["refs/heads", "500"], ["refs/remotes", "150"]].map(([ns, n]) => shx(["-c", BR, "sh", `%(refname)${SEP}%(refname:short)${SEP}%(upstream:short)${SEP}%(upstream:track)${SEP}%(objectname:short)${SEP}%(subject)${SEP}%(HEAD)${SEP}%(committerdate:unix)`, q, ns, n], { cwd: this.root, on: this.on, timeout: 15000 })))
        .then(([a2, b2]) => ({ code: a2.code === 0 ? 0 : a2.code, stdout: `${a2.stdout}${b2.code === 0 ? b2.stdout : ""}` })),
      q ? Promise.resolve({ code: 1 }) : this.git(["for-each-ref", "--sort=-creatordate", "--count=60", `--format=%(refname:short)${SEP}%(creatordate:unix)${SEP}%(subject)`, "refs/tags"], { read: true }),
    ]);
    if (r.code !== 0) return;
    const rows = r.stdout.split("\n").filter(Boolean).map((l) => {
      const [ref, short, upstream, track, hash, subject, head, ct] = l.split(SEP);
      const name = ref.startsWith("refs/heads/") ? ref.slice(11) : ref.startsWith("refs/remotes/") ? ref.slice(13) : short;
      return { ref, name, upstream, gone: track === "[gone]", ahead: +(/ahead (\d+)/.exec(track)?.[1] ?? 0), behind: +(/behind (\d+)/.exec(track)?.[1] ?? 0), hash, subject, current: head === "*", when: ago(+ct) };
    });
    this.local = rows.filter((b) => b.ref.startsWith("refs/heads/"));
    this.remote = rows.filter((b) => b.ref.startsWith("refs/remotes/") && !b.ref.endsWith("/HEAD"));
    if (!q || tg.code === 0) this.tags = tg.code === 0 ? tg.stdout.split("\n").filter(Boolean).map((l) => { const [name, ct, subject] = l.split(SEP); return { name, when: ago(+ct), subject }; }) : [];
  }

  async loadWorktrees() {
    const wt = await this.git(["worktree", "list", "--porcelain"], { read: true });
    this.wtAt = Date.now();
    this.worktrees = wt.code !== 0 ? [] : wt.stdout.split("\n\n").filter(Boolean).map((blk, i) => {
      const w = { main: i === 0, path: "", head: "", branch: null, detached: false, locked: false, prunable: false, bare: false };
      for (const l of blk.split("\n")) {
        if (l.startsWith("worktree ")) w.path = l.slice(9);
        else if (l.startsWith("HEAD ")) w.head = l.slice(5, 12);
        else if (l.startsWith("branch ")) w.branch = l.slice(7).replace(/^refs\/heads\//, "");
        else if (l === "detached") w.detached = true;
        else if (l.startsWith("locked")) w.locked = true;
        else if (l.startsWith("prunable")) w.prunable = true;
        else if (l === "bare") w.bare = true;
      }
      return w;
    }).filter((w) => w.path && !w.bare);
  }

  // ---- worktrees: Herdr's own New / Remove dialogs do the work (folder convention, setup scripts) ----
  worktreeDialog(action) {
    const space = spaces().find((s) => s.active);
    if (!space) return;
    openOverlay({ mod: "worktree", kind: "dialog", ...(action === "new" ? { width: 460, height: 280 } : { width: 440, height: 260 }), props: { space: space.id, folder: this.root, action } });
    this.wtAt = 0; // re-read the list soon after
  }

  // Switches to the Herdr space that shows this worktree, or opens it as a new space.
  openWorktree(w) {
    const all = spaces(), ps = panes();
    const hit = all.find((s) => s.folder === w.path) ?? all.find((s) => ps.some((p) => p.terminal && p.cwd && (p.cwd === w.path || p.cwd.startsWith(`${w.path}/`)) && (s.tabs ?? []).some((t) => t.id === p.tab)));
    if (hit) run("space.select", { id: hit.id }); else run("space.new", { folder: w.path });
  }

  // ---- actions -------------------------------------------------------------
  // Runs git commands one after another, stops at the first failure, then reloads everything.
  act(label, list, cx, timeout = 30000) {
    if (this.busy || !this.root) return;
    this.busy = label; this.error = null; this.confirm = null; this.pending = null; this.checks = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        for (const step of list) {
          const args = typeof step === "function" ? await step() : step;
          if (!args) continue;
          if (args.error) { this.error = args.error; break; }
          const r = await this.git(args, { timeout });
          if (r.code !== 0) { this.error = friendly(r); break; }
        }
        const DONE = { Fetching: "Fetched", Pulling: "Pulled", Pushing: "Pushed", Syncing: "Synced", Publishing: "Published", "Committing & pushing": "Committed and pushed" };
        if (!this.error && DONE[label]) notify({ title: DONE[label], body: this.branch.name, level: "success", timeout: 2500 });
      } catch (e) { this.error = String(e?.message ?? e); }
      this.busy = null;
      await this.load(true).catch((e) => { this.fatal = String(e?.message ?? e); });
      if (this.error === CONFLICTS && this.ops.length) this.error = null; // the "in progress" banner already says it
      cx.notify();
    });
  }
  ask(key, cx) { this.confirm = key; cx.notify(); }
  arm(key) { return (v, cx) => { this.confirm = v ? key : null; cx.notify(); }; } // setArmed for u.confirm

  stage(p, cx) {
    const f = this.files.find((x) => x.path === p);
    this.act("Staging", [async () => {
      if (f && isConflict(f) && (await markerFiles((a, b) => this.sh(a, b), [p])).length) return this.toConflict(p);
      return ["add", "--", p];
    }], cx);
  }
  // A file with markers is not staged: its Conflict tab opens instead.
  toConflict(path) {
    this.openChange({ x: "U", y: "U", path });
    return { error: `${baseName(path)} still has conflict markers, so nothing was staged: resolve it in the Conflict tab.` };
  }
  unstage(p, cx) { this.act("Unstaging", [["reset", "-q", "--", p]], cx); }
  ask_(pending, cx) { this.pending = pending; this.error = null; cx.notify(); } // a yes/no banner for what cannot be taken back lightly
  stageAll(cx) {
    this.ask_({ id: "stage-all", title: "Stage every change?", text: "git add -A. New files that look like secrets (.env, keys) are left out.", label: "Stage all", run: (cx) => this.act("Staging", [async () => {
      const st = await this.git(["status", "--porcelain=v2", "-z", "--branch", "--no-renames", "--untracked-files=all"], { read: true });
      if (st.code !== 0) return { error: friendly(st) };
      const plan = await stageAllPlan((a, b) => this.sh(a, b), parseStatus(st.stdout).files);
      if (plan.marked) return this.toConflict(plan.marked[0]);
      if (plan.skipped.length) notify({ title: `Left out ${plan.skipped.length} secret-looking file${plan.skipped.length > 1 ? "s" : ""}`, body: `${plan.skipped.join(", ")}: use its + if you mean to stage it`, level: "warning", timeout: 8000 });
      return plan.args;
    }], cx) }, cx);
  }
  unstageAll(cx) { this.act("Unstaging", [["reset", "-q"]], cx); }
  discard(f, cx) {
    this.undo = null;
    this.act("Discarding", [async () => {
      const id = String(Date.now()), sh = (a, b) => this.sh(a, b);
      await saveForUndo(sh, f.path, id);
      const r = await this.git(f.x === "?" ? ["clean", "-fd", "--", f.path] : ["restore", "--", f.path]);
      if (r.code !== 0) return { error: friendly(r) };
      const undo = { path: f.path, id, after: await stateOf(sh, f.path) };
      this.undo = undo; cx.timer.after(20000, () => { if (this.undo === undo) { this.undo = null; cx.notify(); } });
      return null;
    }], cx);
  }
  undoLast(cx) {
    const undo = this.undo;
    if (!undo) return;
    this.undo = null;
    this.act("Restoring", [async () => { const e = await undoDiscard((a, b) => this.sh(a, b), undo); return e ? { error: e } : null; }], cx);
  }
  fetch(cx) { this.act("Fetching", [["fetch", "--all", "--prune"]], cx, NET); }
  pullArgs() { return ["pull", "--no-edit", this.rebase ? "--rebase" : "--no-rebase"]; }
  pull(cx) { this.act("Pulling", [this.pullArgs()], cx, NET); }
  confirmPush(label, run, cx) {
    const b = this.branch, to = b.upstream ?? `${this.remoteName ?? "origin"} (new branch)`;
    this.ask_({ id: "push", title: `${label} to ${to}?`, text: b.upstream ? `${b.ahead ? `${b.ahead} commit${b.ahead > 1 ? "s" : ""} to send` : "Sends your commits"}${b.behind ? `, after pulling ${b.behind}` : ""}.` : `Publishes ${b.name} for the first time.`, label, run }, cx);
  }
  push(cx) { this.confirmPush("Push", (cx) => this.act("Pushing", [this.pushArgs()], cx, NET), cx); }
  pushArgs() { return this.branch.upstream ? ["push"] : ["push", "-u", this.remoteName ?? "origin", "HEAD"]; }
  // VS Code's "Sync Changes": pull what is new, then push what is ours. "Publish Branch" with no upstream.
  sync(cx) {
    const b = this.branch;
    if (b.upstream && b.behind && !b.ahead) return this.pull(cx); // nothing of ours goes out
    const steps = b.upstream ? [...(b.behind ? [this.pullArgs()] : []), this.pushArgs()] : [this.pushArgs()];
    this.confirmPush(b.upstream ? (b.behind ? "Sync" : "Push") : "Publish", (cx) => this.act(b.upstream ? "Syncing" : "Publishing", steps, cx, NET), cx);
  }
  // act() needs a repo root, which a folder without a repo has not got yet
  init_(cx) {
    if (this.busy) return;
    this.busy = "Initialising"; cx.notify();
    cx.spawn(async (cx) => {
      const r = await exec("git", ["-c", "core.fsmonitor=false", "init"], { cwd: this.cwd, on: this.on }).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) this.error = friendly(r);
      this.busy = null; this.key = null; await this.load(true).catch(() => {}); cx.notify();
    });
  }
  // the first commit has no parent: un-commit it by deleting the branch ref (files stay staged)
  undoCommit(cx) { this.act("Undoing commit", [async () => (await this.git(["rev-parse", "-q", "--verify", "HEAD~1"], { read: true })).code === 0 ? ["reset", "--soft", "HEAD~1"] : ["update-ref", "-d", "HEAD"]], cx); }
  stashPush(cx) {
    const a = ["stash", "push"];
    if (this.includeUntracked) a.push("-u");
    if (this.stashMsg.trim()) a.push("-m", this.stashMsg.trim());
    this.stashIn.set_value(""); this.stashMsg = "";
    this.act("Stashing", [a], cx);
  }
  stashOp(op, s, cx) {
    this.act(op, [async () => {
      if ((await this.git(["rev-parse", "-q", "--verify", s.ref], { read: true })).stdout?.trim() !== s.hash) return { error: "The stash list changed (something else stashed or dropped). Nothing was done; check the list again." };
      if (op === "drop") return ["stash", op, s.ref];
      const r = await this.git(["stash", op, "--index", s.ref]); // --index: what was staged comes back staged
      if (r.code === 0) return null;
      if (!/without --index|conflicts in index|index was not unstashed/i.test(`${r.stderr}${r.stdout}`)) return { error: friendly(r) };
      notify({ title: "Staged split not restored", body: "The stash no longer fits the index, so its changes come back unstaged", level: "warning" });
      return ["stash", op, s.ref];
    }], cx);
  }
  switchTo(b, cx) { this.act("Switching", [b.ref.startsWith("refs/remotes/") ? ["switch", "--track", b.name] : ["switch", b.name]], cx); }
  merge(b, cx) { this.act("Merging", [["merge", "--no-edit", b.name]], cx, NET); }
  deleteBranch(b, cx) { this.act("Deleting", [["branch", "-d", b.name]], cx); }
  createBranch(cx) {
    const n = this.branchName.trim();
    if (!n) return;
    this.branchIn.set_value(""); this.branchName = "";
    this.act("Creating branch", [["switch", "-c", n]], cx);
  }
  abort(kind, cx) { this.act("Aborting", [[kind, "--abort"]], cx); }
  continueOp(kind, cx) { this.checked(() => this.act("Continuing", [["-c", "core.editor=true", kind, "--continue"]], cx), cx); }

  toggleAmend(cx) {
    this.amend = !this.amend;
    if (!this.amend) { if (this.msg === this.lastMsg) { this.msgIn.set_value(""); this.msg = ""; } cx.notify(); return; }
    cx.spawn(async (cx) => {
      const r = await this.git(["log", "-1", "--format=%B"], { read: true });
      if (r.code === 0 && !this.msg.trim()) { this.lastMsg = r.stdout.trim(); this.msgIn.set_value(this.lastMsg); this.msg = this.lastMsg; }
      cx.notify();
    });
  }

  // Why a commit cannot run, or null.
  whyNot() {
    if (this.files.some(isConflict)) return "Resolve the conflicted files (marked !) and stage them, then commit.";
    if (this.amend || this.ops.includes("merge")) return null;
    if (!this.files.some(isStaged)) return "Nothing is staged: press + on a file, or Stage all, then commit.";
    return this.msg.trim() ? null : "Write a commit message first.";
  }

  // Runs `go` straight away, or after the person has seen what the pre-commit check found.
  checked(go, cx) {
    if (this.busy || !this.root) return;
    this.busy = "Checking"; this.error = null; this.checks = null; cx.notify();
    cx.spawn(async (cx) => {
      let found = null;
      try { found = await precheck((a) => this.git(a, { read: true }), (a, b) => this.sh(a, b)); } catch (e) { this.error = `Could not check the staged files: ${e?.message ?? e}`; }
      this.busy = null;
      if (found?.length) this.checks = { found, go }; else if (found) go();
      cx.notify();
    });
  }

  commit(andPush, cx) {
    if (this.busy) return;
    const why = this.whyNot();
    if (why) { this.error = why; cx.notify(); return; }
    const push = andPush && !this.amend;
    const run = (cx) => this.checked(() => this.doCommit(push, cx), cx);
    if (push) this.confirmPush("Commit and push", run, cx); else run(cx);
  }

  doCommit(andPush, cx) {
    const m = this.msg.trim(), amend = this.amend;
    const list = [amend ? ["commit", "--amend", ...(m ? ["-m", m] : ["--no-edit"])] : ["commit", ...(m ? ["-m", m] : ["--no-edit"])],
      // the message is cleared only once the commit is in: a failing hook must not eat it
      () => { this.msgIn.set_value(""); this.msg = ""; this.amend = false; return null; }];
    if (andPush) list.push(this.pushArgs());
    this.act(amend ? "Amending" : andPush ? "Committing & pushing" : "Committing", list, cx, NET);
  }

  // What the pre-commit check found: where and what kind, never the value.
  renderChecks(t, u) {
    const { found, go } = this.checks, markers = found.find((f) => f.marker), close = (cx) => { this.checks = null; this.confirm = null; cx.notify(); };
    return v_flex().id("checks").flex_none().mx(G).mb(10).p(10).gap(6).rounded(RADIUS.card).border_1().border_color(t.warning)
      .child(div().font_semibold().text_size(TYPE.body).child(`Check before committing (${found.length})`))
      .children(found.slice(0, 6).map((f) => div().whitespace_normal().text_size(TYPE.meta).text_color(f.marker ? t.danger : t.muted).child(`${f.path}${f.line ? `:${f.line}` : ""} · ${f.kind}`)))
      .when(found.length > 6, (el) => el.child(div().text_size(TYPE.meta).text_color(t.dim).child(`and ${found.length - 6} more`)))
      .child(h_flex().gap(6).flex_wrap()
        .when(!!markers, (el) => el.child(u.button("checks-open", "Open file", () => openInEditor(this.root, this.on, `${this.root}/${markers.path}`, markers.line), { size: "sm" })))
        .child(u.confirm("anyway", "Commit anyway", this.confirm === "anyway", this.arm("anyway"), (cx) => { close(cx); go(); }))
        .child(u.button("checks-x", "Cancel", close, { variant: "ghost", size: "sm" })));
  }

  // Opens a working-tree / staged file as a diff tab.
  openChange(f, kind) {
    if (isConflict(f)) { openDiff({ root: this.root, on: this.on, kind: "conflict", path: f.path, status: "!", label: "Conflict", title: `${baseName(f.path)} · Conflict` }); return; } // a tab with each conflict block to resolve
    const tag = kind === "staged" ? "Staged" : f.x === "?" ? "Untracked" : "Changes";
    const letter = isConflict(f) ? "!" : f.x === "?" ? "U" : kind === "staged" ? f.x : f.y === " " ? f.x : f.y;
    openDiff({ root: this.root, on: this.on, kind: f.x === "?" ? "untracked" : kind, path: f.path, status: letter === "!" ? "M" : letter, label: tag, title: `${baseName(f.path)} · ${tag}` });
  }

  // Commit and stash details open as a big tab (commit.js): info and files on the left, the diff on the right.
  openCommitTab(c) { openCommit({ root: this.root, on: this.on, kind: "commit", ref: c.hash, subject: c.subject, author: c.author, when: c.when }); }
  openStash(s) { openCommit({ root: this.root, on: this.on, kind: "stash", ref: s.hash, title: s.ref, subject: s.subject, when: s.when }); }

  setTab(tab, cx) {
    this.tab = tab; this.confirm = null;
    // switch at once with what is cached; reload behind it (History was blank until git log returned)
    if (tab === "graph") cx.spawn(async (cx) => { await this.loadGraph(); cx.notify(); });
    if (tab === "changes" && this.stashCount) cx.spawn(async (cx) => { await this.loadStashes(); cx.notify(); });
    cx.notify();
  }

  // ---- render ----------------------------------------------------------------
  // Layout: header (branch picker · sync · ⤢ · ⋯) / tabs (Changes · History) / body.
  // Branches and worktrees live in one picker that opens from the branch name.
  render(cx) {
    if (this.part) return this.part.render(cx);
    const t = palette(theme()), u = makeUi(t, ICON), mono = settings().font_family;
    const root = v_flex().id("git-panel").size_full().relative().bg(t.surface).text_color(t.foreground).text_size(TYPE.body);

    if (this.fatal) return root.child(u.state({ kind: "error", title: "Git could not read this folder", body: this.fatal, retry: (cx) => this.refresh(cx, true) }));
    if (this.notRepo) return root.child(u.state({ icon: "branch", title: "Not a git repository",
      body: this.cwd ? `${tilde(this.cwd)} is not in a repo. Focus a terminal inside one.` : "Focus a terminal inside a repo to see its changes.",
      cta: this.cwd && this.cwd !== fwd(home()) && this.cwd !== "/" && u.button("init", "Start a repository here", (cx) => this.init_(cx), { variant: "secondary", icon: "plus", tip: "git init" }) }));
    if (!this.root) return root.child(u.progress(true)).child(u.state({ kind: "loading", title: "Reading repository…" }));

    const b = this.branch, busy = !!this.busy, working = busy || this.loading, detached = b.name.startsWith("HEAD");
    const repo = baseName(this.worktrees.find((w) => w.main)?.path ?? this.root);
    const inWorktree = this.worktrees.length > 1 && !this.worktrees.find((w) => w.path === this.root)?.main;

    const arrow = (n, icon) => h_flex().gap(2).items_center().child(u.ico(icon, ICO.inline)).child(String(n));
    // One sync control that says what it will do.
    const sync = busy ? u.button("sync", `${this.busy}…`, () => {}, { size: "sm", loading: true })
      : detached ? null
      : b.unborn ? null // nothing to push before the first commit
      : !b.upstream && !this.remoteName ? div().id("no-remote").px(6).text_size(TYPE.meta).text_color(t.dim).tooltip("This repo has no remote yet. Add one with: git remote add origin <url>").child("Local only")
      : !b.upstream ? u.button("sync", "Publish", (cx) => this.sync(cx), { variant: "primary", size: "sm", icon: "publish", tip: b.gone ? `Its branch on ${this.remoteName} was deleted. Publish it again to ${this.remoteName}.` : `Publish: push this branch to ${this.remoteName} for the first time` })
      : b.ahead || b.behind ? u.button("sync", h_flex().gap(6).items_center().when(!!b.behind, (el) => el.child(arrow(b.behind, "arrow-down"))).when(!!b.ahead, (el) => el.child(arrow(b.ahead, "arrow-up"))), (cx) => this.sync(cx), { variant: "primary", size: "sm", tip: `Sync with ${b.upstream}: ${b.behind ? `pull ${b.behind}` : ""}${b.behind && b.ahead ? ", then " : ""}${b.ahead ? `push ${b.ahead}` : ""}` })
      : u.iconButton("sync", "check", (cx) => this.fetch(cx), { tip: `Up to date with ${b.upstream}. Click to check again (fetch).` });

    // ⤢: on History the history big (list | commit), starting on the picked commit; on Changes, Compare (this branch against another)
    const picked = this.tab === "graph" ? this.gItems[this.gr.sel] : null;
    const big = u.openBig("open-big", () => (this.tab === "graph" ? openHistory(this.root, this.on, picked?.hash) : openCompare(this.root, this.on)), this.tab === "graph" ? "Open the history in a tab" : "Compare with a branch, in a tab");
    const header = u.header({
      title: b.name || "(no branch)", titleTip: this.picker ? null : "Switch branch or worktree",
      // the branch picker is a dropdown under the title, not a page
      titlePopover: (el) => u.popover("picker-pop", el, this.renderPicker(t, u), this.picker, (v, cx) => (v ? this.openPicker(cx) : this.closePicker(cx)), { anchor: "top_left" }),
      subtitle: inWorktree ? `${repo} · worktree ${baseName(this.root)}` : repo, tip: this.root,
      actions: [sync, big, u.dropdown("more", "more", this.renderMenu(t, u), this.menuOpen, (v, cx) => { this.menuOpen = v; cx.notify(); }, { tip: "More actions" })].filter(Boolean),
    });

    const filterIcon = this.tab === "graph" ? [u.iconButton("find", "search", (cx) => { this.searching = !this.searching; if (!this.searching) { this.filterIn.set_value(""); this.filter = ""; } else this.filterIn.focus?.(); cx.notify(); }, { tip: "Search history", active: this.searching })] : [];
    const tabs = u.tabs([
      { id: "changes", label: "Changes", count: this.files.length },
      { id: "graph", label: "History" },
    ], this.tab, (id, cx) => this.setTab(id, cx), "tab", filterIcon);

    const op = this.ops[0];
    const notices = [];
    if (op) notices.push(u.banner("warning", `Resolve the conflicts, stage the files, then ${op === "merge" ? "commit (an empty message uses git's merge message)" : "continue"}.`, [
      ...(op !== "merge" ? [u.button("op-continue", "Continue", (cx) => this.continueOp(op, cx), { variant: "primary", size: "sm", disabled: busy })] : []),
      u.confirm("op-abort", "Abort", this.confirm === "abort", this.arm("abort"), (cx) => this.abort(op, cx), { tip: `Cancel the ${op}` }),
    ], { title: `${op[0].toUpperCase()}${op.slice(1)} in progress`, id: "op" }));
    if (this.confirm === "undo") notices.push(u.banner("warning", "Its changes come back as staged files.", [
      u.confirm("undo-commit", "Undo", true, this.arm("undo"), (cx) => this.undoCommit(cx)),
    ], { title: "Undo the last commit?", id: "undo" }));
    if (this.pending) {
      const p = this.pending;
      notices.push(u.banner("warning", p.text, [u.confirm(`ask-${p.id}`, p.label, true, (_v, cx) => { this.pending = null; cx.notify(); }, p.run)], { title: p.title, id: "ask" }));
    }
    if (this.checks) notices.push(this.renderChecks(t, u));
    if (this.undo) notices.push(u.undoBar(`Discarded ${baseName(this.undo.path)}`, (cx) => this.undoLast(cx), { id: "undo-discard" }));
    if (this.error) notices.push(u.banner("danger", this.error, [u.iconButton("err-x", "close", (cx) => { this.error = null; cx.notify(); }, { tip: "Dismiss" })], { id: "err" }));

    const body = this.tab === "changes" ? this.renderChanges(t, u) : this.renderGraph(t, u, mono);
    // the progress line lies over the header's bottom edge: no room taken while idle
    return root.child(div().relative().flex_none().child(header).child(div().absolute().bottom(0).left(0).right(0).child(u.progress(working)))).child(tabs.pt(6))
      .children(notices).child(body);
  }

  renderMenu(t, u) {
    const b = this.branch, busy = !!this.busy;
    return [
      { id: "fetch", label: "Fetch", icon: "refresh", tip: "Check the remote for new commits; changes nothing locally", disabled: busy, onClick: (cx) => this.fetch(cx) },
      { id: "pull", label: "Pull", icon: "arrow-down", disabled: busy || !b.upstream, onClick: (cx) => this.pull(cx) },
      { id: "push", label: "Push", icon: "arrow-up", disabled: busy || !b.upstream || !b.ahead, onClick: (cx) => this.push(cx) },
      { id: "rebase", label: "Pull with rebase", on: this.rebase, tip: "On: your commits are replayed on top of the remote. Off: a merge commit.", onClick: (cx) => { this.rebase = !this.rebase; this.store.setItem("git.pullRebase", this.rebase ? "1" : "0"); cx.notify(); } },
      { sep: true },
      { id: "compare", label: "Compare with branch…", icon: "compare", tip: "Every file that differs from a branch you pick, in a big tab: a pull request before you open it", disabled: !this.root, onClick: () => openCompare(this.root, this.on) },
      { id: "review", label: "Review agent changes", icon: "compare", ai: true, onClick: () => openReview(this.root) },
      { id: "stash", label: "Stash changes", icon: "stash", disabled: busy || !this.files.length, tip: "Put your uncommitted work aside (new files too)", onClick: (cx) => this.stashPush(cx) },
      { id: "amend", label: "Amend last commit", on: this.amend, onClick: (cx) => { this.tab = "changes"; this.toggleAmend(cx); } },
      { id: "undo", label: "Undo last commit…", icon: "undo", disabled: busy || (!!b.upstream && b.ahead === 0), tip: "Its changes come back as staged. Only for commits not pushed yet.", onClick: (cx) => this.ask("undo", cx) },
      { sep: true },
      { id: "wt", label: "New worktree…", icon: "plus", disabled: !!this.on, tip: "A second folder of this repo on its own branch, opened as its own space", onClick: () => this.worktreeDialog("new") },
      { id: "refresh", label: "Refresh", icon: "refresh", onClick: (cx) => this.refresh(cx, true) },
    ];
  }

  // "Git: commit…" / "Git: switch branch…" from the top-bar palette (tabs-graph posts them to "git.command").
  paletteCommand(cx) {
    const c = shared("git.command");
    if (!c?.n || c.n === this.cmdSeen) return;
    // these two act on what is loaded: wait (a few seconds) for the panel to show the focused repo
    if ((c.cmd === "push" || c.cmd === "stage-all") && Date.now() - c.n < 10000 && (this.busy || this.loading || this.away || !this.root || JSON.stringify(location()) !== this.key)) return;
    this.cmdSeen = c.n;
    if (c.cmd === "push" || c.cmd === "stage-all") {
      if (!this.root) return;
      this.tab = "changes";
      if (c.cmd === "stage-all") this.stageAll(cx);
      else cx.spawn(async (cx) => { // the last poll may be seconds old: read again before saying there is nothing to push
        await this.load(true).catch(() => {});
        if (this.branch.upstream && !this.branch.ahead) notify({ title: "Nothing to push", body: this.branch.name, level: "info", timeout: 2500 });
        else this.push(cx);
      });
    } else if (c.cmd === "commit") { if (this.tab !== "changes") this.setTab("changes", cx); cx.timer.after(30, () => this.msgIn.focus?.()); cx.notify(); }
    else if (c.cmd === "switch-branch") this.openPicker(cx);
    else if (c.cmd === "compare" && this.root) openCompare(this.root, this.on);
  }

  // ---- branch & worktree picker -------------------------------------------------
  openPicker(cx) {
    if (this.picker) return;
    this.picker = true; this.menuOpen = false; this.refFilterIn.set_value(""); this.refFilter = ""; this.refBusy = false; this.refGen = (this.refGen ?? 0) + 1; this.pk.sel = null;
    // shortcut: the popover takes focus as it opens, at no event we can hook; retry a few times, until Popover reports when its content is mounted
    for (const ms of [60, 200, 450]) cx.timer.after(ms, () => { if (this.picker) this.refFilterIn.focus(); });
    cx.spawn(async (cx) => { await Promise.all([this.loadBranches(), this.loadWorktrees()]); cx.notify(); });
    cx.notify();
  }

  closePicker(cx) { this.picker = false; this.confirm = null; this.pickAct = null; cx.notify(); }

  renderPicker(t, u) {
    if (!this.picker) return div();
    const q = this.refFilter, busy = !!this.busy, close = (cx) => this.closePicker(cx);
    const hit = (...xs) => !q || xs.some((x) => (x ?? "").toLowerCase().includes(q));
    // A plain scroll list (a virtual list draws nothing inside a popover). Kept light: few rows (git already filtered
    // them, see loadBranches), per-branch actions in a right-click bar. ↑↓ pick a row, Enter = click (listKeys below).
    const rows = [], LOCAL_MAX = 60, REMOTE_MAX = 30;
    this.pkItems = [];
    const add = (key, h, el, onClick, onRight) => rows.push({ key, h, el: el.id(key).flex_none()
      .when(!!onClick, (e) => e.on_click((_e, cx) => onClick(cx))).when(!!onRight, (e) => e.on_mouse_down("right", (_e, cx) => onRight(cx))) });
    const line = (key, { title, meta, right = [], onClick, current, onRight }) => {
      const on = this.pk.sel === this.pkItems.length;
      this.pkItems.push({ key, onClick, row: rows.length });
      add(key, ROW.list, u.sel(h_flex().h(ROW.list).px(G - 6).gap(9).items_center().cursor_pointer().hover((s) => s.bg(u.rowSel)), on, true)
        .child(div().w(ICO.ui).flex_none().child(current ? u.ico("check", ICO.ui).text_color(t.accent) : ""))
        .child(div().flex_shrink_0().max_w("65%").truncate().text_color(current ? t.accent : t.foreground).when(current, (el) => el.font_medium()).child(title))
        .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(meta ?? ""))
        .children(right), onClick, onRight);
    };
    const arrowCount = (n, icon, what) => h_flex().id(`${icon}-${n}`).flex_none().gap(1).items_center().text_size(TYPE.meta).text_color(t.dim).tooltip(`${n} commit${n > 1 ? "s" : ""} ${what}`).child(u.ico(icon, 10)).child(String(n));
    const head = (key, title, n, onClick, open) => add(key, 30, u.section(title, { count: n, id: `${key}-s`, open }), onClick);

    const wts = this.worktrees.filter((w) => hit(w.path, w.branch));
    const upstreams = new Set(this.local.map((l) => l.upstream));
    const locals = [...this.local].sort((a, b2) => b2.current - a.current);
    const remotes = this.remote.filter((x) => !upstreams.has(x.name));
    const exact = this.local.some((x) => x.name.toLowerCase() === q) || !q;

    head("h-wt", "Worktrees", wts.length);
    if (this.worktrees.length < 2 && !q) add("wt-help", 56, div().px(G).pb(8).text_size(TYPE.meta).text_color(t.dim).whitespace_normal()
      .child("A worktree is a second folder of this repo on another branch. Give one to an agent (or a review) and keep working here; each opens as its own space."));
    for (const w of wts) line(`pw-${w.path}`, {
      title: baseName(w.path), meta: w.branch ?? `detached ${w.head}`, current: w.path === this.root,
      right: [w.path === this.root ? u.count("here") : h_flex().flex_none().gap(2).items_center().text_color(t.dim).child(u.count("open")).child(u.ico("chevron-right", ICO.inline))],
      onClick: (cx) => { if (w.path !== this.root && !this.on) { this.openWorktree(w); close(cx); } },
    });
    if (!q) line("wt-new", { title: "New worktree…", meta: "its own folder and space", right: [u.ico("plus", ICO.ui).text_color(t.dim)], onClick: (cx) => { close(cx); this.worktreeDialog("new"); } });

    head("h-br", "Branches", locals.length);
    if (q && !exact) line("create", { title: `Create “${this.refFilterIn.value().trim()}”`, meta: `from ${this.branch.name}`, onClick: (cx) => { this.branchName = this.refFilterIn.value().trim(); this.createBranch(cx); close(cx); } });
    for (const x of locals.slice(0, LOCAL_MAX)) line(`pb-${x.ref}`, {
      title: x.name, meta: x.current ? "current" : x.subject, current: x.current,
      right: [...(x.gone ? [u.pill("gone", { color: t.danger, tip: "Its branch on the remote was deleted" })] : []), ...(x.ahead ? [arrowCount(x.ahead, "arrow-up", "ahead of its upstream")] : []), ...(x.behind ? [arrowCount(x.behind, "arrow-down", "behind its upstream")] : []), u.count(x.when)],
      onClick: (cx) => { if (!x.current && !busy) { this.switchTo(x, cx); close(cx); } },
      onRight: (cx) => { if (!x.current) { this.pickAct = x.ref; this.confirm = null; cx.notify(); } },
    });
    if (locals.length > LOCAL_MAX) add("br-more", ROW.list, div().px(G).py(6).text_size(TYPE.meta).text_color(t.dim).child(`${locals.length - LOCAL_MAX}+ more: type to narrow`));
    const openR = !!q || !this.shut.has("remote");
    head("sec-remote", "Remote branches", remotes.length, (cx) => { if (this.shut.has("remote")) this.shut.delete("remote"); else this.shut.add("remote"); cx.notify(); }, openR);
    if (openR) for (const x of remotes.slice(0, REMOTE_MAX)) line(`pr-${x.ref}`, { title: x.name, meta: x.subject, right: [u.count(x.when)], onClick: (cx) => { if (!busy) { this.switchTo(x, cx); close(cx); } } });

    const H = Math.min(420, rows.reduce((a2, r) => a2 + r.h, 0) + 12);
    // right-clicked branch: its actions in a bar under the search field
    const act = this.pickAct && this.local.find((x) => x.ref === this.pickAct);
    const actBar = act && !act.current && h_flex().flex_none().px(G).py(6).gap(8).items_center().border_b(1).border_color(u.line)
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE.body).text_color(t.muted).child(act.name))
      .child(u.link("pk-merge", `Merge into ${this.branch.name}`, (cx) => { this.merge(act, cx); close(cx); }, { tip: `Merge ${act.name} into ${this.branch.name}` }))
      .child(u.confirm("pk-del", "Delete", this.confirm === `del:${act.ref}`, this.arm(`del:${act.ref}`), (cx) => { this.deleteBranch(act, cx); this.pickAct = null; }, { icon: "trash", tip: "Delete this branch (only if it is merged)" }))
      .child(u.iconButton("pk-x", "close", (cx) => { this.pickAct = null; cx.notify(); }, { tip: "Close" }));

    return u.float(v_flex().w(392)).overflow_hidden()
      .on_key_down(listKeys(this.pk, () => this.pkItems.length, { onEnter: (i, cx) => this.pkItems[i]?.onClick?.(cx), onEscape: close, onMove: (i) => this.pkScroll.scroll_to_item(this.pkItems[i]?.row ?? 0) }))
      .child(div().flex_none().p(8).border_b(1).border_color(u.line).child(u.field(Input, this.refFilterIn, { icon: this.refBusy ? "refresh" : "branch" })))
      .when(!!actBar, (el) => el.child(actBar))
      .child(div().relative().h(H).flex_none()
        .child(v_flex().id("picker").size_full().overflow_y_scroll().track_scroll(this.pkScroll).py(6).children(rows.map((r) => r.el)))
        .child(Scrollbar.vertical("picker").absolute().inset_0()))
      .child(div().flex_none().px(G).py(5).border_t(1).border_color(u.line).text_size(TYPE.meta).text_color(t.dim).child("↑↓ Enter to switch · right-click a branch to merge or delete"));
  }

  // ---- Changes -------------------------------------------------------------------
  // A row of the virtual list: no handlers of its own (on_item_click in renderChanges decides by where the press was).
  // Right edge, from the outside in: 6 inset (u.sel) · 8 padding · status letter (14) · 8 · stage/unstage (24) · 4 · discard (24, selected row only).
  fileRow(t, u, f, kind, on) {
    const conflict = isConflict(f);
    const letter = conflict ? "!" : f.x === "?" ? "U" : kind === "staged" ? f.x : f.y === " " ? f.x : f.y;
    const color = conflict ? t.danger : letter === "A" || letter === "U" ? t.success : letter === "D" ? t.danger : t.warning;
    const slash = f.path.lastIndexOf("/"), name = f.path.slice(slash + 1), dir = slash >= 0 ? f.path.slice(0, slash) : "";
    const id = `${kind}:${f.path}`, armed = this.confirm === `discard:${f.path}`;
    const box = (bid, icon, c, bg) => div().id(bid).w(24).h(24).flex_none().rounded(RADIUS.control).flex().items_center().justify_center().when(!!bg, (el) => el.bg(bg)).hover((s) => s.bg(u.softer)).child(u.ico(icon, ICO.ui).text_color(c));
    return u.sel(h_flex().id(`row-${id}`).h(ROW.list).pl(G - 6).pr(8).gap(8).items_center().cursor_pointer().hover((s) => s.bg(u.rowSel)), on, this.kb.is_focused())
      .tooltip(`${f.path}\nClick to see the diff`)
      .child(image(fileIcon(f.path)).size(ICO.file).flex_none())
      .child(div().flex_shrink_0().max_w("62%").truncate().text_color(letter === "D" ? t.dim : t.foreground).when(on, (el) => el.font_medium()).child(name))
      .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).text_color(t.dim).child(dir))
      .child(h_flex().flex_none().gap(4).items_center()
        .when(kind === "unstaged" && !conflict && (on || armed), (el) => el.child(box(`ds-${id}`, f.x === "?" ? "trash" : "discard", armed ? t.danger : t.muted, armed ? u.soft : null)))
        .child(box(`act-${id}`, kind === "staged" ? "minus" : "plus", on ? t.foreground : t.dim)))
      .child(div().flex_none().w(14).text_center().text_size(TYPE.meta).font_medium().text_color(color).child(letter));
  }

  // What a press on a Changes row does: the action under the pointer (see fileRow), else the diff.
  changeClick(key, cx) {
    const r = this.chRows.find((x) => x.key === key), fr = this.downX ?? Infinity;
    if (!r) return;
    if (r.sec) { if (fr <= 90) { if (r.sec === "staged") this.unstageAll(cx); else this.stageAll(cx); } return; } // the "Stage all" / "Unstage all" words
    const on = this.chSels[this.ch.sel] === r;
    this.ch.sel = this.chSels.indexOf(r);
    if (fr >= 32 && fr < 62) { if (r.kind === "staged") this.unstage(r.f.path, cx); else this.stage(r.f.path, cx); }
    else if (fr >= 62 && fr < 92 && on && r.kind === "unstaged" && !isConflict(r.f)) this.ask(`discard:${r.f.path}`, cx);
    else this.openChange(r.f, r.kind);
    cx.notify();
  }

  renderChanges(t, u) {
    const staged = this.files.filter(isStaged), unstaged = this.files.filter((f) => f.x === "?" || f.y !== " " || isConflict(f));
    const m = this.msg.trim(), busy = !!this.busy, b = this.branch;
    const canCommit = !busy && (this.amend || (staged.length > 0 && m) || (this.ops.includes("merge") && !this.files.some((f) => f.x === "U" || f.y === "U")));
    const nothingStaged = !staged.length && unstaged.length > 0;
    const out = [];

    const rv = reviewOf(this.root);
    if (rv) out.push(u.banner("ai", "Accept or revert each change, or accept all at once.", [u.button("open-review", "Review", () => openReview(this.root), { variant: "primary", size: "sm" })], { title: `${rv.agent} changed files`, id: "rv" }));

    // composer, pinned under the list (GitHub Desktop / Zed): message, then the commit buttons.
    // The box grows with the message's lines (64 → 120 px) and has an accent ring while you type in it.
    const label = this.amend ? "Amend last commit" : staged.length ? `Commit ${staged.length} file${staged.length > 1 ? "s" : ""}` : "Commit";
    const canPush = !!b.upstream || !!this.remoteName;
    const msgH = Math.min(120, Math.max(64, 18 + 18 * this.msg.split("\n").length));
    const composer = v_flex().flex_none().px(G).pt(10).pb(12).gap(8).border_t(1).border_color(u.line)
      .child(div().relative().rounded(RADIUS.control).border_1().border_color(this.msgFocus ? t.accent : u.soft)
        .child(Textarea.new(this.msgIn).h(msgH - 2).pl(10).pr(10).py(8).rounded(RADIUS.control).bg(u.soft).text_size(TYPE.body).text_color(t.foreground)))
      .child(h_flex().gap(6)
        .child(u.button("commit", label, (cx) => this.commit(false, cx), { variant: "primary", grow: true, disabled: !canCommit, tip: !m && !this.amend ? "Write a message first" : !staged.length && !this.amend ? "Stage files first (+ on a file, or Stage all)" : "Commit the staged files" }))
        .when(!this.amend && canPush, (el) => el.child(u.button("commit-push", "Commit & push", (cx) => this.commit(true, cx), { disabled: !canCommit,
          tip: b.upstream ? `Commit, then push to ${b.upstream}` : `Commit, then publish this branch to ${this.remoteName}` }))))
      .when(this.amend, (el) => el.child(h_flex().gap(6).items_center().text_size(TYPE.meta).text_color(t.dim)
        .child(div().flex_1().whitespace_normal().child(b.upstream && b.ahead === 0 ? "This commit is already pushed: amending it would need a force push." : "Replaces the last commit with the staged files and this message."))
        .child(u.link("amend-x", "Cancel", (cx) => this.toggleAmend(cx), { color: t.muted }))))
      .when(nothingStaged && !this.amend, (el) => el.child(div().text_size(TYPE.meta).text_color(t.dim).child("Nothing staged yet: + on a file, or Stage all.")))
      .when(!nothingStaged && !this.amend && staged.length > 0 && !m, (el) => el.child(div().text_size(TYPE.meta).text_color(t.dim).child("Write a commit message to commit.")));

    // the armed discard asks here, outside the virtual list (its rows cannot hold buttons)
    const dk = this.confirm?.startsWith("discard:") ? this.confirm.slice(8) : null, df = dk && unstaged.find((f) => f.path === dk);
    if (df) out.push(u.banner("danger", df.x === "?" ? `${baseName(df.path)} is not in git yet. Undo is offered right after.` : `Your changes to ${baseName(df.path)} are removed. Undo is offered right after.`, [
      u.confirm("discard", df.x === "?" ? "Delete" : "Discard", true, this.arm(`discard:${df.path}`), (cx) => this.discard(df, cx)),
    ], { title: df.x === "?" ? "Delete this new file?" : "Discard changes?", id: "discard-ask" }));

    // virtual list: section headers and files; the selection (↑↓) runs over files, then stashes
    const rows = [];
    const group = (sec, files, kind, top) => { if (!files.length) return; rows.push({ key: `sec:${sec}`, sec, n: files.length, top }); for (const f of files) rows.push({ key: `${kind}:${f.path}`, f, kind }); };
    group("staged", staged, "staged", false);
    group("changes", unstaged, "unstaged", staged.length > 0);
    const openStash = !this.shut.has("stash");
    const sels = [...rows.filter((r) => r.f), ...(this.stashCount && openStash ? this.stashes.map((s) => ({ s })) : [])];
    if (this.ch.sel != null && this.ch.sel >= sels.length) this.ch.sel = sels.length ? sels.length - 1 : null;
    this.chRows = rows; this.chSels = sels;
    const sel = sels[this.ch.sel];
    const vrow = (r) => r.sec
      ? u.section(r.sec === "staged" ? "Staged" : "Changes", { count: r.n, id: r.key, action: div().id(`${r.key}-all`).text_size(TYPE.meta).font_medium().text_color(t.muted).hover((s) => s.text_color(t.accent)).child(r.sec === "staged" ? "Unstage all" : "Stage all") })
        .when(r.top, (el) => el.border_t(1).border_color(u.line))
      : this.fileRow(t, u, r.f, r.kind, r === sel);

    const list = [];
    if (!this.files.length) list.push(u.state({ icon: "check", title: "Nothing to commit", body: "The working tree is clean." }));
    else list.push(div().flex_1().min_h(0).relative()
      .on_mouse_down("left", (e) => { const bx = e.bounds, x = e.local_position?.x ?? (bx ? e.position.x - bx.x : null); this.downX = bx && x != null ? bx.width - x : null; })
      .child(v_virtual_list("changes-rows", rows.length, rows.map((r) => (r.sec ? 30 : ROW.list)), (i) => rows[i]?.key ?? String(i),
        (range) => { try { return rows.slice(range.start, range.end).map(vrow); } catch (e) { return [div().text_color(t.danger).child(`Could not draw the list: ${e?.message ?? e}`)]; } })
        .on_item_click((key, cx) => this.changeClick(key, cx))
        .track_scroll(this.chScroll).absolute().inset_0())
      .child(Scrollbar.vertical("changes-rows").absolute().inset_0()));
    if (this.stashCount) {
      const stash = [];
      stash.push(u.section("Stashed", { count: this.stashCount, open: openStash, id: "sec-stash", onClick: (cx) => { if (openStash) this.shut.add("stash"); else { this.shut.delete("stash"); this.loadStashes().then(() => cx.notify()); } cx.notify(); } }));
      if (openStash) this.stashes.forEach((s, i) => {
        const id = `st:${s.ref}`, on = sel?.s === s, armed = this.confirm === `drop:${s.ref}`, show = this.hot === id || on || armed;
        stash.push(u.sel(h_flex().id(id).flex_none().h(ROW.list).px(G - 6).gap(8).items_center().cursor_pointer().hover((x) => x.bg(u.rowSel)), on, this.kb.is_focused())
          // few rows: a hover state here is cheap, and it keeps the three actions out of sight until wanted
          .on_hover((h, cx) => { if (h) this.hot = id; else if (this.hot === id) this.hot = null; cx.notify(); })
          .on_click((_e, cx) => { this.ch.sel = sels.length - this.stashes.length + i; this.openStash(s); cx.notify(); })
          .child(u.ico("stash", ICO.ui).text_color(t.dim))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(s.subject))
          .when(!show, (el) => el.child(u.count(s.when)))
          .when(show && !busy, (el) => el
            .child(u.link(`pop-${s.ref}`, "Pop", (cx) => this.stashOp("pop", s, cx), { tip: "Bring it back and remove the stash" }))
            .child(u.link(`ap-${s.ref}`, "Apply", (cx) => this.stashOp("apply", s, cx), { color: t.muted, tip: "Bring it back, keep the stash" }))
            .child(u.confirm(`dr-${s.ref}`, "Drop", armed, this.arm(`drop:${s.ref}`), (cx) => this.stashOp("drop", s, cx), { icon: "trash", tip: "Delete this stash" }))));
      });
      list.push(v_flex().id("card-stash").flex_none().when(openStash, (el) => el.max_h(220).overflow_y_scrollbar()).border_t(1).border_color(u.line).children(stash));
    }
    // the keyboard sits on the lists only, so typing in the message box never moves the selection
    const keys = listKeys(this.ch, () => this.chSels.length, {
      onEnter: (i, cx) => { const r = this.chSels[i]; if (r?.f) this.openChange(r.f, r.kind); else if (r?.s) this.openStash(r.s); },
      onEscape: (cx) => { this.ch.sel = null; this.confirm = null; },
      onMove: (i) => { const k = this.chRows.indexOf(this.chSels[i]); if (k >= 0) this.chScroll.scroll_to_item(k); },
    });
    return v_flex().flex_1().min_h(0).children(out)
      .child(v_flex().id("changes-list").flex_1().min_h(0).pb(4).track_focus(this.kb).on_key_down((e, cx) => {
        // Space stages / unstages the selected file: the keyboard path next to the row's + / −
        const r = this.ch.sel != null ? this.chSels[this.ch.sel] : null;
        if (e.keystroke === "space" && r?.f && !isConflict(r.f)) { if (r.kind === "staged") this.unstage(r.f.path, cx); else this.stage(r.f.path, cx); cx.stop_propagation?.(); cx.notify(); return; }
        keys(e, cx);
      }).on_mouse_down("left", () => this.kb.focus()).children(list))
      // nothing to commit and nothing to amend or finish: no composer
      .when(this.files.length > 0 || this.amend || this.ops.includes("merge"), (el) => el.child(composer));
  }

  // ---- History -----------------------------------------------------------------
  graphOpen(it, cx) {
    if (it?.more) { this.limit += STEP; this.refresh(cx, true); }
    else if (it?.work) this.setTab("changes", cx);
    else if (it?.hash) this.openCommitTab(it);
  }

  renderGraph(t, u, mono) {
    const f = this.filter, H = ROW.list, cy = H / 2, focused = this.kb.is_focused();
    const rows = f ? this.commits.filter((c) => `${c.subject} ${c.author} ${c.hash} ${c.refs.join(" ")}`.toLowerCase().includes(f)) : this.commits;
    const gk = graphKit(t, u, this.commits, H), gw = f ? 0 : gk.gw; // lanes, refs and dots: graph.js (shared with the big History tab)
    const WORK = { work: true }, hl = gk.headLane;
    const sel = this.gr.sel;
    const workRow = (i) => u.sel(h_flex().id("work-row").h(H).pl(2).pr(G - 6).gap(8).items_center().cursor_pointer().hover((s) => s.bg(u.rowSel)), sel === i, focused)
        .child(div().relative().w(gw).h(H).flex_none()
          .child(gk.line(gk.x(hl), cy, gk.x(hl), H, mix(t.surface, gk.lanes[hl % gk.lanes.length], 0.6)))
          .child(div().absolute().left(gk.x(hl) - 4).top(cy - 4).w(8).h(8).rounded(4).border(1.5).border_color(t.dim).bg(t.surface)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`${this.files.length} uncommitted change${this.files.length > 1 ? "s" : ""}`))
        .child(div().flex_none().text_size(TYPE.meta).text_color(t.accent).child("Commit"));
    const row = (c, i) => {
      const head = c.refs.some((r) => r.startsWith("HEAD"));
      return u.sel(h_flex().id(`c-${i}`).h(H).pl(f ? G - 6 : 2).pr(G - 6).gap(8).items_center().cursor_pointer().hover((s) => s.bg(u.rowSel)), sel === i, focused)
        .tooltip(`${c.subject}\n${c.author} · ${c.when} ago · ${c.short}`)
        .when(!f, (el) => el.child(gk.cell(c)))
        .children(gk.refs(c, 2))
        .child(div().flex_1().min_w(90).truncate().text_color(head ? t.foreground : t.muted).when(head || sel === i, (el) => el.font_medium()).child(c.subject))
        .child(div().flex_none().w(26).text_right().text_size(TYPE.meta).text_color(t.dim).child(c.when));
    };
    const more = this.commits.length >= this.limit;
    const MORE = { more: true }, NONE = { none: true };
    const base = rows.length ? (more && !f ? [...rows, MORE] : rows) : [NONE];
    const items = !f && this.files.length && rows.length ? [WORK, ...base] : base;
    this.gItems = items;
    if (sel != null && sel >= items.length) this.gr.sel = null;
    const sizes = items.map((c) => (c === MORE ? 44 : c === NONE ? 60 : H));
    return v_flex().flex_1().min_h(0)
      .when(this.searching, (el) => el.child(div().flex_none().px(G).pb(8).child(u.field(Input, this.filterIn))))
      .child(v_flex().id("graph-list").flex_1().min_h(0).relative().track_focus(this.kb).on_mouse_down("left", () => this.kb.focus())
        .on_key_down(listKeys(this.gr, () => this.gItems.length, { onEnter: (i, cx) => this.graphOpen(this.gItems[i], cx), onMove: (i) => this.grScroll.scroll_to_item(i) }))
        .child(v_virtual_list("graph-rows", items.length, sizes, (i) => String(i),
          (range) => { try { return items.slice(range.start, range.end).map((it, n) => it === MORE
            ? u.sel(h_flex().id("more-row").h(44).px(G - 6).items_center(), sel === range.start + n, focused).child(div().text_size(TYPE.meta).text_color(t.accent).child("Load older commits"))
            : it === NONE ? div().id("none-row").h(60).px(G).py(20).text_color(t.dim).child(f ? "No commit matches." : "No commits yet.")
            : it === WORK ? workRow(range.start + n)
            : row(it, range.start + n)); } catch (e) { return [div().child(`Could not draw the history: ${e?.message ?? e}`)]; } })
          .on_item_click((key, cx) => { this.gr.sel = +key; this.graphOpen(items[+key], cx); cx.notify(); })
          .track_scroll(this.grScroll).absolute().inset_0())
        .child(Scrollbar.vertical("graph-rows").absolute().inset_0()));
  }
}
