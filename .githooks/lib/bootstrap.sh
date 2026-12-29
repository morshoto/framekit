# pnpm 12 requires Node.js >=18, while the repository's CI and native tooling
# use Node.js >=22.23. Git hooks often inherit a narrower PATH than an
# interactive shell, so select a compatible Node installation before invoking
# pnpm.
if [[ -n "${HOME:-}" && -d "$HOME/.nix-profile/bin" ]]; then
  export PATH="$PATH:$HOME/.nix-profile/bin"
fi
minimum_node_major=22
minimum_node_minor=23
node_bin=""
while IFS= read -r candidate; do
  [[ -x "$candidate" ]] || continue
  version="$("$candidate" -p 'process.versions.node' 2>/dev/null || true)"
  IFS=. read -r major minor _ <<< "$version"
  minor="${minor:-0}"
  if [[ "${major:-0}" -gt "$minimum_node_major" || ( "${major:-0}" -eq "$minimum_node_major" && "$minor" -ge "$minimum_node_minor" ) ]]; then
    node_bin="$(dirname "$candidate")"
    break
  fi
done < <(type -a -p node 2>/dev/null | awk '!seen[$0]++')

if [[ -z "$node_bin" ]]; then
  echo "Framekit hook: Node.js >=22.23 is required by the repository toolchain." >&2
  echo "Install a compatible Node.js version and retry." >&2
  exit 1
fi

export PATH="$node_bin:$PATH"

required_pnpm_version="$(node -p "require('./package.json').packageManager.replace(/^pnpm@/, '')")"
pnpm_path=""
while IFS= read -r candidate; do
  if [[ "$("$candidate" --version 2>/dev/null || true)" == "$required_pnpm_version" ]]; then
    pnpm_path="$candidate"
    break
  fi
done < <(type -a -p pnpm 2>/dev/null | awk '!seen[$0]++')

if [[ -z "$pnpm_path" ]]; then
  echo "Framekit hook: pnpm@$required_pnpm_version is required on PATH." >&2
  echo "Enter the repository's Nix shell or install the pinned pnpm version and retry." >&2
  exit 1
fi
# Keep Node first even when its directory also has a broken pnpm shim.
export FRAMEKIT_HOOK_PNPM="$pnpm_path"

# Keep commit validation deterministic even when the developer's shell is
# configured to run the live Final Cut MCP. No commit check may launch or
# activate Final Cut Pro.
export FRAMEKIT_EDITOR=fixture
export FRAMEKIT_COMMIT_VALIDATION=1
export FRAMEKIT_FINAL_CUT_HEADLESS=1
export FRAMEKIT_FINAL_CUT_NATIVE_WRITES=0
export FRAMEKIT_AUTO_CONNECT=0
