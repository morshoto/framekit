import { diagnoseRecovery } from "../apps/mcp-server/src/tools/recovery-diagnostics.js";
import { deliveryGuidance } from "../apps/mcp-server/src/tools/delivery-guidance.js";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentVideoRuntime } from "@framekit/runtime";
import { InMemoryEditorAdapter } from "@framekit/testkit";
import { jobCapability, summarizeReadiness } from "../apps/mcp-server/src/fresh-project-readiness.js";
import { localSteps } from "../apps/mcp-server/src/workflow-capabilities.js";
import { createMcpServer } from "../apps/mcp-server/src/server.js";
import { CLI_CODEX_REGISTRATION, CLI_COMMANDS, type CliCommandDefinition } from "../apps/cli/src/main.js";

export type DocsLocale = "en" | "ja";

export interface McpToolDocDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolGroup {
  key: string;
  title: string;
  jaTitle: string;
  tools: McpToolDocDefinition[];
}

export interface InputParameterDoc {
  name: string;
  type: string;
  required: boolean;
  description: string;
}

export interface ReferenceDocsCheckResult {
  ok: boolean;
  errors: string[];
  toolCount: number;
  commandCount: number;
}

const GROUP_TITLES: Record<string, { en: string; ja: string }> = {
  artifact: { en: "Artifacts", ja: "アーティファクト (artifact)" },
  audio: { en: "Audio", ja: "オーディオ (audio)" },
  color: { en: "Color", ja: "カラー (color)" },
  connection: { en: "Connection", ja: "接続 (connection)" },
  context: { en: "Context", ja: "コンテキスト (context)" },
  edit: { en: "Edit", ja: "編集 (edit)" },
  editing: { en: "Editing & Routing", ja: "編集ルート (editing)" },
  editor: { en: "Editor & Native", ja: "エディタ・ネイティブ (editor)" },
  headless: { en: "Headless Projects", ja: "ヘッドレスプロジェクト (headless)" },
  media: { en: "Media", ja: "メディア (media)" },
  music: { en: "Music", ja: "音楽 (music)" },
  project: { en: "Project", ja: "プロジェクト (project)" },
  "rough-cut": { en: "Rough Cut", ja: "ラフカット (rough-cut)" },
  session: { en: "Editing Sessions", ja: "編集セッション (session)" },
  skill: { en: "Skills", ja: "スキル (skill)" },
  speech: { en: "Speech", ja: "音声・書き起こし (speech)" },
  timeline: { en: "Timeline", ja: "タイムライン (timeline)" },
  visual: { en: "Visual Analysis", ja: "映像解析 (visual)" },
};

const GENERATED_NOTICE_EN =
  "{/* Auto-generated from shipped MCP tool schemas and CLI command definitions. Run `pnpm run docs:generate-reference` to update. */}";
const GENERATED_NOTICE_JA =
  "{/* 出荷される MCP ツールスキーマと CLI コマンド定義から自動生成されています。更新するには `pnpm run docs:generate-reference` を実行してください。 */}";

export function toolAnchor(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

function escapeMdxProse(text: string): string {
  return text
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\\/g, "\\\\")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "\\|");
}

function escapeTableCell(text: string): string {
  return escapeMdxProse(text);
}

function formatSchemaType(schema: Record<string, unknown> | undefined): string {
  if (!schema || typeof schema !== "object") return "unknown";

  if ("const" in schema && schema.const !== undefined) {
    return JSON.stringify(schema.const);
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return schema.anyOf
      .map((branch) => formatSchemaType(branch as Record<string, unknown>))
      .filter((value, index, all) => all.indexOf(value) === index)
      .join(" | ");
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return schema.oneOf
      .map((branch) => formatSchemaType(branch as Record<string, unknown>))
      .filter((value, index, all) => all.indexOf(value) === index)
      .join(" | ");
  }
  if (Array.isArray(schema.type)) {
    return schema.type.join(" | ");
  }
  if (schema.type === "array") {
    const items = schema.items as Record<string, unknown> | undefined;
    const itemType = formatSchemaType(items);
    return itemType.includes(" | ") ? `(${itemType})[]` : `${itemType}[]`;
  }
  if (typeof schema.type === "string") {
    return schema.type;
  }
  if (schema.properties && typeof schema.properties === "object") {
    return "object";
  }
  return "unknown";
}

