---
name: framekit
description: Produce reviewable videos from local media through Framekit, or inspect Final Cut Pro with explicit capability and native-edit safety boundaries.
---

# Framekit Video Production and Final Cut

Use this skill for a video or rough-cut request using local media, or when the
user asks to inspect or work with Final Cut Pro through Framekit MCP. For the
repeatable production run, follow the [Codex video production runbook](../../references/tests/codex-video-production-e2e.md).

If a required tool is missing, stop and ask the user to connect the Framekit MCP server before retrying.
Check the available tools again in a new session. Never substitute shell edits.

The plugin starts offline. It ships no native extension. Use the
headless workflow for rendered video and versioned FCPXML. Live inspection,
import, editing and native Undo remain unverified for this release.

## Headless video production

Before adding captions or titles, establish their intended appearance. Use the
user's stated preferences or an explicitly selected reference project or
visual; describe the evidence and propose placement, font, size, color,
background or outline, and wrapping. If the choice is unclear, ask the user.
Do not infer a subtitle style from an unrelated information card. Inspect an
existing Final Cut project only through available read capabilities, and do
not claim an unavailable style was observed. Present a representative image
when available and distinguish a mockup from a rendered timeline.

### Coffee walkthrough

> Cut my narrated grind and pour clips into a coffee reel, in that order.
> Show me the shots first. Save a review MP4 and editable FCPXML.

**Choose the destination first.** For local files, proceed offline. Use
`connection.status` for diagnostics. For an existing job, first pass the saved
`resume` from `artifact.publish.preview` alone to `editor.native.handoff.readiness`
before any connection or fresh check. Never infer a job from a name or prompt.
If the reference is incomplete, inspect the original job and stop.
For a new Final Cut project, first call `editor.native.handoff.readiness` with
`operation: "createFreshProject"` and the new absolute `targetLibraryPath`
on the intended headed server.
The installed plugin runs `--headless`. If blocked, quote the reasons and
confirm whether local files alone are useful before proceeding. A ready
connection alone cannot clear a blocker. For `FRAMEKIT_BUILD_ALIGNMENT_MISMATCH`:

> “Import is blocked. Save your work, load the matching Workflow Extension
> and fully restart Final Cut. I’ll check the running builds again before import.”

**Select the media.** Confirm the exact local paths if ambiguous. For an existing
project use `headless.project.open` then `headless.project.inspect` with
`projectId`. Use `headless.media.search` with `projectId` and `query` to reuse
matching registered sources. For a new cut from that footage, pass
`guided.sources` to `headless.rough-cut.preview` as
`{projectId, expectedRevision, queries}`. Use the full search revision and
one confirmed media ID per video. Check the returned discovery scope and shot
provenance. If the response gives `next.action`, stop for clarification.
Refresh stale revisions, ask which duplicate ID to use, and confirm missing
or inaccessible files before registering any newly authorized paths.
Never widen the search or connect to Final Cut for project footage.

**Review silent footage.** Guided previews analyze registered videos first.
Treat filename and whole-clip suggestions as unverified. Check missing actions,
coverage and limitations. For each source follow its `analysis[].review` call to
`rough-cut.plan` with `projectId` and `frameReview`. Repeat with `nextCursor` as
`cursor` until exhausted. Use `targetSeconds` without a cursor to resample gaps.
Respect local-only review. Never upload frames or guess what an unseen image shows.
Submit an `observation` using the issued page, source digest, frame ID and
exact frame ticks. Mark uncertainty as unknown. Use `replan: true`. Compare
`reviewedDurationSeconds` with the requested length before sending
`reviewProposal` with render settings to `headless.rough-cut.preview`.
Follow `storyboard.nextCursor` as `storyboardCursor` to review remaining shots
and titles. Only a separate explicit approval authorizes execution.

Use `editor.native.media.search` only when the user explicitly needs live Browser
identity and the native gates pass. Project IDs and filenames cannot replace
live handles or establish timeline occurrence identity.

For a new reel from unregistered files call `headless.project.create`
with fresh IDs and a current timestamp, for example:

