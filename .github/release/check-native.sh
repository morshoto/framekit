#!/usr/bin/env bash
set -euo pipefail

archive="$1"
version="$2"
sha="$3"
identity="$4"
staged="$(mktemp -d)"
trap 'rm -rf "$staged"' EXIT

ditto -x -k "$archive" "$staged"
app="$staged/FramekitFinalCutWorkflow.app"
codesign --verify --deep --strict "$app"
if [[ "$identity" =~ ^[[:xdigit:]]{40}$ ]]; then
  certificate="certificate leaf = H\"$identity\""
else
  identity="${identity//\\/\\\\}"
  identity="${identity//\"/\\\"}"
  certificate="certificate leaf[subject.CN] = \"$identity\""
fi
codesign --verify -R="anchor apple generic and $certificate" "$app"
xcrun stapler validate "$app"
plist="$app/Contents/PlugIns/FramekitFinalCutWorkflowExtension.appex/Contents/Info.plist"
test "$(/usr/libexec/PlistBuddy -c 'Print :FramekitBuildVersion' "$plist")" = "$version"
test "$(/usr/libexec/PlistBuddy -c 'Print :FramekitBuildCommit' "$plist")" = "$sha"
