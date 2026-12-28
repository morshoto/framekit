import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

interface Page {
  tools: { name: string; inputSchema: { type: "object"; properties?: Record<string, unknown> } }[];
  nextCursor?: string;
}

// Compare actual packaged files independently of the build's runtime manifest.
export async function auditPackage(root: string, list: (cursor?: string) => Promise<Page>) {
  const files = new Map<string, string>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    files.set(relative(root, file), createHash("sha256").update(await readFile(file)).digest("hex"));
  }
  const tools = new Map<string, string[]>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await list(cursor);
    for (const tool of page.tools) {
      if (tools.has(tool.name)) throw new Error("Duplicate MCP tool");
      tools.set(tool.name, Object.keys(tool.inputSchema.properties ?? {}).sort());
    }
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (seen.has(cursor)) throw new Error("Repeated MCP cursor");
      seen.add(cursor);
    }
  } while (cursor !== undefined);
  return { files: Object.fromEntries([...files].sort()), tools: Object.fromEntries([...tools].sort()) };
}

// Run only against a trusted, isolated npm installation.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error("Expected an npm installation prefix");
  const root = resolve(process.argv[2], "node_modules/@morshoto/framekit");
  const dist = join(root, "dist-package");
  const { version, commit } = JSON.parse(await readFile(join(dist, "apps/mcp-server/src/build-identity.json"), "utf8"));
  const home = await mkdtemp(join(tmpdir(), "framekit-audit-"));
  const client = new Client({ name: "package-audit", version: "1.0.0" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(root, "bin/framekit.mjs"), "mcp", "--headless"],
      cwd: home,
      env: { HOME: home, FRAMEKIT_AUTO_CONNECT: "0" },
      stderr: "ignore",
    }));
    const snapshot = await auditPackage(dist, cursor => client.listTools({ cursor }));
    const result = await client.callTool({ name: "editor.inspect", arguments: {} });
    const content = result.content as { type: string; text?: string }[];
    if (result.isError || !content[0]?.text) throw new Error("Missing editor inspection");
    const { analyzers } = JSON.parse(content[0].text).capabilities;
    if (!analyzers || typeof analyzers.visualTrack !== "boolean") throw new Error("Missing analyzer status");
    const readiness = Object.fromEntries(Object.entries(analyzers).filter(([, value]) => typeof value === "boolean"));
    console.log(JSON.stringify({ version, commit, readiness, ...snapshot }, null, 2));
  } finally {
    await client.close().finally(() => rm(home, { recursive: true, force: true }));
  }
}
