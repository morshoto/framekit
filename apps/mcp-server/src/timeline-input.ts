import { z } from "zod/v4";
import type { HeadlessProjectEditCommand } from "@framekit/headless-application";
import type { TimelineIrEditOperation } from "@framekit/runtime";

export const rationalTimeSchema = z.object({
  value: z.string().regex(/^-?\d+$/),
  timescale: z.string().regex(/^\d+$/).refine((value) => Number(value) > 0),
});
export const timelineIrTextSchema = z.string().min(1).refine((value) => value.trim().length > 0, {
  message: "must not be blank",
});
export const timelineIrBindingSchema = z.object({
  provider: timelineIrTextSchema,
  kind: z.enum(["project", "sequence", "resource", "occurrence", "story-element"]),
  identity: timelineIrTextSchema,
}).strict();

const text = timelineIrTextSchema;
const time = rationalTimeSchema;
const track = z.number().int().nonnegative();
const transform = z.strictObject({
  scaleX: z.number(), scaleY: z.number(), positionX: z.number().optional(),
  positionY: z.number().optional(), rotationDegrees: z.number().optional(),
});
const font = z.strictObject({ family: text, style: text, postscriptName: text, digest: text });
const titleStyle = z.strictObject({
  fontSize: z.number(), color: text, backgroundColor: text.optional(), alignment: z.enum(["left", "center", "right"]).optional(),
});
const mediaId = text.describe("Copy resource.id returned by headless.media.register in this project. Never use resourceId.");
const timing = { startTime: time, durationTime: time };
const placement = z.strictObject({
  id: text, name: text, mediaId, ...timing, track,
  sourceStartTime: time.optional().describe("Source in-point. startTime is the timeline offset. Both are rational seconds."),
  role: z.enum(["video", "audio", "music", "title"]).optional(),
  nativeAudioRole: text.optional(), gainDb: z.number().optional(), fadeIn: z.number().optional(), fadeOut: z.number().optional(),
  enabled: z.boolean().optional(), transform: transform.optional(), attachedTo: text.optional(), binding: timelineIrBindingSchema.optional(),
});
const example = [{
  type: "insert-occurrence", occurrence: {
    id: "shot-1", name: "Shot 1", mediaId: "registered-media-id", track: 0,
    sourceStartTime: { value: "1", timescale: "1" },
    startTime: { value: "0", timescale: "1" }, durationTime: { value: "1", timescale: "1" },
  },
}] satisfies TimelineIrEditOperation[];

const operation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("insert-occurrence"), occurrence: placement, placement: z.enum(["append", "insert"]).optional() }),
  z.strictObject({ type: z.literal("rename-occurrence"), occurrenceId: text, name: text }),
  z.strictObject({ type: z.literal("trim-occurrence"), occurrenceId: text, sourceStartTime: time.optional(), durationTime: time }),
  z.strictObject({ type: z.literal("move-occurrence"), occurrenceId: text, startTime: time, track: track.optional() }),
  z.strictObject({ type: z.literal("split-occurrence"), occurrenceId: text, splitOffsetTime: time, newOccurrenceId: text }),
  z.strictObject({ type: z.literal("set-gain"), occurrenceId: text, gainDb: z.number() }),
  z.strictObject({ type: z.literal("set-transform"), occurrenceId: text, transform }),
  z.strictObject({ type: z.literal("remove-occurrence"), occurrenceId: text }),
  z.strictObject({ type: z.literal("add-marker"), marker: z.strictObject({ id: text, name: text, ...timing }) }),
  z.strictObject({ type: z.literal("add-title"), title: z.strictObject({
    id: text, text, ...timing, lane: z.number().int().positive(), font: font.optional(),
    style: titleStyle.partial().extend({ fontFamily: text.optional() }).optional(),
    position: z.strictObject({ x: z.number(), y: z.number() }).optional(),
  }) }),
  z.strictObject({ type: z.literal("remove-title"), titleId: text }),
  z.strictObject({ type: z.literal("add-transition"), transition: z.strictObject({
    id: text, kind: z.literal("cross-dissolve"), beforeOccurrenceId: text, afterOccurrenceId: text, durationTime: time,
  }) }),
  z.strictObject({ type: z.literal("remove-transition"), transitionId: text }),
  z.strictObject({ type: z.literal("set-brand-kit"), kit: z.strictObject({
    titleStyle, font: font.optional(), logo: z.strictObject({ mediaId, sourceDigest: text.optional(), transform }).optional(),
  }).nullable() }),
  z.strictObject({ type: z.literal("add-brand-logo"), id: text, attachedTo: text, track, ...timing, transform: transform.optional() }),
]);

export const headlessOperationsSchema: z.ZodType<HeadlessProjectEditCommand["operations"], unknown[]> = z.array(operation).meta({
  description: "Ordered Timeline IR operations. For each insert-occurrence use occurrence.mediaId from this project's headless.media.register result. Set occurrence.sourceStartTime to the reviewed source in-point for each shot. It defaults to zero. startTime places the shot on the timeline. Rational times are string value/timescale in seconds.",
  examples: [example],
});
