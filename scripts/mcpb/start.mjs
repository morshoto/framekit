import { discoverExecutable } from "../../bin/executable-discovery.mjs";

for (const name of ["ffmpeg", "ffprobe"]) {
  if (await discoverExecutable(process.env[name.toUpperCase() + "_BIN"] ?? name) !== "FOUND") {
    console.error(`Install FFmpeg and check ${name} on the Claude Desktop PATH before using media tools.`);
  }
}
await import("../../dist-package/apps/mcp-server/src/main.js");
