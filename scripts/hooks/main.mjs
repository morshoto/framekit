import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stagedChanges } from "../staged-native-changes.mjs";
import { plan } from "./tasks.mjs";
import { schedule } from "./scheduler.mjs";
import { reporter } from "./reporter.mjs";

const start = performance.now();
const flags = new Set(process.argv.slice(2));
for (const flag of flags) {
  if (!["--full", "--profile", "--explain", "--push"].includes(flag)) throw new Error(`Unknown hook option: ${flag}`);
}
const push = flags.has("--push");
const tasks = await plan(push ? [] : stagedChanges(), {
  full: flags.has("--full"), push, explain: console.log,
});
if (flags.has("--explain")) {
  for (const task of tasks) console.log(`${task.id} after [${task.after.join(", ")}] ${task.command.join(" ")}`);
} else {
  const directory = await mkdtemp(join(tmpdir(), "framekit-hooks-"));
  const output = reporter(directory, tasks.length);
  try {
    process.exitCode = await schedule(tasks, output.run);
  } finally {
    output.stop();
    await rm(directory, { recursive: true, force: true });
  }
  if (flags.has("--profile")) console.log(`Total after bootstrap: ${Math.round(performance.now() - start)} ms`);
  if (!process.exitCode) console.log(`Framekit ${push ? "pre-push" : "pre-commit"} checks passed`);
}
