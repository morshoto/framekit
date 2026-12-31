import { reviewFieldHint, reviewContextRecovery } from "./frame-review-guidance.js";
import { z } from "zod/v4";

export function formatInputError(issues: z.core.$ZodIssue[], args: unknown): string {
  const formatIssue = (issue: z.core.$ZodIssue, prefix: PropertyKey[] = []): string => {
    const path = [...prefix, ...issue.path];
    const field = path.length ? path.map(String).join(" ") : "arguments";
    if (path.includes("operations") && (path.includes("occurrence") || path.includes("logo"))) {
      const location = path.map((key, i) => typeof key === "number" ? `[${key}]` : (i ? "." : "") + String(key)).join("");
      if ((path.at(-1) === "occurrence" || path.at(-1) === "logo") && issue.code === "unrecognized_keys" && issue.keys.includes("resourceId")) {
        return `${location} contains unsupported fields: ${issue.keys.join(", ")}. Remove resourceId. Set ${location}.mediaId to the resource.id returned by headless.media.register.`;
      }
      if (path.at(-2) === "logo" && path.at(-1) === "sourceDigest") {
        return `${location} must match resource.sourceDigest from headless.media.register for this still image.`;
      }
      if ((path.at(-2) === "occurrence" || path.at(-2) === "logo") && path.at(-1) === "mediaId") {
        return `${location} must be the registered resource.id returned by headless.media.register for this project. Do not use resourceId.`;
      }
    }
    if (issue.code === "invalid_union") {
      const alternatives = issue.errors.map((branch) => branch.map((nested) => formatIssue(nested, path)).join("; "));
      return `${field} must satisfy one of: ${[...new Set(alternatives)].map((alternative) => `(${alternative})`).join(" or ")}`;
    }
    if (issue.path.at(-1) === "approved" && issue.code === "invalid_value") {
      return "execute requires approved: true after a preview";
    }
    if (issue.path.at(-1) === "planDigest" && issue.code === "invalid_format") {
      return "planDigest must be a 64-character lowercase hexadecimal digest";
    }
    const value = path.reduce<unknown>((current, key) => current && typeof current === "object" ? (current as Record<PropertyKey, unknown>)[key] : undefined, args);
    if (path.length === 1 && path[0] === "timeline" && issue.code === "invalid_type") {
      const structure = "object with schemaVersion: 1, project: { id, name }, sequence: { id, name, durationTime, frameDuration, occurrences, storyElements, markers, captions }, resources, and revision: { id, sequence, timestamp }";
      return value === undefined
        ? `timeline is required (${structure})`
        : `timeline must be an ${structure}`;
    }
    if (issue.code === "invalid_type" && value === undefined) return `${field} is required`;
    if (issue.code === "too_small" && issue.origin === "number") {
      return `${field} must be ${issue.inclusive ? "at least" : "greater than"} ${issue.minimum}`;
    }
    if (issue.code === "too_small" && (issue.origin === "string" || issue.origin === "array")) {
      return `${field} must contain at least ${issue.minimum} ${issue.origin === "string" ? "character(s)" : "item(s)"}`;
    }
    if (issue.code === "invalid_type") return `${field} must be ${issue.expected}`;
    if (issue.code === "invalid_value") return `${field} must be one of ${issue.values.map(String).join(", ")}`;
    if (issue.code === "unrecognized_keys") return `${field} contains unsupported fields: ${issue.keys.join(", ")}`;
    if (issue.code === "custom" && issue.message !== "Invalid input") return `${field}: ${issue.message}`;
    return `${field} is invalid; check the tool's input requirements`;
  };
  const messages = issues.map((issue) => {
    const hint = reviewFieldHint(issue.path);
    if (!hint) return formatIssue(issue);
    const detail = issue.code === "invalid_union" ? `${issue.path.join(" ")} is invalid` : formatIssue(issue);
    return `${detail}. ${hint}`;
  });
  if (issues.some(({ path, code }) => code === "invalid_type" && path.length === 2 && path[0] === "frameReview"
    && ["expectedRevision", "mediaId", "actions"].includes(String(path[1])))) {
    messages.push(reviewContextRecovery);
  }
  return `INPUT_INVALID: ${messages.join("; ")}`;
}
