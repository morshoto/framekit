import { once } from "node:events";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { STAR_PROMPT_POLICY, type StarPromptState } from "@framekit/runtime";

const exec = promisify(execFile);
const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// One actual prepack/build and immutable archive serve both metadata inspection
// and independent clean local/global installs. Consumers never reuse installed state.
let artifact: Promise<{ directory: string; archive: string; files: Array<{ path: string; mode: number }> }> | undefined;
function packageArtifact() {
  return artifact ??= (async () => {
    const directory = await mkdtemp(join(os.tmpdir(), 'framekit-package-artifact-'));
    try {
      const { stdout } = await exec('npm', ['pack', '--json', '--pack-destination', directory], { cwd: repository });
      const [packed] = JSON.parse(stdout) as Array<{ filename: string; files: Array<{ path: string; mode: number }> }>;
      assert.ok(packed);
      const archive = join(directory, packed.filename);
      await chmod(archive, 0o444);
      return { directory, archive, files: packed.files };
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  })();
}
after(async () => { const built = await artifact?.catch(() => undefined); if (built) await rm(built.directory, { recursive: true, force: true }); });

test("package builds without excluded release tooling", async t => {
  const cwd = await mkdtemp(join(os.tmpdir(), "framekit-covered-build-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const name of ["apps", "adapters", "packages", "examples", "node_modules"]) {
    await symlink(join(repository, name), join(cwd, name), "dir");
  }
  await mkdir(join(cwd, "scripts"));
  for (const name of ["package.json", "tsconfig.json", "tsconfig.base.json", "tsconfig.package.json",
    "scripts/write-package-build-identity.ts", "scripts/build"]) {
    await cp(join(repository, name), join(cwd, name), { recursive: true });
  }
  const git = async (...args: string[]) => (await exec("git", args, { cwd: repository })).stdout.trim();
  const sha = await git("rev-parse", "HEAD");
  await exec("npm", ["run", "build:package"], {
    cwd, env: { ...process.env, GIT_DIR: await git("rev-parse", "--absolute-git-dir"), GIT_WORK_TREE: cwd },
  });
  assert.equal(await readFile(join(cwd, "dist-package/SOURCE.txt"), "utf8"),
    `https://github.com/morshoto/framekit/tree/${sha}\npnpm install --frozen-lockfile\npnpm run build:package\n`);
});

test("development checkout launcher prefers source over a stale dist package", async t => {
  const root = await mkdtemp(join(os.tmpdir(), 'framekit-launcher-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'bin'));
  await mkdir(join(root, 'apps/cli/src'), { recursive: true });
  await mkdir(join(root, 'dist-package/apps/cli/src'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir');
  const launcher = join(root, 'bin/framekit.mjs');
  await copyFile(join(repository, 'bin/framekit.mjs'), launcher);
  const source = join(root, 'apps/cli/src/main.ts');
  const packaged = join(root, 'dist-package/apps/cli/src/main.js');
  await writeFile(source, `console.log('SOURCE:' + JSON.stringify(process.argv.slice(2))); process.exitCode = Number(process.env.CLI_EXIT ?? 0);`);
  await writeFile(packaged, `console.log('PACKAGED:' + JSON.stringify(process.argv.slice(2))); process.exitCode = Number(process.env.CLI_EXIT ?? 0);`);
  const run = () => exec(process.execPath, [launcher, 'help', 'argument with spaces'], { cwd: root, env: { ...process.env, CLI_EXIT: '0' } });
  const assertSource = async () => assert.equal((await run()).stdout.trim(), 'SOURCE:["help","argument with spaces"]');
  await assertSource();
  await assert.rejects(exec(process.execPath, [launcher], { cwd: root, env: { ...process.env, CLI_EXIT: '23' } }), (error: any) => error.code === 23);
  // Kill a precedence mutant using the same observable assertion.
  const correct = await readFile(launcher, 'utf8');
  await writeFile(launcher, `import { spawn } from 'node:child_process';
    import { fileURLToPath } from 'node:url';
    // Intentional regression: always select stale packaged output.
    const stale = fileURLToPath(new URL('../dist-package/apps/cli/src/main.js', import.meta.url));
    const child = spawn(process.execPath, [stale, ...process.argv.slice(2)], { stdio: 'inherit' });
    child.once('exit', code => { process.exitCode = code ?? 1; });`);
  await assert.rejects(assertSource(), /PACKAGED/);
  await writeFile(launcher, correct);
  await rm(source);
  assert.equal((await run()).stdout.trim(), 'PACKAGED:["help","argument with spaces"]');
  await assert.rejects(exec(process.execPath, [launcher], { cwd: root, env: { ...process.env, CLI_EXIT: '24' } }), (error: any) => error.code === 24);
  await rm(packaged);
  await assert.rejects(run(), (error: any) => error.code !== 0 && /ERR_MODULE_NOT_FOUND/.test(error.stderr));
});

test("the npm archive preserves the scoped grant and upstream license verbatim", async () => {
  const { archive } = await packageArtifact();
  const entry = async (path: string) => (await exec("tar", ["-xOf", archive, "package/" + path])).stdout;
  const sha = (await exec("git", ["rev-parse", "HEAD"], { cwd: repository })).stdout.trim();
  assert.equal(await entry("dist-package/SOURCE.txt"),
    `https://github.com/morshoto/framekit/tree/${sha}\npnpm install --frozen-lockfile\npnpm run build:package\n`);
  const inventory = JSON.parse(await entry("dist-package/runtime-files.json"));
  assert.ok(inventory.files.includes("apps/mcp-server/src/build-identity.json"),
    "even a clean package must inventory its source identity");
  const license = await entry("LICENSE");
  assert.equal(createHash("sha256").update(license).digest("hex"),
    "0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0");
  const notice = await entry("NOTICE");
  assert.equal(notice, await readFile(resolve(repository, "NOTICE"), "utf8"));
  for (const term of ["AGPL-3.0-only", "packages/runtime", "apps/mcp-server", "CC0", "OFL", "swift-bridge"]) {
    assert.ok(notice.includes(term), term);
  }
  assert.equal(JSON.parse(await entry("package.json")).license, "AGPL-3.0-only");
});

test("English and Japanese examples distinguish source offers and editing outputs", async () => {
  for (const path of ["README.md", "README.ja.md"]) {
    const guide = (await readFile(resolve(repository, path), "utf8")).split("AGPL-3.0-only").slice(1).join("");
    for (const term of ["MP4", "FCPXML", "§13", "NOTICE", "serverInfo.websiteUrl"]) {
      assert.ok(guide.includes(term), path + " missing " + term);
    }
  }
});

test("published package contains the runnable Framekit CLI and MCP sources", async () => {
  const manifest = JSON.parse(await readFile(resolve(repository, "package.json"), "utf8")) as {
    name?: string;
    version?: string;
    private?: boolean;
    bin?: Record<string, string>;
    exports?: Record<string, unknown>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    files?: string[];
    scripts?: Record<string, string>;
  };

  assert.equal(manifest.name, "@morshoto/framekit");
  assert.equal(manifest.private, false);
  assert.equal(manifest.bin?.framekit, "./bin/framekit.mjs");
  assert.deepEqual(manifest.exports, {
    "./bin/framekit.mjs": "./bin/framekit.mjs",
    "./fcpxml": {
      types: "./dist-package/adapters/final-cut/typescript/src/documents.d.ts",
      import: "./dist-package/adapters/final-cut/typescript/src/documents.js",
    },
  });
  assert.equal(manifest.dependencies?.tsx, undefined, "published CLI must not depend on the development loader");
  for (const tool of ["commitizen", "git-cz"]) {
    assert.equal(manifest.dependencies?.[tool], undefined, `consumers should not install ${tool}`);
    assert.ok(manifest.devDependencies?.[tool], `contributors still need ${tool}`);
  }
  assert.deepEqual(manifest.files, ["bin", "dist-package", "NOTICE"]);
  assert.equal(manifest.scripts?.prepack, "pnpm run build:package");
  assert.match(manifest.scripts?.["build:package"] ?? "", /write-package-build-identity\.ts/);

  const packed = await packageArtifact();
  const paths = packed.files.map((file) => file.path);
  for (const requiredPath of [
    "bin/framekit.mjs",
    "dist-package/apps/cli/src/main.js",
    "dist-package/apps/cli/src/star-prompt.js",
    "dist-package/packages/runtime/src/star-prompt/store.js",
    "dist-package/apps/mcp-server/src/main.js",
    "dist-package/apps/mcp-server/src/build-identity.json",
    "dist-package/apps/mcp-server/runtime/speech-analyzer-wrapper.mjs",
    "dist-package/apps/mcp-server/runtime/whisper-speech-backend.py",
    "dist-package/apps/mcp-server/runtime/ffmpeg-audio-backend.py",
    "dist-package/packages/runtime/src/index.js",
    "dist-package/adapters/final-cut/typescript/src/index.js",
    "dist-package/adapters/final-cut/typescript/src/documents.js",
    "dist-package/adapters/final-cut/typescript/src/documents.d.ts",
  ]) {
    assert.ok(paths.includes(requiredPath), `${requiredPath} must be included in the npm package`);
  }
  for (const executable of [
    "dist-package/apps/mcp-server/runtime/speech-analyzer-wrapper.mjs",
    "dist-package/apps/mcp-server/runtime/whisper-speech-backend.py",
    "dist-package/apps/mcp-server/runtime/ffmpeg-audio-backend.py",
  ]) {
    const packedFile = packed.files.find(({ path }) => path === executable);
    assert.ok(packedFile && (packedFile.mode & 0o111) !== 0, `${executable} must remain executable in the package`);
  }
  assert.equal(paths.some((path) => path.startsWith("tests/")), false);
  assert.equal(paths.some((path) => path.startsWith("adapters/final-cut/swift-bridge/")), false);

  const identity = JSON.parse(await readFile(
    resolve(repository, "dist-package/apps/mcp-server/src/build-identity.json"),
    "utf8",
  )) as { version?: string; commit?: string };
  assert.equal(identity.version, manifest.version);
  assert.match(identity.commit ?? "", /^[0-9a-f]{40}$/);
});

test("isolated npm consumer qualifies GUI overrides and discovers silent video without optional providers",
  { timeout: 180_000, skip: process.platform === "win32" }, async t => {
    const directory = await mkdtemp(join(os.tmpdir(), "framekit-media-consumer-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const { archive, files } = await packageArtifact();
    assert.ok(files.some(f => f.path === "dist-package/adapters/headless/typescript/src/ffmpeg-source-discovery.js"));
    assert.ok(!files.some(f => /\/(ffmpeg|ffprobe)(\.exe)?$/.test(f.path)));
    await exec("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", archive], { cwd: directory });
    const root = join(directory, "node_modules/@morshoto/framekit");
    const home = join(directory, "clean");
    await mkdir(home);
    const env = { HOME: home, PATH: home };
    const doctor = async (overrides: Record<string, string>, exit: number) => {
      const result = await exec(process.execPath, [join(root, "bin/framekit.mjs"), "doctor", "runtime", "--json"],
        { cwd: directory, env: { ...env, ...overrides }, timeout: 8000 })
        .then(({ stdout }) => ({ stdout, code: 0 }), error => ({ stdout: error.stdout, code: error.code }));
      assert.equal(result.code, exit, result.stdout);
      assert.ok(!result.stdout.includes(directory));
      const report = JSON.parse(result.stdout);
      assert.equal(report.ready, exit === 0);
      return Object.fromEntries(report.checks.map((item: { id: string }) => [item.id, item]));
    };
    const unavailable = await doctor({}, 1);
    assert.equal(unavailable["media-tool-pair"].code, "MEDIA_TOOL_PAIR_UNAVAILABLE");
    assert.equal(unavailable.ffprobe.code, "FFPROBE_UNAVAILABLE");
    const lookup = async (tool: string) => (await exec("/bin/sh", ["-c", 'command -v "$1"', "sh", tool])).stdout.trim();
    const tools = { FFMPEG_BIN: await lookup("ffmpeg"), FFPROBE_BIN: await lookup("ffprobe") };
    const configured = await doctor(tools, 0);
    assert.equal(configured.ffmpeg.lookup, "override");
    assert.equal(configured.ffmpeg.version, configured.ffprobe.version);
    assert.equal(configured["media-tool-pair"].code, "MEDIA_TOOL_PAIR_OK");
    const fake = join(directory, "other-probe");
    await writeFile(fake, '#!/bin/sh\necho "ffprobe version 8.99.9"\n', { mode: 0o755 });
    assert.equal((await doctor({ ...tools, FFPROBE_BIN: fake }, 1))["media-tool-pair"].code, "MEDIA_TOOL_VERSION_MISMATCH");
    const analyzer = join(directory, "unused-analyzer");
    await writeFile(analyzer, '#!/bin/sh\necho called > "$HOME/called"\nexit 1\n', { mode: 0o755 });
    const optional = { FRAMEKIT_AUDIO_ANALYZER: analyzer, FRAMEKIT_SPEECH_ANALYZER: analyzer };
    const selected = await doctor({ ...tools, ...optional, FRAMEKIT_VISUAL_ANALYZER: analyzer }, 0);
    for (const id of ["visual", "audio", "speech"]) assert.equal(selected[id + "-analyzer"].required, false);

    const source = join(directory, "silent.mp4");
    await exec(tools.FFMPEG_BIN, ["-v", "error", "-f", "lavfi", "-i", "color=red:s=96x64:r=10:d=1",
      "-threads", "1", source], { env });
    const script = join(directory, "consumer.mjs");
    await writeFile(script, `
      import assert from "node:assert/strict";
      import { discoverSourceIntervals } from "./node_modules/@morshoto/framekit/dist-package/adapters/headless/typescript/src/index.js";
      const source = { mediaId: "silent", source: process.argv[2], sourceDigest: process.argv[3] };
      if (process.env.FRAMEKIT_VISUAL_ANALYZER) {
        await assert.rejects(discoverSourceIntervals(source), /EXTERNAL_PROVIDER_SELECTED/);
      } else {
        const result = await discoverSourceIntervals(source);
        assert.equal(result.metadata.hasAudio, false);
        assert.equal(result.coverage.frames, 10);
        assert.ok(result.frames[0].data.startsWith("iVBOR"));
      }
    `);
    const digest = createHash("sha256").update(await readFile(source)).digest("hex");
    for (const providers of [{}, optional, { FRAMEKIT_VISUAL_ANALYZER: analyzer }]) {
      await exec(process.execPath, [script, source, digest], { cwd: directory, env: { ...env, ...tools, ...providers } });
    }
    assert.deepEqual(await readdir(home), []);
  });

test("clean package analyzes registered headless media with configured providers", { timeout: 180_000 }, async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "framekit-package-analysis-"));
  let client: Client | undefined; let transport: StdioClientTransport | undefined;
  try {
    const { archive } = await packageArtifact();
    await exec("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", archive], { cwd: directory });
    const runtime = join(directory, "node_modules", "@morshoto", "framekit", "dist-package", "apps", "mcp-server", "runtime");
    const executable = join(directory, "node_modules", ".bin", "framekit");
    const source = join(directory, "tone.wav");
    await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-c:a", "pcm_s16le", source]);
    const fakeSpeech = join(directory, "fake-speech.mjs");
    await writeFile(fakeSpeech, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({words:[{text:"fixture",start:0.5,end:1,confidence:0.9}],vadUnavailableReason:"FIXTURE_NO_VAD"}));\n');
    await chmod(fakeSpeech, 0o755);
    const environment = { ...Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !key.startsWith("FRAMEKIT_"))),
      FRAMEKIT_STATE_DIR: join(directory, "state"), FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0", FRAMEKIT_AUTO_CONNECT: "0",
      FRAMEKIT_SPEECH_ANALYZER: join(runtime, "speech-analyzer-wrapper.mjs"), FRAMEKIT_SPEECH_BACKEND: fakeSpeech,
      FRAMEKIT_SPEECH_ANALYZER_VERSION: "fixture@1", FRAMEKIT_AUDIO_ANALYZER: join(runtime, "ffmpeg-audio-backend.py"), FRAMEKIT_AUDIO_ANALYZER_VERSION: "ffmpeg-fixture@1" } as Record<string, string>;
    transport = new StdioClientTransport({ command: executable, args: ["mcp", "--editor", "final-cut-live"], cwd: directory, env: { ...environment, FRAMEKIT_FINAL_CUT_HEADLESS: "1" }, stderr: "pipe" });
    client = new Client({ name: "package-analysis-smoke", version: "1" }); await client.connect(transport);
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const result = await client!.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    };
    const timeline = { schemaVersion: 1, project: { id: "package-analysis", name: "Package analysis" },
      sequence: { id: "sequence", name: "Sequence", durationTime: { value: "0", timescale: "1" }, frameDuration: { value: "1", timescale: "30" }, occurrences: [], storyElements: [], markers: [], captions: [] },
      resources: [], revision: { id: "initial", sequence: 0, timestamp: "2026-01-01T00:00:00.000Z" } };
    const created = await invoke("headless.project.create", { timeline });
    const projectId = created.timeline.project.id;
    const registered = await invoke("headless.media.register", { projectId, sourcePath: source, expectedRevision: created.timeline.revision });
    const mediaId = registered.resource.id;
    const analysis = { name: "speech.analyze", arguments: { projectId, mediaId } };
    const beforeStarState = { tools: await client.listTools(), analysis: await client.callTool(analysis) };
    await client.close();
    await transport.close();

    const statePath = join(environment.FRAMEKIT_STATE_DIR, STAR_PROMPT_POLICY.storage.stateFileName);
    const eligibleState = JSON.stringify({
      schemaVersion: 1,
      firstSuccessAt: "2026-01-01T00:00:00.000Z",
      lastSuccessAt: "2026-01-01T00:00:00.000Z",
      successfulOperations: 20,
      successfulEditingOperations: 20,
      promptCount: 0,
      lastPromptedAt: null,
      preference: "none",
      lastDismissedAt: null,
      starStatus: { status: "unknown", checkedAt: null, authorizedCheckPermitted: false },
    } satisfies StarPromptState);
    await writeFile(statePath, eligibleState, { mode: 0o600 });
    transport = new StdioClientTransport({
      command: executable, args: ["mcp", "--editor", "final-cut-live"], cwd: directory,
      env: { ...environment, FRAMEKIT_FINAL_CUT_HEADLESS: "1" }, stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (data: Buffer) => { stderr += data.toString(); });
    client = new Client({ name: "package-analysis-smoke", version: "1" });
    await client.connect(transport);
    const afterStarState = { tools: await client.listTools(), analysis: await client.callTool(analysis) };
    assert.deepEqual(afterStarState, beforeStarState);
    assert.doesNotMatch(JSON.stringify(afterStarState) + stderr, /Enjoying Framekit|Maybe later|Already starred/i);
    assert.equal(await readFile(statePath, "utf8"), eligibleState);
    await assert.rejects(readFile(join(environment.FRAMEKIT_STATE_DIR, STAR_PROMPT_POLICY.storage.lockFileName)), { code: "ENOENT" });

    // Exercise the shipped command itself with a real project and terminal.
    const excluded = [
      ...STAR_PROMPT_POLICY.suppressionEnvVars.ciIndicators,
      ...STAR_PROMPT_POLICY.suppressionEnvVars.qaIndicators,
      ...STAR_PROMPT_POLICY.suppressionEnvVars.optOutVars,
    ];
    const terminalEnv = Object.fromEntries(Object.entries(environment).filter(([key]) => !excluded.includes(key)));
    const pty = fileURLToPath(new URL("../cli/star-prompt-pty.py", import.meta.url));
    const exportArgs = (filename: string) => ["export", "fcpxml", "--project", projectId, "--output", join(directory, filename)];
    const initial = { ...JSON.parse(eligibleState), successfulOperations: 4, successfulEditingOperations: 0 };
    await writeFile(statePath, JSON.stringify(initial));
    const runTerminal = (filename: string, reply: string, overrides = {}) => exec("python3", [
      pty, "terminal", reply, executable, ...exportArgs(filename),
    ], { env: { ...terminalEnv, ...overrides, TERM: "dumb" }, cwd: directory, timeout: 15_000 });
    const ciExport = await runTerminal("ci.fcpxml", "", { CI: "1" });
    assert.doesNotMatch(ciExport.stdout, /Enjoying Framekit/);
    assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), initial);
    const jsonExport = await exec(executable, [...exportArgs("automation.fcpxml"), "--json"], { env: terminalEnv, cwd: directory });
    assert.equal(JSON.parse(jsonExport.stdout).artifact.verified, true);
    assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")), initial);
    const terminalExport = await runTerminal("delivery.fcpxml", "2");
    assert.equal(terminalExport.stderr, "");
    assert.match(terminalExport.stdout, /Verified FCPXML.*Enjoying Framekit/s);
    assert.match(await readFile(join(directory, "delivery.fcpxml"), "utf8"), /<fcpxml version="1.11">/);
    const stored = JSON.parse(await readFile(statePath, "utf8"));
    assert.equal(stored.successfulOperations, 5);
    assert.equal(stored.successfulEditingOperations, 0);
    assert.equal(stored.preference, "dont_ask_again");
    assert.doesNotMatch((await runTerminal("another.fcpxml", "")).stdout, /Enjoying Framekit/);

    const speech = await invoke("speech.analyze", { projectId, mediaId });
    assert.equal(speech.words[0].text, "fixture");
    assert.equal(speech.sourceIdentity.sourceDigest, registered.resource.sourceDigest);
    assert.equal(speech.provider.version, "fixture@1");
    assert.equal(speech.capability, "transcription-only");
    assert.equal(speech.vadUnavailableReason, "FIXTURE_NO_VAD");
    const audio = await invoke("audio.analyze", { projectId, mediaId });
    assert.equal(audio.sourceIdentity.sourceDigest, registered.resource.sourceDigest);
    assert.equal(audio.provider.version, "ffmpeg-fixture@1");
    assert.ok(audio.integratedLufs < -15 && audio.integratedLufs > -30);
    const combined = await invoke("media.understand", { projectId, mediaId });
    assert.equal(combined.speech.words[0].text, "fixture");
    assert.equal(combined.audio.signalScope, "source");
    const unregisteredTimeline = structuredClone(created.timeline);
    unregisteredTimeline.project.id = "unregistered-analysis";
    unregisteredTimeline.sequence.id = "unregistered-sequence";
    const unregistered = structuredClone(registered.resource); delete unregistered.sourceKind;
    unregisteredTimeline.resources = [unregistered];
    await invoke("headless.project.create", { timeline: unregisteredTimeline });
    for (const name of ["speech.analyze", "audio.analyze", "media.understand"]) {
      const result = await client.callTool({ name, arguments: { projectId: unregisteredTimeline.project.id, mediaId } });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /MEDIA_NOT_REGISTERED/);
    }
    const original = await readFile(source);
    await writeFile(source, "changed");
    for (const name of ["speech.analyze", "audio.analyze", "media.understand"]) {
      const result = await client.callTool({ name, arguments: { projectId, mediaId } });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /MEDIA_CHANGED/);
    }
    await writeFile(source, original);
    await rm(join(directory, "state", "semantic-media-index.json"), { force: true });
    await writeFile(fakeSpeech, '#!/usr/bin/env node\nlet input=""; for await (const chunk of process.stdin) input+=chunk; const request=JSON.parse(input); await (await import("node:fs/promises")).appendFile(request.media.source,"changed"); process.stdout.write(JSON.stringify({words:[]}));\n');
    const changedDuringAnalysis = await client.callTool({ name: "media.understand", arguments: { projectId, mediaId } });
    assert.equal(changedDuringAnalysis.isError, true);
    assert.match(JSON.stringify(changedDuringAnalysis.content), /MEDIA_CHANGED|ANALYZER_SOURCE_CHANGED/);
    await assert.rejects(readFile(join(directory, "state", "semantic-media-index.json")), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    await writeFile(source, original);
    await client.close(); await transport.close();
    transport = new StdioClientTransport({ command: executable, args: ["mcp", "--editor", "final-cut-live", "--headless"], cwd: directory,
      env: { ...environment, FRAMEKIT_SPEECH_BACKEND: "" }, stderr: "pipe" });
    client = new Client({ name: "package-analysis-missing-setup", version: "1" }); await client.connect(transport);
    const unavailable = await client.callTool({ name: "speech.analyze", arguments: { projectId, mediaId } });
    assert.equal(unavailable.isError, true);
    const unavailableMessage = JSON.parse((unavailable.content as Array<{ text: string }>)[0]!.text).message;
    assert.match(unavailableMessage, /SPEECH_ANALYZER_SETUP_REQUIRED/);
    assert.doesNotMatch(unavailableMessage, /Traceback|\n\s+at /);
    await client.close(); await transport.close();
    const fakePython = join(directory, "fake-python"); await mkdir(fakePython);
    await writeFile(join(fakePython, "mlx_whisper.py"), "# Importable stub; no inference is invoked.\n");
    transport = new StdioClientTransport({ command: executable, args: ["mcp", "--editor", "final-cut-live", "--headless"], cwd: directory,
      env: { ...environment, FRAMEKIT_SPEECH_BACKEND: join(runtime, "whisper-speech-backend.py"), FRAMEKIT_WHISPER_BACKEND: "mlx-whisper",
        FRAMEKIT_WHISPER_MODEL: "", FRAMEKIT_SPEECH_REQUIRE_VAD: "0", FRAMEKIT_SILERO_VAD_MODEL: "", PYTHONPATH: fakePython }, stderr: "pipe" });
    client = new Client({ name: "package-analysis-missing-model", version: "1" }); await client.connect(transport);
    const noModel = await client.callTool({ name: "speech.analyze", arguments: { projectId, mediaId } });
    assert.equal(noModel.isError, true);
    const noModelMessage = JSON.parse((noModel.content as Array<{ text: string }>)[0]!.text).message;
    assert.match(noModelMessage, /WHISPER_SETUP_REQUIRED.*FRAMEKIT_WHISPER_MODEL/);
    assert.doesNotMatch(noModelMessage, /Traceback|\n\s+at /);
  } finally { await client?.close(); await transport?.close(); await rm(directory, { recursive: true, force: true }); }
});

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
      env: { ...process.env, FRAMEKIT_BUILD_COMMIT: "a".repeat(40),
        FRAMEKIT_FINAL_CUT_SOCKET: socketPath, FRAMEKIT_VISUAL_ANALYZER: join(directory, "private"),
        FRAMEKIT_VISUAL_ANALYZER_VERSION: join(directory, "secret"), FRAMEKIT_STATE_DIR: join(directory, "framekit-state"), FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0" },
      stderr: "pipe",
    });
    client = new Client({ name: "framekit-package-smoke", version: "0.1.0" });
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.version, installedManifest.version);
    const commit = (await exec("git", ["rev-parse", "HEAD"], { cwd: repository })).stdout.trim();
    const source = "https://github.com/morshoto/framekit/tree/" + commit;
    assert.equal(client.getServerVersion()?.websiteUrl, source);
    assert.ok(client.getInstructions()?.includes(source));
    const identity = await client.callTool({ name: "connection.status", arguments: { runtimeOnly: true } });
    const reported = JSON.parse((identity.content as Array<{ text: string }>)[0]!.text);
    assert.deepEqual(reported.server, { version: installedManifest.version, commit });
    assert.equal(reported.pluginVersion, "unknown");
    assert.equal(reported.providers.visual.version, "unknown");
    assert.ok(!JSON.stringify(reported).includes(directory));
    assert.equal(probes, 0);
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

