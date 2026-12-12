import { link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, sep } from "node:path";
import { parseArgs } from "node:util";
import { discoverExecutable } from "./executable-discovery.mjs";
import { readManifest, runtimeReady } from "./runtime-diagnostics.mjs";

const platforms = new Set(["darwin", "linux", "win32", "freebsd", "openbsd", "aix", "sunos"]);
const versionPattern = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})(?:-(?:alpha|beta|rc|next)(?:\.\d{1,6})?)?$/;

async function collectReport() {
  const manifest = await readManifest();
  const version = typeof manifest.version === "string" && versionPattern.test(manifest.version) ? manifest.version : "unavailable";
  const [runtime, ffmpeg, ffprobe] = await Promise.all([
    runtimeReady(manifest),
    discoverExecutable(process.env.FFMPEG_BIN ?? "ffmpeg"),
    discoverExecutable(process.env.FFPROBE_BIN ?? "ffprobe"),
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
  const directory = dirname(output);
  // Adding a separator after a bare Windows drive changes it to the drive root.
  const directoryPrefix = process.platform === "win32" && /^[a-z]:$/i.test(directory) ? directory : `${directory}${sep}`;
  const scratch = await mkdtemp(`${directoryPrefix}.framekit-support-`);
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
