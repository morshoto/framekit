import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { discoverExecutable } from "./executable-discovery.mjs";

const manifestUrl = new URL("../package.json", import.meta.url);
const troubleshooting = "https://morshoto.github.io/framekit/en/docs/troubleshooting/";
const analyzers = ["SPEECH", "AUDIO", "VISUAL", "METADATA"];

function check(id, required, status, code, remedy) {
  return { id, required, status, code, ...(remedy && { remedy }) };
}

async function stateDirectoryReady() {
  const stateDirectory = resolve(process.env.FRAMEKIT_STATE_DIR ?? join(homedir(), ".framekit"));
  let path = stateDirectory;
  for (;;) {
    try {
      if (!(await stat(path)).isDirectory()) return false;
      const readAccess = path === stateDirectory ? constants.R_OK : 0;
      await access(path, readAccess | constants.W_OK | constants.X_OK);
      return true;
    } catch (error) {
      if (error.code !== "ENOENT") return false;
      try {
        await lstat(path);
        return false;
      } catch (entryError) {
        if (entryError.code !== "ENOENT") return false;
      }
      const parent = dirname(path);
      if (parent === path) return false;
      path = parent;
    }
  }
}

async function accessible(url, mode = constants.R_OK) {
  try {
    await access(url, mode);
    return true;
  } catch {
    return false;
  }
}

async function readableFile(path) {
  try {
    return (await stat(path)).isFile() && await accessible(path);
  } catch {
    return false;
  }
}

function stopProbeGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

export const supportedMediaMajors = Object.freeze([8, 9]);

function mediaPair(encoder, probe) {
  const policy = { architecture: process.arch, platform: process.platform, supportedMajors: supportedMediaMajors };
  const fail = (code, remedy) => ({ ...check("media-tool-pair", true, "fail", code, remedy), ...policy });
  if (encoder.outcome !== "OK" || probe.outcome !== "OK") {
    return fail("MEDIA_TOOL_PAIR_UNAVAILABLE", "Resolve the individual media tool failures and rerun this check.");
  }
  if (!encoder.version || !probe.version) {
    return fail("MEDIA_TOOL_VERSION_UNKNOWN", "Use release builds that identify themselves with ffmpeg -version and ffprobe -version.");
  }
  if (encoder.version !== probe.version) {
    return fail("MEDIA_TOOL_VERSION_MISMATCH", "Select ffmpeg and ffprobe from the same release. Check both overrides and the client PATH.");
  }
  if (!supportedMediaMajors.includes(Number(encoder.version.split(".")[0]))) {
    return fail("MEDIA_TOOL_VERSION_UNSUPPORTED", `Use a matching FFmpeg release in ${supportedMediaMajors.map(n => n + ".x").join(" or ")}.`);
  }
  return { ...check("media-tool-pair", true, "pass", "MEDIA_TOOL_PAIR_OK"), ...policy };
}

