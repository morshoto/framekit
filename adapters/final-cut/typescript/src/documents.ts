/** FCPXML document processing. Importing this entrypoint never connects to an editor. */
export * from "./fcpxml.js";
export * from "./timeline-ir-fcpxml.js";
export * from "./fcpxml-interchange-subset.js";
export * from "./fcpxml-reconciliation.js";

// The document API lets an installed consumer reopen verified revisions
// without importing private package paths or starting an editor session.
export {
  FileInterchangeRevisionStore,
  InterchangeRevisionError,
  buildInterchangeSelectionReference,
  buildInterchangeSubsetManifest,
  verifyLocalMediaSource,
  type InterchangeRevisionStore,
  type InterchangeSubsetManifestInput,
  type InterchangeSelectionReferenceInput,
  type MediaSourceIdentity,
  type PublishInterchangeRevisionRequest,
  type StoredInterchangeRevision,
} from "@framekit/runtime";

export {
  canonicalFilePath,
  destinationTimelineDigest,
  validateDestinationFcpxml,
  type DestinationManifest,
  type DestinationObservation,
  type DestinationValidationInput,
} from "./destination-fcpxml.js";
export { observeDestinationFcpxml } from "./destination-observation.js";
