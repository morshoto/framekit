import { chmod, cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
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
const runtimeFiles = candidates
  .filter(entry => entry.isFile() && /\.(?:[cm]?js|json|py)$/.test(entry.name))
  .map(entry => path.relative(outputDirectory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
  .filter(relative => /^(?:adapters|apps|packages)\//.test(relative))
  .sort();
await writeFile(path.join(outputDirectory, "runtime-files.json"), `${JSON.stringify({ schemaVersion: 1, files: runtimeFiles })}\n`);

const firstEdit = path.join(outputDirectory, "first-edit");
await rm(firstEdit, { recursive: true, force: true });
await mkdir(firstEdit);
for (const file of ["manifest.json", "run.mjs", "verify.mjs"]) {
  await cp(path.join(repositoryRoot, "examples/first-edit", file), path.join(firstEdit, file));
}
await cp(path.join(repositoryRoot, "apps/docs/public/images/first-video-cc0-output.mp4"), path.join(firstEdit, "sample.mp4"));
