import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, sep } from "node:path";

async function executableFile(path) {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function discoverExecutable(command) {
  if (!command) return "UNAVAILABLE";
  const windows = process.platform === "win32";
  const executable = windows && !command.toLowerCase().endsWith(".exe") ? `${command}.exe` : command;
  if (dirname(executable) !== "." || executable.includes("/") || (windows && executable.includes("\\"))) {
    return await executableFile(executable) ? "FOUND" : "UNAVAILABLE";
  }

  const entries = (process.env.PATH ?? (windows ? "" : "/usr/bin:/bin")).split(delimiter);
  const maximum = 128;
  for (const directory of entries.slice(0, maximum)) {
    if (windows && !directory) continue;
    if (await executableFile(`${directory || "."}${sep}${executable}`)) return "FOUND";
  }
  return entries.length > maximum ? "DISCOVERY_LIMIT" : "UNAVAILABLE";
}
