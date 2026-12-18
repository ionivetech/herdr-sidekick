import { spaces, run } from "herdr";
import { baseName } from "./common.js";
import { shellArgv } from "./ui.js";

// Run the tests that cover one file, in a new terminal tab. The script finds the project root
// (nearest go.mod / package.json / Gemfile / pyproject.toml…) and picks the runner from the file type.
// $1 = absolute file path. DRY=1 prints the command instead of running it (self-check).
export const TEST_SH = `f="$1"
# Windows: C:/x is /c/x in Git's sh and /mnt/c/x in WSL
case "$f" in [A-Za-z]:*) if command -v cygpath >/dev/null 2>&1; then f=$(cygpath -u "$f"); elif command -v wslpath >/dev/null 2>&1; then f=$(wslpath -u "$f"); fi ;; esac
d=$(dirname "$f")
while [ "$d" != / ] && [ "$d" != . ] && [ ! -e "$d/go.mod" ] && [ ! -e "$d/package.json" ] && [ ! -e "$d/Gemfile" ] && [ ! -e "$d/pyproject.toml" ] && [ ! -e "$d/pytest.ini" ] && [ ! -e "$d/setup.py" ]; do d=$(dirname "$d"); done
{ [ "$d" = / ] || [ "$d" = . ]; } && d=$(dirname "$f")
cd "$d" || exit 1; rel=\${f#"$d"/}; x=\${DRY:+echo}
case "$rel" in
  *.go) $x go test "./$(dirname "$rel")/" ;;
  *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.vue|*.svelte)
    if grep -q '"vitest"' package.json 2>/dev/null; then $x npx vitest related --run "$rel"
    elif grep -q '"jest"' package.json 2>/dev/null; then $x npx jest --findRelatedTests "$rel"
    else echo "No vitest or jest in package.json"; fi ;;
  *_spec.rb) $x bundle exec rspec "$rel" ;;
  *_test.rb) if [ -x bin/rails ]; then $x bin/rails test "$rel"; else $x bundle exec ruby -Itest "$rel"; fi ;;
  *.rb) s=$(echo "$rel" | sed -e 's#^app/##' -e 's#\\.rb$#_spec.rb#'); if [ -e "spec/$s" ]; then $x bundle exec rspec "spec/$s"; else echo "No spec/$s for this file"; fi ;;
  *.py) case "$(basename "$rel")" in test_*|*_test.py) $x python -m pytest "$rel" ;; *) echo "Open a test_*.py file to run it" ;; esac ;;
  *) echo "No test runner known for $rel" ;;
esac`;

export function canTest(path) { return /\.(go|[cm]?[jt]sx?|vue|svelte|rb|py)$/.test(path); }

export async function runTestsFor(path) {
  const space = spaces().find((s) => s.active);
  if (!space) return;
  // login shell so nvm/rbenv/PATH are there; the shell stays open to read the result
  const script = `${TEST_SH}\nprintf '\\n— tests exited with %s —\\n' "$?"; exec "\${SHELL:-sh}" -i`;
  run("tab.new", { name: `🧪 ${baseName(path)}`, space: space.id, folder: path.slice(0, path.lastIndexOf("/")), argv: [...await shellArgv(), "-c", 'exec "${SHELL:-sh}" -ilc "$1" _ "$2"', "_", script, path], focus: true });
}
