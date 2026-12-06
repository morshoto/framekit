import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("release workflow runs the report only for milestone releases", async () => {
  const workflow = await readFile(".github/workflows/release.yml", "utf8");
  const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
    scripts?: Record<string, string>;
  };

  assert.equal(packageJson.scripts?.["release-report"], "tsx scripts/generate-release-report.ts");
  assert.match(packageJson.scripts?.["test:coverage"] ?? "", /c8 .*json-summary/);
  assert.match(workflow, /milestone-release: \$\{\{ steps\.classify\.outputs\.milestone \}\}/);
  assert.match(workflow, /name: Classify milestone release/);
  assert.match(workflow, /v\[0-9\].*\[0-9\].*\.0/);
  assert.match(workflow, /milestone-report:/);
  assert.match(workflow, /if: needs\.tagpr\.outputs\.milestone-release == 'true'/);
  assert.match(workflow, /pnpm run test:coverage/);
  assert.match(workflow, /git worktree add --detach/);
  assert.match(workflow, /pnpm run release-report/);
  assert.match(workflow, /gh release upload/);
  assert.match(workflow, /report\.json/);
  assert.match(workflow, /report\.md/);
  assert.match(workflow, /coverage\.svg/);
  assert.match(workflow, /roadmap-progress\.svg/);
  assert.match(workflow, /contributors\.svg/);
  assert.match(workflow, /name: Skip milestone report for patch release/);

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

  const publishJob = workflow.slice(workflow.indexOf("publish-npm:"));
  assert.match(publishJob, /- milestone-report/);

  const milestoneJob = workflow.slice(
    workflow.indexOf("milestone-report:"),
    workflow.indexOf("resolve-swift-release:"),
  );
  assert.match(milestoneJob, /permissions:\s*\n\s+contents: write/);
  assert.match(milestoneJob, /ref: \$\{\{ needs\.tagpr\.outputs\.release-tag \}\}/);
  const installDeps = milestoneJob.indexOf("name: Install dependencies");
  const installFfmpeg = milestoneJob.indexOf("name: Install FFmpeg fixture toolchain");
  const generateReport = milestoneJob.indexOf("name: Generate and attach milestone report");
  assert.ok(installDeps >= 0, "milestone-report must install workspace dependencies");
  assert.ok(installFfmpeg > installDeps, "milestone-report must install FFmpeg fixture toolchain before coverage tests");
  assert.ok(generateReport > installFfmpeg, "milestone-report must install FFmpeg before running test:coverage");
  const ffmpegStep = milestoneJob.slice(installFfmpeg, generateReport);
  assert.match(ffmpegStep, /if: needs\.tagpr\.outputs\.milestone-release == 'true'/);
  assert.match(ffmpegStep, /sudo apt-get update && sudo apt-get install --no-install-recommends -y ffmpeg/);
  assert.match(milestoneJob, /C8_REPORTS_DIR="\$\{baseline_coverage\}" pnpm --dir "\$\{baseline_worktree\}" run test:coverage/);
  assert.doesNotMatch(milestoneJob, /pnpm run release-report --/);
  assert.match(milestoneJob, /gh release upload "\$\{RELEASE_TAG\}"[\s\S]*--clobber/);
});
