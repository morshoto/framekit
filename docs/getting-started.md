# Getting started

Framekit v0.3.4 runs locally without Final Cut Pro. For a stdio MCP client,
use Node.js 20 or newer and configure this server command.
Install FFmpeg and ffprobe for video work.

```sh
npx -y @morshoto/framekit@0.3.4 mcp --headless
```

The headless server skips the automatic bridge connection by default.
Keep `FRAMEKIT_AUTO_CONNECT=0` to explicitly disable it. Only
`FRAMEKIT_AUTO_CONNECT=1` opts in to automatic connection in headless mode.
Framekit v0.3.4 does not include a Workflow Extension. Live Final Cut
instructions below apply to separate development or compatible native builds.

Use `headless.edit.approved-preview` and `headless.edit.approved-execute`
when a timeline change requires explicit approval. The direct
`headless.edit.execute` tool checks the revision without enforcing approval.
Use the [JavaScript document API](./testing.md#reviewed-fcpxml-occurrence-mapping)
for supported FCPXML reconciliation and saved-revision readback outside MCP.

## Development setup

Contributor toolchain: Node.js 22.23.5 and pnpm 12.18.0.
Consumer runtime: Node.js >=20.
CI tests this contributor pair; the pre-commit hook accepts Node.js 22.23 or newer.
Install pnpm 12.18.0 using Corepack or your preferred package manager.
Xcode 16.4 with the macOS 15.5 SDK is required only for native extension work.
The optional Nix environment provides Node.js 22, pinned pnpm, FFmpeg/ffprobe,
and SQLite for fixture and headless development. Start with the fixture profile;
it does not require Apple tools or credentials:

```sh
nix develop ./nix
pnpm install --frozen-lockfile
pnpm run framekit -- doctor dev --profile fixture
pnpm run build
pnpm run test:fixtures
pnpm run smoke:fixture-mcp
```

See [the Nix development guide](../nix/README.md) for the Linux bootstrap and
`headless`/`native` doctor profiles. `doctor finalcut` keeps its existing
connection check.

Install and validate from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm run hooks:install
pnpm run build
pnpm run test
pnpm run check:boundaries
pnpm run check:docs
```

The test and native evidence levels are described in [Testing](./testing.md).
Repository responsibilities and dependency direction are described in
[Architecture](./architecture.md).

### CLI entrypoint resolution

`bin/framekit.mjs` is the supported public CLI entrypoint. In a development
checkout it launches `apps/cli/src/main.ts` with the workspace TypeScript
loader; in a packed installation it launches
`dist-package/apps/cli/src/main.js`. Use the `framekit` command or the
`./bin/framekit.mjs` package export. Compiled app files and other private
implementation subpaths are not stable package APIs.

## Run Framekit locally

Start the deterministic in-memory MCP server from the repository root:

The server uses the official MCP TypeScript SDK v2 with stdio transport. The
existing Codex and Claude Code registration commands below remain applicable.

```sh
pnpm run mcp
```

For a development Final Cut connection, set the editor explicitly:

```sh
FRAMEKIT_EDITOR=final-cut-live pnpm run mcp
```

`FRAMEKIT_EDITOR` selects the configured backend. `FRAMEKIT_FCPXML_PATH` names
an explicit FCPXML artifact; it does not enable mutation of the open Final Cut
project. `FRAMEKIT_FINAL_CUT_SOCKET` selects the local Workflow Extension
socket. Inspect the reported capabilities before choosing an operation. A
ready metadata-only bridge does not imply canonical timeline read or write.

### Optional local OpenTelemetry metrics

Use `framekit telemetry status` to see the requested behavior for the current
shell and state directory. `framekit telemetry enable --local` saves the local
preference. `framekit telemetry enable --production` shows the disclosure and
the command for explicitly accepting the current policy. The current release
keeps production off even when you save consent.

Production telemetry is limited to aggregate workflow and reliability counts
and timings. It excludes prompts, paths, media, and persistent identifiers.
`framekit telemetry disable` saves an off preference, drops queued telemetry
and cancels active requests where possible. In-flight data may already have
reached the collector. Aggregates already received cannot be recalled
individually. Restart a running MCP process to apply a new enabled preference.

The preference is stored in `telemetry-consent.json` under
`FRAMEKIT_STATE_DIR` or `~/.framekit`. A saved disable or an explicit
`FRAMEKIT_TELEMETRY_MODE=off` takes priority. Missing state starts off unless
you explicitly select local with `FRAMEKIT_TELEMETRY_MODE=local`. Malformed or
outdated state disables exports until you save a fresh preference.

MCP telemetry is disabled by default (`FRAMEKIT_TELEMETRY_MODE=off`), sends
zero network requests, and adds no background timers. For local contributor
debugging or QA, start the pinned local stack from the repository root. Use
Docker Desktop with Compose v2 or Docker Engine 28+ with the Compose v2
plugin. The first run downloads the pinned images. Source and npm smoke tests
also need the repository's Node.js and pnpm toolchain.

```sh
docker compose -f observability/local/compose.yaml up -d --wait
```

| Loopback address | Service |
| --- | --- |
| `http://127.0.0.1:3000` | Grafana dashboard with local anonymous Viewer access |
| `http://127.0.0.1:4318/v1/metrics` | OpenTelemetry Collector, OTLP/HTTP JSON |
| `http://127.0.0.1:9090` | Prometheus read-only host endpoint and query API |

The Collector, Prometheus, and Grafana share an internal Docker network. The
loopback gateway forwards to fixed local services, and the Collector forwards
metrics only to Prometheus. The all-in-one Grafana LGTM image bundles Loki,
Tempo, and external export options, so this stack uses separate services to
provision only the metrics pipeline supported by Framekit. It requires no
account or credentials. Prometheus retains metrics for seven days.

To send metrics from a synthetic source MCP session, start the server for
your MCP client with:

```sh
FRAMEKIT_EDITOR=fixture FRAMEKIT_TELEMETRY_MODE=local \
FRAMEKIT_TELEMETRY_OTLP_ENDPOINT=http://127.0.0.1:4318/v1/metrics \
pnpm run mcp
```

Only credential-free `http:` loopback endpoints are accepted in local mode.
`localhost` connects directly to `127.0.0.1` and IPv6 collectors use `[::1]`.
Redirect responses are discarded. Non-loopback endpoints, unsupported
modes, and `production` mode fail closed to `off`. Export failures and
unreachable collectors drop batches silently without altering MCP tool results
or stdio output. Telemetry records only bounded registry metrics from
[ADR 0940](./adr/0940-telemetry-architecture-and-privacy.md) and never proves
native receiver terminality or releases native reservations. Production
consent UX, CLI commands, and cloud ingestion remain disabled until downstream
milestones.

Grafana's **Framekit MCP observability** dashboard groups tool counts,
outcomes, p95 latency, render verification, native uncertainty, and server
starts by package version. Server starts also show the installation channel.
An empty panel means there are no recent samples for that query. For exact
counts, run one fixture per fresh store. Equal versions and matching metric
labels share series across sessions.

#### Verify and reset local metrics

From the repository root, install the frozen dependencies and run the
fixture on a fresh stack:

```sh
pnpm install --frozen-lockfile
node observability/local/smoke.mjs
curl -fsS --get http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=sum(framekit_mcp_tool_executions_total)'
```

The fixture checks one MCP startup, two successful connection calls, one
invalid speech request, matching latency histogram counts, and Grafana
provisioning. It prints the exact PromQL and observed counts as JSON.

To verify an npm candidate, build the tarball, install it into a temporary
consumer, and reset the store before running the same fixture:

```sh
candidate=$(mktemp -d)
git rev-parse HEAD
pnpm pack --pack-destination "$candidate"
openssl dgst -sha256 "$candidate"/*.tgz
npm install --ignore-scripts --no-audit --no-fund \
  --prefix "$candidate/consumer" "$candidate"/*.tgz
docker compose -f observability/local/compose.yaml down --volumes
docker compose -f observability/local/compose.yaml up -d --wait
node observability/local/smoke.mjs --empty
node observability/local/smoke.mjs --npm \
  "$candidate/consumer/node_modules/@morshoto/framekit/bin/framekit.mjs"
```

Use a tarball built from a commit containing #941 or an npm release that
includes the same instrumentation. The published `@morshoto/framekit@0.3.0`
predates telemetry. The candidate can also carry version `0.3.0`, so record
its Git commit and archive SHA-256 when collecting evidence.

Use `docker compose -f observability/local/compose.yaml down --volumes` to
delete the stack's metrics and Grafana state. Use `down` without
`--volumes` to preserve both. If startup fails, check whether ports 3000,
4318, or 9090 are occupied and run
`docker compose -f observability/local/compose.yaml logs --tail=50`.
If data is absent, check the fixture's startup and query results and confirm
that the MCP process inherited local telemetry mode.

Invalid MCP tool arguments return an error result with a JSON text payload
containing `code: "INPUT_INVALID"` and an actionable `message`. Correct the
named arguments using the tool's published input schema before retrying. Execute
operations requiring approval still require a preview and `approved: true`.

### Export a Framekit project to FCPXML

Export the current saved revision of a Framekit-owned project to a new file.
Use the project ID returned by `headless.project.list` and the same
`FRAMEKIT_STATE_DIR` as the MCP session that created it.

```sh
framekit export fcpxml --project PROJECT_ID --output ./delivery.fcpxml
```

The command verifies the written artifact and uses a versioned project
identity. It requires FFmpeg and FFprobe for local source verification when
the project contains registered media. It leaves importing and playback to
Final Cut Pro. Use `--json` to receive the artifact, revision provenance and
coverage as JSON.

After repeated successful interactive exports, Framekit may ask whether
you would like to star the repository. The preference is stored locally
and the command makes no GitHub status request. Choose **Don't ask again**
or set `FRAMEKIT_STAR_PROMPT=off` to disable the prompt. MCP, JSON output,
redirected terminals, CI, and QA omit it.

### Share a project folder

From the repository root, install dependencies with `pnpm install --frozen-lockfile`
and make sure FFmpeg and FFprobe are on your PATH. Use a saved edit that supports
storyboard preview. Choose a new folder under an existing parent.
Omit `--output` to use the project name in your working directory.

```sh
pnpm run framekit -- export folder --project PROJECT_ID --output ./Delivery
# Review the external paths in Delivery/Project.json before allowing access.
pnpm run framekit -- export folder --check ./Delivery --allow-external-media
```

The JSON summary locates the MP4, editable FCPXML, storyboard PNG and proposed
`.fcpbundle`. Framekit does not create or open a Final Cut library. Keep any
library, credentials, reservations and local diagnostics separate when sharing.
The export includes `Project.json` for subsequent checks. An interrupted export
may leave a partial folder. Choose a fresh destination to retry.

By default the XML and summary reference external source paths. Add
`--copy-media` only with permission to share the used sources. Review paths and
media before sharing. For a copied folder, run `--check` at its new location
without `--allow-external-media`. Only use that flag for a trusted reference
folder after reviewing the paths. The checker rejects symbolic links in place
of `Project.json`, `Media` or `Storyboard`.

`valid` checks the digests of the sources, XML, movie and storyboard against
`Project.json`. Missing digests fail validation. If the XML is missing,
unreadable or changed, `xmlNeedsRelink` is `null` because the current links are
unknown. Restore the original XML or export a fresh folder before relying on them.

With intact XML, `xmlNeedsRelink` is `true` when a source is missing or changed,
or when copied media has moved away from the absolute paths in the XML.
Use `relink` to locate affected files in Final Cut Pro and verify playback there.
A folder check cannot confirm native relinking.

### Create an edit from JSON

An MCP client can turn an AI-authored edit into a Framekit-owned project and a
new editable FCPXML file without starting Final Cut Pro. Install FFmpeg and
ffprobe to register local sources. Start the MCP server in headless mode, then:

1. Call `headless.project.create` with a required `timeline` Timeline IR object
   containing `schemaVersion: 1`, `project` (`id`, `name`), `sequence` (`id`,
   `name`, `durationTime`, `frameDuration`, `occurrences`, `storyElements`,
   `markers`, `captions`), `resources`, and `revision` (`id`, `sequence`,
   `timestamp`). Omitted or structurally invalid arguments return
   `INPUT_INVALID`; semantically invalid Timeline IR values return
   `TIMELINE_IR_INVALID` (or `HEADLESS_PROJECT_INVALID` for unsafe project IDs).
   For example, use the timeline below; choose fresh project and sequence IDs
   for each edit.
2. Call `headless.media.register` for each local video and audio file. Pass the
   current `expectedRevision` each time and use the returned revision in the
   next call. Save each returned `resource.id`; filenames are not identities.
3. Replace the three media ID placeholders in the edit below with those IDs.
   Call `headless.edit-json.preview` with `projectId`, `sequenceId`, the latest
   `expectedRevision`, and the edit as `edit`. Review its proposed timeline.
4. Call `headless.edit-json.execute` with the same arguments, `approved: true`,
   and the `planDigest` returned by preview. Use the returned
   `after.timeline.revision` as `expectedRevision` for
   `headless.fcpxml.export`; provide a new output path and an explicit Final Cut
   target with `materialization: "versioned"`.

To review a creative brief for a headless project, call `headless.brief.create`
with `projectId`, `sequenceId`, the current `expectedRevision`, and `brief`.
Optionally add `brief.direction` with `schemaVersion: 1`, an `intentId` and an
ordered, nonempty `scenes` list. Each scene needs a unique `sceneId` and
`purpose`. IDs use letters, numbers, underscores or hyphens. You can specify
`deliveryFormat` and an ordered `emotionalArc` on the direction, and `pacing`,
positive `minSeconds` and a `requires` list on each scene. Keep inferred
preferences in `inferences`, for example `direction.scenes.intro.pacing` for
scene `intro`. Use the ID even after reordering. Leave the corresponding
explicit value absent. Decision plans retain the accepted intent and origins.
Changing a scene calls for reviewing its decisions, adjacent transitions and
timing. Changing audience, format or duration calls for reviewing all scenes.
Resolve `review.conflicts` by revising incompatible minima, exclusions or
missing coverage before acceptance. A revision invalidates prior approval.

For each required content item, including scene requirements, provide source coverage with the registered
resource ID, its SHA-256 `sourceDigest`, and a start and end time in seconds.
Use `headless.brief.inspect` to review missing decisions and coverage. Once the
user has reviewed and explicitly confirmed the brief, call `headless.brief.accept`
with the same target, the returned `record.digest` as `expectedDigest`, and
`confirmed: true`. Use `headless.brief.revise` with the current digest and the
updated brief to return it to draft. If a source or revision changes, inspect
and revise against the current project before accepting again.
Guarded use of an accepted brief requires the accepted project revision and
timeline to match the current project. Reaccept the reviewed brief after a
project change. The existing headless edit tools do not enforce brief acceptance
or bind it to an edit approval. The guard is a foundation for a downstream
integration, not a gate on those tools. Cooperating headless project writers are
excluded during a guarded operation; external source changes and native operations
require their own verification and operation-specific authorization.
To check whether the cut fits, call `headless.brief.plan-scenes` with the
same project, sequence and revision plus the current brief digest as
`expectedDigest`. A draft can report conflicts before acceptance. Only a
feasible, accepted brief returns `proposed`. The response binds the proposal
to the brief version, digest, intent (when present) and project revision.
Replan after any change. It issues no edit token or occurrence IDs.

Use `direction.scenes` order and optionally pin a scene with
`position: "first"` or `position: "last"`. Assign each required event once
in `requires`. Without direction, each required item becomes a scene.
Supply one verified, non-overlapping source range per event, with the action
at the start and trimmable footage afterward. Check `missingEvents` and
`conflicts` for gaps, exclusions, ambiguous ranges or impossible limits.
The planner does not recognize the action or verify that a trim preserves it.

For an exact duration set both duration bounds to the same seconds. For a
range the planner uses the longest supported target within the rounded bounds.
On the project's frame grid, minima round up and source capacities round down.
Each event needs at least one frame. After reserving minima, the planner
shares spare frames by pacing (`brisk` or unspecified 1, `measured` 2,
`unhurried` 3, `deliberate` 4), redistributing at capacity and breaking
equal fractional remainders by scene ID. For example, 20 seconds at 24 fps
gives 480 frames. Review these budgets before proposing any timeline edit.

Call `headless.brief.storyboard` with the same `projectId`, `sequenceId`,
`expectedRevision` and `expectedDigest` as the scene plan. Request 1–8 panels
with `limit` and pass `nextOffset` as the next `offset`. Each panel explains
the scene purpose and suggests what to review or film. Missing, excluded or
ambiguous evidence leaves a blank panel. Stills from incomplete plans remain
uncertain. Refresh the plan if the project or brief changes.

For a candidate, inspect the source ID and half-open evidence range in seconds.
The sampler picks a complete video frame near the midpoint inside that range.
Compare its rational `sourceStart` and `sourceEnd` with the range. Frame
`start` and `end` are ticks relative to the first video presentation.
Open `localFile` under `visual-reviews` in the state directory. With
`FRAMEKIT_VISUAL_REVIEW=agent`, `imageIndex` instead counts MCP image blocks
from zero. Review the action in motion before editing. A still cannot confirm
an action, and storyboard review grants no edit authorization.

### Compare cuts against a reference

On an empty timeline, register only the footage approved for the edit.
Accept a brief with a unique, verified range for each mandatory event.
Call `headless.brief.compare-treatments` with the same project, sequence,
revision and brief digest as the storyboard. Supply `reference.path` as an
absolute local path, `reference.sha256` as the lowercase file digest and
`reference.authorized` as true only with permission to analyze that file.
Keep the reference separate. A digest matching any registered source is
rejected.

Use a 0.2–120 second video. Local analysis samples RGB at 10 Hz and ignores
audio. Inspect `style.shotSeconds`, the median and cuts per minute alongside
`style.uncertainty`. Flashes can look like cuts and quick shots can disappear.
Framing counts samples by the dominant third of horizontal edge energy.
An unknown count indicates weak or ambiguous composition evidence.

Compare the `calm` and `social` candidates’ shot lengths, event evidence and
trade-offs. They target 125% and 75% of the median shot duration, respectively,
within brief and media limits. The calm cut favors opening holds. The social
cut favors earlier cuts. At fixed duration, compare the internal cut points.
If both rhythms would be identical, review scene minima and available footage.

Check that each selected range preserves the intended action and dialogue.
Preview the chosen candidate’s `edit` with `headless.edit-json.preview` at
the same revision. Only after approval send the exact edit and returned
`planDigest` to `headless.edit-json.execute`. Keep the resulting `undoId`.
Recompare after changing the project, brief or reference.

### Preview B-roll over dialogue

Call `headless.brief.preview-b-roll` with the same project, sequence, revision
and brief digest as the storyboard. Annotate up to 32 spoken spans on primary
video clips with audio. Use half-open **sequence frame** ranges. For example,
at 30 fps these fields request an insert from second one to second two and
keep the speaker visible during the following second.

```json
{
  "narration": [
    { "occurrenceId": "speaker", "text": "Adjust the grind", "requirement": "grind", "startFrame": 30, "endFrame": 60 }
  ],
  "protectedIntervals": [
    { "startFrame": 60, "endFrame": 90, "reason": "Show the speaker’s face" }
  ]
}
```

Use the exact event name from the brief. Supply all face and text protections,
or an empty array when none apply. Framekit relies on these annotations for
meaning. It also checks saved protected scenes, titles, captions and existing
visual layers. Any overlap leaves the entire spoken span uncovered.

Check `placements` against the source evidence and inspect `gaps`. Each insert
starts at the first frame boundary inside a unique matching range and must
cover the full spoken span. Use silent video at the sequence rate and avoid
transitions. The overlay is centered at source size. Review framing and action
timing in motion. The preview leaves the primary clip and its audio unchanged.
Send the reviewed `operations` with the same target and revision to
`headless.edit.approved-preview`. Obtain explicit approval of that exact edit
before calling `headless.edit.approved-execute`. Keep the returned `undoId`.

### Check brief coverage

For a project-bound accepted brief, `headless.brief.inspect-timeline-coverage`
reports whether each required source range appears in the current headless
timeline, including across split occurrences. It checks source identity and
timeline placement at that moment; it does not establish the meaning, visibility,
audibility, rendered output, or native acceptance of that content.
`headless.brief.inspect-render` compares a reverified render's duration and
aspect ratio to an accepted brief bound to the same project revision and
timeline. Source and caption conformance remain unavailable. For a brief that
requires background music, a reverified output with no audio stream or a
negative-infinite decoded true peak fails the music check. Non-silent output
does not establish that music is present or audible, so that check otherwise
remains unavailable. The result does not authenticate the editing approval
chain or establish native acceptance.
When the artifact is bound and reverified, the response also includes per-source
`timelineCoverage` for that exact render plan. A `missing` range identifies a
timeline gap for review; `present` only means the source range is placed in the
timeline and does not establish what is visible or audible in the output.
The `timelineMusic` list reports music-role occurrences, their placement,
enabled state and uniquely registered source digest in that same bound timeline. An empty list means no occurrence has
the music role; other source audio may still contain music. This list does not
verify the content or audibility of the rendered mix. For up to four music
occurrences, `sourceSignal` reports `silent` only when the exact source range
decodes to digital zero, `nonzero` when it contains a nonzero sample, or
`unavailable` when it cannot be measured. The check requires one mono or stereo
audio stream with zero start offset, sample-aligned bounds and at most 32 MiB of
decoded samples; it checks the source digest before and after decoding. It does
not establish that the source is music or that it is audible in the output.
For a background-music brief, the music check explains when there is no
music-role occurrence, all such occurrences are disabled, or an enabled source
range is digitally silent. These findings require review and do not establish
whether another source supplies music. The list is also included in
`headless.evidence.inspect` when the artifact and edit observations are bound.
The overall result is `failed` when the reverified duration or aspect ratio does
not match, or a required source range is missing from the bound timeline. It is
`incomplete` when no such failure is established but other checks remain
unavailable; neither status certifies rendered source, music or caption content.
For same-process headless tracking, `headless.evidence.begin` starts at an
explicitly confirmed, accepted brief and current revision; previous project
history is outside its scope. After separately approving edits and rendering,
reaccept the unchanged brief at the final revision and call
`headless.evidence.inspect` with the session and render IDs. An observed chain
requires contiguous tracked edits including a decision-bound edit, a render
produced in the same process, and current artifact reverification. Untracked
changes, unavailable verification, process restart, or session expiry make the
chain unavailable. This is not tamper-proof, human authentication, complete
brief conformance, content review, or evidence of a Final Cut operation.
For an aspect-ratio mismatch, `headless.brief.preview-render-correction` can
propose smaller even output dimensions for review. It does not render or edit,
and the sizing change can stretch or distort footage. Duration correction is
not generated; choose and separately approve any editorial change.
If acceptance is interrupted, the brief may report
`BRIEF_RECONCILIATION_REQUIRED` and remains unavailable until the interrupted
state is inspected and reconciled; do not treat it as approval for an edit.

A matching source digest establishes source identity, not that the footage
satisfies the requirement; review the content separately. Brief acceptance does
not authorize or apply timeline edits and is not evidence of a Final Cut import.

For a review-only integrated proposal, call `headless.decision.plan` with
`projectId`, `timelineId`, the current `revision`, the target `occurrenceId`,
caption grouping options, and music placement and context options.
`headless.decision.plan` requires an existing placed timeline occurrence; if the
timeline is empty, it fails closed with `status: "unavailable"`,
`code: "EMPTY_TIMELINE"`, and a `nextStep` directing you to place initial source
media first with `headless.edit.approved-preview` and
`headless.edit.approved-execute` before re-accepting the brief, re-pinning
analysis for the new revision, and planning. Pass the
`ref` from `headless.analysis.pin` as `speechRef`, `vadRef`, or `audioRef` as
appropriate. The server loads the current project and accepted brief; it
rejects stale targets, mismatched configured analyzer descriptors, missing or
changed pinned evidence, relevant changes to
the current analysis index, and brief or project changes observed during planning. Review the returned decisions and warnings. If no safe cut is proposed, warnings can identify low-confidence words or a VAD-bounded pause that is too short; they are not proof that all speech was recognized. When VAD only partially overlaps an adjacent transcript word, a candidate retains both transcript and VAD boundaries, carries reduced confidence, and requires careful listening and review.
To review a shorter retained pause, set `pauseMarginSeconds` from 0.1 to 0.2
seconds in the decision input. The default is 0.2 seconds on each speech
boundary. A smaller value reduces the cushion and adds a listening warning;
the requested value changes the plan digest and must be included in the
separate preview. Transcript, VAD and protected ranges remain excluded, but
their timing estimates can be wrong and require human review. A warning may also flag a possible spoken correction when a recognized “no” follows a comma; it is a heuristic for review, can be wrong, and does not propose a correction cut.

Set `includeFillerObservations: true` with a pinned `speechRef` to list
potential fillers in the target occurrence. These observations report the
recognized word, confidence and source/timeline ranges; they are not safe
removals or executable edits. A detected overlap with a speech-protected
segment is marked, while other protection is not evaluated. Partial or missing
speech evidence does not produce observations. Transcription may omit fillers,
so an empty list does not establish that no fillers were spoken. Review the
actual speech, protection and context separately before considering any edit.

To compare repeated speech, send `takeReview: {}` with current `speechRef`
and `vadRef`. Inspect each `take-review` group’s transcripts, time ranges,
minimum recognition confidence, overlap, uncertainty and allowed actions.
The comparison recognizes English and Japanese filler cues, repeated prefixes,
correction markers and explicit retakes. Quoted speech, key facts, protected
content and ambiguous repetitions can be held for review. Punctuation and
confidence cannot verify intent. A phrase split across clips or a missing word
can prevent detection.

Inspect the `speech-evidence` decision even when there are no groups. It
includes the original provider words and VAD intervals, source reference,
occurrence, and exact source-second conflicts. A word outside speech, a word
covering at least 0.5 seconds beyond or between speech regions, or at least 0.35 seconds
of uncovered speech within a region holds take removals for review. Lower
`takeReview.minimumCrossingSeconds` or `takeReview.minimumUncoveredSeconds`
to as little as 0.05 for stricter review. Ordinary gaps between words and
separate breath intervals alone do not trigger a conflict. VAD can miss quiet
speech and transcription can miss restarts. Check `unresolvedInterruptions`
for punctuation suggesting a break without a matching false start. These
clues alone cannot establish a take. Listen before deciding.

To correct take evidence, start from a comparison without a selection.
Call `headless.analysis.review-speech` with `projectId`, its one-use
`planRef`, `planDigest`, `reviewed: true`, and `words` (or replay the
plan inputs in place of the reference). Supply all 1–500 words in this
occurrence, ordered without overlap, as `{ text, start, end, confidence }`.
Times use the provider's source clock in seconds. Confidence is the
reviewer's estimate from 0 to 1. The reviewed bounds may extend overlapping
speech edges outwards up to 350 ms without spanning another detection or
overriding protected sound. Inspect `reviewedVadSegments`, `correction` and
`conflicts` against the original `words`, `vadSegments` and `providerConflicts`.
Recordings, captions, provider observations and the timeline remain unchanged.

The correction persists locally for this project, occurrence, revision and
speech evidence. Replan with the pinned references and `takeReview: {}`.
Use `words: null` with a fresh comparison to restore the original transcript
for take review. Each change invalidates dependent plans, previews and
approvals, including after restoration. A correction never approves a cut.

For one group at a time, send the same request with
`takeReview: { selection: { groupId, action } }`. Use the returned ID and
choose `keep-all`, `reject`, or an available `retain-first`, `retain-second`
or `remove-filler` action. Keeping and rejecting preserve the timeline.
An explicit change of choice cancels the prior pending preview for this group.
A selected removal produces at most one `agent-cut` for a fresh preview and
separate approval. Review the surviving words and both edges before editing.
More than 100 comparisons require a smaller occurrence.

For a single take or filler removal, optionally add
`takeReview.pacing: { minimumGapSeconds: 1, targetPauseSeconds: 0.5 }`
beside `selection`. These example seconds apply only to the two gaps that
join after removal. The default preserves within-sentence hesitations.
Set `includeHesitations: true` for ordinary pauses within a thought and mark
deliberate breaks with `protectedRanges` in original sequence seconds.
Breaths, emphasis cues, music, uncertain speech or missing decoded evidence
keep the take-only timing. If a protected range overlaps the take itself,
the plan is unavailable. Read the returned `pacing` on the cut and preview.
It shows the neighboring words, take-only removal, gap before and after
shortening, extra silence removed and total downstream shift in seconds.
A negative shift moves later material earlier. Review and approve the single
combined range once. For reviewed words only, an overlapping speech detection
can extend up to 150 ms beyond a retained word and still count toward pause
time when the decoded margin passes the −45 dBFS peak check. Inspect
`pacing.reviewedMargins`. The cut still protects the full detected interval
and its guard. Do not apply the take-only range separately. Other
pauses or manual proposals still require a separate plan.

To review an agent-suggested range, provide `agentCutProposals` with exact
sequence `startTime`, `durationTime`, a rationale and an `intent` of `silence`,
`filler` or `semantic`, plus complete pinned
`speechRef` and `vadRef`. The plan reports overlapping recognized words and
VAD speech, withholds protected or required source coverage, and keeps these
proposals distinct from native cuts. By default, candidate boundaries inside recognized words
are rejected without shifting the proposed range; silence or filler intents that
conflict with recognized speech are rejected. Remaining candidates identify
filler, semantic speech, VAD-only speech, or apparent silence as unverified;
word times are estimates and missing or uncertain speech is not proof of safety.
A frame-aligned proposal may touch either occurrence edge but cannot remove the
entire occurrence.
Use the headless decision preview and separate approval only after
reviewing the speech and intended edit; this does not authorize native edits.

To protect speech edges after ranking, pass `cutRefinement` with integer
`guardFrames` (1–30) and `maxAdjustmentFrames` (0–300 per edge) alongside
the pinned speech and VAD references. This can only shrink a removal within
one occurrence. Inspect `refinement` for original and adjusted times, affected
words, margins and rationale. The first ten ranked gaps and up to ten explicit
proposals are checked. Silence cuts also require a decoded peak at or below
−45 dBFS in every source channel (mono or stereo). Missing audio, conflicting timing or an unsafe boundary can
produce a review-required `cut-unavailable` decision. Listen to both sides.
Preview and separately approve the revised cut. A new approval preview for an
overlapping refinement supersedes the earlier token on that occurrence.

To request a specific pause, use `pausePolicy` instead of `pauseMarginSeconds`
or manual proposals. For example, `{"minimumGapSeconds":1,"targetPauseSeconds":0.6}`
asks for sentence breaks of at least one second to retain 0.6 seconds.
The target must be positive and smaller than the minimum, which can be up
to 60 seconds. `protectedRanges` accepts up to 100 sequence intervals such as
`[{"start":3.2,"end":4.1}]`. Any overlap protects the whole pause. Include
`includeHesitations:true` only to review mid-sentence gaps for shortening.

Inspect each decision’s `pause` for its classification and original, proposed
removal and remaining durations. The planner checks gaps between adjacent
words in a single occurrence. Breaths, overlapping music, possible speech
and conflicting evidence stay for review. It checks at most 100 eligible
gaps and measures up to ten proposed cuts per plan. Each edge keeps at least
one frame unless `cutRefinement` requests a larger guard. Targets are rounded
to retain up to one extra frame. Listen before approving a single cut. After
an edit, inspect the surviving occurrences, accept the brief again, pin
current evidence and replan. Gaps across a cut are never shortened again.

If frame sampling cannot form safe caption groups around short words, the
plan identifies the affected transcript words in a `caption-unavailable`
decision and retains other independently reviewable decisions. No captions are
proposed in that case. Adjust the grouping or review the speech and timing;
stale or mismatched evidence is still rejected.

To review a readability pass on existing cues, include these fields in the
`caption` object of the decision plan and subsequent caption preview.

```json
{
  "style": "basic",
  "maxWordsPerGroup": 6,
  "maxCharsPerLine": 22,
  "maxLines": 2,
  "readability": {
    "language": "en",
    "maxCharactersPerSecond": 14,
    "minDurationSeconds": 1.2,
    "minGapSeconds": 0.2
  }
}
```

English wraps between transcript words. Japanese (`"ja"`) defaults to no
separator and prefers word boundaries while keeping closing punctuation with
the preceding line. Basic captions support up to two lines. Character counts
use grapheme clusters including separators. They cannot guarantee that a given
font fits the output width. Review the rendered layout separately.

The policy accepts 1–100 characters per second, a positive display duration up
to 10 seconds and a 0–2 second gap. It can group rapid short phrases and extend
a cue into unused frames within the occurrence. It never cuts speech timing to
create a gap. Check each `group.readability` for the original cue range,
reading speed, reasons and unmet constraints. A word that cannot fit the line
limits makes the caption proposal unavailable. Adjust the limits and replan.
After moving or trimming clips, re-pin speech and review a new plan.

To correct a recognized word in the caption proposal, supply
`caption.wordCorrections` entries with the transcript `wordIndex` and replacement
`text`. The plan keeps the original text, timing and analysis reference visible;
the correction itself still requires review and changes the plan digest. It does
not alter the source transcript; supply it again when regenerating a plan.
Caption preview rejects a proposed title that overlaps an existing title on
the same lane. To replace existing titles, pass their explicit `replaceTitleIds`
to the caption preview. Each selected title must match exactly one proposed
caption's lane, start and duration; its identity, timing and style are retained.
Other overlapping titles remain protected. The plan digest binds the correction,
while the separately reviewed preview and single-use execution token bind the
selected replacements and exact operations. To extend an explicitly selected
title, set `caption.readability.retimeExisting` to `true` when planning and
previewing. The title must match the original start, duration, lane and text
apart from line breaks. The preview shows the new duration. Regrouped cues,
changed text with changed timing, or other timing changes require a separate
edit. Titles that only touch at a boundary are allowed.

If a reviewer hears speech missing from the pinned transcript, add an
`insertions` array to the basic `caption` request. The following example assumes
a 30 fps occurrence starting at zero in both the source and the sequence.
Each time uses seconds expressed as `value / timescale`.

```json
{
  "insertions": [
    {
      "text": "abstract",
      "sourceStartTime": { "value": "15", "timescale": "30" },
      "sequenceStartTime": { "value": "15", "timescale": "30" },
      "durationTime": { "value": "18", "timescale": "30" },
      "uncertaintySeconds": 0.034,
      "reviewed": true
    }
  ]
}
```

Review the word and both boundaries against the original recording before
setting `reviewed`. This field records the caller's assertion. Framekit cannot
authenticate the reviewer or verify the supplied text. Report the estimated
boundary uncertainty in seconds. Use up to 100 spans with explicit line breaks
inside the requested layout limits. Sequence timing must be frame-aligned,
map exactly into the selected occurrence and avoid all transcript words
(including omitted ones) and other insertions.

Inspect `group.insertion` in the decision plan and `insertions` in the preview.
Each manual cue keeps its exact reviewed duration even when readability limits
are unmet. Cuts in this plan that overlap a manual cue or its uncertainty are
withheld. The pinned transcript stays unchanged. Existing titles still require
an explicit matching replacement. If text, timing, evidence or the project
changes, replan and review a fresh preview before separate approval.
A new approval preview that changes or removes insertions invalidates earlier
caption approvals for that occurrence at the same revision.

To omit a recognized word from the displayed captions, provide its pinned
transcript index in `caption.omitWordIndices`. The decision plan retains the
original word, confidence, source and sequence timing, and analysis reference
as a `caption-word-omission` for review; it does not remove or authenticate the
speech evidence. Omissions change the plan digest and must be supplied again
when replanning. Omitting all mapped words proposes no caption titles. An
omitted word cannot also be corrected or emphasized. Existing title replacement
still requires a separately reviewed supported preview, and regrouped ranges
may make exact replacement unavailable.

Music capability and speech-presence inputs are caller-supplied context, not
independent capability discovery or verified speech detection.

After reviewing an available plan, use one of two input forms for any cut,
caption or music preview, including an approved preview.

- Send `projectId`, the top-level `planRef` and `plan.planDigest` as `planDigest`.
  Do not add planning fields. The server keeps up to 64 immutable requests of
  at most 64 KiB each. A matching reference is consumed before preview checks
  and expires after ten minutes, eviction or server restart. Request a new plan
  for another reference.
- Alternatively, send the entire original planning input with `planDigest`.
  Include every option you used, including `agentCutProposals`. Use this form
  for large requests that return no `planRef`.

Both forms recheck the project, revision, occurrence, source, accepted brief
and evidence. On `STALE_DECISION_PLAN`, review a fresh plan. Neither the digest
nor the reference authorizes execution. Client-side named bindings must be
resolved into actual JSON values before calling MCP. For discovery, the preview
schema shows the compact fields at the top level. Clients that inspect the
`anyOf` branches can also discover the full replay form.

For a reviewed cut, call `headless.decision.preview-cut` and add the zero-based
`candidateIndex` of the cut in `decisions` to either input form.
The current implementation supports contiguous primary video clips with no
overlays, transitions, markers or other timeline content; other timelines return
unavailable. Later clips move earlier by the selected cut duration.
To execute it, review `headless.decision.approved-preview-cut` and pass its
single-use `previewToken`, the project and sequence IDs, and `approved: true`
to `headless.decision.approved-execute-cut`. The server rechecks the accepted
brief and pinned evidence, then reloads the saved headless project. An
`applied-unverified` result requires inspection of the edit and Undo record.
These point-in-time checks do not establish native editing or lock media files.
Before a later approved edit, review and accept the brief against the new project
revision, repin any analysis references at that revision, and create a new plan
and approval. A prior acceptance or preview token cannot authorize the next edit.

For reviewed basic captions, call `headless.decision.preview-captions` with
either input form. To prepare execution, call
`headless.decision.approved-preview-captions`, review the exact text, timing,
and bound font, then call `headless.decision.approved-execute-captions` with
the project and sequence IDs, returned `previewToken`, and `approved: true`.
The token is single-use and expires after ten minutes or a server restart.
The server rechecks the accepted brief, pinned evidence and project, and reloads
the project after execution. An `applied-unverified` result means the edit
committed but a subsequent verification failed; inspect the returned edit and
Undo information. Emphasis remains a review suggestion rather than styling.
Review transcript text and word timing even when recognition confidence is high;
the confidence score does not verify either one.
When outward-rounded word ranges cannot form non-overlapping groups, the plan
may use frame-sample timing instead and warns that a caption can start up to one
frame after a word begins. Original word timing remains available for review;
words with no representable frame remain unavailable.
These operations affect only the Framekit-owned headless timeline and do not
prove editable native Final Cut titles or continuous media-file fencing.

For a measured static background level, pass a pinned `vadRef` and
`music.measuredGain: { "targetDifferenceDb": 16 }` to the decision planner.
Omit `music.gainDb` to use the recommendation. An explicit gain wins and is
identified as manual. The target is 6–30 dB below dialogue (default 16).
Review `musicPlan.gainRecommendation` for speech-window RMS levels, confidence,
the proposed gain and estimated peak headroom. It requires at least 0.5 s of
speech under one placement of up to 60 s within one VAD-covered occurrence.
The local decoder supports one zero-offset mono or stereo stream per source.
A still or picture-in-picture overlay attached to that occurrence can remain
in place when a fresh probe verifies one video stream and no audio track.
All overlay probes and their source digest checks share a one-second limit.
If verification times out, the planner withholds the recommendation.
An audio track containing silence still counts as an audio track.
The estimate includes occurrence gains and budgets conservatively for up to
eight other static beds, including repeated music. Missing evidence, silence or
an exhausted level budget can withhold a recommendation. The planner never
boosts a bed or recommends less than −60 dB. Listen to the rendered mix to
check speech clarity and clipping. Source sound can include noise or other
music, and the 3 dB sample-peak margin cannot guarantee encoded peaks.
This option does not apply ducking.

For a proposed background-music placement, call
`headless.decision.preview-music` with either input form. Supply frame-aligned
rational `startTime` and `durationTime` in
the placement and a positive headless audio track. The server rechecks the
accepted brief, evidence, project and music source and returns the headless
timeline preview. This preview neither approves nor executes an edit. Native
edit support remains unavailable, and the digest is not edit authorization.
Source audio analysis does not verify the resulting mix or dialogue audibility.
Plans identify overlapping timeline music and warn that source audio may already
contain music. A no-music brief with existing music occurrences requires review;
it does not silently remove them or claim the rendered output is music-free.
When a pinned VAD reference is supplied, the music decision also includes its
reference and speech-overlap ranges mapped to the selected occurrence. Review
the ranges and coverage; they do not verify the edited mix or intelligibility.

To execute this supported **headless** placement, call
`headless.decision.approved-preview-music` with the same inputs and plan digest,
review its returned preview, then call `headless.decision.approved-execute-music`
with the project and sequence IDs, returned `previewToken`, and `approved: true`.
The token is single-use and expires after ten minutes or a server restart. The
server rechecks the plan, holds the brief's cooperative writer lock during
execution, and independently reloads the headless project. If it returns
`applied-unverified`, the edit committed but a later readback, source or
analysis check failed: inspect the returned edit and Undo information
before continuing. These checks are point-in-time; they do not lock media files
or establish native execution, dialogue audibility, or crash-atomic updates
across project, brief and analysis stores.

If an edit returns `HEADLESS_EDIT_UNCERTAIN`, a save was attempted but its
outcome is unknown. The error includes a candidate revision and Undo ID; they
are not proof that the edit committed. Reopen and inspect the exact project
before deciding whether to use Undo. Do not repeat the edit based on the error
alone. Undo checks the target, revision and recorded content before restoring.

For later Timeline IR revisions that require explicit approval, call
`headless.edit.approved-preview` with the project, sequence, current revision
and operations. Review the result, then call `headless.edit.approved-execute`
with the same project and sequence, `approved: true`, and its `previewToken`.
Execution uses the stored previewed operations and rejects changed base or result
contents, even if a revision ID is reused. The token is single-use, expires
after ten minutes, and does not survive a server restart. Preview again
if it expires, the server restarts, or execution fails. The existing
`headless.edit.execute` remains available for direct revision-bound edits and
does not require an approved preview.

Headless edit previews and executions include `warnings` for primary-lane gaps
or overlaps that prevent rendering, and for unsupported-timeline or dissolve
FCPXML preflight failures on timelines with transitions. Review these before
committing; an empty list does not guarantee every render or export will succeed.

### Resume editorial decisions in a fresh session

Use `headless.memory.inspect` with the project ID, sequence ID and current
`expectedRevision`. Omit `treatmentId` to recover the selected treatment and
history across this project. Inspection does not invoke an analyzer. History
includes superseded choices and their original brief version, author, rationale
and evidence references. Treat history as context, not current instructions.

Call `headless.memory.plan` with the same target and a `treatmentId` such as
`luxury`. It ranks selected occurrences ahead of other eligible shots and
withholds rejected or disputed occurrences. Check `conflicts` with the editor
and review `reconsider` before repeating a suggestion. Explicit and inferred
preferences are separate advisory lists. A fresh treatment shares verified
source evidence within the project and starts with independent decisions.

Use `headless.memory.record` with the target, treatment, latest memory
`digest` as `expectedDigest`, and a `decision`. Copy the exact occurrence
and evidence ID from the plan. For example, a rejection could look like this.

```json
{
  "kind": "shot",
  "occurrenceId": "pour-second-use",
  "evidenceId": "<evidenceId from the plan>",
  "value": "reject",
  "origin": "explicit",
  "author": "editor",
  "rationale": "This repeats the close-up before the reveal.",
  "references": ["review-note-7"]
}
```

Use `select` to prioritize a shot. A `direction` decision names the chosen
direction in `value` and selects its treatment. A `preference` has a `key`
and `value` and can be `explicit` or `inferred`. To correct a choice,
include its active record ID as `supersedes` on the request. To erase one
choice and its correction chain, call `headless.memory.forget` with the target,
treatment, current `expectedDigest` and active `decisionId`. Other decisions,
source observations and approved edits remain intact. Memory never authorizes
an edit. Preview and obtain approval separately.

The history and visual cache live under `FRAMEKIT_STATE_DIR/editorial-memory`
in separate project directories. Planning can run the configured visual
command on registered videos, including changed files. Only identified,
nonempty full-source observations with matching bytes, analyzer settings,
sampling policy, schema and revision qualify for reuse. The response explains
each cache decision. A changed source is unavailable for placement until its
registration matches. A brief change reopens editorial choices without
invalidating otherwise current visual evidence. Use a new project and empty
state directory for an independent blind run.

### Resolve a scene after assembly

Use the current project, sequence and revision for each call. To annotate an
existing cut, send `headless.edit.approved-preview` with `operations: []` and
the complete replacement `annotations` array. Review it before approved execution.
For example, one entry might describe a specific use of a shot.

```json
{
  "sceneId": "pour",
  "occurrenceId": "pour-second-use",
  "role": "extraction",
  "origin": "inferred",
  "rationale": "The first drops show the start of extraction.",
  "protected": false,
  "evidence": [
    { "ref": "observation-7", "start": { "value": "3", "timescale": "1" }, "end": { "value": "4", "timescale": "1" } }
  ]
}
```

Evidence spans use source seconds inside the occurrence. Framekit checks the
placement and span, while the caller supplies the observation and its meaning.
Choose `explicit`, `inferred` or `unknown` for the origin. Mark endings to preserve
with `protected: true`. Saving annotations advances the project revision.

Call `headless.scene.query` with `query: { "role": "extraction" }`. Add
`occurrenceId` or rational timeline time `at` to narrow the results. The end
time is exclusive. Ask which occurrence the editor means when several match.
Review stale or conflicting annotations before replacing them. Unknown intent
and missing evidence cannot authorize a scene extension.

For a resolved occurrence, pass the same query to `headless.scene.preview`
with `extendBy: { "value": "1", "timescale": "2" }` for half a second.
This extends in place without moving later shots. It rejects insufficient
source handles, same-track collisions and interference with protected sections.
Only after approval, use the returned token with `headless.edit.approved-execute`.
Protection applies to this scoped workflow. General Timeline IR edits can still
change the cut. Query again after edits to check evidence and split lineage.
Annotations stay in the Framekit project when exporting to FCPXML.

### From a brief to an editable cut

Call `headless.rough-cut.preview` with the `guided` form shown in tool
discovery. Supply the brief, project name, authorized local files or folders,
and new MP4 and FCPXML paths. The server creates a fresh project and registers
sources, refreshes analysis and reports coverage before planning. Supply
`guided.actions` for explicit action names. Review the proposed ranges, warnings, storyboard availability and
outputs with the user. Without matching analyzed ranges, whole clips are a
review proposal only. Source audio is preserved.

Before approving straight cuts, compare the requested ranges in `plan.shots`
with `provenance[].sourceRange`. Both use file-relative seconds, including
the in-point and excluding the out-point. Inferred ranges use the nearest
source frames and a whole number of sequence frames (ties round up). Visual
observations round inward to stay within the evidence. If an explicit duration
or placement cannot span whole frames on both sequence and output grids,
choose representable boundaries and preview again.

For mixed rates, `provenance[].conform` shows the source and output rates.
With `videoSampling` set to `hold-at-output-pts`, each output
frame shows the source presentation active at the in-point plus the elapsed
clip time. Some frames can repeat or be skipped. For example, eight frames
at 24 fps beginning at source frame 1 of a 30 fps clip cover [1/30, 11/30)
seconds and show frames 1, 2, 3, 4, 6, 7, 8 and 9 (zero-based). FCPXML
retains the source start of 1/30 second. Each next sequence offset advances
by the approved duration, here 8/24 second. This describes headless output.
Final Cut playback requires separate verification.

Follow `next.tool` with `next.arguments` in the same server session. Add
`approved: true` only after explicit edit approval or `approved: false` to
cancel. The server keeps the last 32 pending guided previews. A restart,
expired review or changed input requires a fresh preview. Cancellation leaves
the registered project at its prior revision. Guided delivery reports
`delivery.state` as `cancelled` and clears the next action. The listed output
paths describe the discarded preview. Inspect output files before
retrying an interrupted render or export.

Stop at `local-complete` for local work. Supplying `targetLibraryPath` offers
a separate publish preview. Review its destination, source proof and foreground
effects before requesting explicit dispatch approval. Follow the job ID and
request separate approval for headed verification when prompted. Pending or
failed jobs do not prove delivery. Never repeat an uncertain dispatch or use a
UI fallback. Only `nativeVerified: true` reports matching native readback.

For render-only rough cuts, call `headless.rough-cut.preview` with the project,
sequence, semantic plan, and `render` parameters, omitting `fcpxml`. The preview
reports FCPXML as `not-requested`. Execute the same request with `approved: true`
and its `planDigest` to commit and render without an FCPXML artifact. To export,
include `fcpxml` with a path and explicit target in both calls; adding or removing
the target requires a new preview because the digest binds the output intent.

To check motion around an action or a cut, choose one of these read-only calls.
Both use `centerSeconds` relative to the first video presentation and a positive
`radiusSeconds` of at most 1. For example, start with a radius of 0.25 around
the action, then recenter on a returned sample's `seconds` to inspect it more closely.

- Send `rough-cut.plan` only `projectId` and `sourceMotion`. Include the registered
  `mediaId`, full `expectedRevision`, center and radius in `sourceMotion`.
- Send `headless.render.frames` only `renderId` and `motion`. In `motion`, include
  the cut center and radius, plus `expectedRevision` and `artifactDigest` from
  `headless.render.reverify`'s `observation.revision` and `observation.fileDigest`.
  The server rechecks the artifact and revision before and after decoding.

Compare `requested`, endpoint-`clamped` and frame-aligned `decoded` bounds in
seconds. Each sample includes its actual PTS, time in seconds and side by
presentation start. The frame starting on the boundary belongs to `after`.
Check `missingSides` for a side without samples. `cadenceTicks` measures spacing
between returned stills in the video timebase. `gaps` reports time in seconds
uncovered by the full presentation timeline, including at the window edges.
Skipping a still during sampling creates no gap. Ordered stills cannot establish
what happened between them.

When `playback.status` is `local`, open `playback.localFile` under the state
directory's `visual-reviews` folder. This silent MP4 is limited to two seconds,
640 × 360 and 4 MiB. Discontinuous timing or unavailable encoding can leave
only the ordered sequence of up to 12 PNGs at 240 × 160. These use local files
unless `FRAMEKIT_VISUAL_REVIEW=agent` authorizes MCP image blocks in sample order.
The clip always stays local. Narrow the window if it exceeds 240 presentations
or the 30-second decode budget. Neither call creates an edit or approval.

To visually review a completed headless render, call `headless.render.frames`
with its `renderId` and either `times` (1–12 seconds values) or `titleOffset`
(start with `0`) to sample each title in pages of up to 12. With `titleOffset`,
`titlePhase` selects `early`, `middle` (the default), or `late`, at 10%, 50%,
or 90% of each title's duration. Request all three and additional `times` at
cuts or background changes; these are still samples, not continuous coverage.
The result contains ordered PNG images and matching title IDs, text and times;
use `nextTitleOffset` while `hasMore` is true. The tool checks the render before
and after extraction and returns no images if the artifact changed. Inspect
all pages for face overlap and contrast, revise the edit through the normal
preview and approval flow when needed, then inspect the new render again. These
images sample the actual output, but do not show motion, audio, all frames or
native Final Cut behavior. Extraction verifies the presentation timestamp of
the frame containing each requested time and fails if it cannot be established.

Ordinary `rough-cut.plan` uses indexed evidence. It prefers dialogue when
available. Use `capabilities: ["visual"]`, a scene, subject or motion filter,
or a query matching a timed visual label to find visual shots. Adjacent
observations stay separate even when their usable coverage merges. Visual
and speech ranges are source-relative and clipped to the requested interval. Inspect
`shots[].visualEvidence` for the observation ID, analyzer and confidence
(`null` when unknown). A filename can retrieve media in `media.index` but
cannot confirm an action. A full-source fallback has zero confidence and
no matched properties. Check `candidateDiagnostics` for rejection counts,
the candidate count before `maxShots` and actions lacking timed support.

When ordinary `rough-cut.plan` returns no shots, check `diagnostics.cause`,
`missingEvidence` and `nextAction`. In `diagnostics.counts`, `indexed` counts
sources with evidence and `filtered` counts those excluded by the query.
The planner’s `candidateDiagnostics.filteredCount` counts entries that reached
candidate selection. Check the project and registered video first. If a filter removed the indexed footage, broaden the query. For stale
evidence or a configured provider with no observations, run `media.understand`
with the same project and media IDs. Review uncovered footage when analysis
succeeded but produced no usable ranges. An empty result cannot establish
that an action never occurred.

Use `framekit doctor runtime --json` to compare `requirements` with
`readiness` before analysis. A silent visual cut needs neither speech
transcription nor an audio track. Discovery checks for an executable without
running the analyzer or connecting to Final Cut. A configured provider can
still fail during analysis. Check each `media.understand` analysis record's
`outcome` for missing streams, dependency errors, timeouts, invalid output,
partial coverage or successful empty results. The production command factory
has no noise analyzer.

For registered headless video without a configured visual analyzer,
`media.understand` returns local FFmpeg measurements in `signalDiscovery`.
The visual analyzer remains unconfigured. An empty indexed visual plan can
suggest frame review in `nextAction`. Send `rough-cut.plan` a `projectId` and
`visualReview` with `mediaIds` and requested `actions`, then follow each
`localReviews[].review` call to inspect the frames. Missing actions remain
unverified until supported by observations. Repeat the returned
`scopeMediaIds` on submission and replan to keep other reviewed sources
out of this proposal. Use `frameReview.replan` for
those observations, which stay separate from the provider index.

For local source review, use the `analysis[].review` call from a guided preview
or send `rough-cut.plan` a `projectId` and `frameReview` with the registered
`mediaId`, full `expectedRevision` and requested `actions`. FFmpeg and ffprobe
sample the source locally when no external visual analyzer is selected.
By default, inspect the returned `localFile` names under `visual-reviews` in
the Framekit state directory. Only if image sharing is authorized, start the
server with `FRAMEKIT_VISUAL_REVIEW=agent` to receive PNGs in frame order.
No image interpretation is performed by local sampling.

To browse without images, add `"indexOnly": true` to that `frameReview`.
Each page contains up to 240 candidates in 128 KiB of UTF-8 JSON and no
pixels. The local discovery budget is 480 sampled frames per source.
Candidate counts can be lower when adjacent similar frames share a measurement.
Pagination covers that sample. Check coverage before drawing conclusions
about longer sources.

To see specific frames without making an edit, keep the project, revision,
media and actions unchanged. Replace `indexOnly` and any cursor with, for example,
`"positions": [{"candidateId":"<candidate.id>","indexId":"<index.indexId>"},{"targetSeconds":1.25}]`.
Use the actual IDs from the index. A time-only request needs no index.
Up to 12 positions return ordered `results` with the original `seek`, resolved
first-video-relative seconds and frame ticks, or a failure reason. Use the
zero-based `imageIndex` among PNGs after the text block. Each image is at most
240 × 160 pixels and 196,608 base64 characters. Delivery status describes
the requested positions. Each result's coverage describes sampling.

A client without vision can add `"supportsImages": false` for local files
(`vision-unsupported`). Host policy takes precedence (`policy-denied`).
Neither case uploads images. If no position resolves, inspect the reasons
and check the media and FFmpeg. For partial results retry missing positions.
Refresh a stale index before reusing candidate IDs. To submit a review use
the result's page ID and exact bounds with the response's source digest.

Follow `nextCursor` as `frameReview.cursor` with the same inputs in this server
session within 15 minutes. Check `coverage.ranges` and `limitations` on each page.
To check a gap, omit the cursor and set `targetSeconds` relative to the first
video frame. A partial sample cannot establish that an action never occurred.
Submit one `frameReview.observation` with `pageId`, `sourceDigest`, `frameId`
and the issued frame's half-open `start` and `end` ticks. Keep `targetSeconds`
for targeted frames. The enclosing `measurement` describes a different interval.
Use `kind: "interpretation"` with a label and confidence from 0 to 1, or
`kind: "unknown"` with null confidence and no label.

For a batch, send `frameReview.observations` with up to 12 such items from
one registered video. For each direct seek, include that item's original
`seek.targetSeconds` as `targetSeconds`. For indexed frames omit it. Keep
`mediaId`, `expectedRevision` and `actions` on the enclosing `frameReview`.
Do not mix a batch with a cursor, positions, a top-level seek or a single
observation. Malformed requests fail before submission. Inspect each decision
in input order for validation, related candidate IDs and a corrective action.
An exact retry returns the same batch identity without adding evidence.

Copy each returned frame's `observationFields` and add your interpretation or
unknown fields. For a single observation move any `targetSeconds` to the
enclosing `frameReview`. Match `observationTrace` to `decisions` by `id`.
Each planner recommendation gives a disposition, reason, and either the
issued source ticks and timebase or an explicit missing source. A selected
`shotOrder` is one-based. The frame alone cannot establish the duration of
an action. Keep `missingActions` with the proposal. A failed submission can
return unresolved validation IDs for diagnosis. These do not establish a
saved observation or count as successful submissions.

On replan you can send `agentDecisions` with an observation `id`, your own
`reason`, and a `disposition` of `selected`, `rejected`, or `unresolved`.
Use each current ID once. Selection requires a bound, positive-confidence
interpretation. These annotations are returned separately for this call
only. Save them with the first proposal. They do not change planner shots,
verify a label, or approve an edit.

To resume across pages or a restart, replace `observations` with the returned
`batchId` and `replan: true` on the same project, revision and media. You can
change actions or set `maxShots` to limit a batch. Check excluded, redundant
and over-budget frames even when nothing was selected. For sparse frames,
use the suggested `surroundingReview` arguments if tool discovery advertises
`sourceMotion`. Otherwise inspect nearby positions. These are review requests,
and the single frame alone establishes no longer interval.

For a five-second cut, include these fields directly in `guided` or
`rough-cut.plan.visualReview` alongside the source or media IDs.

```json
{
  "actions": ["grind", "pour", "serve"],
  "targetSeconds": 5,
  "maxShots": 2,
  "optionalActions": ["serve"],
  "excludedLabels": ["reset"]
}
```

Use explicit action labels. The selector reserves required actions before
optional ones and skips takes overlapping an observed reset. Compare
`policy`, `omittedActions`, `excludedActions`, `alternatives` and
`durationMet` before preview. A missed target leaves supported ranges intact.
With these constraints and no timed match, guided planning returns review
instructions and an empty plan. No whole clip is substituted.

For frame review, keep `actions` beside `mediaId` and repeat the four
constraints inside `frameReview.policy`. Outer `frameReview.targetSeconds`
still seeks a frame. Watch the local `sourceMotion` playback before extending
a batch observation. Only when its label holds throughout the decoded window,
replay the batch with `timing: [{ frameId, playbackId, confirmed: true }]`
using the anchor frame ID and `playback.id` from the same server within
15 minutes. Stills alone cannot support this step. Request a narrower
window if necessary. Preview the resulting proposal separately.

Use `frameReview.replan: true` without a cursor or observation. Review the
missing actions and the proposed single-frame ranges. Compare
`reviewedDurationSeconds` with the requested length. Six matching frames at
24 fps cover only a quarter of a second. Send `reviewProposal`
and `render` with optional `fcpxml` to `headless.rough-cut.preview`. Review
all pages and request explicit approval before executing. A restart requires
new cursors and a fresh preview. Reopen the same source and sampling targets
to retrieve still-valid observations. If replanning reports that review evidence
changed, request a fresh page without a cursor for the same source and sampling
target. Review the new frames and submit their exact bounds. Earlier labels
remain tied to the original evidence.

To review visual candidates, call `rough-cut.plan` with a headless `projectId`
and `visualReview` such as `{"mediaIds":["video-1"],"actions":["grind","pour","serve"]}`.
Use IDs returned by registration. The configured visual analyzer must provide
timed scene or subject labels matching the requested actions, ignoring case.
Check `sources` for audio availability and source-wide motion, and
`missingActions` for gaps. A missing match does not prove the action was never
filmed. The proposed `plan` compares combinations of takes in request order.
It prioritizes action coverage, avoids replaying overlapping ranges from the
same source bytes and favors timed takes over single-frame or unknown-confidence
matches. Check `plan.warnings` for actions left out of the sequence and inspect
adjacent frames before assuming an action is complete. Use explicit selections
for intentional repeats. Overlapping detections of the same action on identical source
bytes are suppressed when the overlap covers at least 90% of the longer range.

Pass the returned `plan` to `headless.rough-cut.preview` to inspect the frames.
To compare another take or trim a shot, call the planner again with
`visualReview.selections` in edit order. Copy `mediaId`, `sourceDigest`,
`action`, `startFrame` and `endFrame` from each candidate. You can narrow
the zero-based range within the candidate (end exclusive). Frame numbers
use the registered video stream rate. Preview the resulting plan again.

For a semantic rough-cut plan, `headless.rough-cut.preview` also returns an MCP
PNG image and storyboard metadata alongside the existing JSON preview. The
sheet samples each primary shot start and each title midpoint in chronological
order; metadata identifies each sample's timeline and source time, media
digest, proposed revision, and plan digest. Inspect the image, revise the plan
or operations if needed, and preview again before executing with the new
digest and explicit approval. Preview does not change the project or source
media. A later rough cut appends its shots to the existing primary storyline;
it does not replace earlier edits. Use the current revision and review the new
preview before executing. Each sheet contains up to 12 samples at up to 640 × 360 pixels
each. Send `storyboard.nextCursor` as the sole `storyboardCursor` argument to
`headless.rough-cut.preview` until there is no next cursor. Pages retain the
same plan digest. Restart the preview if the 15-minute cursor expires. It does not show motion or audio, and frame-rate conversion can select
a nearby source frame. Unsupported visual compositions or sample limits return
JSON and a plan digest without an image; `storyboardUnavailable` explains why.
FFmpeg and its drawtext support are required for storyboard rendering.

Publishing an approved rough cut requires its verified video and FCPXML to
remain as regular files at their approved paths with unchanged contents;
symbolic links are not accepted. The publish preview's
`sourceProof.renderArtifact` reports the checked video path, SHA-256 digest,
and byte count; `sourceProof.renderer` reports the renderer identity recorded at
execution. Older rough-cut execution records without a verified video or
renderer identity cannot be published. Restore the project to its pre-execution state,
or recreate the intended edit in a fresh project, then use new output paths and
run a new approved preview and execution to create current evidence.
Publication also rejects a saved render plan or verification record that does
not match the approved timeline, revision, target and output, including for
edits without titles.

Headless title rendering checks glyph coverage in the selected font and fails
when a glyph is missing or a variation or joined sequence cannot be verified.
It also rejects titles whose measured horizontal or conservative vertical font
bounds cannot fit the requested output and position. This check is not a visual
verification: inspect the rendered text, including line breaks and edges.
Set `FRAMEKIT_RENDER_FONT` to a suitable font file when the default lacks the
needed characters. An unavailable configured font fails rendering instead of
falling back to another font. Rough-cut previews with titles require a renderer
that can inspect the selected font and cover the requested characters. The preview
binds the font digest, family, face and renderer identity; execution rejects a changed font and
renders from a checked copy. The video and FCPXML output paths must not replace that font, including
through an alias. Publish verification checks the saved render's font binding
against the approval and reports the verified headless font digest and renderer.
The rough-cut FCPXML requests the same family and face and records the font digest;
it reports native font availability as unverified until checked on the Final Cut target.
Title-bearing approvals created before font and face binding
must be previewed again. A storyboard using a different or unverified font is
reported unavailable. Glyph coverage alone does not establish visual correctness
or shaping. Unstyled titles use a canvas-scaled size (44 pixels at 720p) and a
black outline in headless renders; titles with only an explicit font size retain
the outline. Unstyled, unpositioned titles use a centered baseline; unpositioned
titles with a style object center the text box vertically.
Storyboards reject timelines containing styled or positioned titles, including titles
with only a font size. The outline is not encoded in FCPXML; native
Final Cut appearance remains unverified. Explicitly styled or positioned titles
retain their requested settings.
For standalone FCPXML export, a positioned basic title is represented by a
height-normalized title transform using the project video format. Export fails
if format dimensions are unavailable or primary video dimensions differ. Native
position and round-trip behavior remain unverified; styled titles remain unsupported
by this exporter.

For a headless cross-dissolve, the incoming source must have a pre-roll handle
at least as long as the transition. The blend uses that handle before the cut,
while frames and audio after the cut retain the approved source timing. The
renderer rejects insufficient handles before writing the output.
For explicitly tagged limited-range BT.709 video, the headless dissolve uses
linear-light blending with frame-center sampling. Before a dissolve handoff,
Framekit re-probes referenced media and rejects metadata that differs from the
stored registration. FCPXML handoff supports one dissolve between two primary
clips with explicitly tagged limited-range BT.709 video and either matched
mono 48 kHz audio or no clip audio; independent audio must also be mono at
48 kHz. Other combinations fail before handoff.

When all used audio streams are mono, the headless mono output applies a
−3.01 dB adjustment after mixing. This matches the standard mono downmix of
the tested 48 kHz Final Cut stereo reference; other input channel layouts
retain their existing headless behavior and are not covered by that result.

Headless render verification measures the first output audio stream's decoded
true peak using FFmpeg. The reported peak must be below 0 dBFS; a value rounded
to 0.0 dBFS fails conservatively. If verification reports an excessive peak,
reduce the mix gain and render again. A measurement failure also fails
verification. Silent audio is accepted.

It also counts decoded video frames and compares the count with the requested
frame rate and timeline duration. An exact whole-frame count must match; when
the requested duration contains a fractional frame, either adjacent whole-frame
count is accepted. The output container duration must be within one requested
output frame of the timeline. A missing or mismatched count or excessive
duration fails verification. Counting frames decodes the video and can increase
verification time for long outputs.

For a timeline of 0.2 to 120 seconds with up to 32 contiguous, untransformed
video clips and no titles or transitions, verification also compares black
output intervals of at least 0.2 seconds with the corresponding unchanged
registered source ranges. It rejects an interval when the source is
substantially non-black; intentional black source ranges are allowed. This
narrow comparison does not verify visual content in other timelines or prove
that a non-black output matches its source. The comparison is limited to eight
source-range pieces and 30 seconds of analysis; a black interval that crosses a
clip boundary with a piece under 0.2 seconds cannot be compared. If the
comparison cannot complete, verification is unavailable.

Empty `timeline` for step 1:

```json
{
  "schemaVersion": 1,
  "project": { "id": "example-project", "name": "My edit" },
  "sequence": {
    "id": "example-sequence", "name": "My edit",
    "durationTime": { "value": "0", "timescale": "1" },
    "frameDuration": { "value": "1", "timescale": "30" },
    "occurrences": [], "storyElements": [], "markers": [], "captions": [],
    "titles": [], "transitions": []
  },
  "resources": [],
  "revision": { "id": "initial", "sequence": 0, "timestamp": "2026-01-01T00:00:00.000Z" }
}
```

Example `edit` for step 3, with two one-second clips and a two-second music bed:

Version 1 requires at least one clip; `title` and `music` are independently
optional. When present, each section must satisfy its normal validation rules.
An individual video clip may specify `nativeAudioRole` as `dialogue` or a
`dialogue` subrole such as `dialogue.alternate` when its registered source has
exactly one audio stream. Framekit re-probes the source before accepting the role
and before rendering or export, rejecting changed or unverifiable metadata. The
role is included in the approved preview and exported FCPXML; omitting it leaves
the native role unspecified. Tabs, carriage returns and newlines are rejected
because XML would normalize them.

New or changed local connected audio in headless edits requires exactly one audio
stream with verified bounds covering the requested source range. Rough-cut output,
FCPXML export, headless rendering and publication proof require those bounds for
all local connected audio. Files with ambiguous streams or unavailable bounds are
rejected. Framekit re-probes referenced connected audio and rejects metadata that
differs from the registered source. Older registrations without stream bounds
need to be registered in a new project. Music `gainDb` must be between -60 and +12 dB
inclusive. This bound does not guarantee that the combined audio mix avoids
clipping.

```json
{
  "schemaVersion": 1,
  "clips": [
    { "id": "shot-1", "mediaId": "VIDEO_ID_1", "sourceStartTime": { "value": "0", "timescale": "1" }, "durationTime": { "value": "1", "timescale": "1" } },
    { "id": "shot-2", "mediaId": "VIDEO_ID_2", "sourceStartTime": { "value": "1", "timescale": "1" }, "durationTime": { "value": "1", "timescale": "1" } }
  ],
  "title": { "id": "opening", "text": "Hello", "startTime": { "value": "0", "timescale": "1" }, "durationTime": { "value": "1", "timescale": "1" } },
  "music": { "id": "bed", "mediaId": "AUDIO_ID", "sourceStartTime": { "value": "0", "timescale": "1" }, "startTime": { "value": "0", "timescale": "1" }, "durationTime": { "value": "2", "timescale": "1" }, "gainDb": -12 }
}
```

For step 4, an export request has this shape; use the revision returned by the
execute call and choose a new file path and unique target IDs:

```json
{
  "projectId": "example-project", "sequenceId": "example-sequence",
  "expectedRevision": { "id": "EXECUTED_REVISION_ID", "sequence": 4, "timestamp": "EXECUTED_REVISION_TIMESTAMP" },
  "outputPath": "/path/to/new-edit.fcpxml",
  "target": { "provider": "final-cut", "libraryUid": "my-library", "eventUid": "my-event", "projectUid": "my-project-v1", "sequenceUid": "my-sequence-v1", "materialization": "versioned" }
}
```

Copy the complete revision object from the execute result; the revision values
above are placeholders, not a fixed sequence number.

Times are exact rational seconds and must align to the sequence frame grid.
Video source starts and durations must also align to the registered source frame
rate; source ranges must fit the probed video stream. If stream bounds are unavailable,
register the source in a new project or use media with probeable stream timing.
Version 1 supports an
ordered primary video sequence, one basic unstyled title contained in a single
clip, and one audio-only music source with static gain. The edit requires an
empty timeline; styling, unsupported effects, stale revisions, changed media,
and invalid or ambiguous sources are rejected. Preview and execute check
FCPXML support before committing an edit. For a title, preview selects a font
covering its text and binds its face and file digest to the edit. If the font
changes, preview the edit again; later rendering and FCPXML export also reject
a changed bound font. Standalone rendering and FCPXML export reject titles
without a bound font; create a new previewed edit to bind one. Rough-cut
execution already produces its approved video and FCPXML, but its canonical
titles may need a bound-font edit before a separate render or export. The exported FCPXML requests that face, but its availability
on the Final Cut target remains unverified. The resulting file is a candidate
for manual import: artifact verification does not prove Final Cut import,
playback, editability, or video export.

### Review a rendered correction

Use `headless.feedback.preview` when feedback refers to a specific render of
the current headless project. Reopen the project and call
`headless.render.reverify` first. Supply `projectId`, `sequenceId`,
`expectedRevision`, `renderId`, and the returned `observation.fileDigest` as
`artifactDigest`. Identify the occurrence by `occurrenceId`, `mediaId`, and the
registered `sourceDigest`. Select a nonempty interval from `startFrame`
through the frame before `endFrame` in a zero-origin sequence rendered at
the sequence frame rate. Both digests are lowercase SHA-256 hex.

Include a short `reason` and a `decision`. Use `keep` to leave the selection
alone or `reject` to withdraw a pending change on the same render, occurrence
and exact interval. Neither issues a token. An `adjust` request without a
specific `change` returns `review-required`. Choose the target with the
reviewer before submitting a change. The server never infers edit boundaries
from the reason and excludes feedback submissions from telemetry.

| Feedback | Selected range | Example `change` |
| --- | --- | --- |
| Shorten a pause | Confirmed silent interval inside one clip | `{"type":"shorten-pause","retainFrames":12}` |
| Recover a clipped word | Beginning of the affected clip | `{"type":"restore-onset","frames":4}` |
| Keep the second take | Entire unwanted take | `{"type":"keep-take","retainedOccurrenceId":"take-2"}` |
| Lower music | Entire music occurrence | `{"type":"music-gain","gainDb":-22}` |
| Extend a caption | Exact editable title interval in its primary clip | `{"type":"caption-duration","titleId":"cue-2","durationFrames":45}` |

A pause edit removes the center of the selection. Onset recovery needs unused
source frames. These edits and take removal shift later clips and require a
contiguous primary video storyline without connected layers, fades, markers,
titles or transitions. Music changes set a lower absolute gain between −60 and
0 dB. A title extension must fit in its clip without overlapping another title.

Review `before`, `after`, `diff`, `durationDeltaFrames`, `downstream` and
`warnings`. Only a `preview` result can be approved. Pass its token, project,
sequence and `approved: true` to `headless.edit.approved-execute` after fresh
approval. Execution rechecks the reviewed file and current project. Render
and verify the revised edit before another round. Older previews become
stale when the revision changes.

To keep the original edit restorable across rounds, supply the previous
feedback edit's `undoId` as `priorFeedbackUndoId` on round two. Continue with
the returned `seriesUndoId` for each further round. Use `headless.edit.undo`
with the current revision and either the latest `undoId` for one change or
`seriesUndoId` for the entire series, even after a restart. An intervening
edit breaks the series. Undo restores content under a new revision.

### Place a still or picture-in-picture overlay

Register a single-frame PNG (including alpha), JPEG or silent video with
`headless.media.register`. After placing the primary clip, pass an operation
like this to `headless.edit.approved-preview` with the latest revision.
Substitute the registered media ID and the primary occurrence ID.

```json
{
  "type": "insert-occurrence",
  "occurrence": {
    "id": "logo-1", "name": "Logo", "role": "video", "track": 2,
    "mediaId": "registered-logo", "attachedTo": "primary-1",
    "startTime": { "value": "1", "timescale": "1" },
    "durationTime": { "value": "2", "timescale": "1" },
    "transform": { "scaleX": 0.5, "scaleY": 0.5, "positionX": 400, "positionY": 200 }
  }
}
```

The interval starts in sequence time and excludes its end. Keep both ends
on the sequence frame grid and inside one primary clip. Stills use the
occurrence duration with zero source offset. Picture-in-picture needs a
single silent video stream at the sequence frame rate and a frame-aligned
source offset. Use the same frame rate for output. Rotation, animated images
and transitions with overlays are unsupported.

Scale multiplies source dimensions. Use equal factors to preserve aspect
ratio. Offsets move the center in output pixels, right and up positive.
Higher positive tracks draw on top. Avoid overlapping items on the same
track. Edges outside the canvas are cropped. Review the proposed placement
before passing the single-use token and explicit approval to
`headless.edit.approved-execute`.

Render with `headless.render`. Verification compares decoded RGB samples
against independently decoded layers on the first and last active frames.
It can return unavailable for fully obscured layers, insufficient visible
pixels, more than 32 overlays, frames above 4096 × 2160 pixels in area or a
30-second decode budget overrun. Review the actual result with
`headless.render.frames`. For FCPXML use matching primary dimensions as the
output canvas. Export rejects mixed primary dimensions and combinations
with titles or transitions. XML verification does not establish native import.

### Set project brand defaults

Read `timeline.project.brandKit` through `headless.project.inspect`. When
absent, existing title defaults apply. To set it, send this operation in
`headless.edit.approved-preview` at the inspected revision. Omit `logo` if
you only need typography. Otherwise, register the image first.

```json
{
  "type": "set-brand-kit",
  "kit": {
    "titleStyle": {
      "color": "#fffaf0", "backgroundColor": "#102030",
      "fontSize": 36, "alignment": "center"
    },
    "logo": {
      "mediaId": "registered-logo",
      "transform": { "scaleX": 0.5, "scaleY": 0.5, "positionX": 120, "positionY": 60 }
    }
  }
}
```

Use six-digit hex colors, a positive font size up to 1024 pixels and optional
`left`, `center` or `right` alignment. The background is an optional box behind
the text. Preview resolves the server's configured title font and the logo
digest. To require a specific face, supply the inspected `font` object with
its family, style, PostScript name and digest. The renderer currently uses
one configured face. A mismatch, missing glyph or missing asset blocks the
operation. Review the resolved values before approving and executing.

New `add-title` operations inherit defaults field by field. Explicit supported
styles take precedence. To place a logo, use `add-brand-logo` with a new
`id`, primary `attachedTo`, positive `track`, `startTime` and `durationTime`.
An explicit `transform` replaces the logo transform. The same overlay limits
apply. Review the resolved title and logo in the proposed timeline.
Use `set-brand-kit` with `kit: null` to clear defaults. Changing or clearing
the kit creates a new project revision and leaves existing placements and
titles intact. Styled titles are headless-render only. FCPXML export and
storyboard generation reject unsupported styling.

### Optional analysis providers

Optional local analysis commands are selected with
`FRAMEKIT_SPEECH_ANALYZER`, `FRAMEKIT_AUDIO_ANALYZER`,
`FRAMEKIT_VISUAL_ANALYZER`, and `FRAMEKIT_METADATA_ANALYZER`. Each provider
receives one JSON request on standard input and returns a typed JSON result on
standard output. `FRAMEKIT_ANALYZER_TIMEOUT_MS` changes the bounded provider
timeout. Missing providers report unavailable analysis; they do not invent
media descriptions.

To reuse visual observations across calls, set `FRAMEKIT_VISUAL_ANALYZER_VERSION`
and `FRAMEKIT_VISUAL_ANALYZER_MODEL_ID` to public identifiers for the backend
and model. Update them when the implementation or weights change. Never use
credentials as identifiers. The command must return a nonempty result with
`observedRange` covering the source in seconds, for example
`{"start":0,"end":12}` for a 12-second source. Only report coverage actually
analyzed. Changes to the command or its environment invalidate reuse.
Without both identifiers and verified coverage, request fresh visual analysis.

For a Framekit-owned headless project, pass its `projectId` and a registered
`mediaId` to `speech.analyze`, `audio.analyze`, or `media.understand`. Speech
and audio also accept an optional source-relative `range`. The project is
reopened before and after analysis, so an observed missing or changed source or
project revision fails the request before a new understanding is saved. This is a source-file check, not proof of
native Final Cut occurrence identity or continuous filesystem fencing.

To pin existing provider-reported analysis, call `headless.analysis.pin` with
`projectId`, `sequenceId`, the current `expectedRevision`, registered `mediaId`,
`kind` (`speech`, `vad`, or `audio`), and a source-relative `range`. The tool
returns a content-addressed `ref` containing source, provider, revision, range,
and artifact identities. It checks the registered source, current project, and configured analyzer descriptor;
missing, incomplete, inferred, or conflicting analysis is rejected. Re-analyze when the source, provider, or coverage changes; pin again for the
current project revision.
Pinning is not an edit approval, native occurrence proof, or proof of an edited
mix; editing workflows must verify the reference again at their own boundary.

Pin speech and audio provider/model revisions with
`FRAMEKIT_SPEECH_ANALYZER_VERSION` and `FRAMEKIT_AUDIO_ANALYZER_VERSION`.
To include model identity in speech provenance, set
`FRAMEKIT_SPEECH_ANALYZER_MODEL_ID` to the exact model identity and revision. This is a declared identity; update it
when the model changes. To additionally check one local model asset, set both
`FRAMEKIT_SPEECH_MODEL_ASSET_PATH` to its absolute file path and
`FRAMEKIT_SPEECH_MODEL_ASSET_SHA256` to its lowercase SHA-256. Framekit checks
that file before and after speech analysis, when reusing cached speech, when
pinning speech evidence, and around evidence-bound headless decision execution.
Missing or changed bytes are rejected. This is
point-in-time verification of the configured file: an opaque command may load
other files or ignore it, so it does not prove the complete model that ran.
Command providers capture their execution environment and report a
`configurationDigest` derived from that environment, executable path and
declared provider version. Configuration changes invalidate incompatible cached
analysis. Raw environment values are not included in provenance. Update the
declared version when executable or model data changes at an unchanged path.

Audio results identify their measured signal with `signalScope`. Existing
source-file providers default to `source`; those results are useful for source
analysis but cannot verify timeline gain changes. Occurrence-aware providers
receive an explicit `occurrenceId` and must return that same ID with
`signalScope: occurrence`. Source-only or mismatched evidence cannot be used
as a post-edit occurrence measurement.

Audio payloads require finite loudness/peak values and nonnegative silence and
sample counts. Malformed payloads fail `audio.analyze`; `media.understand`
reports audio unavailable while preserving successful transcription and other
analysis. Providers may report `sourceTimebase` as a positive rational clock and
`signalFormat` with positive integer `sampleRate`/`channels` and an optional
nonempty `channelLayout`. Declared range timing and format are validated and
retained. `coverageProvenance` distinguishes provider-reported coverage from
a runtime-inferred range; inferred coverage does not establish observed evidence.

For source-file loudness in a checkout, the optional
`apps/mcp-server/runtime/ffmpeg-audio-backend.py` command requires Python 3,
`ffmpeg` and `ffprobe` on `PATH`. Select it with `FRAMEKIT_AUDIO_ANALYZER` and
pin the installed FFmpeg and backend versions as part of your environment. Set
`FRAMEKIT_AUDIO_ANALYZER_VERSION` to record that provider version in analysis
provenance. The
executable also ships in the package's MCP runtime assets. It measures one
mono/stereo source audio stream with zero stream offset, returning integrated
LUFS, oversampled true peak and silence below -60 dB for at least 100 ms.
Requested bounds are quantized inward to sample coordinates; decoded coverage,
measured ranges, source clock and channel format are retained. Ambiguous
streams, short/silent or truncated signals and invalid tool output are
unavailable. Occurrence/output requests are rejected before media tools run;
this source measurement cannot verify a timeline gain change.

The existing Whisper backend can optionally run local Silero VAD. Install
`silero-vad`/PyTorch and provide a local JIT model through
`FRAMEKIT_SILERO_VAD_MODEL` plus its required SHA-256 in
`FRAMEKIT_SILERO_VAD_SHA256`; the backend never downloads a model. When both
are set, Framekit also rechecks the VAD file at the provider evidence
checkpoints. The VAD path must be absolute. As with speech assets, this does
not prove that an arbitrary command used the file. Include the
package/model/backend revisions in `FRAMEKIT_SPEECH_ANALYZER_VERSION`.
For an npm installation, the executables are under
`node_modules/@morshoto/framekit/dist-package/apps/mcp-server/runtime/`:
set `FRAMEKIT_SPEECH_ANALYZER` to `speech-analyzer-wrapper.mjs`,
`FRAMEKIT_SPEECH_BACKEND` to `whisper-speech-backend.py`, and
`FRAMEKIT_AUDIO_ANALYZER` to `ffmpeg-audio-backend.py`. Put the Python
environment containing the selected Whisper and optional Silero dependencies
on `PATH`, and set `FRAMEKIT_WHISPER_MODEL` to a locally prepared model.
For example, from a directory with a local npm installation on Apple silicon:

```sh
python3 -m venv .venv-framekit-analysis
. .venv-framekit-analysis/bin/activate
python -m pip install 'mlx-whisper==0.4.3' 'silero-vad==6.3' 'torch==2.15.0'
runtime="$(npm root)/@morshoto/framekit/dist-package/apps/mcp-server/runtime"
export FRAMEKIT_SPEECH_ANALYZER="$runtime/speech-analyzer-wrapper.mjs"
export FRAMEKIT_SPEECH_BACKEND="$runtime/whisper-speech-backend.py"
export FRAMEKIT_AUDIO_ANALYZER="$runtime/ffmpeg-audio-backend.py"
export FRAMEKIT_WHISPER_BACKEND=mlx-whisper
export FRAMEKIT_WHISPER_MODEL="/absolute/path/to/prepared-local-model"
export FRAMEKIT_SPEECH_ANALYZER_VERSION="mlx-whisper-0.4.3:YOUR_MODEL_REVISION:silero-6.3"
export FRAMEKIT_SPEECH_ANALYZER_MODEL_ID="YOUR_MODEL_REVISION"
export FRAMEKIT_AUDIO_ANALYZER_VERSION="YOUR_FFMPEG_AND_BACKEND_VERSION"
export FRAMEKIT_SILERO_VAD_MODEL="$(python -c 'import importlib.util,pathlib; print(pathlib.Path(importlib.util.find_spec("silero_vad").origin).parent / "data/silero_vad.jit")')"
export FRAMEKIT_SILERO_VAD_SHA256="$(shasum -a 256 "$FRAMEKIT_SILERO_VAD_MODEL" | cut -d ' ' -f 1)"
export HF_HUB_OFFLINE=1
```

Replace the model path and version placeholders with the model actually
prepared and the installed FFmpeg/backend versions. FFmpeg and ffprobe must
also be on `PATH`. Set `FRAMEKIT_SPEECH_REQUIRE_VAD=1` only when the pinned VAD
model must be available; otherwise a detector failure remains an explicit
unavailable VAD result. The example uses a local model path and does not upload
media. Model files and Python dependencies are optional and are not bundled.
FFmpeg decodes the first audio stream to mono 16 kHz. The detector uses threshold
0.5, 250 ms minimum speech, 100 ms minimum silence and 30 ms speech padding.
Detected sample intervals are validated and clipped to the requested source
range; ASR word or segment timestamps are never substituted for VAD.

With optional VAD, detector failure leaves transcription available and reports
`vadUnavailableReason` without activity segments. `FRAMEKIT_SPEECH_REQUIRE_VAD=1`
instead rejects a combined result if VAD is unavailable. Successful results
retain request/source/revision/provider provenance and a 1/16000 analysis clock.
For a reproducible speech provider environment across MCP restarts, optionally set
`FRAMEKIT_SPEECH_ENV_ALLOWLIST` to comma-separated variable names. The speech
command receives **only** those variables, and every named variable must be set;
its complete selected environment remains bound to the analyzer identity. Include
all variables the chosen provider needs, such as `PATH`, `HOME`,
`FRAMEKIT_SPEECH_BACKEND`, `FRAMEKIT_WHISPER_BACKEND`, `FRAMEKIT_WHISPER_MODEL`,
`FRAMEKIT_SPEECH_ANALYZER_VERSION`, and, when used, the Silero model, digest and
`FRAMEKIT_SPEECH_REQUIRE_VAD`. Include offline or language settings when needed.
Omitting this option preserves the default of capturing the full inherited
environment; changing either mode or a selected value invalidates old evidence.
This setting applies only to the speech command, not other analyzers. It does
not sandbox the command or prove which files it reads.

The Whisper transcription clock remains 1/16000 when optional VAD is unavailable;
it describes the decoded analysis signal, not the original media's sample rate.
After partial reanalysis, `vadCoverage` retains available segments and
unavailable reasons by source range. If coverage is incomplete, the merged
result reports transcription-only capability and omits top-level `vadSegments`;
partial VAD must not be treated as complete edit-safety evidence.
Reanalysis rejects legacy VAD evidence without an observed range instead of
silently assigning that evidence to a source range.
Reanalysis also rejects a merged speech result when the retained and newly
observed ranges leave a gap, rather than reporting continuous coverage.
These source-file capabilities do not establish native source observation,
sample-accurate activity reference labels or edit/Undo acceptance.

Use `connection.status` for connection diagnostics, `editor.inspect` for
backend and capability details, and `editing.route` for the requested
operation's selected path. Unsupported operations return a structured
unavailable result. The headless path does not launch, activate, or focus
Final Cut Pro.

Before editing for a fresh Final Cut project, call `editor.native.handoff.readiness`
with `operation: "createFreshProject"` and a new absolute `targetLibraryPath`
ending in `.fcpbundle`. Pass the same inputs to `connection.status` for the
same assessment under `nativeHandoffReadiness`. Without inputs the tools
report general provider readiness.

If the import reason is `appStopped`, ask for approval to open Final Cut Pro.
Only after approval, repeat the fresh-project inputs on `connection.status`
with `confirmLaunch: true`. Launch does not authorize import. Reconnect waits
for the extension to respond without setting it up. If the destination is
blocked, correct it first even when `host` reports `stopped`. For
`extensionUnavailable`, open the Workflow Extension and repeat readiness
without the launch flag. For `hostUnknown`, check the installation and host
state. Confirm the loaded build and baseline before proceeding.

Fresh readiness reports `launch` as `already-running`, `requested-running` or
`unconfirmed` when observed. A launch request alone cannot establish delivery.
For a reviewed new library, Framekit brings Final Cut forward and checks the
running build, permissions and active or empty baseline again before import.
Headless publish responses report `handoffEvidence` for import, opening and
XML readback separately. A dispatched request can still leave the old project
active. A conflicting catalog or timeline marks the earlier opening as `stale`.
If focus changes after the matching timeline opens, restore focus and follow
the same job’s verification guidance. Do not resend the import.
Only verified readback confirms the approved edit. Status and receipt
observations describe past events and cannot establish current foreground focus.

For an existing headless handoff, start with the exact `resume` object saved
from `artifact.publish.preview`. Pass it alone as `{ "resume": … }` to either
readiness tool before connecting. A `historical` receipt describes the previous
readback. For a verified assisted Save, `receipt.assisted: true` remains visible
after restart. The receipt cannot restore permission to open the project or
establish what is open now. To explicitly check the live
target, use `editor.native.handoff.readiness` with the matching `publishJobId`
and `verifyCurrentTarget: true`. An ID alone permits passive inspection only.
For `confirm-verification`, obtain separate readback approval and copy the
returned arguments, including `resume`, into `artifact.publish.execute` with
`confirm: true` and `confirmVerification: true`. For `awaiting-user`, check the original Save panel and destination.
Only after the user saves and separately approves opening and readback,
include `confirmAssistedSave: true` with those same arguments. For an ordinary
transaction with no headless preview reference, use the same `jobId` and all
three confirmations without `resume`. A restart
cannot recover this permission. For `inspect`, retain the reservation and stop. Never recreate a missing job or infer it from a name.

Follow `nextAction` for a blocked or unknown check. A missing destination or
unavailable timeline leaves eligibility unknown. An explicitly empty session
can qualify for a fresh library. A retained operation stops live probes.
Headless editing remains available when native publishing is disabled.
A ready assessment still requires the checks in `requiresPreparedArtifact`,
confirmation, and native verification after import.
On a headed server with a live publisher, `connection.status` can report a
ready connection while `nativeHandoffReadiness.status` is `blocked`. A missing
or mismatched extension fingerprint disables publishing.
Check the loaded version and commit, install the matching extension, quit and
reopen Final Cut Pro, then open Window → Extensions → Framekit. Check readiness
only after inspecting the original job with `artifact.publish.status`. Follow the
[recovery instructions](#when-a-native-operation-is-interrupted) if a reservation
is pending. A locally rendered MP4 and FCPXML do not confirm native delivery.

For a new library, review the path, event, project and foreground behavior in
`artifact.publish.preview`. When `handoff.newLibrary` is present, confirmation
authorizes one unchanged XML import and the New and Save actions. The
experimental helper requires a matching English Open Library prompt and
verifiable save folder and filename. If no dialog appears, it checks the
catalog directly. An unfamiliar prompt, cancellation or occupied destination
blocks automation. Never confirm a replacement or dispatch again.
Dialog approvals use version 2 publish records. Older publishers reject a
store containing these records. Keep the compatible publisher and store
together across upgrades and rollbacks. Never delete a pending job to retry.
When automatic opening is listed, approved
`artifact.publish.execute` brings Final Cut forward after delivery and uses
Accessibility to open the uniquely identified project if necessary. This
requires the Swift toolchain, Automation access to Final Cut and Accessibility
permission for the host. Ambiguous matches, unexpected sheets and changes to
the active timeline stop opening. Never repeat an import to resolve these.
Inspect the same job and separately approve headed XML verification with
`confirmVerification` when requested. Only a verified result establishes
delivery. Check playback and editability in Final Cut separately.

## Connect Codex

The Codex plugin starts the published Framekit package; it does not install the
Final Cut Workflow Extension. Add the marketplace once:

```sh
codex plugin marketplace add morshoto/framekit
```

Then open `/plugins`, install **Framekit**, and start a new Codex session. The
published MCP server runs through `npx` and needs no repository checkout or
manual `codex mcp add` command. The plugin can also be installed from its
marketplace with `codex plugin add framekit@framekit`.

The plugin lives in the current Codex profile. Start a new session and
invoke `$framekit`. To refresh the Git source, run
`codex plugin marketplace upgrade framekit`, then remove and reinstall
with `codex plugin remove framekit@framekit` and
`codex plugin add framekit@framekit`. To uninstall, stop after removal.
To forget the source too, run `codex plugin marketplace remove framekit`.

### Diagnostics for separate native builds

Skip this section for v0.3.2 through v0.3.4. For a version that distributes a signed
extension, use only the assets listed for that exact [GitHub release](https://github.com/morshoto/framekit/releases).
Check that the npm package selected by `npx` matches the extension before
running the connection diagnostic:

```sh
npx -y @morshoto/framekit doctor finalcut
```

For more detail, use `connection.status` and `editor.inspect`.
`CAPABILITY_UNAVAILABLE` is an operation-level diagnostic: a ready live session
may expose metadata while rejecting unsupported operations. Inspect the
operation's capability before use.

## Connect Claude Code

Install the same editing skill as [Codex](#connect-codex) for your user
across projects. Both plugins need a client with plugin support, Git for
the repository marketplace, Node.js 20+ with `npx` for the published server,
and FFmpeg and ffprobe for media work. No development checkout is required.

```sh
claude plugin marketplace add morshoto/framekit --scope user
claude plugin install framekit@framekit --scope user
claude plugin details framekit@framekit
```

Restart Claude Code and invoke `/framekit:framekit`. Try “Show me the shots
for a grind-then-pour coffee reel before rendering an MP4.” Review the
exact preview and output settings before approving execution.

To update, run `claude plugin marketplace update framekit` followed by
`claude plugin update framekit@framekit --scope user`. To remove, run
`claude plugin uninstall framekit@framekit --scope user` and optionally
`claude plugin marketplace remove framekit`. Restart after changes.

### Skill and server setup

The skill guides tool selection and approval. Both plugins also register
the headless MCP server that provides the tools. MCP registration alone does not install the skill.
Avoid registering a second server if the plugin already supplies it.
If a required tool is absent, stop, check `codex mcp list` or `claude mcp list`,
restore the connection and check again in a new session. Neither plugin
installs the Workflow Extension or grants native editing permission.

For tools alone, register the published package as a user-scoped stdio server:

```sh
claude mcp add --env FRAMEKIT_EDITOR=final-cut-live \
  --scope user --transport stdio framekit -- \
  npx -y @morshoto/framekit mcp --headless
claude mcp list
claude mcp get framekit
```

Headless mode does not launch, focus, or mutate Final Cut through UI
automation. Accessibility and Automation permissions are required only for an
explicit headed native-write workflow. Start a new client session after
changing its server registration.

For a development pair, use one clean checkout with the pinned pnpm toolchain,
Xcode, XcodeGen and the Final Cut Pro host framework. Prepare both builds
without connecting:

```sh
pnpm install --frozen-lockfile
pnpm run build:package
pnpm run xcode:check
bash adapters/final-cut/swift-bridge/FinalCutWorkflowExtension/build.sh
app=/tmp/framekit-finalcut-derived/Build/Products/Debug/FramekitFinalCutWorkflow.app
plist="$app/Contents/PlugIns/FramekitFinalCutWorkflowExtension.appex/Contents/Info.plist"
codesign --verify --deep --strict "$app"
cat dist-package/apps/mcp-server/src/build-identity.json
plutil -extract FramekitBuildVersion raw "$plist"
plutil -extract FramekitBuildCommit raw "$plist"
git rev-parse HEAD
```

Match the package and extension versions and their full commits to the
checkout. Do not install or connect while recovery is pending. Once eligible,
save work and obtain permission for installation and host restart. From that
same checkout, `pnpm run framekit -- connect finalcut --development` rebuilds
and installs the container under `~/Applications` by default and may reload
Final Cut. Reopen the Framekit extension and start a fresh client. An installed
bundle or registration alone cannot identify the build loaded by the host. Native editing remains a separate, explicitly
headed workflow with target binding, preview, readback, and Undo requirements.
See [Architecture](./architecture.md#headless-and-native-editing) before using
native capabilities.

For explicit local native validation, bind both processes to the same checkout
commit and require their build fingerprints to match:

```sh
FRAMEKIT_EDITOR=final-cut-live \
FRAMEKIT_FINAL_CUT_CANONICAL_PROVIDER=native \
FRAMEKIT_FINAL_CUT_NATIVE_WRITES=1 \
FRAMEKIT_FINAL_CUT_HEADLESS=0 \
FRAMEKIT_VALIDATION_COMMIT="$(git rev-parse HEAD)" \
pnpm run framekit -- mcp --editor final-cut-live --development
```

Register that development server as a separate Codex entry when testing a
clean client session:

```sh
codex mcp add framekit-local \
  --env FRAMEKIT_EDITOR=final-cut-live \
  --env FRAMEKIT_FINAL_CUT_CANONICAL_PROVIDER=native \
  --env FRAMEKIT_FINAL_CUT_NATIVE_WRITES=1 \
  --env FRAMEKIT_FINAL_CUT_HEADLESS=0 \
  --env FRAMEKIT_VALIDATION_COMMIT="$(git rev-parse HEAD)" \
  -- pnpm run framekit -- mcp --editor final-cut-live --development
```

Continue only when `preflight.buildAlignment.status` is `matched`. The MCP
process may use `FRAMEKIT_BUILD_COMMIT` for a reproducible external target;
the extension records its checkout commit in its bundle metadata. Accessibility
and Automation permissions are required only for an explicit headed
native-write setup.

For safe validation commands and the distinction between fixture, artifact,
metadata, canonical-live, and headed-native proof, see [Testing](./testing.md).

## When a native operation is interrupted

If Framekit reports `FINAL_CUT_CANONICAL_RECOVERY_REQUIRED`, stop native
work. The action may still execute. Keep the existing state and use
`editor.native.recovery.inspect` and `editor.native.recovery.evidence.inspect`
with `{}` in that same configured MCP session or after restart. Both read
local evidence. To prevent background bridge probes when starting the
installed CLI, use `FRAMEKIT_AUTO_CONNECT=0 framekit mcp --headless` with the
same state directory. This does not authorize other live tools.
Save the reservation ID, operation and redacted status.
Treat `unknown`, inspection errors and `recovery-required` as blocked.
A `clear` observation only covers that path at that time.

Do not retry, clear files, change state directories, switch libraries or
attempt native Undo. Report the evidence to the maintainer for review.
A new approval alone cannot make a pending operation safe. There is no
supported release procedure for an uncertain reservation. You can continue
independent headless edits, renders and artifact checks on separate outputs.
Restoring a Framekit revision does not undo changes in Final Cut.

### Reading a recovery diagnosis

Start with the saved job's `artifact.publish.status` and the passive evidence
above. Keep search and publish records separate, even when they concern the
same workstation. Compare the original job, attempt and receipt through their
trusted bindings. Similar names, times and absent files cannot establish a
match. Share only redacted observations.

The [offline examples](https://github.com/morshoto/framekit/issues/1264)
describe a diagnostic mapper under development. Installed tools do not yet
emit its metadata. When reviewing a diagnostic snapshot:

1. Read each record's invocation and historical outcome separately. Retain both
   reservations. A completed delivery counts only for that historical job.
2. Use available local actions to continue editing, retrieve a saved artifact
   or generate XML on a separate output. Skip unchanged native checks.
3. Ask the operator for the listed evidence. A search needs an original
   correlated trace covering focus and restored work. For publish, seek the
   original dispatch journal or a bound receiver receipt and independent
   target readback. An uncertain attempt stays inspection-only. Only the
   existing owner with explicit same-job verification guidance and separate
   approval may proceed to readback. Never import again to verify.
4. Reassess a new operation only after the listed conditions change. Confirm
   an unlocked console, matching loaded builds and a reviewed isolation
   decision covering the exact records, destination, writers and current
   enforcement window. Simulation and eligibility alone grant no permission.

**First Light.** The local render completed and the original XML passed the
format and cut checks. The saved publish invocation failed before document
open, but a stale writer could have masked another attempt. The older search
also leaves restored work unresolved. Import remains blocked. Review the
render and XML locally and request independent evidence. Native playback and
editability remain unverified.
