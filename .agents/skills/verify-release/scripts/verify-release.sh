#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
  printf 'Usage: %s OWNER/REPO VERSION [NPM_PACKAGE]\n' "$0" >&2
  printf '%s\n' 'Read-only published release checks. Artifact-only releases require zero attachments.' >&2
}

[[ ${1:-} == "--help" || ${1:-} == "-h" ]] && { usage; exit 0; }
if (($# < 2 || $# > 3)); then usage; exit 64; fi

repo=$1
version=${2#v}
package=${3:-}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]] || {
  printf 'error: invalid version: %s\n' "$version" >&2
  exit 64
}
tag="v$version"

command -v gh >/dev/null 2>&1 || { printf '%s\n' 'error: gh is required' >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { printf '%s\n' 'error: npm is required' >&2; exit 1; }
command -v node >/dev/null 2>&1 || { printf '%s\n' 'error: node is required' >&2; exit 1; }

policy="$(cd "$(dirname "$0")/../../../.." && pwd)/.github/release/scope.mjs"
scope=$(node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const { approvedScope } = await import(pathToFileURL(process.argv[2]));
  console.log(approvedScope(process.argv[1]));
' "$tag" "$policy")

if [[ -z "$package" ]]; then
  repository_root=$(git rev-parse --show-toplevel 2>/dev/null || true)
  if [[ -n "$repository_root" && -f "$repository_root/package.json" ]] && command -v node >/dev/null 2>&1; then
    package=$(node -p "require(process.argv[1]).name" "$repository_root/package.json")
  else
    package=@morshoto/framekit
  fi
fi

failures=0
tag_commit_sha=
printf 'repo=%s\ntag=%s\npackage=%s\n' "$repo" "$tag" "$package"

printf '%s\n' '=== tag ==='
if gh api "repos/$repo/git/ref/tags/$tag" --jq '{ref, object}'; then
  tag_commit_sha=$(gh api "repos/$repo/commits/$tag" --jq .sha 2>/dev/null) || tag_commit_sha=
  if [[ -z "$tag_commit_sha" ]]; then
    printf 'MISSING tag_commit=%s\n' "$tag" >&2
    failures=$((failures + 1))
  else
    printf 'tag_commit=%s\n' "$tag_commit_sha"
  fi
else
  printf 'MISSING tag=%s\n' "$tag" >&2
  failures=$((failures + 1))
fi

printf '%s\n' '=== GitHub release ==='
release_json=$(gh release view "$tag" --repo "$repo" \
  --json tagName,targetCommitish,isDraft,isPrerelease,publishedAt,url,assets 2>/dev/null) || release_json=
if [[ -z "$release_json" ]]; then
  printf 'MISSING release=%s\n' "$tag" >&2
  failures=$((failures + 1))
else
  printf '%s\n' "$release_json"
  if ! node -e '
    const release = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const [tag, sha, scope] = process.argv.slice(1);
    if (release.tagName !== tag || release.targetCommitish !== sha || !/^[a-f0-9]{40}$/.test(sha) ||
        release.isDraft !== false || release.isPrerelease !== false || !Array.isArray(release.assets)) process.exit(1);
    const archive = "FramekitFinalCutWorkflow-" + tag.slice(1) + ".zip";
    if (scope === "artifact-only" ? release.assets.length !== 0 :
        ![archive, archive + ".sha256"].every(name => release.assets.some(asset => asset.name === name))) process.exit(1);
  ' "$tag" "$tag_commit_sha" "$scope" <<<"$release_json"; then
    printf 'CONFLICT release identity, publication state or asset inventory for %s\n' "$tag" >&2
    failures=$((failures + 1))
  fi
fi

printf '%s\n' '=== tag workflow runs ==='
workflow_json=[]
if [[ -n "$tag_commit_sha" ]]; then
  workflow_json=$(gh run list --repo "$repo" --workflow release.yml --commit "$tag_commit_sha" --limit 30 \
    --json databaseId,displayTitle,workflowName,event,status,conclusion,headBranch,headSha,createdAt,url \
    2>/dev/null || printf '[]')
fi
printf '%s\n' "$workflow_json"
successful_run_count=$(printf '%s\n' "$workflow_json" | node -e '
  let input = "";
  process.stdin.on("data", chunk => input += chunk);
  process.stdin.on("end", () => {
    const expected = process.argv[1];
    const runs = JSON.parse(input);
    const tag = process.argv[2];
    const matches = runs.filter(run => run.workflowName === "Release" &&
      ((run.event === "push" && run.headBranch === tag) ||
       (run.event === "workflow_dispatch" && run.headBranch === "main" && run.displayTitle === "Release " + tag)) &&
      run.headSha === expected && run.status === "completed" && run.conclusion === "success");
    process.stdout.write(String(matches.length));
  });
' "$tag_commit_sha" "$tag")
# Recovery may run trusted workflow code from a newer main commit. Verify
# its actual candidate through the run-bound provenance report.
if [[ "$successful_run_count" == 0 && "$scope" == artifact-only && -n "$tag_commit_sha" ]]; then
  recovery_dir=$(mktemp -d)
  trap 'rm -rf "$recovery_dir"' EXIT
  # Query unfiltered pages so unrelated newer dispatches cannot hide a recovery.
  run_ids=$(gh api --paginate "repos/$repo/actions/workflows/release.yml/runs?per_page=100" \
    --jq ".workflow_runs[] | select(.head_branch == \"main\" and .event == \"workflow_dispatch\" and
      .status == \"completed\" and .conclusion == \"success\" and
      (.display_title == \"Release $tag\" or .display_title == \"Resume pending release\" or
       (.display_title | startswith(\"Recovery resume-release $tag caller \")))) | .id")
  while read -r run_id; do
    [[ "$run_id" =~ ^[0-9]+$ ]] || continue
    if gh run download "$run_id" --repo "$repo" --name "release-provenance-$run_id" --dir "$recovery_dir/$run_id" &&
    node -e '
      const [file, id, tag, commit] = process.argv.slice(1);
      const report = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
      if (report.evidenceType !== "framekit-release-provenance" || report.scope !== "artifact-only" ||
          report.releaseTag !== tag || report.target?.commit !== commit ||
          String(report.workflowRun?.databaseId) !== id || report.workflowRun?.checkedOutTagSha !== commit ||
          report.nativePackagingResult !== "skipped" || report.releaseReady !== true || report.goNoGo !== "GO") process.exit(1);
    ' "$recovery_dir/$run_id/provenance.json" "$run_id" "$tag" "$tag_commit_sha"; then
      printf 'PASS recovery_run=%s checked_tag_commit=%s\n' "$run_id" "$tag_commit_sha"
      successful_run_count=1
      break
    fi
  done <<<"$run_ids"
fi
if [[ "$successful_run_count" == 0 ]]; then
  printf 'MISSING successful_release_workflow=%s commit=%s\n' "$tag" "${tag_commit_sha:-unknown}" >&2
  failures=$((failures + 1))
fi

printf '%s\n' '=== npm registry ==='
published_version=$(npm view --registry=https://registry.npmjs.org "$package@$version" version 2>/dev/null || true)
if [[ "$published_version" != "$version" ]]; then
  printf 'MISSING npm=%s@%s observed=%s\n' "$package" "$version" "${published_version:-none}" >&2
  failures=$((failures + 1))
else
  printf 'PASS npm=%s@%s\n' "$package" "$published_version"
fi

if ((failures)); then
  printf 'FAIL missing_surfaces=%s\n' "$failures" >&2
  exit 1
fi
printf 'PASS release=%s\n' "$version"