async function executable(name, signal) {
  const override = process.env[name.toUpperCase() + "_BIN"];
  const command = override ?? name;
  const lookup = override === undefined ? "PATH" : "override";
  // Windows cannot contain a detached wrapper's descendants with POSIX process groups.
  if (process.platform === "win32") {
    const result = await discoverExecutable(command);
    return { lookup, outcome: result === "FOUND" ? "DISCOVERED" : result };
  }
  return new Promise((finish) => {
    // Drain stdout without retaining build options, paths or arbitrary diagnostics.
    const child = spawn(command, ["-version"], { detached: true, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let prefix = "";
    child.stdout.on("data", chunk => {
      if (prefix.length < 256) prefix += chunk.subarray(0, 256 - prefix.length).toString("latin1");
    });
    const stop = () => {
      if (!child.pid || !stopProbeGroup(child.pid)) child.kill("SIGKILL");
      child.stdout.destroy();
      child.unref();
    };
    const complete = (outcome) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const match = /^(ffmpeg|ffprobe) version (\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)(?:-[A-Za-z0-9.+~_-]+)?(?:\s|$)/.exec(prefix);
      const version = outcome === "OK" && match?.[1] === name ? match[2] : undefined;
      finish({ outcome, lookup, version });
    };
    const onAbort = () => {
      complete("UNAVAILABLE");
      stop();
    };
    const timer = setTimeout(() => {
      complete("TIMEOUT");
      stop();
    }, 1_500);
    child.once("error", error => complete(["EACCES", "EPERM"].includes(error.code) ? "PERMISSION_DENIED" : "UNAVAILABLE"));
    let leftChildren = false;
    child.once("exit", () => {
      // A successful executable must finish its work within the probe lifetime.
      leftChildren = child.pid && stopProbeGroup(child.pid);
    });
    child.once("close", status => {
      complete(status === 0 && !leftChildren ? "OK" : "UNAVAILABLE");
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  }).catch(() => ({ lookup, outcome: "UNAVAILABLE" }));
}

async function boundedJson(path, maximum) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maximum) throw new Error("Invalid diagnostic manifest");
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return JSON.parse(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

async function packagedFilesReady() {
  const root = new URL("../dist-package/", import.meta.url);
  const inventory = new URL("runtime-files.json", root);
  const { schemaVersion, files } = await boundedJson(inventory, 256 * 1024);
  if (schemaVersion !== 1 || !Array.isArray(files) || files.length > 4096) return false;
  const required = [
    "apps/cli/src/main.js", "apps/mcp-server/src/main.js", "apps/mcp-server/src/server.js",
    "adapters/headless/typescript/src/ffmpeg-renderer.js", "packages/runtime/src/index.js",
  ];
  if (!required.every(path => files.includes(path)) || files.some(path => typeof path !== "string"
      || !/^(?:adapters|apps|packages)\/(?:[\w-]+\/)*[\w.-]+\.(?:[cm]?js|json|py)$/.test(path))) return false;
  const expected = new Set([...files, "apps/mcp-server/src/build-identity.json"]);
  return (await Promise.all([...expected].map(path => readableFile(new URL(path, root))))).every(Boolean);
}

async function hasRegularDependencyManifest(specifier) {
  const segments = specifier.split("/");
  const packageName = segments.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  let directory = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    try {
      const metadata = await stat(join(directory, "node_modules", packageName, "package.json"));
      return metadata.isFile() && metadata.size <= 256 * 1024;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return false;
    }
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

async function checkImportedModules(modules) {
  try {
    const checks = await Promise.all(modules.map(async name =>
      await hasRegularDependencyManifest(name) && readableFile(fileURLToPath(await import.meta.resolve(name)))));
    return checks.every(Boolean);
  } catch {
    return false;
  }
}

function importedModulesReady(modules) {
  if (typeof import.meta.resolve === "function") return checkImportedModules(modules);
  // Early Node.js 20 exposes the ES module resolver with this flag.
  // Run resolution only, with no dependency evaluation or child process.
  return new Promise((resolve) => {
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: ["--experimental-import-meta-resolve"],
      workerData: { framekitResolveModules: modules },
    });
    const finish = (value) => { clearTimeout(timer); resolve(value === true); };
    const timer = setTimeout(() => {
      finish(false);
      void worker.terminate();
    }, 3_000);
    worker.once("message", finish);
    worker.once("error", () => finish(false));
    worker.once("exit", () => finish(false));
  });
}

if (!isMainThread && workerData?.framekitResolveModules) {
  parentPort.postMessage(await checkImportedModules(workerData.framekitResolveModules));
}

export async function runtimeReady(manifest) {
  const development = await accessible(new URL("../apps/cli/src/main.ts", import.meta.url));
  const modules = [
    "@modelcontextprotocol/server", "@modelcontextprotocol/server/stdio", "fast-xml-parser", "fontkit", "zod/v4",
    ...(development ? ["tsx"] : []),
  ];
  try {
    if (manifest.name !== "@morshoto/framekit") return false;
    const checks = await Promise.all([
      development ? readableFile(new URL("../apps/mcp-server/src/main.ts", import.meta.url)) : packagedFilesReady(),
      importedModulesReady(modules),
    ]);
    return checks.every(Boolean);
  } catch {
    return false;
  }
}

export async function readManifest() {
  try {
    return (await boundedJson(manifestUrl, 64 * 1024)) ?? {};
  } catch {
    return {};
  }
}

async function finalCutCheck() {
  if (process.platform !== "darwin") {
    return check("final-cut", false, "unavailable", "FINAL_CUT_PLATFORM_UNSUPPORTED", "Use macOS for Final Cut Pro integration.");
  }
  if (!(await accessible("/Applications/Final Cut Pro.app"))) {
    return check("final-cut", false, "unavailable", "FINAL_CUT_APP_NOT_FOUND", "Install Final Cut Pro in Applications to use native integration.");
  }
  return check("final-cut", false, "unavailable", "FINAL_CUT_CONNECTION_UNCHECKED", "For a separate connection check, see Final Cut Pro setup in the troubleshooting guide.");
}

export async function runRuntimeDoctor(args) {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--json")) {
    process.stderr.write("Usage: framekit doctor runtime [--json]\n");
    return 1;
  }
  const manifest = await readManifest();
  const minimum = typeof manifest.engines?.node === "string" && /^>=(\d+)$/.exec(manifest.engines.node);
  const supported = Boolean(minimum && Number(process.versions.node.split(".")[0]) >= Number(minimum[1]));
  const cancellation = new AbortController();
  const terminate = () => cancellation.abort(143);
  const interrupt = () => cancellation.abort(130);
  process.once("SIGTERM", terminate);
  process.once("SIGINT", interrupt);
  const { signal } = cancellation;
  const [runtime, state, ffmpeg, ffprobe, editor] = await Promise.all([
    runtimeReady(manifest), stateDirectoryReady(), executable("ffmpeg", signal),
    executable("ffprobe", signal), finalCutCheck(),
  ]).finally(() => {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interrupt);
  });
  if (signal.aborted) return signal.reason;
  const readiness = { noise: "implementation_unavailable" };
  const providerChecks = await Promise.all(analyzers.map(async kind => {
    const key = kind.toLowerCase();
    const variable = `FRAMEKIT_${kind}_ANALYZER`;
    const command = process.env[variable];
    if (!command) {
      readiness[key] = "unconfigured";
      return check(`${key}-analyzer`, false, "unavailable", "ANALYZER_NOT_CONFIGURED", `Set ${variable} if you need this optional provider.`);
    }
    // Discovery only. A configured executable does not prove model or stream availability.
    const discovery = await discoverExecutable(command);
    if (discovery === "DISCOVERY_LIMIT") {
      readiness[key] = "discovery_limit";
      return check(`${key}-analyzer`, false, "unavailable", "ANALYZER_DISCOVERY_LIMIT",
        `Set ${variable} to an absolute executable path or move its directory earlier on PATH.`);
    }
    if (discovery !== "FOUND") {
      readiness[key] = "dependency_missing";
      return check(`${key}-analyzer`, false, "unavailable", "ANALYZER_DEPENDENCY_MISSING", `Check the executable configured by ${variable}.`);
    }
    readiness[key] = "configured";
    return check(`${key}-analyzer`, false, "unavailable", "ANALYZER_READINESS_UNCHECKED", "Check provider readiness separately using the analyzer setup guide.");
  }));
  const checks = [
    runtime ? check("runtime", true, "pass", "RUNTIME_OK")
      : check("runtime", true, "fail", "RUNTIME_INCOMPLETE", "Reinstall the Framekit npm package with its runtime dependencies."),
    supported ? check("node", true, "pass", "NODE_OK")
      : check("node", true, "fail", "NODE_UNSUPPORTED", minimum ? `Install Node.js ${minimum[1]} or newer.` : "Check the Node.js requirement for this Framekit release."),
    state ? check("state-directory", true, "pass", "STATE_DIRECTORY_OK")
      : check("state-directory", true, "fail", "STATE_DIRECTORY_UNAVAILABLE", "Set FRAMEKIT_STATE_DIR to a writable directory or a path under a writable parent."),
    ...[["ffmpeg", ffmpeg], ["ffprobe", ffprobe]].map(([name, { outcome, lookup, version }]) => {
      const passed = outcome === "OK" || outcome === "DISCOVERED";
      const remedy = outcome === "PERMISSION_DENIED"
        ? `Check execute permission for ${name} and its parent directories. Reinstall from a trusted source if blocked.`
        : `Install FFmpeg and check ${name} on the client PATH or ${name.toUpperCase()}_BIN.`;
      return { ...check(name, true, passed ? "pass" : outcome === "DISCOVERY_LIMIT" ? "unavailable" : "fail",
        `${name.toUpperCase()}_${outcome}`, passed ? undefined : remedy), lookup, version };
    }),
    ...(process.platform === "win32" ? [] : [mediaPair(ffmpeg, ffprobe)]),
    editor,
    ...providerChecks,
    check("noise-analyzer", false, "unavailable", "ANALYZER_IMPLEMENTATION_UNAVAILABLE", "No production noise analyzer is installed."),
  ];
  const ready = checks.every(({ required, status }) => !required || status === "pass");
  const requirements = {
    silentVisual: ["visual"], transcription: ["speech"], loudness: ["audio"],
    noiseReduction: ["noise"], semanticTags: ["metadata"],
  };
  const report = { schemaVersion: 1, ready, checks, troubleshooting, requirements, readiness };
  if (args[0] === "--json") {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else {
    const lines = checks.map(({ id, required, status, code, remedy, lookup, version }) =>
      [`${id} (${required ? "required" : "optional"}): ${status} [${code}]`, lookup, version, remedy].filter(Boolean).join(" "));
    const tasks = Object.entries(requirements).map(([task, needs]) => `${task} requires ${needs.join(", ")}`);
    process.stdout.write([`Framekit runtime: ${ready ? "ready" : "needs attention"}`, ...lines, ...tasks, troubleshooting, ""].join("\n"));
  }
  return ready ? 0 : 1;
}
