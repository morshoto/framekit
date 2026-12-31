import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const workloads = [[1, 300], [5, 500], [30, 750], [150, 1500]];
const temporary = mkdtempSync(join(tmpdir(), "framekit-benchmark-"));
const objects = resolve(execFileSync("git", ["rev-parse", "--git-path", "objects"], { encoding: "utf8" }).trim());
const env = {
  ...process.env,
  GIT_OBJECT_DIRECTORY: join(temporary, "objects"),
  GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
  GIT_NO_LAZY_FETCH: "1",
};
const git = (args, input) => execFileSync("git", args, { env, input, encoding: "utf8" });
function measure(index) {
  const options = { env: { ...env, GIT_INDEX_FILE: index }, encoding: "utf8" };
  const start = performance.now();
  const output = execFileSync(".githooks/pre-commit", [], options);
  const elapsed = performance.now() - start;
  assert.match(output, /Framekit pre-commit checks passed/);
  return elapsed;
}

try {
  mkdirSync(env.GIT_OBJECT_DIRECTORY);
  const paths = git(["ls-tree", "--name-only", "-r", "HEAD", "packages", "apps", "adapters"])
    .split("\n").filter(path => path.includes("/src/") && path.endsWith(".ts"));
  const samples = [];
  for (const [count, budget] of workloads) {
    const index = join(temporary, "index-" + count);
    env.GIT_INDEX_FILE = index;
    git(["read-tree", "HEAD"]);
    const entries = [];
    for (let i = 0; i < count; i++) {
      const path = paths[Math.floor(i * paths.length / count)];
      const source = git(["show", "HEAD:" + path]);
      const oid = git(["hash-object", "-w", "--stdin"], source + "\n// Review change " + i + "\n").trim();
      entries.push("100644 " + oid + "\t" + path + "\0");
    }
    git(["update-index", "-z", "--index-info"], entries.join(""));
    assert.equal(git(["diff", "--cached", "--name-only", "-z"]).split("\0").length - 1, count);
    samples.push({ count, budget, index, first: measure(index), times: [] });
  }
  // Rotate workloads to spread background load across the four distributions.
  for (let round = 0; round < 100; round++) {
    for (const sample of samples) sample.times.push(measure(sample.index));
  }
  for (const { count, budget, first, times } of samples) {
    times.sort((a, b) => a - b);
    console.log(JSON.stringify({ count, budget, first, runs: times.length,
      min: times[0], p50: times[49], p90: times[89], p99: times[98], max: times[99] }));
    if (times[89] > budget) process.exitCode = 1;
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