```json
{"timeline":{
  "schemaVersion":1,"project":{"id":"coffee","name":"Coffee"},
  "sequence":{"id":"reel","name":"Morning brew","durationTime":{"value":"0","timescale":"1"},
    "frameDuration":{"value":"1","timescale":"30"},"occurrences":[],"storyElements":[],
    "markers":[],"captions":[],"titles":[],"transitions":[]},
  "resources":[],"revision":{"id":"coffee-0","sequence":0,"timestamp":"2026-01-01T00:00:00Z"}
}}
```

1. Take `projectId` and `sequenceId` from `timeline.project.id` and
   `timeline.sequence.id`. Call `headless.media.register` once per new clip with
   `projectId`, `sourcePath` and the full `timeline.revision` as `expectedRevision`.
   For the next registration use the returned `project.timeline.revision`. Keep
   `resource.id` as `mediaId` and retain `resource.sourceDigest`.
2. After all registrations, call `media.understand` with `projectId` and each
   `mediaId`. Report unavailable modalities. For narration mentioning both
   actions call `rough-cut.plan` with `projectId` and `query: "grind pour"`.
   The planner matches individual query terms and ranks speech by hits.
   Check every intended source appears. Show source ranges, confidence,
   rationale and speech/VAD evidence. For silent footage use frame review. Ask for revised intent if evidence is missing. Never invent ranges or evidence.
3. Preserve shot identities and evidence when applying the requested order.
   Include requested title/music `operations` and set
   `sourceAudioPolicy: "preserve-and-mix"` when requested.
   Call `headless.rough-cut.preview` with `projectId`, `sequenceId`, the returned
   `plan` and these output fields. Use approved absolute paths outside Framekit state
   and fresh export identifiers. On `HEADLESS_OUTPUT_COLLISION`, choose a
   separate output directory and preview again before approval. For MP4 only, omit `fcpxml`. Include FCPXML for
   a later native handoff.

```json
{
  "render":{"outputPath":"/exports/coffee.mp4","format":"mp4","width":1280,
    "height":720,"frameRate":{"value":"30","timescale":"1"}},
  "fcpxml":{"path":"/exports/coffee.fcpxml","target":{"provider":"final-cut",
    "libraryUid":"brew","eventUid":"morning","projectUid":"coffee",
    "sequenceUid":"reel","materialization":"versioned"}}
}
```

4. Review the storyboard (or disclose
   its absence), final timeline, audio, provenance and output settings.
   Obtain approval for that exact plan and preview. If anything changes,
   refresh the evidence and preview for new approval.
5. Call `headless.rough-cut.execute` with the unchanged preview inputs plus
   its `planDigest` and `approved: true`. Require `committed: true` and
   `render.status` of `passed`. Claim XML only with `fcpxmlArtifact.verified`
   true. Keep `executionId`, actual versioned path, digest and source and
   canonical revisions. If both files pass and no import ran, report their paths and
   say “The MP4 and editable FCPXML are ready locally. Nothing was imported.”

Headless analysis revalidates local media and binds results to source identity
and project revision. `CAPABILITY_UNAVAILABLE` or an unavailable analyzer is a
real limitation; do not fill in missing analysis. Headless rendering and
FCPXML generation do not contact Final Cut.

After a headless render, inspect the actual rendered picture before judging
visual quality. Call `headless.render.frames` with `renderId` from `render.renderId` and
`titleOffset: 0`, then follow `nextTitleOffset` for each `titlePhase` (early,
middle and late). Request additional `times` around shot or background
changes, including cuts within a title. Inspect the images for face and
existing graphic overlap, safe margins, contrast, wrapping and layout. Record
the render ID and digest, sampled times, observed problems and reasoning, and
the proposed changes. Revise through an approved preview, render and inspect
again; record what changed and any unresolved problems. Do not call the result
visually accepted until those problems are resolved and the user has reviewed
subjective style choices. For sequences without titles, request representative
`times` including cut boundaries. Images are sampled frames, not proof of motion,
audio quality, unexamined frames, or native editing.

