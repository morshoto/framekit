import { once } from "node:events";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { exec, packageArtifact } from "./package-artifact-helper.js";

test("clean local and global installs expose the supported CLI and MCP entrypoints", { timeout: 180_000 }, async t => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-package-smoke-"));
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;

  try {
    const { archive } = await packageArtifact();
    await exec("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", archive], { cwd: directory });
    const socketRoot = await mkdtemp("/tmp/framekit-probe-");
    const socketPath = join(socketRoot, "probe.sock");
    let probes = 0;
    const sentinel = createServer(socket => { probes++; socket.destroy(); });
    t.after(async () => {
      if (sentinel.listening) await new Promise<void>(resolve => sentinel.close(() => resolve()));
      await rm(socketRoot, { recursive: true, force: true });
    });
    sentinel.listen(socketPath);
    await once(sentinel, "listening");
    await verifyInstalledSafeFailure(directory, archive, socketPath, message => t.diagnostic(message));
    assert.equal(probes, 0, "local inspection and headless editing must not probe a native receiver");
    const installedManifest = JSON.parse(
      await readFile(join(directory, "node_modules", "@morshoto", "framekit", "package.json"), "utf8"),
    ) as { version?: string };

    const executable = join(directory, "node_modules", ".bin", "framekit");
    const speechAnalyzer = join(
      directory,
      "node_modules",
      "@morshoto",
      "framekit",
      "dist-package",
      "apps",
      "mcp-server",
      "runtime",
      "speech-analyzer-wrapper.mjs",
    );
    const help = await exec(executable, ["help"], { cwd: directory });
    assert.match(help.stdout, /framekit mcp --editor final-cut-live \[--headless\]/);
    await assert.rejects(
      exec(speechAnalyzer, [], { cwd: directory, env: { ...process.env, FRAMEKIT_SPEECH_BACKEND: "" } }),
      (error: unknown) => error instanceof Error
        && (error as Error & { code?: number }).code === 78
        && /SPEECH_ANALYZER_SETUP_REQUIRED/.test((error as Error & { stderr?: string }).stderr ?? ""),
    );

    const telemetryEnv = { ...process.env, FRAMEKIT_STATE_DIR: join(directory, "consent"), FRAMEKIT_TELEMETRY_MODE: "production" };
    const telemetry = async (...args: string[]) => (await exec(executable, ["telemetry", ...args], {
      cwd: directory,
      env: telemetryEnv,
    })).stdout;
    assert.match(await telemetry("status"), /requires explicit consent/i);
    await assert.rejects(() => telemetry("enable", "--production"), /--accept-policy 1/);
    assert.match(await telemetry("enable", "--production", "--accept-policy", "1"), /release.*disabled/i);
    assert.match(await telemetry("status"), /release.*disabled/i);
    assert.match(await telemetry("disable"), /off/i);
    assert.match(await telemetry("status"), /off/i);

    const globalPrefix = join(directory, "global");
    await exec("npm", ["install", "--global", "--prefix", globalPrefix, "--ignore-scripts", "--no-audit", "--no-fund", archive], { cwd: directory });
    const globalExecutable = join(globalPrefix, "bin", process.platform === "win32" ? "framekit.cmd" : "framekit");
    const globalHelp = await exec(globalExecutable, ["help"], { cwd: directory });
    assert.match(globalHelp.stdout, /framekit mcp --editor final-cut-live \[--headless\]/);

    await exec(process.execPath, [
      "--input-type=module",
      "--eval",
      "await import('@morshoto/framekit/bin/framekit.mjs')",
    ], { cwd: directory });

    const documentRoundTrip = await exec(process.execPath, [
      "--input-type=module", "--eval", `
        import assert from "node:assert/strict";
        import { writeFile } from "node:fs/promises";
        import {
          FcpxmlDocumentAdapter, compileTimelineIrToFcpxml, FileInterchangeRevisionStore,
          buildInterchangeSubsetManifest, buildInterchangeSelectionReference, InterchangeRevisionError, verifyLocalMediaSource,
        } from "@morshoto/framekit/fcpxml";
        const revisions = new FileInterchangeRevisionStore(process.cwd() + "/revisions");
        assert.deepEqual(await revisions.list(), []);
        await assert.rejects(revisions.read("missing"), InterchangeRevisionError);
        assert.equal(typeof verifyLocalMediaSource, "function");
        assert.equal(typeof buildInterchangeSubsetManifest, "function");
        assert.equal(typeof buildInterchangeSelectionReference, "function");
        const timeline = {
          schemaVersion: 1,
          project: { id: "document-project", name: "Document" },
          sequence: {
            id: "document-sequence", name: "Main",
            durationTime: { value: "25", timescale: "25" },
            frameDuration: { value: "1", timescale: "25" },
            occurrences: [{
              id: "clip", name: "Clip", mediaId: "source", role: "video", track: 0,
              startTime: { value: "0", timescale: "25" },
              durationTime: { value: "25", timescale: "25" },
              sourceStartTime: { value: "10", timescale: "25" },
            }],
            storyElements: [], markers: [], captions: [],
          },
          resources: [{ id: "source", name: "Source", mediaKind: "video", source: "/media/fixture.mov",
            metadata: { durationTime: { value: "100", timescale: "25" },
              streams: [{ kind: "video", width: 1280, height: 720, frameRate: { value: "25", timescale: "1" } }] } }],
          revision: { id: "revision", sequence: 1, timestamp: "2026-11-15T00:00:00.000Z" },
        };
        const result = compileTimelineIrToFcpxml(timeline, { target: {
          provider: "final-cut", libraryUid: "library", eventUid: "event",
          projectUid: "project", sequenceUid: "sequence",
        } });
        await writeFile("roundtrip.fcpxml", result.xml);
        const snapshot = await new FcpxmlDocumentAdapter("roundtrip.fcpxml").readProject();
        assert.deepEqual(snapshot.timeline.clips[0].durationTime, { value: "1", timescale: "1" });
        assert.deepEqual(snapshot.timeline.clips[0].sourceStartTime, { value: "2", timescale: "5" });
        assert.equal(result.provenance.revision.id, "revision");
        assert.equal(snapshot.timeline.clips.length, 1);
        console.log("document round trip passed");
      `,
    ], { cwd: directory, env: { ...process.env, FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0" } });
    assert.match(documentRoundTrip.stdout, /document round trip passed/);

    const privateSubpath = await exec(process.execPath, [
      "--input-type=module",
      "--eval",
      "await import('@morshoto/framekit/dist-package/apps/cli/src/main.js')",
    ], { cwd: directory }).then(
      () => undefined,
      (error: unknown) => error as { stderr?: string; code?: number },
    );
    assert.ok(privateSubpath);
    assert.match(privateSubpath.stderr ?? "", /ERR_PACKAGE_PATH_NOT_EXPORTED/);

    transport = new StdioClientTransport({
      command: executable,
      args: ["mcp", "--editor", "final-cut-live", "--headless"],
      cwd: directory,
      env: { ...process.env, FRAMEKIT_STATE_DIR: join(directory, "framekit-state"), FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0" },
      stderr: "pipe",
    });
    client = new Client({ name: "framekit-package-smoke", version: "0.1.0" });
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.version, installedManifest.version);
    const tools = await client.listTools();
    assert.ok(tools.tools.some((tool) => tool.name === "connection.status"));
    assert.ok(tools.tools.some((tool) => tool.name === "editor.live.inspect"));
  } finally {
    await client?.close();
    await transport?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function verifyInstalledSafeFailure(directory: string, archive: string, socketPath: string, diagnostic: (message: string) => void) {
  const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  diagnostic(`package sha256 ${hash(await readFile(archive))}`);
  const state = join(directory, "state");
  const pending = join(state, "canonical-recovery", "pending.json");
  await mkdir(dirname(pending), { recursive: true });
  const bytes = JSON.stringify({ version: 2, kind: "native-operation",
    owner: "00000000-0000-4000-8000-000000000001", operation: "native.searchmedia" }) + "\n";
  await writeFile(pending, bytes, { flag: "wx" });
  const env = { PATH: process.env.PATH!, HOME: directory, FRAMEKIT_STATE_DIR: state, FRAMEKIT_FINAL_CUT_SOCKET: socketPath,
    FRAMEKIT_AUTO_CONNECT: "0", FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_FINAL_CUT_HEADLESS: "1" };
  const marker = pending + ".dispatch-" + hash(bytes);
  for (const phase of ["initial", "restart", "partial", "orphan"]) {
    if (phase === "orphan") {
      // Model incomplete synthetic state without touching the user's reservation.
      await writeFile(marker, "{", { flag: "wx" });
      await rm(pending);
    }
    if (phase === "partial") await writeFile(pending, "{");
    const client = new Client({ name: "safe-failure-test", version: "1" });
    const transport = new StdioClientTransport({ command: join(directory, "node_modules", ".bin", "framekit"),
      args: ["mcp", "--editor", "final-cut-live", "--headless"], cwd: directory, env, stderr: "pipe" });
    try {
      await client.connect(transport);
      const inspect = await client.callTool({ name: "editor.native.recovery.inspect", arguments: {} });
      const evidence = await client.callTool({ name: "editor.native.recovery.evidence.inspect", arguments: {} });
      const payload = (result: typeof inspect) => JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
      assert.ok(!evidence.isError, JSON.stringify(evidence.content));
      assert.equal(payload(evidence).nativeQuiescence, "unproven");
      assert.equal(payload(evidence).recoveryEligibility, "unavailable");
      if (phase === "partial" || phase === "orphan") {
        assert.equal(payload(evidence).status, "unknown");
        assert.equal(inspect.isError, true);
        assert.equal(payload(inspect).code, "FINAL_CUT_CANONICAL_RECOVERY_REQUIRED");
        assert.deepEqual(inspect._meta?.["framekit/recovery"], { outcome: "uncertain", retry: "never",
          nextReadOnlyTool: "editor.native.recovery.inspect", requiresFreshApproval: true });
      } else {
        assert.equal(payload(inspect).status, "recovery-required");
        assert.equal(payload(inspect).nativeReservation.reservationId, hash(bytes));
        assert.equal(payload(evidence).reservation.reservationId, hash(bytes));
        assert.equal(payload(evidence).dispatchState, "possibly-dispatched");
        assert.deepEqual(payload(evidence).safeNextActions, ["inspect", "retain-reservation"]);
        if (phase === "restart") {
          const workload = await import(new URL("../../observability/local/qa-workload.mjs", import.meta.url).href);
          const { artifact } = await workload.exerciseHeadless(client, env, directory, "safe-failure",
            (_name: string, run: () => Promise<void>) => run(), { inspect: true, render: true });
          assert.equal(hash(await readFile(join(directory, "export.fcpxml"))), artifact.fcpxmlSha256);
          assert.equal(hash(await readFile(join(directory, "render.mp4"))), artifact.renderSha256);
        }
      }
    } finally { await client.close(); }
    if (phase === "orphan") {
      assert.equal(await readFile(marker, "utf8"), "{");
      assert.deepEqual(await readdir(dirname(pending)), [basename(marker)]);
      continue;
    }
    assert.equal(await readFile(pending, "utf8"), phase === "partial" ? "{" : bytes);
    assert.deepEqual(await readdir(dirname(pending)), ["pending.json"]);
  }
}
