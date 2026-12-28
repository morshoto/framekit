import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("release workflow runs the report only for milestone releases", async () => {
  const workflow = await readFile(".github/workflows/release-report.yml", "utf8");
  const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
    scripts?: Record<string, string>;
  };

  assert.equal(packageJson.scripts?.["release-report"], "tsx scripts/generate-release-report.ts");
  assert.match(packageJson.scripts?.["test:coverage"] ?? "", /c8 .*json-summary/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /release_tag:/);
  assert.match(workflow, /\.0\$/);
  assert.match(workflow, /pnpm run test:coverage/);
  assert.match(workflow, /git worktree add --detach/);
  assert.match(workflow, /pnpm run release-report/);
  const policy = workflow.indexOf("verificationScope(process.env.RELEASE_TAG)");
  assert.ok(policy > 0 && policy < workflow.indexOf("Check out release tag"));
  assert.match(workflow, /uses: actions\/upload-artifact@[a-f0-9]{40}/);
  assert.match(workflow, /path: candidate\/artifacts\/release-report/);
  const attach = workflow.indexOf("if: needs.milestone-report.outputs.scope == 'full'");
  assert.doesNotMatch(workflow.slice(0, attach), /contents: write/);
  assert.ok(attach > policy && attach < workflow.indexOf("gh release upload"));
  assert.match(workflow, /report\.json/);
  assert.match(workflow, /report\.md/);
  assert.match(workflow, /coverage\.svg/);
  assert.match(workflow, /roadmap-progress\.svg/);
  assert.match(workflow, /contributors\.svg/);
  assert.match(workflow, /name: Require a published milestone release/);

  const baselineSelectionStart = workflow.indexOf("mapfile -t milestone_tags");
  const baselineSelectionEnd = workflow.indexOf("current_coverage", baselineSelectionStart);
  const baselineSelection = workflow.slice(baselineSelectionStart, baselineSelectionEnd);
  assert.match(baselineSelection, /--sort=v:refname/);
  assert.match(
    baselineSelection,
    /if \[ "\$\{candidate\}" = "\$\{RELEASE_TAG\}" \]; then\n\s+break/,
  );
  assert.match(baselineSelection, /break[\s\S]*baseline_tag="\$\{candidate\}"/);
  assert.doesNotMatch(baselineSelection, /candidate\}" != "\$\{RELEASE_TAG\}/);

  const deployment = await readFile(".github/workflows/release.yml", "utf8");
  assert.match(deployment, /gh workflow run release-report\.yml --ref main/);
  assert.match(deployment, /dispatch-report:[\s\S]*?needs: \[resolve, verify-provenance\][\s\S]*?continue-on-error: true/);
  assert.match(workflow, /C8_REPORTS_DIR="\$\{baseline_coverage\}" pnpm --dir "\$\{baseline_worktree\}" run test:coverage/);
  assert.doesNotMatch(workflow, /pnpm run release-report --/);
});
