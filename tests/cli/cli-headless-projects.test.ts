import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TimelineIr } from "@framekit/runtime";
import { createCliHeadlessProjectService } from "../../apps/cli/src/headless-projects.js";

test("CLI headless service uses the shared project workflow and injected state location", async () => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-cli-headless-projects-"));
  try {
    const service = createCliHeadlessProjectService({ directory });
    const created = await service.create(emptyTimeline());

    assert.equal(created.timeline.project.id, "cli-headless-project");
    assert.deepEqual(await service.list(), [{
      projectId: "cli-headless-project",
      projectName: "CLI Headless Project",
      sequenceId: "cli-headless-sequence",
      sequenceName: "Master",
      revision: created.timeline.revision,
      path: join(directory, "cli-headless-project.json"),
    }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("standalone export creates and verifies a versioned file and refuses to overwrite it", async t => {
  const directory = await mkdtemp(join(tmpdir(), "framekit-cli-fcpxml-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateDir = join(directory, "state");
  const project = await createCliHeadlessProjectService({ directory: join(stateDir, "projects") }).create(emptyTimeline());
  const output = join(directory, "delivery.fcpxml");
  const executable = fileURLToPath(new URL("../../bin/framekit.mjs", import.meta.url));
  const run = () => promisify(execFile)(process.execPath, [
    executable, "export", "fcpxml", "--project", project.timeline.project.id, "--output", output, "--json",
  ], { env: { ...process.env, FRAMEKIT_STATE_DIR: stateDir } });
  const result = JSON.parse((await run()).stdout);
  assert.equal(result.artifact.path, output);
  assert.equal(result.artifact.verified, true);
  assert.equal(result.provenance.revision.id, project.timeline.revision.id);
  const xml = await readFile(output, "utf8");
  assert.match(xml, /<fcpxml version="1.11">/);
  assert.match(xml, /<project uid="framekit-export-project-[a-f0-9]+-framekit-[a-f0-9]{10}" name="CLI Headless Project">/);
  await assert.rejects(run(), /already exists|EEXIST/i);
  assert.equal(await readFile(output, "utf8"), xml);
  await assert.rejects(readFile(join(stateDir, "star-prompt-state.json")), { code: "ENOENT" });
});

function emptyTimeline(): TimelineIr {
  return {
    schemaVersion: 1,
    project: { id: "cli-headless-project", name: "CLI Headless Project" },
    sequence: {
      id: "cli-headless-sequence",
      name: "Master",
      durationTime: { value: "0", timescale: "1" },
      frameDuration: { value: "1", timescale: "30" },
      occurrences: [],
      storyElements: [],
      markers: [],
      captions: [],
      titles: [],
      transitions: [],
    },
    resources: [],
    revision: { id: "cli-revision-0", sequence: 0, timestamp: "2026-10-29T00:00:00.000Z" },
  };
}
