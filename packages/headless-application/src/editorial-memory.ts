import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  JsonSemanticMediaIndexStore, LocalMediaRegistrar, resolveScenes,
  sameMediaSourceIdentity, visualMiss, visualDigest, identifiedVisualProvider,
  type CreativeBriefStore, type FramekitProjectDocument, type LocalMediaMetadataProbe, type MediaUnderstanding,
  type ProjectSnapshot, type ProjectStore, type TimelineIr, type VisualAnalyzer, type SemanticMediaIndexStore,
} from "@framekit/runtime";
import type { CreativeBriefTarget } from "./creative-brief-service.js";
import type { HeadlessProjectService } from "./headless-projects.js";

type Scope = CreativeBriefTarget & { treatmentId: string };
type Choice = { author: string; rationale: string; origin: "explicit" | "inferred"; references?: string[] } & (
  | { kind: "direction"; value: string }
  | { kind: "preference"; key: string; value: string }
  | { kind: "shot"; occurrenceId: string; evidenceId: string; value: "select" | "reject" }
);
type Brief = { id: string; version: number; digest: string; state: string } | null;
type Decision = Choice & {
  id: string; treatmentId: string; revision: TimelineIr["revision"]; brief: Brief;
  supersedes?: string; occurrenceDigest?: string; mediaId?: string; recordedAt: string;
};
interface Journal {
  version: 1; projectId: string; sequenceId: string; generation: number; history: Decision[];
}
interface Evidence {
  mediaId: string; reason: string; evidenceId?: string; unavailable?: string;
  scenes?: NonNullable<MediaUnderstanding["visual"]>["scenes"];
}
interface Options {
  directory: string;
  projects: Pick<HeadlessProjectService, "withProjectLock">;
  briefStore(projectId: string): CreativeBriefStore;
  probe: LocalMediaMetadataProbe;
  visual?: VisualAnalyzer;
  snapshot(timeline: TimelineIr): ProjectSnapshot;
  analyze(index: SemanticMediaIndexStore, snapshot: ProjectSnapshot, mediaId: string): Promise<MediaUnderstanding>;
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function readJournal(path: string, target: CreativeBriefTarget): Promise<Journal> {
  const { projectId, sequenceId } = target;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 8_388_608) throw new Error();
    const { journal, checksum } = JSON.parse(await readFile(path, "utf8"));
    if (journal.version !== 1 || journal.projectId !== projectId || journal.sequenceId !== sequenceId
      || !Array.isArray(journal.history) || checksum !== digest(journal)) throw new Error();
    return journal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("MEMORY_CORRUPT: invalid project decision history");
    return { version: 1, projectId, sequenceId, generation: 0, history: [] };
  }
}