## Optional native handoff (experimental)

The plugin's server cannot import into Final Cut because it starts with native
writes disabled. A native handoff requires a separately
configured headed Framekit server, a ready Final Cut session, and
`artifactPublish` capability. A non-activating document-open acknowledgment
means only that dispatch was accepted; do not claim a native project was
created unless the same job reaches `verified` with matching created-target
readback. Follow the native setup in the runbook. If readiness or capability is
missing, report the specific blocker and keep the verified local artifacts
available.

For a new handoff only, repeat the fresh check and require `ready`.
Call `artifact.publish.preview` with the exact FCPXML `artifactPath`,
`headlessExecutionId` from `executionId`, and a new absolute `.fcpbundle` `targetLibraryPath`
whose parent directory exists. Save the returned `resume` unchanged. Show the user its source proof, artifact digest,
target project/sequence, and new library path. If `handoff.newLibrary` is present,
show the reviewed event, project and canonical path. Explain that Final Cut
will come to the foreground, Framekit may choose New and Save to create the
library, and the imported project may open automatically. Require explicit user authorization for that
import before calling `artifact.publish.execute` with the returned `jobId` and
`confirm: true`. Inspect the same job with `artifact.publish.status`.
For `nextAction=status`, report the blocker and stop.
For `nextAction=inspect`, call `editor.native.recovery.evidence.inspect`
with `{}`, retain the reservation and stop. Never retry an import with a
retained reservation. Restarting does not transfer verification ownership.
For `awaiting-user` with `assistance.step=save-reviewed-library`, ask the user
to choose Save in the existing panel only if the reviewed folder and filename
still match. Never reopen the XML. Stop on cancellation, timeout or a changed
selection. Record this as assisted delivery, even after verified readback.
Pass the original `resume` to readiness. Only after Save and separate approval
to open and verify the project, also set `confirmAssistedSave: true`.
Only for this same-session continuation or `verification-pending` with `nextAction=confirm-verification`,
obtain separate user authorization for headed
semantic readback of that exact job, target, and artifact digest before calling
`artifact.publish.execute` with the returned `jobId` and `resume`, `confirm: true` and
`confirmVerification: true`.

After interruption or dispatch, repeat passive inspection with `resume`, then
check `artifact.publish.status` with the original `jobId`. If guidance says
`inspect`, stop after recovery inspection. Never repeat an uncertain import.

- `awaiting-confirmation` needs import approval. For `awaiting-final-cut`,
  wait for readiness and inspect again. Resume only if explicitly retryable
  and authorized. When readback is permitted, say “Import was dispatched.
  Verification is pending. May I read back this same job in Final Cut?”
- A `historical` receipt cannot prove the project is open. For an authorized
  live check of a `verified` job, call `editor.native.handoff.readiness` with
  `publishJobId` set to that job ID and `verifyCurrentTarget: true`. Require `verified` and a matching live `createdTarget`.
  Compare the active project and sequence and semantic readback against the
  approved cut, including media, order and timing. Only then say “I verified
  the editable Coffee timeline in Final Cut against the approved cut.”
  If evidence is missing or differs, state what remains unverified and stop.

## Live Final Cut inspection

1. Call `connection.status` before relying on the bridge.
2. Call `editor.live.inspect` to read the current project, sequence, playhead,
   revision, and advertised capabilities.
3. Treat missing Final Cut Pro, Workflow Extension, or socket as an actionable
   prerequisite error. Accessibility and Automation permissions are required
   only for an explicit headed native-write setup; they are not prerequisites
   for headless read-only access.
4. Treat `CAPABILITY_UNAVAILABLE` as a hard boundary for the active backend.
   Do not invent timeline snapshots, media results, or edit success.

Live metadata availability does not prove canonical timeline snapshot or write
access. Inspect capability flags before selecting a tool. For a deliberate
headed native edit, retain the existing preview, execute, frontmost, focus,
verification, and undo workflow. Ask the user to complete missing Workflow
Extension setup; do not broaden filesystem or application access on their
behalf.
