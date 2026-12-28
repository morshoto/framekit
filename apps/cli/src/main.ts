import { execFile as execFileCallback, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { FinalCutConnectionManager } from "@framekit/final-cut";
import { collectDevDoctorReport, type DevDoctorProfile, type DevDoctorReport } from "./dev-doctor.js";

export interface CliOptionDefinition {
  flag: string;
  description: string;
  jaDescription: string;
}

export interface CliCommandDefinition {
  id: string;
  command: string;
  usage: string;
  summary: string;
  jaSummary: string;
  options: CliOptionDefinition[];
  example: string;
  showInHelp: boolean;
}

export const CLI_CODEX_REGISTRATION = "codex mcp add framekit -- framekit mcp --editor final-cut-live --headless";

export const CLI_COMMANDS: readonly CliCommandDefinition[] = Object.freeze([
  {
    id: "help",
    command: "help",
    usage: "framekit help",
    summary: "Show CLI usage and available commands.",
    jaSummary: "CLI の使い方と利用可能なコマンドを表示します。",
    options: [],
    example: "framekit help",
    showInHelp: false,
  },
  {
    id: "export-folder",
    command: "export folder",
    usage: "framekit export folder --project PROJECT_ID [--output NEW_FOLDER] [--copy-media]",
    summary: "Export a verified MP4, editable FCPXML and storyboard. Report JSON paths including a proposed Final Cut library location. Requires FFmpeg, FFprobe and a storyboard-compatible timeline.",
    jaSummary: "検証済み MP4、編集用 FCPXML、絵コンテを書き出し、Final Cut ライブラリの候補を含むパスを JSON で返します。FFmpeg、FFprobe と絵コンテ対応のタイムラインが必要です。",
    options: [
      { flag: "--project PROJECT_ID", description: "Use a saved Framekit project.", jaDescription: "保存済みの Framekit プロジェクトを指定します。" },
      { flag: "--output NEW_FOLDER", description: "Create a new folder. Defaults to the project name in the working directory.", jaDescription: "新しいフォルダを作成します。既定では作業ディレクトリ内にプロジェクト名を使います。" },
      { flag: "--copy-media", description: "Copy used sources into Media. By default the XML references external files.", jaDescription: "使用した素材を Media にコピーします。既定では XML は外部ファイルを参照します。" },
      { flag: "--check FOLDER", description: "Check an exported folder and list media to relink after moving it.", jaDescription: "移動後のフォルダを検査して再リンクが必要な素材を表示します。" },
      { flag: "--allow-external-media", description: "With --check, permit reading external media listed in a trusted reference folder’s Project.json.", jaDescription: "--check と併用し、信頼できる参照フォルダの Project.json に記載された外部メディアの読み取りを許可します。" },
    ],
    example: "framekit export folder --project PROJECT_ID --output ./Delivery",
    showInHelp: true,
  },
  {
    id: "export-fcpxml",
    command: "export fcpxml",
    usage: "framekit export fcpxml --project PROJECT_ID --output NEW_FILE.fcpxml [--json]",
    summary: "Export the current revision of a Framekit project to a new, verified FCPXML file.",
    jaSummary: "Framekit プロジェクトの現在のリビジョンを、検証済みの新しい FCPXML ファイルに書き出します。",
    options: [
      {
        flag: "--project PROJECT_ID",
        description: "Choose a project from the configured Framekit state directory.",
        jaDescription: "設定された Framekit の状態ディレクトリからプロジェクトを指定します。",
      },
      {
        flag: "--output NEW_FILE.fcpxml",
        description: "Write to a new FCPXML file. Existing files are preserved.",
        jaDescription: "新しい FCPXML ファイルに書き出します。既存のファイルは保持されます。",
      },
      {
        flag: "--json",
        description: "Print the artifact, revision provenance, and coverage as JSON.",
        jaDescription: "成果物、リビジョンの来歴、対応範囲を JSON で出力します。",
      },
    ],
    example: "framekit export fcpxml --project PROJECT_ID --output ./delivery.fcpxml",
    showInHelp: true,
  },
  {
    id: "connect-finalcut",
    command: "connect finalcut",
    usage: "framekit connect finalcut [--development] [--json]",
    summary: "Check or establish the Final Cut Pro Workflow Extension connection. Passing --development builds and installs the development extension, which can reload Final Cut Pro.",
    jaSummary: "Final Cut Pro Workflow Extension との接続を確認・確立します。--development を付けると開発用拡張をビルドして接続します（Final Cut Pro が再読み込みされることがあります）。",
    options: [
      {
        flag: "--development",
        description: "Build and install the development Workflow Extension before probing.",
        jaDescription: "接続確認の前に開発用 Workflow Extension をビルドしてインストールします。",
      },
      {
        flag: "--json",
        description: "Emit structured JSON connection status.",
        jaDescription: "接続状態を構造化 JSON で出力します。",
      },
    ],
    example: "framekit connect finalcut --json",
    showInHelp: true,
  },
  {
    id: "doctor-runtime",
    command: "doctor runtime",
    usage: "framekit doctor runtime [--json]",
    summary: "Verify packaged Framekit runtime dependencies and local environment readiness.",
    jaSummary: "パッケージ版 Framekit のランタイム依存関係とローカル環境の準備状況を診断します。",
    options: [
      {
        flag: "--json",
        description: "Emit a structured JSON diagnostics report.",
        jaDescription: "診断結果を構造化 JSON で出力します。",
      },
    ],
    example: "framekit doctor runtime --json",
    showInHelp: true,
  },
  {
    id: "support-report",
    command: "support report",
    usage: "framekit support report [--json] [--output NEW_FILE]",
    summary: "Generate a sanitized local diagnostics report for troubleshooting and support.",
    jaSummary: "トラブルシューティングやサポート用に、個人情報を含まない診断レポートを生成します。",
    options: [
      {
        flag: "--json",
        description: "Print the support report as JSON.",
        jaDescription: "サポートレポートを JSON 形式で出力します。",
      },
      {
        flag: "--output NEW_FILE",
        description: "Write the report to a new file path instead of overwriting an existing file.",
        jaDescription: "既存ファイルを上書きせず、新しいファイルパスにレポートを書き出します。",
      },
    ],
    example: "framekit support report --json",
    showInHelp: true,
  },
  {
    id: "doctor-finalcut",
    command: "doctor finalcut",
    usage: "framekit doctor finalcut [--json]",
    summary: "Check Final Cut Pro installation, Workflow Extension installation, and socket readiness.",
    jaSummary: "Final Cut Pro の導入状況、Workflow Extension、ソケット接続の準備状況を診断します。",
    options: [
      {
        flag: "--json",
        description: "Emit structured JSON status output.",
        jaDescription: "診断結果を構造化 JSON で出力します。",
      },
    ],
    example: "framekit doctor finalcut --json",
    showInHelp: true,
  },
  {
    id: "doctor-dev",
    command: "doctor dev",
    usage: "framekit doctor dev [--profile fixture|headless|native] [--json]",
    summary: "Check local contributor and development dependencies for the selected profile.",
    jaSummary: "指定したプロファイルの開発環境・依存ツールの準備状況を診断します。",
    options: [
      {
        flag: "--profile fixture|headless|native",
        description: "Target development profile (defaults to fixture).",
        jaDescription: "対象の開発プロファイル（既定は fixture）。",
      },
      {
        flag: "--json",
        description: "Emit structured JSON report output.",
        jaDescription: "診断レポートを構造化 JSON で出力します。",
      },
    ],
    example: "framekit doctor dev --profile fixture --json",
    showInHelp: true,
  },
  {
    id: "telemetry",
    command: "telemetry",
    usage: "framekit telemetry status | enable --local | enable --production | disable",
    summary: "Inspect or set your local telemetry preference. Production requires explicit consent and release activation.",
    jaSummary: "テレメトリの設定を確認または変更します。本番への送信には利用者の明示的な同意とリリース時の有効化が必要です。",
    options: [
      {
        flag: "--local",
        description: "Enable telemetry to a loopback collector.",
        jaDescription: "ループバック上のコレクターにテレメトリを送信します。",
      },
      {
        flag: "--production",
        description: "Show the production disclosure and consent command.",
        jaDescription: "本番テレメトリの説明と同意用コマンドを表示します。",
      },
      {
        flag: "--accept-policy VERSION",
        description: "Record explicit consent for the current production policy version.",
        jaDescription: "現在の本番テレメトリポリシーに対する明示的な同意を保存します。",
      },
    ],
    example: "framekit telemetry status",
    showInHelp: true,
  },
  {
    id: "mcp",
    command: "mcp",
    usage: "framekit mcp --editor final-cut-live [--headless] [--development]",
    summary: "Start the Framekit MCP server over stdio. Use --editor fixture for the deterministic fixture backend or --headless for Framekit-owned headless projects.",
    jaSummary: "Framekit MCP サーバーを stdio で起動します。フィクスチャを使うには --editor fixture、ヘッドレス編集には --headless を指定します。",
    options: [
      {
        flag: "--editor final-cut-live|fixture",
        description: "Select the editor backend (defaults to final-cut-live).",
        jaDescription: "エディタバックエンドを選択します（既定は final-cut-live）。",
      },
      {
        flag: "--headless",
        description: "Disable native writes and leave the bridge disconnected unless FRAMEKIT_AUTO_CONNECT=1. Cannot be combined with --development.",
        jaDescription: "ネイティブ書き込みを無効にします。FRAMEKIT_AUTO_CONNECT=1 を指定した場合だけブリッジに接続します。--development と併用できません。",
      },
      {
        flag: "--development",
        description: "Build and connect the development Final Cut extension before starting.",
        jaDescription: "起動前に開発用 Final Cut 拡張をビルドして接続します。",
      },
    ],
    example: "framekit mcp --editor final-cut-live --headless",
    showInHelp: true,
  },
]);

export function formatCliHelp(commands: readonly CliCommandDefinition[] = CLI_COMMANDS): string {
  return [
    "Framekit local editor connection",
    "",
    ...commands.filter((command) => command.showInHelp).map((command) => `  ${command.usage}`),
    "",
    "Codex registration:",
    `  ${CLI_CODEX_REGISTRATION}`,
    "",
  ].join("\n");
}

const execFile = promisify(execFileCallback);
type StatusOutput = Pick<NodeJS.WriteStream, "write">;

export interface McpStartupDependencies {
  connectDevelopmentExtension?: (args: string[], output: StatusOutput) => Promise<ReturnType<FinalCutConnectionManager["getStatus"]>>;
  spawnChild?: typeof spawn;
  stderr?: StatusOutput;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--") argv.shift();
  const [command = "help", ...args] = argv;
  if (command === "export" && args[0] === "folder") {
    const { runFolderExport } = await import("./project-folder.js");
    await runFolderExport(args.slice(1));
    return;
  }
  if (command === "export" && args[0] === "fcpxml") {
    const { runFcpxmlExport } = await import("./export-fcpxml.js");
    await runFcpxmlExport(args.slice(1));
    return;
  }
  if (command === "connect") {
    await connectFinalCut(args);
    return;
  }
  if (command === "doctor") {
    if (args[0] === "dev") {
      await doctorDev(args.slice(1));
      return;
    }
    await doctorFinalCut(args);
    return;
  }
  if (command === "telemetry") {
    const { runTelemetryCommand } = await import("./telemetry.js");
    await runTelemetryCommand(args);
    return;
  }
  if (command === "mcp") {
    await runMcp(args);
    return;
  }
  printHelp();
  if (command !== "help") process.exitCode = 1;
}

async function connectFinalCut(
  args: string[],
  output: StatusOutput = process.stdout,
): Promise<ReturnType<FinalCutConnectionManager["getStatus"]>> {
  if (args[0] !== "finalcut") {
    throw new Error("Usage: framekit connect finalcut [--development] [--json]");
  }
  const development = args.includes("--development");
  const json = args.includes("--json");
  let extensionSourcePath = process.env.FRAMEKIT_EXTENSION_APP_PATH;
  if (development) {
    await buildDevelopmentExtension();
    extensionSourcePath = join("/tmp", "framekit-finalcut-derived/Build/Products/Debug/FramekitFinalCutWorkflow.app");
  }
  const manager = new FinalCutConnectionManager({
    extensionSourcePath,
    restartAfterInstall: true,
    installBeforeProbe: development,
  });
  const status = await manager.ensureConnected();
  printStatus(status, json, output);
  if (status.state !== "ready") process.exitCode = 1;
  return status;
}

async function doctorFinalCut(args: string[]): Promise<void> {
  if (args[0] !== "finalcut") throw new Error("Usage: framekit doctor finalcut [--json]");
  const status = await new FinalCutConnectionManager().ensureConnected();
  printStatus(status, args.includes("--json"));
  if (status.state !== "ready") process.exitCode = 1;
}

async function doctorDev(args: string[]): Promise<void> {
  let profile: DevDoctorProfile = "fixture";
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--json") {
      json = true;
      continue;
    }
    if (argument === "--profile") {
      const value = args[index + 1];
      if (value !== "fixture" && value !== "headless" && value !== "native") {
        throw new Error("Usage: framekit doctor dev [--profile fixture|headless|native] [--json]");
      }
      profile = value;
      index += 1;
      continue;
    }
    throw new Error("Usage: framekit doctor dev [--profile fixture|headless|native] [--json]");
  }

  const report = await collectDevDoctorReport({ profile, rootDirectory: repoRoot() });
  printDevDoctorReport(report, json);
  if (!report.ready) process.exitCode = 1;
}

