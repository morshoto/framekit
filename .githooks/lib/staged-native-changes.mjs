import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const nativePathPrefixes = [
  "adapters/final-cut/swift-bridge/",
  "nix/check-xcode.sh",
  "nix/xcode-version.json",
];

export function isNativePath(path) {
  return nativePathPrefixes.some((prefix) => path === prefix || path.startsWith(prefix));
}

export function hasNativeChanges(paths) {
  return paths.some(isNativePath);
}

export function stagedChanges(cwd = process.cwd()) {
  // Treat renames as delete + add so both sides participate in selection.
  const output = execFileSync("git", ["-C", cwd, "diff", "--cached", "--no-renames", "--name-status", "-z", "--"], { encoding: "utf8" });
  const fields = output.split("\0");
  const changes = [];
  for (let i = 0; i < fields.length - 1; i += 2) {
    changes.push({ status: fields[i], path: fields[i + 1] });
  }
  return changes;
}

export function stagedPaths(cwd = process.cwd()) {
  return stagedChanges(cwd).map(change => change.path);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(hasNativeChanges(stagedPaths()) ? "true\n" : "false\n");
}
