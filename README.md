# Herdr Sidekick

## See what your agent changed, check it, fix it and commit, without leaving Herdr.

Sidekick is one Herdr layout and thirteen small mods that sit beside your agents. A right panel holds Git, an Explorer, a Dev panel, Notes and an OpenAPI reader, and any of them opens full size as a tab. You read what the agent changed, run the checks, fix a line and commit without leaving the window.

It is not an IDE. It covers what a session with an agent needs: see the change, check it, make a small fix, commit. If you write most of your code by hand, keep your editor open.

![Sidekick: quick open over the terminal, the Explorer on the right, and the Claude limits card](preview.png)

*Every picture is the real app in a demo workspace with fictional projects, people and figures.*

[Install](#install) · [Shortcuts](#shortcuts) · [Privacy and safety](#privacy-and-safety) · [Known limits](#known-limits)

## At a glance

<table>
  <tr>
    <td width="33%" align="center"><a href="#space-switcher"><img src="docs/screenshots/02-space-switcher.png" alt="Space switcher"></a><br><sub>Space switcher</sub></td>
    <td width="33%" align="center"><a href="#git"><img src="docs/screenshots/03-git-history.png" alt="Git history"></a><br><sub>Git history</sub></td>
    <td width="33%" align="center"><a href="#git"><img src="docs/screenshots/04-diff.png" alt="Diff with changed words"></a><br><sub>Diff with changed words</sub></td>
  </tr>
  <tr>
    <td width="33%" align="center"><a href="#git"><img src="docs/screenshots/05-compare.png" alt="Compare with a branch"></a><br><sub>Compare with a branch</sub></td>
    <td width="33%" align="center"><a href="#git"><img src="docs/screenshots/06-commit.png" alt="A commit"></a><br><sub>A commit</sub></td>
    <td width="33%" align="center"><a href="#explorer-and-editor"><img src="docs/screenshots/07-explorer-editor.png" alt="Explorer and editor"></a><br><sub>Explorer and editor</sub></td>
  </tr>
  <tr>
    <td width="33%" align="center"><a href="#explorer-and-editor"><img src="docs/screenshots/08-search.png" alt="Find in project"></a><br><sub>Find in project</sub></td>
    <td width="33%" align="center"><a href="#dev"><img src="docs/screenshots/09-dev-tasks.png" alt="Dev: tasks"></a><br><sub>Dev: tasks</sub></td>
    <td width="33%" align="center"><a href="#dev"><img src="docs/screenshots/10-problems.png" alt="Dev: problems"></a><br><sub>Dev: problems</sub></td>
  </tr>
  <tr>
    <td width="33%" align="center"><a href="#api"><img src="docs/screenshots/11-api.png" alt="API reader"></a><br><sub>API reader</sub></td>
    <td width="33%" align="center"><a href="#notes"><img src="docs/screenshots/12-notes.png" alt="Notes"></a><br><sub>Notes</sub></td>
    <td width="33%" align="center"><a href="#quick-open"><img src="docs/screenshots/13-quick-open.png" alt="Quick open"></a><br><sub>Quick open</sub></td>
  </tr>
</table>

Click a picture for what it does. The status bar also shows your [Claude and Codex limits](#ai-usage).

## What's here

| Feature | In short | Mod ID |
|---|---|---|
| [Space switcher](#space-switcher) | Open spaces, pinned and recent folders in one list | `projects` |
| [Git](#git) | Changes, history graph, diffs with changed words, compare with a branch, review agent changes | `git-panel` |
| [Explorer and editor](#explorer-and-editor) | File tree, file tabs with find, outline and blame, project search | `code-editor` |
| [Dev](#dev) | Scripts to run, ports in use, checker problems | `devtools` |
| [API](#api) | Read the project's OpenAPI / Swagger file | `api-docs` |
| [API Client](#api-client) | Call APIs like Bruno, saved per project | `requests` |
| [Notes](#notes) | A checklist per space, sent to an agent in one click; scratch notes | `notes`, `scratch` |
| [Quick open](#quick-open) | Any file by a few letters, or text search | `quick-open` |
| [AI usage](#ai-usage) | Claude and Codex limits, reset time and pace in the status bar | `ai-usage` |
| Top bar and frame | Space button, tabs, panel switch; pane headers that show the tab's name | `tabs-graph`, `pane-header` |
| File icons | Material Icon Theme icons for every list | `devicons` |

All of them follow your Herdr theme.

## The tour

Keys below are the macOS ones. On Windows and Linux, see [Shortcuts](#shortcuts).

### Space switcher

**Every project, one key away.** <kbd>⌘</kbd><kbd>E</kbd> lists pinned folders, open spaces and recent repos with their branch. Type to filter, or paste a path to open it.

![The space switcher over the terminal, with pinned, open and recent projects](docs/screenshots/02-space-switcher.png)

### Git

**What changed, and what to do with it.** <kbd>⌘</kbd><kbd>⇧</kbd><kbd>G</kbd> opens the panel on Changes.

![The History tab: the commit graph with branches and tags beside the selected commit and its diff](docs/screenshots/03-git-history.png)

- **Changes:** <kbd>Space</kbd> stages the selected file. Discard asks twice. The commit box stays at the bottom.
- **History:** a lane graph with branch and tag pills. ⤢ opens it as a tab: commits on the left, the commit and its diff on the right.
- **Sync** with fetch, pull and push, and switch branches or worktrees. Nothing rebases, resets or forces.

**Read a change, file by file.** Diffs open as tabs, split or unified, with the changed words marked. Stage a hunk, or pick single lines and stage or discard just those.

![A diff tab side by side, with the changed words highlighted and Stage hunk on each block](docs/screenshots/04-diff.png)

**Before you merge.** Compare with any branch lists every file that differs, and marks the files that will conflict.

![Compare with feature/checkout-v2: the changed files, one marked as a conflict, and its diff](docs/screenshots/05-compare.png)

Every commit opens as a tab: its files on the left, the diff on the right.

![A commit tab: the changed file and its diff side by side](docs/screenshots/06-commit.png)

**After an agent works.** Review agent changes shows what changed since the agent started, file by file. Accept or revert each hunk; nothing is committed for you. Line comments on a diff or a review hunk go to an agent through Notes.

### Explorer and editor

**Read and fix without switching apps.** <kbd>⌘</kbd><kbd>⇧</kbd><kbd>E</kbd> opens the tree with search and git status. Files open as tabs.

![A TypeScript file open in a tab beside the Explorer tree](docs/screenshots/07-explorer-editor.png)

- **In a file:** find and replace (<kbd>⌘</kbd><kbd>G</kbd> / <kbd>⌥</kbd><kbd>⌘</kbd><kbd>F</kbd>) with every match marked in the code, outline, blame, file history and a merge-conflict resolver.
- **Previews:** Markdown, CSV, JSON and HTML.
- **Ignored files** are faded in the tree.
- **Files:** create, rename and move; delete goes to the Trash.

**Find in project.** <kbd>⌘</kbd><kbd>⇧</kbd><kbd>F</kbd> groups matches by file, and replaces across files after a confirmation.

![Project search: seven matches in five files, grouped by file](docs/screenshots/08-search.png)

### Dev

**Run it, see what's listening, see what's broken.** <kbd>⌘</kbd><kbd>⇧</kbd><kbd>R</kbd>.

![The Dev panel: package.json and Makefile tasks, and the Environment section folded](docs/screenshots/09-dev-tasks.png)

- **Tasks:** one click runs scripts from package.json, Makefile, justfile, Taskfile, composer, deno, Rakefile, Cargo or Go. Each file's list folds, `.env` files show how many keys are missing or empty, and values stay hidden.
- **Ports:** what is listening and which folder started it, with Stop.
- **Problems:** runs tsc, eslint, go vet, golangci-lint or ruff. A click opens the file at the line and column, and the top bar shows the count.
- A running task has **Stop** (Ctrl+C) and **Restart**. **Collapse all** folds the lists.

![Problems as a tab: four TypeScript errors grouped by file](docs/screenshots/10-problems.png)

### API

**The API the project serves, readable.** <kbd>⌘</kbd><kbd>⇧</kbd><kbd>A</kbd> finds the OpenAPI or Swagger file and lists every endpoint. The tab shows parameters, the request body, examples with Copy and each response, in three columns on a wide window.

![An endpoint in the API tab: the request body, a request example and the 201 response schema](docs/screenshots/11-api.png)

The panel lists the spec; **API Client** opens the HTTP client, **Try it** opens it on an endpoint and **Copy curl** turns an endpoint into a command.

### API Client

**An HTTP client like Bruno, next to the code.** Open it from the API panel, **Test** on a port in Dev, or the command palette ("API Client").

- Tabs for Overview (everything saved), Environments (`.env` keys, values masked) and each open call. Params / Body / Headers / Auth / Vars / Docs / Settings / History beside the response.
- Paste a cURL command into the URL box to fill everything in. `:name` in the URL becomes a path value.
- `{{name}}` comes from Vars, then from the picked `.env` file. Secrets typed as plain text are not saved; response bodies are never saved.
- Saved per repository on this computer. Sends with `curl` (5 MB, http and https only). No scripts or tests.
- <kbd>⌘</kbd><kbd>↵</kbd> send · <kbd>⌥</kbd><kbd>⌘</kbd><kbd>N</kbd> new · <kbd>⌥</kbd><kbd>⌘</kbd><kbd>E</kbd> environments (Ctrl+Enter, Alt+N, Alt+E elsewhere).

### Notes

**The to-do list next to the agent.** A note can remind you later, and Search looks through every space. <kbd>⌘</kbd><kbd>⇧</kbd><kbd>N</kbd> keeps a checklist per space. Send a note to the running agent, or start a Claude or Codex tab with it as the prompt. <kbd>⌘</kbd><kbd>⇧</kbd><kbd>O</kbd> opens scratch notes; one untouched for 7 days moves to a Trash folder. **Draft commit message** puts the checked notes in the Git commit box.

![The Notes panel with a checklist for the acme-shop space](docs/screenshots/12-notes.png)

### How the mods connect

| From | Action | To |
|---|---|---|
| Dev: a failed task or a problem | send | Notes, which asks which agent gets it |
| Git: line comments | Send to agent | Notes |
| Notes: checked items | Draft commit message | Git commit box |
| Editor: on a route such as `/users/:id` | Find in API Specs | API panel, filtered |
| API endpoint · a port in Dev | Try it · Test | API Client |
| Dev `.env` choice | follows both ways | API Client |
| API Client: nothing listening | Open Dev tasks | Dev panel |

### Quick open

**Any file, a few letters away.** <kbd>⌘</kbd><kbd>O</kbd>, then part of the name: `qomj` finds `quick-open/main.js`, and `name:42` goes to a line. <kbd>Tab</kbd> switches to text search.

![Quick open over the terminal, listing the project's files](docs/screenshots/13-quick-open.png)

### AI usage

**Will your limits last?** The status bar shows how much of your Claude and Codex limits is used and when they reset. Hover for each window's bar, a pace marker and the last 24 hours.

![The AI usage card on hover: the 5-hour and weekly windows, each with its pace and time to reset, above the status bar chip](docs/screenshots/14-ai-usage.png)

## Install

Sidekick runs on **macOS, Linux and Windows** (native, or Herdr's WSL mode).

**From the Herdr gallery.** Ask the agent in Herdr: *"add herdr.dev/layouts/ionivetech/herdr-sidekick"*. It copies the mods and the layout without overwriting yours, and asks before taking a key you already use. On Windows and Linux, have it use `extras/keys-windows-linux.json` for the shortcuts; `keys.json` holds the macOS ones.

**By hand on macOS or Linux:**

```sh
git clone https://github.com/ionivetech/herdr-sidekick && cd herdr-sidekick
./install.sh
```

**By hand on Windows** (PowerShell):

```powershell
git clone https://github.com/ionivetech/herdr-sidekick; cd herdr-sidekick
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Then open Herdr's **Settings** and choose the layout **sidekick**.

Both scripts copy `mods/` and `layouts/` into your Herdr folder (`~/.config/herdr-app`; set `HERDR_APP_HOME` to change it) and add the shortcuts for your system to `keys.json`. Anything they would replace is first moved to a `.backup-sidekick-<time>` folder there; nothing is deleted. A key you already use stays yours, and the script tells you which ones it left.

**Claude limits in the status bar** (optional): add the three lines from `extras/claude-statusline-snippet.sh` to your Claude Code statusline script. Codex limits need no setup.

**Uninstall:** switch back to another layout and delete the mods listed under [Files](#files). Your old copies are in the backup folder.

## Shortcuts

| macOS | Windows / Linux | Action |
|---|---|---|
| ⌘E | Alt+Shift+P | Switch space |
| ⌘O / ⌘⇧O | Alt+Shift+O / Alt+Shift+S | Quick open / scratch notes |
| ⌘⇧F | Alt+Shift+F | Find in project |
| ⌘⇧P | Herdr's own | Command palette (bound to `app.palette` in `keys.json`) |
| ⌘↵ · ⌥⌘N · ⌥⌘E | Ctrl+Enter · Alt+N · Alt+E | API Client: send · new · environments |
| ⌘⇧G · ⌘⇧E · ⌘⇧R · ⌘⇧N · ⌘⇧A | Alt+Shift+G · E · R · N · A | Git · Explorer · Dev · Notes · API panel (press again to close) |
| ⌥⌘B | Alt+Shift+B | Show or hide the right panel |
| ⌘1…9 / ⌃1…9 | Alt+1…9 / Ctrl+1…9 | Go to space / tab |
| ↑↓ Home End · ↵ · Esc | same | In any panel list: move, open, leave |
| Space | same | Git Changes: stage or unstage the selected file |
| ⇧F10 or ⌘. | Shift+F10 or Ctrl+. | Explorer: actions for the selected row |
| ⌘S | Ctrl+S | Save the open file |
| ⌘G / ⌥⌘F | Ctrl+G / Ctrl+H | Find / replace in the open file |
| ⌥⌘O · ⌘⇧V | Ctrl+Alt+O · Ctrl+Shift+V | Outline · preview of the open file |
| ⤢ in a panel header | same | Open that view as a big tab |

Find, replace, outline and preview are bound under `mod:code-editor` in `keys.json` (the editor would otherwise swallow some of them), so they apply only while an Explorer or file view has the keyboard and leave Herdr's own keys alone. While find is open the code is read-only; click a line or press Esc to edit there.

Hints inside the panels read your `keys.json`, so they show your own keys if you change them. The tab picker and command palette stay Herdr's.

## Requirements

- **Herdr** desktop app on macOS, Linux or Windows. Built with herdr-app 0.1.21.
- **git** for the Git panel, history and blame.
- **Windows:** [Git for Windows](https://git-scm.com/download/win). Its `sh` runs the panels' small scripts. With Herdr in WSL mode, git and sh come from the distro instead.
- Optional:
  - `rg` (ripgrep) makes text search faster.
  - Your project's own checker (tsc, eslint, go vet, golangci-lint or ruff) for Problems.
  - `claude` / `codex` on your PATH for the Notes buttons that start them.

## Privacy and safety

- **Network only when you ask.** The API Client sends a request (with `curl`) when you send one, including from Try it. Git fetch, pull and push run when you click them. The mods make no other network calls.
- AI usage reads local files: `~/.claude/herdr-usage.json`, written by your statusline, and Codex's own session logs. They hold limits only, no tokens.
- Git: discard, drop stash, delete branch, undo commit and merge abort need a second click. There is no `reset --hard`, force push or `clean -fd`.
- Git: a commit is checked for conflict markers and likely secrets first, files with conflict markers are not staged, and Stage all leaves out new files that look like secrets.
- Files: moves never overwrite, deletes go to the Trash, and a save fails rather than overwriting a file that changed on disk.
- `.env` values stay hidden until you click, and hide again after 30 s. Local file history never copies secret-looking files.
- **Projects you don't trust.** Nothing from a project runs on its own. Problems asks once per folder before its first Check, because linters and `tsc` load the project's own config and binaries. Tasks and tests run only when you click them. HTML files open as source, and render only when you ask for the preview.
- Nothing is written outside the project through a symlinked folder, and git calls ignore a repo's `core.fsmonitor` setting.
- Task output sent to an agent is masked for secrets. Masking and secret detection are pattern based: read what you send.
- API Client requests are kept in Herdr's `shared` store (`app/shared.json`), which every installed mod can read. Secrets typed as plain text are removed before saving.

## Known limits

- **Mod names are shared across Herdr.** Other packs may use the same IDs (for example `git-panel` in herdr-powertools). Installing both replaces one with the other; the install scripts back up what they replace.
- Syntax colours use Herdr's built-in editor grammars. `.vue`, `.svelte`, `.scss` and similar borrow the closest one.
- Find & replace in a file works on the open file. Project-wide replace lives in the search tab.
- Review agent changes starts its baseline when an agent reports "working". An agent that doesn't report status is reviewed against the last commit.
- Previews of HTML, PDF and DOC/DOCX/RTF/ODT use macOS tools (Quick Look, `textutil`). On Windows and Linux these files show their source or an "Open in app" button.
- Delete sends to the Trash on macOS. On Windows and Linux it deletes, after the same confirmation.
- On Windows without WSL, Dev → Ports lists listening ports from `netstat` and cannot show each process's folder.
- CSV previews show at most 20,000 rows and 60 columns.
- Files over 1 MB open read-only and show the first 1 MB.
- Herdr keeps a mod's `localStorage` per mod and per tab, so a choice made in one tab (such as trusting a folder for Problems) is asked again in another.

## Files

```
layouts/sidekick.json   the layout
mods/
  tabs-graph     top bar: space button, tabs, panel switch
  projects       space switcher
  git-panel      Git panel, diff / compare / commit / history / review tabs
  code-editor    Explorer, file tabs, project search
  devtools       Dev panel: tasks, ports, problems
  api-docs       OpenAPI reader
  requests       API Client (HTTP)
  notes          Notes panel
  scratch        scratch notes
  quick-open     go to file or text
  ai-usage       status-bar limits
  devicons       file icons (Material Icon Theme)
  pane-header    pane headers; a mod tab shows its tab's name
keys.json        macOS shortcuts
extras/          Windows/Linux shortcuts, statusline snippet, maintainer scripts
install.sh       macOS / Linux: backs up, then copies
install.ps1      Windows: the same
```

The mods share state through Herdr's `shared` store and each other's icons, so install them together.

### For maintainers

- `extras/sync-from-live.sh` copies your live mods from `~/.config/herdr-app` into this repo (copying `ui.js` into every mod first). It **overwrites the repo**: run it only when the live copy is the newer one.
- Edit `ui.js` in `mods/git-panel/` and copy it to the other mods; `mods/requests/lib.js` is copied to `mods/api-docs/reqlib.js`.
- Tests: `node extras/self-check.mjs`, `node mods/devtools/parse.test.mjs`, and `for f in extras/*.test.mjs; do node "$f" || break; done`. Then `herdr-app check mods/<name>`.
- Use `localStore(cx)` from `ui.js`, not `localStorage`: after some `await`s Herdr runs a mod's code against another mod's store.

## License

MIT, see `LICENSE`. Bundled icons: MIT, see `THIRD_PARTY_NOTICES.md`.