export async function runMcp(args: string[], dependencies: McpStartupDependencies = {}): Promise<void> {
  const editorIndex = args.indexOf("--editor");
  const editor = editorIndex >= 0 ? args[editorIndex + 1] : "final-cut-live";
  const headless = args.includes("--headless");
  const development = args.includes("--development");
  if (editor !== "final-cut-live" && editor !== "fixture") {
    throw new Error("Usage: framekit mcp [--editor final-cut-live|fixture] [--headless] [--development]");
  }
  if (headless && editor !== "final-cut-live") {
    throw new Error("Usage: --headless is only supported with --editor final-cut-live");
  }
  if (headless && development) {
    throw new Error("Usage: --headless cannot be combined with --development");
  }
  if (development && editor !== "final-cut-live") {
    throw new Error("Usage: --development is only supported with --editor final-cut-live");
  }
  if (development) {
    const connect = dependencies.connectDevelopmentExtension ?? connectFinalCut;
    const status = await connect(["finalcut", "--development", "--json"], dependencies.stderr ?? process.stderr);
    if (status.state !== "ready") return;
  }
  const root = repoRoot();
  const compiled = fileURLToPath(import.meta.url).endsWith(".js");
  const entrypoint = join(root, `apps/mcp-server/src/main.${compiled ? "js" : "ts"}`);
  const child = (dependencies.spawnChild ?? spawn)(process.execPath, [...(compiled ? [] : ["--import", "tsx"]), entrypoint], {
    stdio: "inherit",
    env: {
      ...process.env,
      FRAMEKIT_EDITOR: editor,
      ...(development ? { FRAMEKIT_REQUIRE_BUILD_ALIGNMENT: "1" } : {}),
      ...(headless
        ? {
            FRAMEKIT_FINAL_CUT_HEADLESS: "1",
            FRAMEKIT_FINAL_CUT_NATIVE_WRITES: "0",
            FRAMEKIT_AUTO_CONNECT: process.env.FRAMEKIT_AUTO_CONNECT === "1" ? "1" : "0",
          }
        : {}),
    },
  });
  await new Promise<void>((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0);
      resolvePromise();
    });
  });
}