function sampleValueForSchema(name: string, schema: Record<string, unknown> | undefined, depth = 0): unknown {
  if (!schema || typeof schema !== "object" || depth > 3) {
    return `<${name}>`;
  }
  if ("default" in schema && schema.default !== undefined) {
    return schema.default;
  }
  if ("const" in schema && schema.const !== undefined) {
    return schema.const;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum[0];
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const nonNull = schema.anyOf.find((branch) => (branch as Record<string, unknown>)?.type !== "null");
    return sampleValueForSchema(name, (nonNull ?? schema.anyOf[0]) as Record<string, unknown>, depth + 1);
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return sampleValueForSchema(name, schema.oneOf[0] as Record<string, unknown>, depth + 1);
  }

  const primaryType = Array.isArray(schema.type)
    ? schema.type.find((entry) => entry !== "null") ?? schema.type[0]
    : schema.type;

  switch (primaryType) {
    case "string":
      return `<${name}>`;
    case "integer":
    case "number": {
      if (typeof schema.minimum === "number") return schema.minimum;
      if (typeof schema.exclusiveMinimum === "number") return schema.exclusiveMinimum + 1;
      return 0;
    }
    case "boolean":
      return false;
    case "array": {
      const items = schema.items as Record<string, unknown> | undefined;
      return items ? [sampleValueForSchema(`${name}Item`, items, depth + 1)] : [];
    }
    case "object": {
      const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      const required = Array.isArray(schema.required) ? schema.required.filter((entry): entry is string => typeof entry === "string") : [];
      const result: Record<string, unknown> = {};
      for (const key of required) {
        result[key] = sampleValueForSchema(key, properties[key], depth + 1);
      }
      return result;
    }
    case "null":
      return null;
    default:
      return `<${name}>`;
  }
}

/** Expand local Zod definitions for examples and include fields from every input form. */
export function documentedInput(schema: Record<string, unknown>): Record<string, unknown> {
  if (!schema.$defs) {
    const choices = schema.anyOf as { required?: string[] }[] | undefined;
    if (!choices?.length || schema.required) return schema;
    const shared = choices[0]?.required?.filter(key => choices.every(choice => choice.required?.includes(key)));
    return { ...schema, required: shared ?? [] };
  }
  const { $defs, ...body } = schema;
  const definitions = $defs as Record<string, Record<string, unknown>>;
  function expand(node: unknown, seen = new Set<string>()): unknown {
    if (Array.isArray(node)) return node.map(child => expand(child, seen));
    if (!node || typeof node !== "object") return node;
    const { $ref, ...rest } = node as Record<string, unknown>;
    if (typeof $ref === "string" && $ref.startsWith("#/$defs/") && !seen.has($ref)) {
      const key = $ref.slice(8);
      if (!Object.hasOwn(definitions, key)) throw new Error("Missing local schema definition");
      return expand({ ...definitions[key], ...rest }, new Set([...seen, $ref]));
    }
    return Object.fromEntries(Object.entries(rest).map(([name, value]) => [name, expand(value, seen)]));
  }
  const result = expand(body) as Record<string, unknown>;
  const choices = result.anyOf as { required?: string[]; properties?: Record<string, unknown> }[] | undefined;
  if (choices) result.properties = Object.assign({}, ...choices.map(choice => choice.properties), result.properties);
  return result;
}

export function extractInputParameters(inputSchema: Record<string, unknown>): InputParameterDoc[] {
  inputSchema = documentedInput(inputSchema);
  const properties = (inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const requiredSet = new Set(
    Array.isArray(inputSchema?.required)
      ? inputSchema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );

  return Object.entries(properties).map(([name, propSchema]) => ({
    name,
    type: formatSchemaType(propSchema),
    required: requiredSet.has(name),
    description: typeof propSchema?.description === "string" && propSchema.description.trim()
      ? propSchema.description.trim()
      : "—",
  }));
}

export function buildExampleCall(tool: McpToolDocDefinition): { tool: string; arguments: Record<string, unknown> } {
  const schema = documentedInput(tool.inputSchema);
  const example = Array.isArray(schema.examples) ? schema.examples[0] : undefined;
  if (example && typeof example === "object" && !Array.isArray(example)) {
    return { tool: tool.name, arguments: structuredClone(example) };
  }
  const preferred = (schema.anyOf as Record<string, unknown>[] | undefined)?.[0];
  const properties = (preferred?.properties ?? schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const fields = preferred?.required ?? schema.required;
  const required = Array.isArray(fields) ? fields.filter((key): key is string => typeof key === "string") : [];
  const args: Record<string, unknown> = {};
  for (const key of required) {
    args[key] = sampleValueForSchema(key, properties[key], 0);
  }
  return {
    tool: tool.name,
    arguments: args,
  };
}

export function groupMcpTools(tools: readonly McpToolDocDefinition[]): McpToolGroup[] {
  const grouped = new Map<string, McpToolDocDefinition[]>();
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  for (const tool of sorted) {
    const key = tool.name.split(".")[0] || "other";
    const list = grouped.get(key) ?? [];
    list.push(tool);
    grouped.set(key, list);
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, groupTools]) => ({
      key,
      title: GROUP_TITLES[key]?.en ?? key,
      jaTitle: GROUP_TITLES[key]?.ja ?? key,
      tools: groupTools,
    }));
}

