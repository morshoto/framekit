import { createInterface } from "node:readline";
import {
  createInteractiveStarPromptWorkflow,
  type InteractiveStarPrompt,
  type StarPromptDismissalControl,
} from "@framekit/headless-application";

interface CliStarPromptOptions {
  readonly json: boolean;
  readonly now?: () => string;
  readonly promptTimeoutMs?: number;
}

/** Create once per standalone workflow. Call after its terminal outcome and ordinary output. */
export function createCliStarPromptCompletion(
  options: CliStarPromptOptions,
): ReturnType<typeof createInteractiveStarPromptWorkflow> {
  const finish = createInteractiveStarPromptWorkflow({
    env: process.env,
    now: options.now,
    present: prompt => readPreference(prompt, options.promptTimeoutMs ?? 10_000),
  });
  return (operation, inApprovalFlow) => {
    const { stdin, stdout } = process;
    if (
      options.json || !stdin.isTTY || !stdout.isTTY || stdin.isRaw ||
      !stdin.readable || !stdout.writable || process.exitCode
    ) return Promise.resolve();
    return finish(operation, inApprovalFlow);
  };
}

function readPreference(
  prompt: InteractiveStarPrompt,
  waitMs: number,
): Promise<StarPromptDismissalControl | undefined> {
  const { stdin, stdout } = process;
  const terminal = createInterface({ input: stdin, output: stdout, terminal: true });
  const question = [
    "",
    prompt.message,
    prompt.repositoryUrl,
    "1. Maybe later",
    "2. Don't ask again",
    "3. Already starred",
    "Choice: ",
  ].join("\n");

  return new Promise(resolve => {
    let choice: StarPromptDismissalControl | undefined;
    const close = () => terminal.close();
    const onKeypress = (_text: string | undefined, key: { name?: string }) => {
      if (key.name === "escape") close();
    };
    const timeout = setTimeout(close, waitMs);
    terminal.once("close", () => {
      clearTimeout(timeout);
      stdin.off("keypress", onKeypress);
      stdout.off("error", close);
      resolve(choice);
    });
    terminal.once("SIGINT", close);
    terminal.once("error", close);
    stdout.once("error", close);
    stdin.on("keypress", onKeypress);
    terminal.question(question, answer => {
      switch (answer.trim()) {
        case "1": choice = "maybe_later"; break;
        case "2": choice = "dont_ask_again"; break;
        case "3": choice = "already_starred"; break;
      }
      close();
    });
  });
}
