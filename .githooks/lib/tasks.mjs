import { hasNativeChanges } from "./staged-native-changes.mjs";
import { selectChanges } from "./policy.mjs";

export async function plan(changes, { full, push, platform = process.platform, explain = () => {} } = {}) {
  const policy = await selectChanges(changes, full || push);
  explain(policy.reason);
  const tasks = [];
  const guards = push ? ["config"] : ["config", "sanitize"];
  function add(id, command, after = guards) {
    tasks.push({ id, command, after });
  }
  add("config", ["node", "scripts/check-git-config.mjs"], []);
  if (!push) add("sanitize", ["node", ".githooks/lib/check-staged-content.mjs"], []);
  if (policy.build) {
    const incremental = ["--incremental", "--tsBuildInfoFile", "dist/hooks.tsbuildinfo"];
    add("build", ["pnpm", "run", "build", ...(policy.all ? [] : incremental)]);
  }
  if (policy.boundaries) add("boundaries", ["pnpm", "run", "check:boundaries"]);
  if (policy.prose || policy.docs) add("docs", ["node", "scripts/check-docs.mjs"]);
  if (policy.docs) {
    add("components", ["node", "scripts/check-docs.mjs", "--staged-components"]);
    add("docs-tests", ["pnpm", "--filter", "@framekit/docs", "run", "test"], ["components", "docs"]);
  }
  if (policy.all || policy.files.length) {
    const args = policy.all ? [] : policy.files.flatMap(file => ["--file", file]);
    add("tests", ["pnpm", "run", "test", ...args], policy.build ? ["build"] : guards);
  }
  if (full || push || hasNativeChanges(changes.map(change => change.path))) {
    if (platform === "darwin") {
      add("xcode", ["pnpm", "run", "xcode:check"]);
      add("project", ["xcodebuild", "-project", "adapters/final-cut/swift-bridge/FinalCutWorkflowExtension/FramekitFinalCutWorkflow.xcodeproj", "-list"], ["xcode"]);
    } else {
      explain("Xcode checks require macOS and will run in CI.");
    }
  }
  return tasks;
}
