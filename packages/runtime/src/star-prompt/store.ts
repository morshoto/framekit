import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  STAR_PROMPT_POLICY,
  STAR_PROMPT_SCHEMA_VERSION,
  evaluateStarPromptEligibility,
  getStarPromptContextOmission,
  isFreshStarPromptStatus,
  isMeaningfulStarPromptOperation,
  validateStarPromptState,
  type StarPromptCachedGitHubStatus,
  type StarPromptDismissalControl,
  type StarPromptEvaluationContext,
  type StarPromptOperationEvent,
  type StarPromptState,
} from "./contract.js";

export interface StarPromptCompletion extends StarPromptEvaluationContext {
  readonly operation: StarPromptOperationEvent;
  /** Supply a result only when current permission and its identity binding can be verified. */
  readonly githubStatus?: StarPromptCachedGitHubStatus;
}

export interface StarPromptReservation {
  readonly promptCount: number;
  readonly promptedAt: string;
}

const storage = STAR_PROMPT_POLICY.storage;
const maxStateBytes = 4096;
const unknownStatus: StarPromptCachedGitHubStatus = {
  status: "unknown",
  checkedAt: null,
  authorizedCheckPermitted: false,
};

const emptyState: StarPromptState = {
  schemaVersion: STAR_PROMPT_SCHEMA_VERSION,
  firstSuccessAt: null,
  lastSuccessAt: null,
  successfulOperations: 0,
  successfulEditingOperations: 0,
  promptCount: 0,
  lastPromptedAt: null,
  preference: "none",
  lastDismissedAt: null,
  starStatus: unknownStatus,
};

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined | null)?.code === code;
}

function authorizedStatus(result: StarPromptCachedGitHubStatus | undefined, now: string): StarPromptCachedGitHubStatus {
  if (!result?.authorizedCheckPermitted) return unknownStatus;
  if (!isFreshStarPromptStatus(result.checkedAt, now)) {
    return { ...unknownStatus, authorizedCheckPermitted: true };
  }
  return { status: result.status, checkedAt: result.checkedAt, authorizedCheckPermitted: true };
}

/** Optional local persistence for a standalone workflow that owns terminal presentation. */
export class StarPromptStore {
  private readonly statePath: string;
  private readonly lockPath: string;

  constructor(private readonly directory: string) {
    this.statePath = join(directory, storage.stateFileName);
    this.lockPath = join(directory, storage.lockFileName);
  }

  async recordCompletion(completion: StarPromptCompletion): Promise<StarPromptReservation | undefined> {
    if (getStarPromptContextOmission(completion) || !isMeaningfulStarPromptOperation(completion.operation)) return;

    return this.withLock(async () => {
      const state = await this.read();
      if (state.lastSuccessAt !== null && Date.parse(completion.now) < Date.parse(state.lastSuccessAt)) return;
      const updated: StarPromptState = {
        ...state,
        firstSuccessAt: state.firstSuccessAt ?? completion.now,
        lastSuccessAt: completion.now,
        successfulOperations: state.successfulOperations + 1,
        successfulEditingOperations: state.successfulEditingOperations + Number(completion.operation.kind === "edit_executed"),
        starStatus: authorizedStatus(completion.githubStatus, completion.now),
      };
      if (!evaluateStarPromptEligibility(updated, completion).eligible) {
        await this.write(updated);
        return;
      }
      const reservation = { promptCount: updated.promptCount + 1, promptedAt: completion.now };
      await this.write({
        ...updated,
        promptCount: reservation.promptCount,
        lastPromptedAt: reservation.promptedAt,
        preference: "none",
        lastDismissedAt: null,
      });
      return reservation;
    });
  }

  async dismiss(reservation: StarPromptReservation, choice: StarPromptDismissalControl, now: string): Promise<boolean> {
    if (!STAR_PROMPT_POLICY.presentation.dismissalControls.includes(choice)) return false;
    const stored = await this.withLock(async () => {
      const state = await this.read();
      if (
        state.promptCount !== reservation.promptCount ||
        state.lastPromptedAt !== reservation.promptedAt ||
        state.lastDismissedAt !== null ||
        Date.parse(now) < Date.parse(reservation.promptedAt)
      ) return false;
      await this.write({ ...state, preference: choice, lastDismissedAt: now });
      return true;
    });
    return stored === true;
  }

  private async withLock<T>(update: () => Promise<T>): Promise<T | undefined> {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const directory = await lstat(this.directory);
      if (!directory.isDirectory() || (process.getuid && (
        directory.uid !== process.getuid() || (directory.mode & 0o022) !== 0
      ))) return;

      const lock = await this.acquireLock();
      if (!lock) return;
      try {
        return await update();
      } finally {
        try {
          await unlink(this.lockPath);
        } finally {
          await lock.close();
        }
      }
    } catch {
      // Prompt state files are optional and cannot change the workflow result.
      return undefined;
    }
  }

  private async acquireLock(): Promise<FileHandle | undefined> {
    const deadline = performance.now() + storage.maxLockWaitMs;
    do {
      try {
        return await open(this.lockPath, "wx", 0o600);
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      // An old marker cannot prove that its owner has stopped. Never steal it.
      const remaining = deadline - performance.now();
      if (remaining <= 0) return;
      await setTimeout(Math.min(storage.lockRetryMs, remaining));
    } while (performance.now() < deadline);
  }

  private async read(): Promise<StarPromptState> {
    let file: FileHandle;
    try {
      file = await open(this.statePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return emptyState;
      throw error;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxStateBytes || (process.getuid && (
        stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0
      ))) throw new Error("Invalid star prompt state file");
      const buffer = Buffer.alloc(maxStateBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > maxStateBytes) throw new Error("Star prompt state exceeds its size limit");
      const state: unknown = JSON.parse(buffer.toString("utf8", 0, length));
      if (!validateStarPromptState(state).valid) throw new Error("Invalid star prompt state");
      return state as StarPromptState;
    } finally {
      await file.close();
    }
  }

  private async write(state: StarPromptState): Promise<void> {
    if (!validateStarPromptState(state).valid) throw new Error("Invalid updated star prompt state");
    const temporary = join(this.directory, `.${storage.stateFileName}.${randomUUID()}.tmp`);
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(`${JSON.stringify(state)}\n`);
      } finally {
        await file.close();
      }
      await rename(temporary, this.statePath);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}
