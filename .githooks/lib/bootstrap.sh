# Git runs both hooks at the worktree root. Prefer the contributor toolchain
# even if the interactive shell also has an older Node on PATH.
minimum_node_major=22
minimum_node_minor=23
while IFS= read -r candidate; do
  version="$("$candidate" --version 2>/dev/null)" || continue
  IFS=. read -r major minor _ <<< "${version#v}"
  if (( major > minimum_node_major || (major == minimum_node_major && minor >= minimum_node_minor) )); then
    export PATH="${candidate%/*}:$PATH"
    export FRAMEKIT_EDITOR=fixture FRAMEKIT_COMMIT_VALIDATION=1 FRAMEKIT_FINAL_CUT_HEADLESS=1
    export FRAMEKIT_FINAL_CUT_NATIVE_WRITES=0 FRAMEKIT_AUTO_CONNECT=0 GIT_NO_LAZY_FETCH=1
    return 0
  fi
done < <(type -a -p node)
echo "Framekit requires Node.js >=22.23. Enter the repository's Nix shell." >&2
exit 1
