#!/usr/bin/env bash
# Test, stage web/ and deploy it to Cloudflare Pages, tagged with the current git commit.
#
#   ./deploy.sh                 test + deploy (production from master/main, preview from other branches)
#   ./deploy.sh --skip-tests    don't run the save smoke test
#   ./deploy.sh --preview       force a preview deploy even from master/main
#   ./deploy.sh --dry-run       test and stage, print the deploy command, deploy nothing
#   ./deploy.sh --allow-dirty   deploy with uncommitted changes to tracked files
#
# The smoke test runs on the .dat saves in $WARTALES_SAVES (default: the repo root).
# Requires: Node 22+ (npm), and `npx wrangler login` once.
set -euo pipefail
cd "$(dirname "$0")"

PROJECT="wartales-save-editor"
PRODUCTION_BRANCH="main"  # Cloudflare's production branch for this project
SRC="web"
DIST="dist"
SAVES="${WARTALES_SAVES:-.}"

run_tests=1 preview=0 dry_run=0 allow_dirty=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-tests) run_tests=0 ;;
    --preview) preview=1 ;;
    --dry-run) dry_run=1 ;;
    --allow-dirty) allow_dirty=1 ;;
    -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 1 ;;
  esac
  shift
done

# --- Git: every deploy maps to a commit ---
branch="$(git rev-parse --abbrev-ref HEAD)"
commit="$(git rev-parse HEAD)"
message="$(git log -1 --pretty=%s)"
dirty=false
if ! git diff --quiet HEAD --; then
  dirty=true
  if [[ $allow_dirty -eq 0 && $dry_run -eq 0 ]]; then
    echo "Uncommitted changes to tracked files:" >&2
    git status --short --untracked-files=no >&2
    echo "Commit them first (or pass --allow-dirty) so the deploy maps to a commit." >&2
    exit 1
  fi
fi

if [[ $preview -eq 0 && ( "$branch" == "master" || "$branch" == "main" ) ]]; then
  cf_branch="$PRODUCTION_BRANCH"
  environment="production"
else
  # Preview alias: <branch>.wartales-save-editor.pages.dev
  cf_branch="$(echo "$branch" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-\n' '-')"
  [[ "$cf_branch" == "$PRODUCTION_BRANCH" ]] && cf_branch="preview"
  environment="preview"
fi

# --- Test ---
command -v node >/dev/null || { echo "Node is required." >&2; exit 1; }
if [[ $run_tests -eq 1 ]]; then
  if compgen -G "$SAVES/*.dat" >/dev/null; then
    echo "==> Smoke test on saves in $SAVES"
    node tests/smoke.mjs "$SAVES"
  else
    echo "==> No .dat saves in $SAVES: checking the game data only (set WARTALES_SAVES to test saves)"
    node tests/smoke.mjs --data-only
  fi
fi

# --- Stage only what the site needs (no dotfiles, no saves) ---
echo "==> Staging $DIST/"
rm -rf "$DIST"
mkdir -p "$DIST"
rsync -a --exclude='.*' --exclude='*.dat' "$SRC/" "$DIST/"
build_id="${commit:0:7}$([[ "$dirty" == "true" ]] && echo '+dirty') · $(date -u +%Y-%m-%d)"
sed -i.bak "s|<meta name=\"build\" content=\"dev\">|<meta name=\"build\" content=\"$build_id\">|" "$DIST/index.html"
rm -f "$DIST/index.html.bak"
grep -q "content=\"$build_id\"" "$DIST/index.html" || { echo "Build id not stamped into index.html." >&2; exit 1; }
node tests/check-imports.mjs "$DIST"
echo "    $(find "$DIST" -type f | wc -l | tr -d ' ') files, $(du -sh "$DIST" | cut -f1)"

# Wrangler comes from package-lock.json, never from whatever is newest.
[[ -x node_modules/.bin/wrangler ]] || npm ci --ignore-scripts --no-audit --no-fund

deploy_cmd=(npx --no-install wrangler pages deploy "$DIST"
  --project-name "$PROJECT"
  --branch "$cf_branch"
  --commit-hash "$commit"
  --commit-message "$message"
  --commit-dirty="$dirty")

suffix=""
[[ "$dirty" == "true" ]] && suffix=" +uncommitted changes"
echo "==> Deploying to $environment ($PROJECT, branch $cf_branch, commit ${commit:0:7}$suffix)"
if [[ $dry_run -eq 1 ]]; then
  printf 'Dry run, would execute:\n  %q' "${deploy_cmd[0]}"; printf ' %q' "${deploy_cmd[@]:1}"; echo
  exit 0
fi
"${deploy_cmd[@]}"

# --- Record production deploys in git history (GitHub Actions keeps its own) ---
if [[ -z "${GITHUB_ACTIONS:-}" && "$environment" == "production" && "$dirty" == "false" ]]; then
  tag="deploy/$(date -u +%Y-%m-%d-%H%M)"
  git tag -a "$tag" -m "Deployed to Cloudflare Pages ($PROJECT)" "$commit"
  echo "==> Tagged $tag"
fi
