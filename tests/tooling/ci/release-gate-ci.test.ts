import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("release gate is wired into local and CI validation", async () => {
  const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
    scripts?: Record<string, string>;
  };
  const workflow = await readFile(".github/action/test/action.yml", "utf8");
  const runner = await readFile("scripts/release/run-release-gate.ts", "utf8");
  const compatibilityRunner = await readFile("scripts/run-release-gate.ts", "utf8");
  const testRunner = await readFile("scripts/run-tests-with-isolated-home.mjs", "utf8");
  const suiteManifest = JSON.parse(await readFile("scripts/test-suite-manifest.json", "utf8")) as {
    tests: Array<{ path: string; tags: string[] }>;
  };

  assert.equal(packageJson.scripts?.test, "node scripts/run-tests-with-isolated-home.mjs");
  assert.match(testRunner, /selectTestFiles/);
  assert.ok(suiteManifest.tests.some(({ path, tags }) => path.startsWith("tests/release/gate/") && tags.includes("release-gate")));
  assert.equal(packageJson.scripts?.["test:release-gate"], "node scripts/run-tests-with-isolated-home.mjs release-gate");
  assert.equal(packageJson.scripts?.["release-gate"], "tsx scripts/release/run-release-gate.ts");
  assert.match(compatibilityRunner, /\.\/release\/run-release-gate\.js/);
  assert.equal(packageJson.scripts?.["verify-release-provenance"], "tsx scripts/verify-release-provenance.ts");
  assert.match(workflow, /name: Run v0\.1\.6 native-editing release gate/);
  assert.match(workflow, /if: \$\{\{ inputs\.validation-level == 'full' \}\}[\s\S]*?name: Run v0\.1\.6 native-editing release gate/);
  assert.match(runner, /runRepositoryChecks/);
  assert.match(runner, /repositoryChecks/);
  assert.match(workflow, /pnpm run release-gate --output-dir artifacts\/release-gate\/\$\{\{ github\.run_id \}\}/);
  assert.match(workflow, /name: release-gate-\$\{\{ github\.run_id \}\}/);
  assert.match(workflow, /path: artifacts\/release-gate\/\$\{\{ github\.run_id \}\}/);
});

test("full validation retains the release gate's own test evidence even when the second run fails", async () => {
  const workflow = await readFile(".github/action/test/action.yml", "utf8");
  const steps = workflow.split("    - name: ");
  const gate = steps.find(step => step.startsWith("Run v0.1.6 native-editing release gate"));
  const upload = steps.find(step => step.startsWith("Upload release gate test results"));
  assert.ok(gate && upload);
  // The gate creates its output directory exclusively. A nested reporter would pre-create it.
  const directory = "artifacts/release-gate-tests/${{ github.run_id }}-${{ github.run_attempt }}";
  assert.ok(gate.includes(`FRAMEKIT_TEST_REPORT_DIR: ${directory}\n`));
  assert.ok(gate.includes("run: pnpm run release-gate --output-dir artifacts/release-gate/"));
  assert.ok(steps.indexOf(upload) > steps.indexOf(gate));
  assert.ok(upload.includes("always() && inputs.validation-level == 'full'"));
  assert.ok(upload.includes("name: release-gate-tests-${{ github.run_id }}-${{ github.run_attempt }}"));
  for (const extension of ["json", "xml"]) assert.ok(upload.includes(`${directory}/*.${extension}`));
});
