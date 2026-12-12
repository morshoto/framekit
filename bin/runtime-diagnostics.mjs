import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const manifestUrl = new URL("../package.json", import.meta.url);
const troubleshooting = "https://morshoto.github.io/framekit/en/docs/troubleshooting/";
const analyzers = ["SPEECH", "AUDIO", "VISUAL", "METADATA"];

function check(id, required, status, code, remedy) {
  return { id, required, status, code, ...(remedy && { remedy }) };
}

async function stateDirectoryReady() {
  let path = resolve(process.env.FRAMEKIT_STATE_DIR ?? join(homedir(), ".framekit"));
  for (;;) {
    try {
      if (!(await stat(path)).isDirectory()) return false;
      await access(path, constants.W_OK | constants.X_OK);
      return true;
    } catch (error) {
      if (error.code !== "ENOENT") return false;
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

async function executable(command) {
  return new Promise((finish) => {
    // Discard both streams so a faulty executable cannot expose paths or fill a buffer.
    const child = spawn(command, ["-version"], { stdio: "ignore", windowsHide: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 1_500);
    child.once("error", () => {
      clearTimeout(timer);
      finish(timedOut ? "TIMEOUT" : "UNAVAILABLE");
    });
    child.once("exit", (status) => {
      clearTimeout(timer);
      finish(timedOut ? "TIMEOUT" : status === 0 ? "OK" : "UNAVAILABLE");
    });
  });
}

export async function runtimeReady(manifest) {
  const development = await accessible(new URL("../apps/cli/src/main.ts", import.meta.url));
  const files = development
    ? ["apps/cli/src/main.ts", "apps/mcp-server/src/main.ts"]
    : ["dist-package/apps/cli/src/main.js", "dist-package/apps/mcp-server/src/main.js", "dist-package/apps/mcp-server/src/build-identity.json"];
  const modules = ["@modelcontextprotocol/server", "fast-xml-parser", "fontkit", "zod", ...(development ? ["tsx"] : [])];
  try {
    if (manifest.name !== "@morshoto/framekit") return false;
    const checks = await Promise.all([
      ...files.map((path) => accessible(new URL(`../${path}`, import.meta.url))),
      ...modules.map((name) => accessible(typeof import.meta.resolve === "function"
        ? fileURLToPath(import.meta.resolve(name))
        : require.resolve(name))),
    ]);
    return checks.every(Boolean);
  } catch {
    return false;
  }
}

export async function readManifest() {
  try {
    return JSON.parse(await readFile(manifestUrl, "utf8")) ?? {};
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
  const [runtime, state, ffmpeg, ffprobe, editor] = await Promise.all([
    runtimeReady(manifest), stateDirectoryReady(), executable("ffmpeg"), executable("ffprobe"), finalCutCheck(),
  ]);
  const checks = [
    runtime ? check("runtime", true, "pass", "RUNTIME_OK")
      : check("runtime", true, "fail", "RUNTIME_INCOMPLETE", "Reinstall the Framekit npm package with its runtime dependencies."),
    supported ? check("node", true, "pass", "NODE_OK")
      : check("node", true, "fail", "NODE_UNSUPPORTED", minimum ? `Install Node.js ${minimum[1]} or newer.` : "Check the Node.js requirement for this Framekit release."),
    state ? check("state-directory", true, "pass", "STATE_DIRECTORY_OK")
      : check("state-directory", true, "fail", "STATE_DIRECTORY_UNAVAILABLE", "Set FRAMEKIT_STATE_DIR to a writable directory or a path under a writable parent."),
    ...[["ffmpeg", ffmpeg], ["ffprobe", ffprobe]].map(([name, outcome]) =>
      check(name, true, outcome === "OK" ? "pass" : "fail", `${name.toUpperCase()}_${outcome}`,
        outcome === "OK" ? undefined : `Install FFmpeg and ensure the ${name} executable on PATH responds to -version.`)),
    editor,
    ...analyzers.map((kind) => {
      const variable = `FRAMEKIT_${kind}_ANALYZER`;
      return process.env[variable]?.trim()
        ? check(`${kind.toLowerCase()}-analyzer`, false, "unavailable", "ANALYZER_READINESS_UNCHECKED", "Check provider readiness separately using the analyzer setup guide.")
        : check(`${kind.toLowerCase()}-analyzer`, false, "unavailable", "ANALYZER_NOT_CONFIGURED", `Set ${variable} if you need this optional provider.`);
    }),
  ];
  const ready = checks.every(({ required, status }) => !required || status === "pass");
  const report = { schemaVersion: 1, ready, checks, troubleshooting };
  if (args[0] === "--json") {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else {
    const lines = checks.map(({ id, required, status, code, remedy }) =>
      `${id} (${required ? "required" : "optional"}): ${status} [${code}]${remedy ? ` ${remedy}` : ""}`);
    process.stdout.write([`Framekit runtime: ${ready ? "ready" : "needs attention"}`, ...lines, troubleshooting, ""].join("\n"));
  }
  return ready ? 0 : 1;
}