export async function extractMcpToolDefinitions(): Promise<McpToolDocDefinition[]> {
  const runtime = new AgentVideoRuntime(new InMemoryEditorAdapter({
    projectId: "reference-docs-project",
    projectName: "Reference Docs",
    timelineId: "reference-docs-timeline",
    timelineName: "Main",
    clips: [],
  }));
  const server = createMcpServer(runtime);
  const client = new Client({ name: "framekit-reference-docs", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    return tools
      .map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
    await server.close();
  }
}

// Controlled evidence only. Documentation generation must never inspect a workstation.
function workflowExamples() {
  return (["disconnected", "partial", "ready"] as const).map(scenario => {
    const connected = scenario !== "disconnected";
    const ready = scenario === "ready";
    const local = connected ? {
      search: localSteps.projectSearch, planning: localSteps.usableShots,
      render: localSteps.renderPreflight, xmlGeneration: localSteps.compiled, xmlValidation: localSteps.localXmlReadback,
    } : {
      search: localSteps.projectRequired, planning: localSteps.projectRequired,
      render: localSteps.projectRequired, xmlGeneration: localSteps.projectRequired, xmlValidation: localSteps.artifactRequired,
    };
    const observed = connected ? "ready" : "unknown";
    const { workflowCapabilities } = summarizeReadiness({
      retainedOperation: "ready", console: observed, nativeWrites: connected ? "ready" : "blocked",
      liveProvider: connected ? "ready" : "blocked", loadedBuild: observed, targetBinding: connected ? "ready" : "blocked",
      destination: ready ? "ready" : "unknown", automation: observed, accessibility: observed, catalog: observed,
      baseline: connected ? "active" : "unknown",
    }, local, { editor: connected, editProbe: observed, recovery: true,
      jobInspection: jobCapability(!connected ? "unavailable" : ready ? "cached" : "unspecified") });
    return { scenario, workflowCapabilities };
  });
}

export function renderMcpToolsMdx(tools: readonly McpToolDocDefinition[], locale: DocsLocale): string {
  const groups = groupMcpTools(tools);
  const isJa = locale === "ja";
  const lines: string[] = [];

  lines.push(isJa ? GENERATED_NOTICE_JA : GENERATED_NOTICE_EN);
  if (isJa) lines.push(`{/* English SHA-256: ${createHash("sha256").update(renderMcpToolsMdx(tools, "en")).digest("hex")} */}`);
  lines.push("");

  if (isJa) {
    lines.push("## 利用可能な機能を調べる");
    lines.push("");
    lines.push(
      `現在の Framekit MCP サーバーは **${tools.length} tools**（${groups.length} グループ）を公開しています。まず \`connection.status\` で接続を診断し、\`editor.inspect\` でバックエンドの機能を調べ、\`editing.route\` で目的の操作に使える経路を確認してください。\`CAPABILITY_UNAVAILABLE\` は選択した操作が利用できないことを示します。`,
    );
    lines.push("");
    lines.push(
      "操作を選ぶ前に[ヘッドレス編集](/ja/docs/headless-editing/)と [Final Cut Pro](/ja/docs/final-cut-pro/) を参照してください。",
    );
    lines.push("");
    lines.push("## ツールグループ一覧");
    lines.push("");
    lines.push("| グループ | 件数 | ツール |");
    lines.push("| --- | --- | --- |");
  } else {
    lines.push("## Discover capabilities");
    lines.push("");
    lines.push(
      `The shipped Framekit MCP server exposes **${tools.length} tools** across ${groups.length} groups. Start with \`connection.status\` for diagnostics, \`editor.inspect\` for backend capabilities, and \`editing.route\` for an operation-specific route. A \`CAPABILITY_UNAVAILABLE\` result means the selected operation is unavailable; it is not permission to infer an alternative capability.`,
    );
    lines.push("");
    lines.push(
      "See [Headless Editing](/en/docs/headless-editing/), [Final Cut Pro](/en/docs/final-cut-pro/), and [Editing Capabilities](/en/docs/editing-capabilities/) before choosing an operation.",
    );
    lines.push("");
    lines.push("## Tool Groups");
    lines.push("");
    lines.push("| Group | Count | Tools |");
    lines.push("| --- | --- | --- |");
  }

  for (const group of groups) {
    const groupTitle = isJa ? group.jaTitle : group.title;
    const links = group.tools.map((tool) => `[\`${tool.name}\`](#${toolAnchor(tool.name)})`).join(", ");
    lines.push(`| ${escapeTableCell(groupTitle)} | ${group.tools.length} | ${links} |`);
  }

  for (const group of groups) {
    const groupTitle = isJa ? group.jaTitle : group.title;
    lines.push("");
    lines.push(`## ${groupTitle}`);

    for (const tool of group.tools) {
      const params = extractInputParameters(tool.inputSchema);
      const example = buildExampleCall(tool);

      lines.push("");
      lines.push(`### \`${tool.name}\``);
      lines.push("");
      lines.push(tool.description ? escapeMdxProse(tool.description) : (isJa ? "説明なし。" : "No description provided."));
      lines.push("");

      if (params.length === 0) {
        lines.push(isJa ? "入力パラメータはありません。" : "No input parameters.");
      } else {
        lines.push(isJa ? "| パラメータ | 型 | 必須 | 説明 |" : "| Parameter | Type | Required | Description |");
        lines.push("| --- | --- | --- | --- |");
        for (const param of params) {
          const reqLabel = isJa ? (param.required ? "はい" : "いいえ") : (param.required ? "yes" : "no");
          lines.push(
            `| \`${param.name}\` | \`${escapeTableCell(param.type)}\` | ${reqLabel} | ${escapeTableCell(param.description)} |`,
          );
        }
      }

      lines.push("");
      lines.push("```json");
      lines.push(JSON.stringify(example, null, 2));
      lines.push("```");
      if (tool.name === "connection.delivery") {
        lines.push("", isJa
          ? "新規の納品先を接続前に確認します。明示した指定、プロジェクト設定、セッション中の選択、保存済みの設定、検出結果の順に優先します。以下は保存、一時的な変更、リセットの各例です。起動や読み込みには別途承認が必要です。"
          : "Inspect before connecting for new deliveries. Explicit requests override the supplied project setting, then session, saved preference and detection. These calls remember a choice, override it once and reset it. Launch and import require separate approval.");
        for (const args of (tool.inputSchema.examples as unknown[]).slice(1)) {
          lines.push("", "```json", JSON.stringify({ tool: tool.name, arguments: args }, null, 2), "```");
        }
      }
      if (tool.name === "editor.native.recovery.evidence.inspect") {
        const historical = diagnoseRecovery({
          search: { fingerprint: "sample-search", observation: "preboot-no-query" },
          publish: { fingerprint: "sample-publish", job: "matched-active-sequence-failure" },
          local: { edit: "ready", retrieve: "ready", xmlGeneration: "ready" },
          console: "locked", build: "aligned",
        });
        const pending = diagnoseRecovery({
          build: "aligned", console: "unlocked", owner: "current",
          jobId: "job", operationId: "operation", attemptId: "attempt",
          attempt: { jobId: "job", operationId: "operation", attemptId: "attempt", phase: "verification-pending",
            acknowledgment: "acknowledged", dispatchCertainty: "acknowledged", verification: "pending",
            retryScope: "observation-only", nextAction: "confirm-verification" },
        });
        lines.push("", isJa
          ? "開発中の診断例です。現在のツールはこのメタデータを返しません。過去の記録と、別のジョブで承認後に読み戻しだけが可能な例を示します。どちらもインポートを許可しません。"
          : "Offline diagnostics under development. Installed tools do not emit this metadata yet. These examples show retained history and a separate job eligible for approved readback only. Neither authorizes import.");
        for (const report of [historical, pending]) {
          lines.push("", "```json", JSON.stringify({ _meta: { "framekit/recoveryDiagnostics": report } }, null, 2), "```");
        }
      }
      if (tool.name === "artifact.publish.execute") {
        const jobId = "publish-job-example";
        const examples = [
          deliveryGuidance({ jobId, state: "awaiting-final-cut", nextAction: "retry", retryable: true,
            reconciliation: { outcome: "pre-dispatch-rejected" } }),
          deliveryGuidance({ jobId, state: "awaiting-user", nextAction: "confirm-verification", delivery: { status: "dispatched" },
            assistance: { step: "save-reviewed-library", destination: { path: "/example/Reviewed.fcpbundle", eventName: "Event", projectName: "Project" }, expiresAt: Date.UTC(2100, 0, 1) } }),
          deliveryGuidance({ jobId, state: "verification-pending", nextAction: "inspect",
            handoff: { automaticOpening: true }, delivery: { status: "dispatched" } }),
          deliveryGuidance({ jobId, state: "verification-pending", nextAction: "inspect" }, "FINAL_CUT_IMPORT_BLOCKED"),
          deliveryGuidance({ jobId, delivery: { status: "dispatched" }, nextAction: "inspect" }, "FINAL_CUT_PUBLISH_OPEN_TIMEOUT"),
          deliveryGuidance({ jobId, delivery: { status: "dispatched" }, state: "verification-pending", nextAction: "confirm-verification" }),
        ];
        lines.push("", isJa
          ? "配信時の応答メタデータの例です。再試行には前提条件の再確認と新たな承認が必要です。送信が不明または受理済みの場合は再インポートせず、状態を確認してください。confirm-verification の場合のみ、別途承認を得て同じジョブの読み戻しを行えます。same-job-open-and-verify では、保存後に対象プロジェクトを開く承認も必要です。例2は有効な保存依頼です。例3は期限切れのため確認のみ可能です。"
          : "Redacted delivery metadata examples. Recheck all prerequisites and obtain fresh approval before a corrected retry. If dispatch is unknown or acknowledged, inspect status without importing again. Only confirm-verification permits separately approved readback of the same job. For same-job-open-and-verify, also approve opening the reviewed project after Save. Example 2 shows an active Save request. Example 3 shows inspection only after expiry.",
          "", "```json", JSON.stringify(examples.map(value => ({ _meta: { "framekit/delivery": value } })), null, 2), "```");
      }
      if (tool.name === "editor.native.handoff.readiness") {
        lines.push("", isJa
          ? "両方のツールに `workflow: {}` を渡すと、操作ごとの見通しを確認できます。`connection.status` では `nativeHandoffReadiness` の中に結果が入ります。以下は接続なし、一部の条件が未確認、準備完了の応答例です。import は新規プロジェクトの前提条件のみを示します。XML はローカルで読み戻します。実行には別途承認が必要です。"
          : "Pass `workflow: {}` to either readiness tool to discover prerequisites. In `connection.status`, look inside `nativeHandoffReadiness`. These response excerpts show disconnected, partial and ready fixtures. Import covers fresh-project prerequisites. XML validation checks local readback. Approval and execution checks remain separate.");
        for (const example of workflowExamples()) lines.push("", "```json", JSON.stringify(example, null, 2), "```");
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

export function renderCliReferenceMdx(commands: readonly CliCommandDefinition[], locale: DocsLocale): string {
  const isJa = locale === "ja";
  const lines: string[] = [];

  lines.push(isJa ? GENERATED_NOTICE_JA : GENERATED_NOTICE_EN);
  if (isJa) lines.push(`{/* English SHA-256: ${createHash("sha256").update(renderCliReferenceMdx(commands, "en")).digest("hex")} */}`);
  lines.push("");

  if (isJa) {
    lines.push("## コマンドの実行方法");
    lines.push("");
    lines.push(
      "Framekit の CLI は `framekit` です。公開パッケージでは `npx -y @morshoto/framekit`、リポジトリでは `pnpm run framekit --` に続けて次のコマンドを指定します。",
    );
    lines.push("");
    lines.push("| コマンド | 用途 |");
    lines.push("| --- | --- |");
  } else {
    lines.push("## Entry point");
    lines.push("");
    lines.push(
      "`framekit` is the supported CLI. With the published package, invoke it through `npx -y @morshoto/framekit`; from a checkout use `pnpm run framekit --` before the arguments below.",
    );
    lines.push("");
    lines.push("| Command | Purpose |");
    lines.push("| --- | --- |");
  }

  for (const command of commands) {
    const summary = isJa ? command.jaSummary : command.summary;
    lines.push(`| [\`${command.usage}\`](#${toolAnchor(command.usage)}) | ${escapeTableCell(summary)} |`);
  }

  lines.push("");
  lines.push(isJa ? "## コマンド詳細" : "## Commands");

  for (const command of commands) {
    const summary = isJa ? command.jaSummary : command.summary;
    lines.push("");
    lines.push(`### \`${command.usage}\``);
    lines.push("");
    lines.push(escapeMdxProse(summary));
    lines.push("");

    if (command.options.length > 0) {
      lines.push(isJa ? "| オプション | 説明 |" : "| Option | Description |");
      lines.push("| --- | --- |");
      for (const option of command.options) {
        const optionDesc = isJa ? option.jaDescription : option.description;
        lines.push(`| \`${option.flag}\` | ${escapeTableCell(optionDesc)} |`);
      }
      lines.push("");
    }

    lines.push("```sh");
    lines.push(command.example);
    lines.push("```");
  }

  lines.push("");
  lines.push(isJa ? "## Codex 登録" : "## Codex registration");
  lines.push("");
  lines.push("```sh");
  lines.push(CLI_CODEX_REGISTRATION);
  lines.push("```");
  lines.push("");
  lines.push(
    isJa
      ? "最新の使い方は `framekit help` で確認してください。コンパイル済みファイルのパスは内部実装の一部で、公開 API としての互換性は保証されません。"
      : "Use `framekit help` for current usage. Compiled application files are private implementation paths, not stable package APIs.",
  );
  lines.push("");
  return lines.join("\n");
}

const TARGET_FILES: ReadonlyArray<{ relativePath: string; kind: "mcp" | "cli"; locale: DocsLocale }> = [
  { relativePath: "apps/docs/content/docs/en/mcp-tools.mdx", kind: "mcp", locale: "en" },
  { relativePath: "apps/docs/content/docs/ja/mcp-tools.mdx", kind: "mcp", locale: "ja" },
  { relativePath: "apps/docs/content/docs/en/cli.mdx", kind: "cli", locale: "en" },
  { relativePath: "apps/docs/content/docs/ja/cli.mdx", kind: "cli", locale: "ja" },
];

export async function writeReferenceDocs(
  rootDir: string,
  overrides?: { tools?: readonly McpToolDocDefinition[]; commands?: readonly CliCommandDefinition[] },
): Promise<{ toolCount: number; commandCount: number; written: string[] }> {
  const tools = overrides?.tools ?? (await extractMcpToolDefinitions());
  const commands = overrides?.commands ?? CLI_COMMANDS;
  const written: string[] = [];

  for (const target of TARGET_FILES) {
    const content = target.kind === "mcp"
      ? renderMcpToolsMdx(tools, target.locale)
      : renderCliReferenceMdx(commands, target.locale);
    await writeFile(join(rootDir, target.relativePath), content, "utf8");
    written.push(target.relativePath);
  }

  return { toolCount: tools.length, commandCount: commands.length, written };
}

export async function checkReferenceDocs(
  rootDir: string,
  overrides?: { tools?: readonly McpToolDocDefinition[]; commands?: readonly CliCommandDefinition[] },
): Promise<ReferenceDocsCheckResult> {
  const tools = overrides?.tools ?? (await extractMcpToolDefinitions());
  const commands = overrides?.commands ?? CLI_COMMANDS;
  const errors: string[] = [];

  for (const target of TARGET_FILES) {
    const expected = target.kind === "mcp"
      ? renderMcpToolsMdx(tools, target.locale)
      : renderCliReferenceMdx(commands, target.locale);
    let actual: string;
    try {
      actual = await readFile(join(rootDir, target.relativePath), "utf8");
    } catch {
      errors.push(`Missing generated reference file: ${target.relativePath}. Run \`pnpm run docs:generate-reference\`.`);
      continue;
    }

    if (actual !== expected) {
      errors.push(`Stale generated reference file: ${target.relativePath}. Run \`pnpm run docs:generate-reference\`.`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    toolCount: tools.length,
    commandCount: commands.length,
  };
}

async function main(): Promise<void> {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const checkMode = process.argv.includes("--check");

  if (checkMode) {
    const result = await checkReferenceDocs(rootDir);
    if (!result.ok) {
      for (const error of result.errors) {
        process.stderr.write(`${error}\n`);
      }
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `Reference docs match shipped schemas (${result.toolCount} MCP tools, ${result.commandCount} CLI commands).\n`,
    );
    return;
  }

  const result = await writeReferenceDocs(rootDir);
  process.stdout.write(
    `Generated reference docs (${result.toolCount} MCP tools, ${result.commandCount} CLI commands): ${result.written.join(", ")}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
