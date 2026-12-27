import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod/v4";
import { assessBuildAlignment } from "./build-alignment.js";
import { recoveryBlocked } from "./fresh-project-readiness.js";
import type { McpServerOptions } from "./server.js";
import { FRAMEKIT_BUILD_FINGERPRINT, type FramekitBuildFingerprint } from "./version.js";
import { step } from "./workflow-capabilities.js";

const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const supported = z.enum(["final-cut", "mp4-fcpxml", "mp4"]);
const preference = z.object({ destination: identifier }).strict();
export const deliveryInput = z.union([
  z.object({
    action: z.literal("inspect").optional(),
    destination: identifier.optional().describe("One request only. Overrides the project and user defaults."),
    projectDestination: identifier.optional().describe("Pass the current project's destination setting when present."),
  }).strict(),
  z.object({ action: z.literal("change"), destination: supported,
    remember: z.boolean().optional().describe("Persist only when explicitly requested. Otherwise change this session only.") }).strict(),
  z.object({ action: z.literal("reset") }).strict(),
]).meta({ examples: [
  {},
  { action: "change", destination: "final-cut", remember: true },
  { destination: "mp4", projectDestination: "mp4-fcpxml" },
  { action: "reset" },
] });

type Editor = { id: string; installed: boolean; running: boolean };
export interface DeliveryOptions {
  deliveryPreferencePath?: string;
  probeEditors?: () => Promise<Editor[]>;
  inspectDeliveryBuild?: () => Promise<FramekitBuildFingerprint | undefined>;
}

async function readCommand(command: string, args: string[]) {
  try {
    return (await promisify(execFile)(command, args, { timeout: 2000 })).stdout;
  } catch (error) {
    if (command.endsWith("/pgrep") && (error as { code?: number }).code === 1) return "";
    throw error;
  }
}

export async function probeEditors(platform = process.platform, read = readCommand,
  exists = async (path: string) => stat(path).then(info => info.isFile(), () => false)): Promise<Editor[]> {
  if (platform !== "darwin") return [];
  const indexed = await read("/usr/bin/mdfind", ["kMDItemCFBundleIdentifier == 'com.apple.FinalCut'"]).catch(() => "");
  const paths = ["/Applications/Final Cut Pro.app", join(homedir(), "Applications/Final Cut Pro.app"),
    ...indexed.split("\n").filter(path => path.endsWith(".app"))];
  const installed = (await Promise.all(paths.map(path => exists(join(path, "Contents/MacOS/Final Cut Pro"))))).some(Boolean);
  const running = !!(await read("/usr/bin/pgrep", ["-x", "Final Cut Pro"])).trim();
  return [{ id: "final-cut", installed: installed || running, running }];
}