test("clean npm first edit verifies media, approval and handoff", { timeout: 180_000 }, async t => {
  const { archive, files } = await packageArtifact();
  const sample = "dist-package/first-edit";
  for (const file of ["sample.mp4", "manifest.json", "run.mjs", "verify.mjs"]) {
    assert.ok(files.some(entry => entry.path === sample + "/" + file), file);
  }
  const cwd = await mkdtemp(join(os.tmpdir(), "first edit-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await exec("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", archive, "@modelcontextprotocol/sdk@1.32.2"], { cwd });
  const root = join(cwd, "node_modules/@morshoto/framekit", sample);
  const source = join(root, "sample.mp4");
  const original = await readFile(source);
  const run = (answer?: string) => {
    const result = exec(process.execPath, [join(root, "run.mjs")], { cwd, timeout: 30_000 });
    result.child.stdin!.end(answer === undefined ? "" : answer + "\n");
    return result;
  };
  await rm(source);
  await assert.rejects(run("yes"), /Missing sample.mp4/);
  await writeFile(source, Buffer.alloc(original.length));
  await assert.rejects(run("yes"), /SHA-256 mismatch/);
  await writeFile(source, original);
  assert.match((await run()).stdout, /Declined/);
  const declined = await run("no");
  assert.match(declined.stdout, /Declined/);
  const folder = (stdout: string) => stdout.match(/^Directory: (.+)$/m)![1]!;
  assert.deepEqual((await readdir(folder(declined.stdout))).sort(), ["sample.mp4", "state"]);
  assert.deepEqual(await readFile(join(folder(declined.stdout), "sample.mp4")), original);
  assert.deepEqual(await readFile(source), original);
  const approved = await run("yes");
  assert.match(approved.stdout, /Verified/);
  const directory = folder(approved.stdout);
  const xml = join(directory, "edit.fcpxml");
  const verify = () => exec(process.execPath, [join(root, "verify.mjs"), directory], { cwd });
  const document = await readFile(xml, "utf8");
  await writeFile(xml, document.replaceAll("sample.mp4", "other.mp4"));
  await assert.rejects(verify(), /XML source/);
  await writeFile(xml, document);
  const output = join(directory, "edit.mp4");
  const good = join(directory, "good.mp4");
  await copyFile(output, good);
  await exec("ffmpeg", ["-v", "error", "-y", "-i", good, "-f", "lavfi", "-i", "sine=duration=2",
    "-map", "0", "-map", "1:a", "-c", "copy", "-c:a:1", "aac", output]);
  await assert.rejects(verify(), /audio layout/);
  await exec("ffmpeg", ["-v", "error", "-y", "-i", good, "-c:v", "copy", "-ac", "2", output]);
  await assert.rejects(verify(), /audio layout/);
  await copyFile(source, output);
  await assert.rejects(verify(), /frame order/);
});

test("release parity requires three installed semantic paths and separate blind QA", { timeout: 180_000 }, async t => {
  const { archive } = await packageArtifact();
  const cwd = await mkdtemp(join(os.tmpdir(), "semantic-parity-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await exec("tar", ["-xzf", archive, "-C", cwd]);
  const metadata = join(cwd, "package/package.json");
  const pkg = JSON.parse(await readFile(metadata, "utf8"));
  const git = async (ref: string) => (await exec("git", ["rev-parse", ref], { cwd: repository })).stdout.trim();
  const commit = await git("HEAD");
  await writeFile(metadata, JSON.stringify({ ...pkg, gitHead: commit }));
  const packed = join(cwd, "candidate.tgz");
  // Match npm pack on macOS without adding AppleDouble metadata files.
  await exec("tar", ["-czf", packed, "-C", cwd, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const pin = join(cwd, "pin.json");
  const sha256 = createHash("sha256").update(await readFile(packed)).digest("hex");
  await writeFile(pin, JSON.stringify({ commit, tree: await git("HEAD^{tree}"), sha256,
    platform: process.platform + "-" + process.arch, version: pkg.version,
    modules: ["apps/mcp-server/src/main.js"], changes: [{ head: commit }] }));
  await assert.rejects(exec(process.execPath, ["--import", "tsx", "scripts/release/check-feature-parity.mjs", pin, packed, "-"], {
    cwd: repository, env: { ...process.env, FRAMEKIT_VISUAL_ANALYZER: "must-not-inherit", FRAMEKIT_VISUAL_REVIEW: "agent" },
  }), (error: any) => {
    assert.equal(error.code, 1);
    assert.ok(!error.stdout.includes(cwd));
    const report = JSON.parse(error.stdout);
    assert.equal(report.semanticGate, true, error.stdout);
    for (const name of ["providerBased", "agentBased", "noVision"]) {
      const path = report.paths[name];
      assert.equal(path.status, "PASS");
      assert.equal(path.sha256, sha256);
      assert.deepEqual(path.runtime, { commit, version: pkg.version });
    }
    assert.equal(report.candidate.status, "BLOCKED");
    assert.ok(report.candidate.differences.some((d: any) => d.field === "qa.unaided"));
    assert.ok(report.candidate.differences.every((d: any) => d.field.startsWith("qa.")));
    return true;
  });
});
