import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { cp, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

async function readJson(relativePath: string): Promise<unknown> {
  return JSON.parse(await readFile(resolve(repository, relativePath), "utf8"));
}

test("Framekit plugin registers the published headless Final Cut MCP command", async () => {
  const manifest = await readJson("plugins/framekit/.codex-plugin/plugin.json") as {
    name?: string;
    version?: string;
    skills?: string;
    mcpServers?: string;
    interface?: { displayName?: string; category?: string; capabilities?: string[] };
  };
  assert.equal(manifest.name, "framekit");
  assert.match(manifest.version ?? "", /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.skills, "./skills/");
  assert.equal(manifest.mcpServers, "./.mcp.json");
  assert.equal(manifest.interface?.displayName, "Framekit");
  assert.equal(manifest.interface?.category, "Developer Tools");
  assert.deepEqual(manifest.interface?.capabilities, ["Interactive"]);

  const mcp = await readJson("plugins/framekit/.mcp.json") as {
    mcpServers?: Record<string, { command?: string; args?: string[]; env?: unknown }>;
  };
  assert.deepEqual(mcp.mcpServers?.framekit, {
    command: "npx",
    args: ["-y", "@morshoto/framekit", "mcp", "--editor", "final-cut-live", "--headless"],
    env: { FRAMEKIT_AUTO_CONNECT: "0" },
  });
});

test("Framekit is discoverable from the repository marketplace", async () => {
  const marketplace = await readJson(".agents/plugins/marketplace.json") as {
    name?: string;
    interface?: { displayName?: string };
    plugins?: Array<unknown>;
  };
  assert.equal(marketplace.name, "framekit");
  assert.equal(marketplace.interface?.displayName, "Framekit");
  assert.deepEqual(marketplace.plugins, [
    {
      name: "framekit",
      source: { source: "local", path: "./plugins/framekit" },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      category: "Developer Tools",
    },
  ]);
});

test("Framekit plugin guidance preserves live capability and safety boundaries", async () => {
  const skill = await readFile(resolve(repository, "plugins/framekit/skills/framekit/SKILL.md"), "utf8");
  for (const expected of [
    "connection.status",
    "editor.live.inspect",
    "--headless",
    "CAPABILITY_UNAVAILABLE",
    "preview",
    "undo",
    "Accessibility",
    "Automation",
  ]) {
    assert.match(skill, new RegExp(expected.replace(".", "\\."), "i"));
  }
  assert.match(skill, /headed native-write setup/i);
  assert.match(skill, /not prerequisites?\s+for headless read-only access/i);
});

test("Framekit Skill links to an installable production runbook", async () => {
  const pluginRoot = resolve(repository, "plugins/framekit");
  const skillPath = resolve(pluginRoot, "skills/framekit/SKILL.md");
  const skill = await readFile(skillPath, "utf8");
  const runbookLink = skill.match(/\[Codex video production runbook\]\(([^)]+)\)/);
  assert.ok(runbookLink, "the Skill must link to its production runbook");

  const runbookPath = resolve(dirname(skillPath), runbookLink[1]!);
  const runbookFromPlugin = relative(pluginRoot, runbookPath);
  assert.ok(
    runbookFromPlugin && runbookFromPlugin !== ".." && !runbookFromPlugin.startsWith(`..${sep}`),
    "the production runbook must ship inside the installed plugin",
  );

  const packagedRunbook = await readFile(runbookPath, "utf8");
  assert.match(packagedRunbook, /docs\/getting-started\.md/);
});

