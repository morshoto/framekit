import { constants } from "node:fs";
import { access, link, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, sep } from "node:path";
import { parseArgs } from "node:util";
import { readManifest, runtimeReady } from "./runtime-diagnostics.mjs";

const platforms = new Set(["darwin", "linux", "win32", "freebsd", "openbsd", "aix", "sunos"]);
const versionPattern = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})(?:-(?:alpha|beta|rc|next)(?:\.\d{1,6})?)?$/;

async function executableFile(path) {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function discoverTool(tool) {
  const command = process.env[`${tool.toUpperCase()}_BIN`] ?? tool;
  const windows = process.platform === "win32";
  const unavailable = "UNAVAILABLE";
  if (!command) return unavailable;
  if (dirname(command) !== "." || command.includes("/") || (windows && command.includes("\\"))) {
    return await executableFile(command) ? "FOUND" : unavailable;
  }
  const executable = windows && !command.toLowerCase().endsWith(".exe") ? `${command}.exe` : command;
  const entries = (process.env.PATH ?? (windows ? "" : "/usr/bin:/bin")).split(delimiter);
  for (const directory of entries.slice(0, 128)) {
    if (windows && !directory) continue;
    if (await executableFile(`${directory || "."}${sep}${executable}`)) return "FOUND";
  }
  return entries.length > 128 ? "DISCOVERY_LIMIT" : unavailable;
}

async function collectReport() {
  const manifest = await readManifest();
  const version = typeof manifest.version === "string" && versionPattern.test(manifest.version) ? manifest.version : "unavailable";
  const [runtime, ffmpeg, ffprobe] = await Promise.all([
    runtimeReady(manifest), discoverTool("ffmpeg"), discoverTool("ffprobe"),
  ]);
  const checks = [
    { id: "runtime", code: runtime ? "RUNTIME_OK" : "RUNTIME_INCOMPLETE" },
    { id: "ffmpeg", code: `FFMPEG_${ffmpeg}` },
    { id: "ffprobe", code: `FFPROBE_${ffprobe}` },
    { id: "final-cut", code: process.platform === "darwin" ? "FINAL_CUT_CONNECTION_UNCHECKED" : "FINAL_CUT_PLATFORM_UNSUPPORTED" },
  ];
  return {
    schemaVersion: 1,
    version,
    platform: platforms.has(process.platform) ? process.platform : "other",
    checks,
  };
}

async function writeNewReport(output, content) {
  const scratch = await mkdtemp(`${dirname(output)}${sep}.framekit-support-`);
  try {
    const temporary = `${scratch}${sep}report`;
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await link(temporary, output);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function runSupportReport(args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { json: { type: "boolean", multiple: true }, output: { type: "string", multiple: true } },
    }));
    if (values.json?.length > 1 || values.output?.length > 1 || values.output?.[0] === "") throw new Error();
  } catch {
    process.stderr.write("SUPPORT_INPUT_INVALID: Usage: framekit support report [--json] [--output NEW_FILE]\n");
    return 1;
  }

  const report = await collectReport();
  const content = values.json
    ? `${JSON.stringify(report, null, 2)}\n`
    : [
        `Framekit support report (schema ${report.schemaVersion})`,
        `Framekit version: ${report.version}`,
        `Platform: ${report.platform}`,
        ...report.checks.map(({ id, code }) => `${id}: ${code}`),
        "Review before sharing. Executable checks report discovery only.",
        "",
      ].join("\n");

  const output = values.output?.[0];
  if (!output) {
    process.stdout.write(content);
    return 0;
  }
  try {
    await writeNewReport(output, content);
    process.stderr.write("Support report saved. Review before sharing.\n");
    return 0;
  } catch (error) {
    process.stderr.write(error.code === "EEXIST"
      ? "SUPPORT_OUTPUT_EXISTS: Choose a new output file.\n"
      : "SUPPORT_OUTPUT_UNAVAILABLE: Choose a new output file in an accessible directory.\n");
    return 1;
  }
}