async function publish(path: string, journal: Journal) {
  journal.generation++;
  const content = JSON.stringify({ journal, checksum: digest(journal) });
  if (Buffer.byteLength(content) > 8_388_608) throw new Error("MEMORY_FULL: forget obsolete decisions first");
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function subject(choice: Choice) {
  return choice.kind === "shot" ? "shot:" + choice.occurrenceId
    : choice.kind === "preference" ? "preference:" + choice.key : "direction";
}

function active(history: Decision[]) {
  const replaced = new Set(history.map(item => item.supersedes));
  return history.filter(item => !replaced.has(item.id));
}

function binding(project: FramekitProjectDocument, occurrenceId: string) {
  const clip = project.timeline.sequence.occurrences.find(item => item.id === occurrenceId);
  if (!clip?.mediaId || clip.enabled === false) return;
  const scenes = resolveScenes(project, { occurrenceId });
  return { clip, sceneIds: scenes.matches.map(item => item.sceneId), occurrenceDigest: digest([clip, scenes.matches]) };
}

function assess(project: FramekitProjectDocument, brief: Brief, history: Decision[], evidence: Evidence[]) {
  const current: Decision[] = [];
  const reconsider: { id: string; reason: string }[] = [];
  for (const item of active(history)) {
    let reason: string | undefined;
    if (!isDeepStrictEqual(item.brief, brief)) reason = "brief-changed";
    else if (!isDeepStrictEqual(item.revision, project.timeline.revision)) reason = "revision-changed";
    else if (item.kind === "shot") {
      const source = evidence.find(entry => entry.mediaId === item.mediaId);
      if (source?.unavailable) reason = source.unavailable;
      else if (item.occurrenceDigest !== binding(project, item.occurrenceId)?.occurrenceDigest) reason = "occurrence-changed";
      else if (source?.evidenceId !== item.evidenceId) reason = "evidence-changed";
    }
    if (reason) reconsider.push({ id: item.id, reason });
    else current.push(item);
  }
  const conflicts: { subject: string; ids: string[] }[] = [];
  const explicit = current.filter(item => item.origin === "explicit");
  for (const key of new Set(explicit.map(subject))) {
    const group = explicit.filter(item => subject(item) === key);
    if (new Set(group.map(item => item.value)).size > 1) conflicts.push({ subject: key, ids: group.map(item => item.id) });
  }
  const usable = explicit.filter(item => !conflicts.some(conflict => conflict.subject === subject(item)));
  const shots = project.timeline.sequence.occurrences.flatMap(clip => {
    const source = evidence.find(item => item.mediaId === clip.mediaId);
    if (!source?.evidenceId || source.unavailable || clip.enabled === false
      || conflicts.some(item => item.subject === "shot:" + clip.id)) return [];
    const choice = usable.find(item => item.kind === "shot" && item.occurrenceId === clip.id);
    if (choice?.value === "reject") return [];
    return [{ occurrenceId: clip.id, mediaId: clip.mediaId, sceneIds: binding(project, clip.id)!.sceneIds,
      evidenceId: source.evidenceId, priority: choice ? "selected" : "eligible", decisionId: choice?.id }];
  }).sort((a,b) => Number(b.priority === "selected") - Number(a.priority === "selected"));
  return { shots, evidence, reconsider, conflicts, direction: usable.find(item => item.kind === "direction"),
    explicitPreferences: usable.filter(item => item.kind === "preference"),
    inferredPreferences: current.filter(item => item.kind === "preference" && item.origin === "inferred"),
    rejected: usable.filter(item => item.kind === "shot" && item.value === "reject"),
    notice: "Advisory shortlist only. Clarify conflicts and obtain a fresh approved preview for any edit." };
}

function missReason(entry: MediaUnderstanding, visual: VisualAnalyzer, revision: TimelineIr["revision"]) {
  const miss = visualMiss(entry, { visualAnalyzer: visual }, revision);
  if (!miss) return "verified-reuse";
  const saved = entry.analysis.find(item => item.capability === "visual")?.provenance?.analyzer;
  const current = visual.descriptor;
  if (identifiedVisualProvider(saved) && identifiedVisualProvider(current)) {
    for (const key of ["id","provider","version","model","samplingPolicy","configurationDigest","schemaVersion"] as const) {
      if (saved[key] !== current[key]) return "provider-" + key + "-changed";
    }
  }
  for (const key of ["id","sequence","timestamp"] as const) {
    if (entry.analysisRevision[key] !== revision[key]) return "revision-" + key + "-changed";
  }
  return miss === "unverified-evidence" ? "digest-or-coverage-invalid" : miss;
}

export class EditorialMemoryService {
  constructor(private readonly options: Options) {}

  private async brief(projectId: string): Promise<Brief> {
    try {
      const record = await this.options.briefStore(projectId).read(projectId);
      return { id: record.brief.id, version: record.brief.version, digest: record.digest, state: record.state };
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("BRIEF_NOT_FOUND:")) return null;
      throw error;
    }
  }

  private async evidence(project: FramekitProjectDocument, locked: ProjectStore, index: SemanticMediaIndexStore, refresh: boolean) {
    const { visual } = this.options;
    const registrar = new LocalMediaRegistrar(locked, this.options.probe);
    const sources = await registrar.inspect(project);
    const snapshot = this.options.snapshot(project.timeline);
    const cached = await index.list();
    const evidence: Evidence[] = [];
    for (const media of snapshot.media) {
      const mediaId = media.mediaId;
      const status = sources.find(item => item.id === mediaId);
      if (!status || media.mediaKind !== "video") continue;
      if (status.status === "missing" || !visual) {
        const reason = status.status === "missing" ? "source-missing" : "provider-unavailable";
        evidence.push({ mediaId, reason, unavailable: reason });
        continue;
      }
      // Analyze changed bytes separately, but never authorize their placement or modify registration.
      const replaced = status.status === "changed";
      if (replaced) {
        media.sourceDigest = status.actualDigest;
        const metadata = await this.options.probe.probe(media.source);
        media.duration = Number(metadata.durationTime.value) / Number(metadata.durationTime.timescale);
      }
      const prior = cached.find(item => item.mediaId === mediaId);
      const reason = !prior ? "cold" : !sameMediaSourceIdentity(prior.sourceIdentity, media) ? "source-changed"
        : missReason(prior, visual, snapshot.revision);
      const entry = reason === "verified-reuse" ? prior : refresh ? await this.options.analyze(index, snapshot, mediaId) : undefined;
      const evidenceId = entry && !visualMiss(entry, { visualAnalyzer: visual }, snapshot.revision) ? visualDigest(entry) : undefined;
      evidence.push({ mediaId, reason, ...(replaced ? { unavailable: "source-changed" }
        : evidenceId ? { evidenceId, scenes: entry?.visual?.scenes } : { unavailable: entry?.analysis.find(a => a.capability === "visual")?.outcome ?? "unverified" }) });
    }
    if (!isDeepStrictEqual(sources, await registrar.inspect(project))) throw new Error("MEMORY_STALE: sources changed during planning");
    return evidence;
  }

  private async access<T>(target: CreativeBriefTarget, run: (context: {
    journal: Journal; project: FramekitProjectDocument; brief: Brief; path: string;
    evidence: (refresh: boolean) => Promise<Evidence[]>; verify: () => Promise<void>;
  }) => Promise<T>) {
    return this.options.projects.withProjectLock(target.projectId, async locked => {
      const project = await locked.load();
      const { projectId, sequenceId } = target;
      if (project.timeline.project.id !== projectId || project.timeline.sequence.id !== sequenceId
        || !isDeepStrictEqual(project.timeline.revision, target.expectedRevision)) throw new Error("MEMORY_STALE: inspect the current project revision");
      const folder = join(this.options.directory, createHash("sha256").update(projectId).digest("hex"));
      for (const directory of [this.options.directory, folder]) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const info = await lstat(directory);
        if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
          throw new Error("MEMORY_INVALID: expected a private project directory");
        }
      }
      const path = join(folder, "history.json");
      const journal = await readJournal(path, target);
      const brief = await this.brief(projectId);
      const verify = async () => {
        if (!isDeepStrictEqual(brief, await this.brief(projectId)) || !isDeepStrictEqual(project, await locked.load())) {
          throw new Error("MEMORY_STALE: project or brief changed");
        }
      };
      const evidence = async (refresh: boolean) => {
        const file = join(folder, "visual.json");
        const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("MEMORY_INVALID: unsafe evidence file");
        return this.evidence(project, locked, new JsonSemanticMediaIndexStore(file), refresh);
      };
      return run({ journal, brief, project, path, verify, evidence });
    });
  }

  inspect(target: CreativeBriefTarget & { treatmentId?: string }) {
    return this.access(target, async ({ journal, brief, project }) => this.view(journal, brief, project, target.treatmentId));
  }

  private view(journal: Journal, brief: Brief, project: FramekitProjectDocument, treatmentId?: string) {
    const history = journal.history.filter(item => !treatmentId || item.treatmentId === treatmentId);
    const directions = active(history).filter(item => item.kind === "direction" && item.origin === "explicit"
      && isDeepStrictEqual(item.brief, brief) && isDeepStrictEqual(item.revision, project.timeline.revision));
    const latest = directions.at(-1);
    const ambiguous = directions.some(item => item.treatmentId === latest?.treatmentId && item.value !== latest.value);
    return { digest: digest([journal, brief, project.timeline.revision]), brief, history,
      selectedTreatmentId: ambiguous ? undefined : latest?.treatmentId };
  }

  plan(target: Scope) {
    return this.access(target, async ({ journal, brief, project, evidence, verify }) => {
      const view = this.view(journal, brief, project, target.treatmentId);
      const result = assess(project, brief, view.history, await evidence(true));
      await verify();
      return { ...view, ...result };
    });
  }

  record(input: Scope & { expectedDigest: string; decision: Choice; supersedes?: string }) {
    return this.access(input, async ({ journal, project, brief, path, evidence, verify }) => {
      const { treatmentId, decision, supersedes } = input;
      const view = this.view(journal, brief, project, treatmentId);
      if (view.digest !== input.expectedDigest) throw new Error("MEMORY_STALE: inspect decisions again");
      if (supersedes && !active(view.history).some(item => item.id === supersedes && subject(item) === subject(decision))) {
        throw new Error("MEMORY_INVALID: supersede an active decision for this treatment and subject");
      }
      const record: Decision = { ...decision, treatmentId, revision: project.timeline.revision,
        brief, id: randomUUID(), recordedAt: new Date().toISOString(), ...(supersedes ? { supersedes } : {}) };
      if (decision.kind === "shot") {
        const target = binding(project, decision.occurrenceId);
        const source = (await evidence(false)).find(item => item.mediaId === target?.clip.mediaId);
        if (!target || !source?.evidenceId || source.evidenceId !== decision.evidenceId) {
          throw new Error("MEMORY_STALE: plan again for current occurrence evidence");
        }
        record.occurrenceDigest = target.occurrenceDigest;
        record.mediaId = target.clip.mediaId;
      }
      journal.history.push(record);
      await verify();
      await publish(path, journal);
      return { ...this.view(journal, brief, project, treatmentId), record };
    });
  }

  forget(input: Scope & { expectedDigest: string; decisionId: string }) {
    return this.access(input, async ({ journal, project, brief, path, verify }) => {
      const view = this.view(journal, brief, project, input.treatmentId);
      if (view.digest !== input.expectedDigest) throw new Error("MEMORY_STALE: inspect decisions again");
      let item = active(view.history).find(entry => entry.id === input.decisionId);
      if (!item) throw new Error("MEMORY_INVALID: choose an active decision in this treatment");
      // Erase the whole correction chain so an older choice cannot become active again.
      const removed = new Set<string>();
      while (item && !removed.has(item.id)) {
        removed.add(item.id);
        const previous: string | undefined = item.supersedes;
        item = view.history.find(entry => entry.id === previous);
      }
      journal.history = journal.history.filter(entry => !removed.has(entry.id));
      await verify();
      await publish(path, journal);
      return this.view(journal, brief, project, input.treatmentId);
    });
  }
}