test("Framekit plugin exposes a headless video workflow and separately authorized native delivery", async () => {
  const manifest = await readJson("plugins/framekit/.codex-plugin/plugin.json") as {
    interface?: { shortDescription?: string; longDescription?: string; defaultPrompt?: string[] };
  };
  assert.match(manifest.interface?.shortDescription ?? "", /video production/i);
  assert.match(manifest.interface?.longDescription ?? "", /headless media analysis/i);
  assert.ok(manifest.interface?.defaultPrompt?.some((prompt) => /rough cut from local media/i.test(prompt)));

  const prompts = manifest.interface?.defaultPrompt?.join(" ") ?? "";
  assert.match(prompts, /versioned FCPXML/i);
  assert.doesNotMatch(prompts, /live Final Cut|current Final Cut project/i);

  const skill = await readFile(resolve(repository, "plugins/framekit/skills/framekit/SKILL.md"), "utf8");
  for (const expected of [
    "headless video production",
    "projectId",
    "media.understand",
    "rough-cut.plan",
    "matches individual query terms",
    "every intended source appears",
    "headless.rough-cut.preview",
    "headless.rough-cut.execute",
    "artifact.publish.preview",
    "handoff.newLibrary",
    "event",
    "foreground",
    "New and Save",
    "artifact.publish.execute",
    "headlessExecutionId",
    "targetLibraryPath",
    "explicit user authorization",
    "CAPABILITY_UNAVAILABLE",
    "codex-video-production-e2e.md",
  ]) {
    assert.ok(skill.toLowerCase().includes(expected.toLowerCase()), `skill includes ${expected}`);
  }

  const runbook = await readFile(resolve(repository, "plugins/framekit/references/tests/codex-video-production-e2e.md"), "utf8");
  for (const expected of [
    "FRAMEKIT_SPEECH_ANALYZER",
    "Codex",
    "artifact.publish.status",
    "handoff.newLibrary",
    "New and Save",
    "headlessExecutionId",
    "targetLibraryPath",
    "expectedRevision",
    "replace it with the revision returned",
    "pending",
    "Final Cut",
    "B-A-C",
    "FrameKit MVP Test",
    "preserve-and-mix",
    "0-6",
    "0-30",
    "-12 dB",
    "rejected approval",
    "stale revision",
    "interrupted handoff",
  ]) {
    assert.ok(runbook.toLowerCase().includes(expected.toLowerCase()), `runbook includes ${expected}`);
  }
  assert.doesNotMatch(runbook, /FRAMEKIT_FINAL_CUT_LIBRARY_UID/);
});