async function buildDevelopmentExtension(): Promise<void> {
  const buildScript = join(repoRoot(), "adapters/final-cut/swift-bridge/FinalCutWorkflowExtension/build.sh");
  await access(buildScript);
  await execFile("bash", [buildScript], { cwd: repoRoot(), maxBuffer: 10 * 1024 * 1024 });
}

function repoRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "../../..");
}

function printStatus(
  status: ReturnType<FinalCutConnectionManager["getStatus"]>,
  json: boolean,
  output: StatusOutput = process.stdout,
): void {
  if (json) {
    output.write(`${JSON.stringify(status)}\n`);
    return;
  }
  output.write(`Framekit Final Cut: ${status.state}\n`);
  output.write(`Final Cut detected: ${status.editorDetected ? "yes" : "no"}\n`);
  output.write(`Extension: ${status.extensionInstalled ? status.extensionPath : "not installed"}\n`);
  output.write(`Socket: ${status.socketPath}\n`);
  if (status.identity) output.write(`Editor: ${status.identity.name} (${status.identity.backend})\n`);
  if (status.lastError) output.write(`Reason: ${status.lastError.code}: ${status.lastError.message}\n`);
}

function printDevDoctorReport(report: DevDoctorReport, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }
  process.stdout.write(`Framekit development profile ${report.profile}: ${report.ready ? "ready" : "needs attention"}\n`);
  for (const check of report.checks) {
    const status = check.status === "pass" ? "OK" : check.status === "unavailable" ? "OPTIONAL" : "MISSING";
    process.stdout.write(`${status} ${check.name}: ${check.message}\n`);
  }
}

function printHelp(): void {
  process.stdout.write(formatCliHelp());
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  void main().catch((error) => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  });
}
