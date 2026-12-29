import { chmod, cp, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sourceDirectory = path.join(repositoryRoot, "apps/mcp-server/runtime");
const packageDirectory = path.join(repositoryRoot, "dist-package/apps/mcp-server/runtime");

await rm(packageDirectory, { recursive: true, force: true });
await mkdir(packageDirectory, { recursive: true });
for (const executable of ["speech-analyzer-wrapper.mjs", "whisper-speech-backend.py", "ffmpeg-audio-backend.py"]) {
  await cp(path.join(sourceDirectory, executable), path.join(packageDirectory, executable));
  await chmod(path.join(packageDirectory, executable), 0o755);
}

const outputDirectory = path.join(repositoryRoot, "dist-package");
const candidates = await readdir(outputDirectory, { recursive: true, withFileTypes: true });
const packageFiles = candidates
  .filter(entry => entry.isFile())
  .map(entry => path.relative(outputDirectory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
  .filter(relative => /^(?:adapters|apps|packages)\//.test(relative));
const runtimeFiles = packageFiles.filter(file => /\.(?:[cm]?js|json|py)$/.test(file)).sort();
await writeFile(path.join(outputDirectory, "runtime-files.json"), `${JSON.stringify({ schemaVersion: 1, files: runtimeFiles })}\n`);

const firstEdit = path.join(outputDirectory, "first-edit");
await rm(firstEdit, { recursive: true, force: true });
await mkdir(firstEdit);
for (const file of ["manifest.json", "run.mjs", "verify.mjs"]) {
  await cp(path.join(repositoryRoot, "examples/first-edit", file), path.join(firstEdit, file));
}
await cp(path.join(repositoryRoot, "apps/docs/public/images/first-video-cc0-output.mp4"), path.join(firstEdit, "sample.mp4"));

// npm preserves regular-file modes in the archive. Normalize only generated
// package files, including incremental outputs left by an earlier build.
if (process.platform !== "win32") {
  const generated = packageFiles.filter(file => /\.(?:js|d\.ts)$/.test(file) || file === "apps/mcp-server/src/build-identity.json");
  for (const relative of [...generated, "SOURCE.txt", "runtime-files.json"]) {
    const file = path.join(outputDirectory, relative);
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a regular package output with no other hard links");
    if ((info.mode & 0o777) !== 0o644) await chmod(file, 0o644);
  }
}