async function load(path?: string) {
  if (!path) return;
  try {
    return preference.parse(JSON.parse(await readFile(path, "utf8"))).destination;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
}

async function save(path: string, destination: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify({ destination }), { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

const choices = [
  { destination: "final-cut", requestedOutputs: ["fcpxml", "openAutomatically", "verifyEditableTimeline"] },
  { destination: "mp4-fcpxml", requestedOutputs: ["mp4", "fcpxml"] },
  { destination: "mp4", requestedOutputs: ["mp4"] },
];

async function inspectEditor(editor: Editor, options: McpServerOptions, checkBuild: boolean) {
  let compatible: boolean | null = null;
  async function check() {
    if (editor.id !== "final-cut") return step("blocked", "unsupportedAdapter", "Choose a supported destination.");
    if (!editor.installed) return step("blocked", "notInstalled", "Install Final Cut Pro or explicitly change destination.");
    if (!editor.running) return step("blocked", "notRunning", "Obtain permission to open Final Cut Pro, then inspect again.");
    if (!checkBuild) return step("unknown", "notProbed", "Inspect connection.delivery with Final Cut selected to check the extension.");
    if (await recoveryBlocked(options)) return step("blocked", "retainedOperation", "Inspect native recovery evidence before any live probe.");
    if (options.processMode !== "headed") return step("blocked", "headedRequired", "Configure a headed Final Cut server.");
    const consoleState = await options.inspectConsole?.().catch(() => "unknown");
    if (consoleState !== "unlocked") return step(consoleState === "locked" ? "blocked" : "unknown", "console", "Confirm the console is unlocked.");
    const build = await options.inspectDeliveryBuild?.().catch(() => undefined);
    const alignment = assessBuildAlignment(options.buildFingerprint ?? FRAMEKIT_BUILD_FINGERPRINT, build, options.validationCommit);
    if (alignment.status === "missing") return step("unknown", "loadedBuild", "Check the loaded Workflow Extension build.");
    compatible = alignment.status === "matched";
    if (!compatible) return step("blocked", "loadedBuild", "Load the matching Workflow Extension and inspect again.");
    const provider = options.projectPublisher?.inspectReadiness?.();
    if (!provider?.available || !provider.targetBindingAvailable || !options.canonicalRecovery) {
      return step("blocked", provider?.reasons[0]?.code ?? "providerUnavailable", "Check headed publishing, recovery and target binding.");
    }
    return step("ready", "eligibleForPreflight", "Check editor.native.handoff.readiness with the target before preview and separate approval.");
  }
  const result = await check();
  return { ...editor, compatible, eligible: result.status === "ready", ...result };
}

export function deliveryResolver(options: McpServerOptions) {
  let session: string | undefined;
  const path = options.deliveryPreferencePath;
  return async (input: z.infer<typeof deliveryInput>) => {
    if (input.action === "reset") {
      if (path) await rm(path, { force: true });
      session = undefined;
    } else if (input.action === "change") {
      if (input.remember) {
        if (!path) throw Error("Delivery preferences are unavailable.");
        await save(path, input.destination);
        session = undefined;
      } else session = input.destination;
    }
    const saved = await load(path);
    const requested = "destination" in input ? input.destination : undefined;
    const project = "projectDestination" in input ? input.projectDestination : undefined;
    const origin = requested ? "explicit" : project ? "project" : session ? "session" : saved !== undefined ? "saved" : "detected";
    const selection = requested ?? project ?? session ?? saved;
    const checkBuild = selection === "final-cut" && (input.action === undefined || input.action === "inspect");
    const detected = await (options.probeEditors ?? probeEditors)().catch(() => null);
    const editors = await Promise.all((detected ?? []).map(editor => inspectEditor(editor, options, checkBuild)));
    const finalCut = editors.find(editor => editor.id === "final-cut");
    const invalid = origin === "saved" && saved === null;
    const ask = !selection && !invalid && finalCut?.installed;
    const destination = selection ?? (ask || invalid || !detected ? null : "mp4");
    const choice = choices.find(item => item.destination === destination);
    function readiness() {
      if (invalid) return step("blocked", "invalidPreference", "Reset or change the unreadable preference.");
      if (ask) return step("unknown", "choiceRequired", "Ask once, then call connection.delivery with action change and the chosen destination.");
      if (!detected && (!destination || destination === "final-cut")) return step("unknown", "probeUnavailable", "Retry discovery or choose local delivery.");
      if (!choice) return step("blocked", "unsupportedAdapter", "Choose a supported destination.");
      if (destination === "final-cut") return finalCut ?? step("blocked", "notInstalled", "Install Final Cut Pro or change destination.");
      return options.headlessProjects
        ? step("ready", "localAvailable", "Check workflow render and export prerequisites for the project.")
        : step("blocked", "projectsUnavailable", "Configure the headless project service.");
    }
    const { status, reason, nextAction } = readiness();
    return { advisory: true, destination, origin, savedDestination: saved, editors,
      available: destination === "final-cut" ? finalCut?.installed ?? false : !!choice && !!options.headlessProjects,
      resolved: status === "ready", readiness: status, reason, nextAction,
      requestedOutputs: choice?.requestedOutputs ?? [], ...(ask ? { choices } : {}) };
  };
}