test("Codex video handoff records artifact-only and native follow-up provenance", async () => {
  const runbook = await readFile(resolve(repository, "plugins/framekit/references/tests/codex-video-production-e2e.md"), "utf8");
  const evidenceSection = runbook.match(/## Record the run([\s\S]*?)(?:\n## |$)/)?.[1] ?? "";
  const normalizedEvidenceSection = evidenceSection.replace(/\s+/g, " ").toLowerCase();

  for (const expected of [
    "canonical revision",
    "source-media SHA-256",
    "MP4 and FCPXML SHA-256",
    "headless preview digest",
    "native publish preview",
    "Workflow Extension version and fingerprint",
    "sanitized Codex/MCP transcript",
    "approval records",
    "created-target readback",
    "active-project before/after",
    "recovery evidence",
    "#597",
    "#599",
  ]) {
    assert.ok(normalizedEvidenceSection.includes(expected.toLowerCase()), `evidence section includes ${expected}`);
  }
});

test("Security CI runs the clean Codex plugin installation smoke test", async () => {
  const packageManifest = await readJson("package.json") as { scripts?: Record<string, string> };
  assert.equal(packageManifest.scripts?.["test:codex-plugin"], "node scripts/codex-plugin-smoke.mjs");

  const workflow = await readFile(resolve(repository, ".github/action/test/action.yml"), "utf8");
  assert.match(workflow, /if: \$\{\{ inputs\.validation-level == 'full' \}\}[\s\S]*?pnpm run test:codex-plugin/);
  assert.doesNotMatch(workflow, /npm install --global @openai\/codex/);

  const smoke = await readFile(resolve(repository, "scripts/codex-plugin-smoke.mjs"), "utf8");
  assert.match(smoke, /package\.json/);
  assert.match(smoke, /plugins\/framekit\/\.codex-plugin\/plugin\.json/);
  assert.match(smoke, /installResult\.version, expectedVersion/);
  assert.match(smoke, /timeout: CODEX_TIMEOUT_MS/);
  assert.match(smoke, /Codex command timed out after/);
  assert.doesNotMatch(smoke, /installResult\.version, "0\.1\.0"/);
});

test("user documentation leads with plugin installation and explains first-run boundaries", async () => {
  const readme = await readFile(resolve(repository, "README.md"), "utf8");
  const gettingStarted = await readFile(resolve(repository, "docs/getting-started.md"), "utf8");
  const installation = await readFile(resolve(repository, "docs/getting-started.md"), "utf8");

  for (const content of [readme, gettingStarted]) {
    assert.match(content, /codex plugin marketplace add morshoto\/framekit/);
    assert.match(content, /\/plugins/);
    assert.match(content, /new\s+Codex session/i);
    assert.doesNotMatch(content, /codex mcp add framekit\s+--env/);
  }

  for (const expected of [
    "Workflow Extension",
    "Accessibility",
    "Automation",
    "headless",
    "connection.status",
    "capability",
  ]) {
    assert.match(installation, new RegExp(expected.replace(".", "\\."), "i"));
  }
  assert.match(installation, /npx -y @morshoto\/framekit doctor finalcut/);
  assert.match(installation, /`CAPABILITY_UNAVAILABLE` is an operation-level diagnostic[\s\S]*ready\s+live session\s+may expose metadata while rejecting unsupported operations/i);
  assert.match(gettingStarted, /permissions are required only for an explicit\s+headed\s+native-write setup/i);
});

test("tagpr releases publish the package consumed by the plugin", async () => {
  const tagpr = await readFile(resolve(repository, ".tagpr"), "utf8");
  assert.match(tagpr, /versionFile = package\.json,plugins\/framekit\/\.codex-plugin\/plugin\.json/);

  const packageManifest = await readJson("package.json") as {
    repository?: { type?: string; url?: string };
  };
  assert.deepEqual(packageManifest.repository, {
    type: "git",
    url: "https://github.com/morshoto/framekit.git",
  });

  const workflow = await readFile(resolve(repository, ".github/workflows/release.yml"), "utf8");
  assert.match(workflow, /check-package:/);
  assert.match(
    workflow,
    /check-package:[\s\S]*?actions\/checkout@(?:v7|[0-9a-f]{40}[ \t]+# v7)\s+with:\s+ref: \$\{\{ needs\.resolve\.outputs\.sha \}\}[\s\S]*?persist-credentials:\s+false/,
  );
  assert.match(workflow, /needs: \[resolve, check-package, build-native, swift-release-gate, attest-archives\]/);
  assert.match(workflow, /id-token:\s+write/);
  assert.match(workflow, /npm install --global npm@11\.5\.1/);
  assert.match(workflow, /npm publish --access public/);
  assert.doesNotMatch(workflow, /NODE_AUTH_TOKEN:\s+\$\{\{ secrets\.NPM_TOKEN \}\}/);
  assert.match(workflow, /gh api --method PATCH [\s\S]*-F draft=false/);
  assert.ok(
    workflow.indexOf("Verify npm publication") < workflow.indexOf("Publish GitHub release"),
    "the GitHub release must be published only after npm verification",
  );
});

test("coffee walkthrough separates local, blocked, pending and verified destinations", async () => {
  const skill = await readFile(resolve(repository, "plugins/framekit/skills/framekit/SKILL.md"), "utf8");
  const runbook = await readFile(resolve(repository, "plugins/framekit/references/tests/codex-video-production-e2e.md"), "utf8");
  for (const text of [skill, runbook]) {
    assert.match(text, /awaiting-user[\s\S]*save-reviewed-library[\s\S]*assisted/);
    assert.match(text, /nextAction=inspect[\s\S]*editor\.native\.recovery\.evidence\.inspect/);
    assert.match(text, /nextAction=confirm-verification[\s\S]*confirmVerification: true/);
  }
  const guide = skill.replace(/\s+/g, " ");
  assert.match(guide, /coffee.*editor\.native\.handoff\.readiness.*headless\.media\.register/i);
  assert.match(guide, /FRAMEKIT_BUILD_ALIGNMENT_MISMATCH.*restart Final Cut/i);
  assert.match(guide, /outside Framekit state/i);
  assert.match(guide, /MP4 only.*omit .fcpxml./i);
  assert.match(guide, /render\.status.*passed.*fcpxmlArtifact\.verified/);
  assert.match(guide, /artifact\.publish\.status.*jobId.*publishJobId.*createdTarget/);
  assert.match(guide, /“[^”]*MP4[^”]*FCPXML[^”]*import[^”]*”/);
  assert.match(guide, /“[^”]*pending[^”]*”/i);
  assert.match(guide, /“[^”]*verified[^”]*Final Cut[^”]*”/i);
  const manifest = await readJson("plugins/framekit/.codex-plugin/plugin.json") as {
    interface: { defaultPrompt: string[] };
  };
  assert.ok(manifest.interface.defaultPrompt.some(prompt => /coffee.*Final Cut/i.test(prompt)));
});

test("Claude Code installs the same plugin tree without a second skill or server definition", async () => {
  const marketplace = await readJson(".claude-plugin/marketplace.json") as {
    name: string;
    plugins: Array<{ name: string; source: string }>;
  };
  const codex = await readJson(".agents/plugins/marketplace.json") as {
    name: string;
    plugins: Array<{ name: string; source: { path: string } }>;
  };
  assert.equal(marketplace.name, codex.name);
  assert.equal(marketplace.plugins.length, 1);
  const plugin = marketplace.plugins[0]!;
  assert.equal(plugin.name, codex.plugins[0]!.name);
  assert.equal(plugin.source, codex.plugins[0]!.source.path);
  for (const key of ["skills", "mcpServers", "commands"]) assert.ok(!(key in plugin));
});

test("the installed workflow stops when required MCP tools are missing", async () => {
  const skill = await readFile(resolve(repository, "plugins/framekit/skills/framekit/SKILL.md"), "utf8");
  assert.match(skill, /required tool is missing.*connect.*MCP.*retry/i);
});

test("full CI checks both clients' installed files against the canonical plugin", async t => {
  const { verifyInstalledPlugin } = await import("../../../scripts/verify-installed-plugin.mjs" as string);
  const installed = await mkdtemp(resolve(tmpdir(), "framekit-plugin-source-"));
  t.after(() => rm(installed, { recursive: true, force: true }));
  await cp(resolve(repository, "plugins/framekit"), installed, { recursive: true });
  await verifyInstalledPlugin(installed);
  await writeFile(resolve(installed, ".codex-plugin/plugin.json"), "{}");
  await assert.rejects(verifyInstalledPlugin(installed), /plugin.json.*commit/);
  const workflow = await readFile(resolve(repository, ".github/action/test/action.yml"), "utf8");
  assert.match(workflow, /if: \$\{\{ inputs\.validation-level == 'full' \}\}\s+shell: bash\s+run: .*claude-plugin-smoke\.mjs/);
  for (const client of ["codex", "claude"]) {
    const smoke = await readFile(resolve(repository, `scripts/${client}-plugin-smoke.mjs`), "utf8");
    assert.match(smoke, /await verifyInstalledPlugin\(/);
  }
});

test("installation guidance distinguishes skill discovery from MCP registration", async () => {
  const guide = await readFile(resolve(repository, "docs/getting-started.md"), "utf8");
  for (const command of [
    "codex plugin marketplace upgrade framekit",
    "codex plugin remove framekit@framekit",
    "claude plugin marketplace add morshoto/framekit --scope user",
    "claude plugin install framekit@framekit --scope user",
    "claude plugin update framekit@framekit --scope user",
    "claude plugin uninstall framekit@framekit --scope user",
    "$framekit",
    "/framekit:framekit",
  ]) assert.ok(guide.includes(command), command);
  assert.match(guide, /MCP registration alone does not install the skill/i);
});
