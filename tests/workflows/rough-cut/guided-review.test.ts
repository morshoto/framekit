import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function fresh(t: TestContext, sharing = "agent", external = false) {
  const dir = await mkdtemp(join(tmpdir(), "guided-review-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const source = join(dir, "unrelated.mp4");
  const provider = join(dir, "provider");
  await writeFile(provider, `#!/bin/sh
cat >/dev/null
echo run >> "$HOME/calls"
echo '{"observedRange":{"start":0,"end":60},"scenes":[{"id":"late","start":58,"end":59,"label":"pour","confidence":0.8}],"subjects":[],"keyframes":[]}'
`, { mode: 0o755 });
  await promisify(execFile)(process.env.FFMPEG_BIN || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=black:s=96x64:r=10:d=60", "-vf", "drawbox=color=white:t=fill:enable='mod(n,2)*lt(n,40)+eq(n,598)'",
    "-an", "-threads", "1", source]);
  const transport = new StdioClientTransport({
    command: process.execPath, args: process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT
      ? [process.env.FRAMEKIT_TEST_MCP_ENTRYPOINT] : ["--import", "tsx", "apps/mcp-server/src/main.ts"],
    env: { PATH: process.env.PATH!, HOME: dir, FRAMEKIT_STATE_DIR: join(dir, "state"),
      FRAMEKIT_EDITOR: "final-cut-live", FRAMEKIT_FINAL_CUT_HEADLESS: "1", FRAMEKIT_AUTO_CONNECT: "0",
      FRAMEKIT_FINAL_CUT_SOCKET: join(dir, "absent.sock"), FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
      FRAMEKIT_VISUAL_REVIEW: sharing, ...(external ? { FRAMEKIT_VISUAL_ANALYZER: provider,
        FRAMEKIT_VISUAL_ANALYZER_VERSION: "1", FRAMEKIT_VISUAL_ANALYZER_MODEL_ID: "fixture" } : {}) },
    stderr: "pipe",
  });
  const client = new Client({ name: "guided-review", version: "1" });
  await client.connect(transport);
  t.after(async () => { await client.close(); await transport.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [first, ...images] = result.content as Array<{ text?: string; type: string; data?: string }>;
    if (result.isError) throw new Error(first?.text);
    return { ...JSON.parse(first!.text!), images };
  };
  const guided = { name: "Silent", brief: "pour", sources: [source], fps: 10, width: 96, height: 64,
    videoPath: join(dir, "cut.mp4"), xmlPath: join(dir, "cut.fcpxml") };
  const preview = await call("headless.rough-cut.preview", { guided });
  const { projectId, plan } = preview;
  const base = { expectedRevision: plan.revision, mediaId: plan.shots[0].sourceIdentity.mediaId, actions: ["pour", "serve"] };
  const review = (fields: Record<string, unknown> = {}) =>
    call("rough-cut.plan", { projectId, frameReview: { ...base, ...fields } });
  return { preview, review, source, dir, call, projectId, base };
}

test("fresh guided analysis uses configured evidence before proposing a cut", async t => {
  const { preview, dir, call, projectId, base } = await fresh(t, "agent", true);
  assert.equal(preview.plan.shots[0].range.start, 58);
  assert.equal(preview.plan.shots[0].visualEvidence.id, "late");
  assert.equal(preview.analysis[0].provider, "configured");
  await call("media.understand", { projectId, mediaId: base.mediaId });
  assert.equal(await readFile(join(dir, "calls"), "utf8"), "run\n");
});

test("fresh silent footage exposes partial coverage and unverified suggestions", async t => {
  const { preview, dir } = await fresh(t);
  assert.equal(preview.analysis[0].status, "partial");
  assert.ok(preview.analysis[0].coverage.ranges.length > 1);
  assert.equal(preview.analysis[0].provider, "ffmpeg");
  assert.deepEqual(preview.missingActions, ["pour"]);
  assert.equal(preview.verifiedContent, false);
  assert.equal(preview.plan.shots[0].confidence, 0);
  assert.match(preview.plan.shots[0].rationale, /unverified/i);
  assert.equal(preview.analysis[0].review.tool, "rough-cut.plan");
  assert.ok(!(await readdir(dir)).includes("cut.mp4"));
});
