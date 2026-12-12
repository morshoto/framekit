import { homedir } from "node:os";
import { join } from "node:path";
import {
  STAR_PROMPT_POLICY,
  StarPromptStore,
  type StarPromptDismissalControl,
  type StarPromptOperationEvent,
} from "@framekit/runtime";

export type { StarPromptDismissalControl } from "@framekit/runtime";

export interface InteractiveStarPrompt {
  readonly message: string;
  readonly repositoryUrl: string;
}

interface InteractiveStarPromptOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now?: () => string;
  readonly present: (prompt: InteractiveStarPrompt) => Promise<StarPromptDismissalControl | undefined>;
}

/** Creates one optional completion callback for a standalone interactive workflow. */
export function createInteractiveStarPromptWorkflow({
  env,
  now = () => new Date().toISOString(),
  present,
}: InteractiveStarPromptOptions) {
  let finished: Promise<void> | undefined;
  return (operation: StarPromptOperationEvent, inApprovalFlow = false): Promise<void> => {
    finished ??= offer(operation, inApprovalFlow).catch(() => undefined);
    return finished;
  };

  async function offer(operation: StarPromptOperationEvent, inApprovalFlow: boolean): Promise<void> {
    const policy = STAR_PROMPT_POLICY;
    const store = new StarPromptStore(env[policy.storage.stateDirEnvVar] ?? join(homedir(), policy.storage.defaultRelativeDir));
    const reservation = await store.recordCompletion({
      operation, now: now(), afterSuccess: true, inApprovalFlow,
      surface: "cli_interactive_tty", env,
    });
    if (!reservation) return;

    const preference = await present({ message: policy.promptCopy, repositoryUrl: policy.repositoryUrl });
    if (preference) await store.dismiss(reservation, preference, now());
  }
}
