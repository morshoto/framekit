import { VisualObservationService, type TimelineIr, type VisualObservationTarget } from "@framekit/runtime";
import { discoverSourceIntervals } from "./ffmpeg-source-discovery.js";

/** The host supplies both the reopened project and its current sharing decision. */
export function createLocalVisualObservationService(options: {
  directory: string;
  mediaId: string;
  loadTimeline(): Promise<Pick<TimelineIr, "project" | "revision" | "resources">>;
  access(projectId: string, mediaId: string): VisualObservationTarget["access"];
  discovery?: Parameters<typeof discoverSourceIntervals>[1];
}) {
  return new VisualObservationService({
    directory: options.directory,
    async load() {
      const { project, revision, resources } = await options.loadTimeline();
      const matches = resources.filter(resource => resource.id === options.mediaId);
      const resource = matches[0];
      const metadata = resource?.metadata;
      const time = metadata?.durationTime;
      if (matches.length !== 1 || resource?.sourceKind !== "local-file" || resource.mediaKind !== "video"
        || !resource.source || !resource.sourceDigest || metadata?.stillImage || !metadata?.streams.some(s => s.kind === "video")
        || !time || ![time.value, time.timescale].every(v => /^[1-9]\d*$/.test(v))) {
        throw new Error("VISUAL_INVALID: expected one registered local video");
      }
      return { projectId: project.id, revision, access: options.access(project.id, resource.id),
        source: { mediaId: resource.id, source: resource.source, sourceDigest: resource.sourceDigest,
          mediaKind: "video", duration: Number(time.value) / Number(time.timescale) } };
    },
    discover: source => discoverSourceIntervals(source, options.discovery),
  });
}
