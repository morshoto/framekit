# Getting started

Framekit v0.3.2 runs locally without Final Cut Pro. For a stdio MCP client,
use Node.js 20 or newer and configure this server command once the version
is available on npm. Install FFmpeg and ffprobe for video work.

```sh
npx -y @morshoto/framekit@0.3.2 mcp --headless
```

The headless server skips the automatic bridge connection by default.
Keep `FRAMEKIT_AUTO_CONNECT=0` to explicitly disable it. Only
`FRAMEKIT_AUTO_CONNECT=1` opts in to automatic connection in headless mode.
Neither the v0.3.2 package nor the planned v0.3.3 distribution includes a Workflow Extension. Live Final Cut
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
For each required content item, provide source coverage with the registered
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

For render-only rough cuts, call `headless.rough-cut.preview` with the project,
sequence, semantic plan, and `render` parameters, omitting `fcpxml`. The preview
reports FCPXML as `not-requested`. Execute the same request with `approved: true`
and its `planDigest` to commit and render without an FCPXML artifact. To export,
include `fcpxml` with a path and explicit target in both calls; adding or removing
the target requires a new preview because the digest binds the output intent.

For a read-only check of an approved rough cut or approved edit, call
`headless.render.analyze` with `projectId`, `sequenceId`, `expectedRevision` and
`renderId`. Use the same server session for approval, execution and rendering.
Accept the brief for the rendered revision. Each required action needs a
reviewed source coverage range. The tool compares three picture samples per
required range against the decoded output, checks moving shot repetitions,
frame differences and audio dropouts. A `shot-level-change` cue compares whole-shot
mono RMS across cuts between near silence and sustained sound. Listen in context
before changing levels. It cannot establish a click or an unintended edit.
A specified speech policy of `preserve`
also flags possible clipped onsets and long internal pauses from sound levels.
A picture match cannot establish meaning or distinguish identical takes.
Low sound levels alone cannot establish a safe deletion.

The supported input is a zero-origin primary storyline of up to 16 straight
cuts and 60 seconds, at matching integer rates of 12–60 fps, without titles,
transforms, audio effects or connected layers. All resources must use a
zero source origin, including unplaced sources checked for required actions.
FFmpeg runs locally. Review is partial. Caption timing, mix balance and subjective judgments remain outside
these checks. Review any proposed `feedback` before sending it to
`headless.feedback.preview`. Only explicitly approve a new preview after
checking affected and downstream clips. Re-render to a new path, accept the
brief at the new revision and inspect again. Stop on uncertainty or no
measurable improvement. Retain the undo handle until review is complete.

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

For a semantic rough-cut plan, `headless.rough-cut.preview` also returns an MCP
PNG image and storyboard metadata alongside the existing JSON preview. The
sheet samples each primary shot start and each title midpoint in chronological
order; metadata identifies each sample's timeline and source time, media
digest, proposed revision, and plan digest. Inspect the image, revise the plan
or operations if needed, and preview again before executing with the new
digest and explicit approval. Preview does not change the project or source
media. A later rough cut appends its shots to the existing primary storyline;
it does not replace earlier edits. Use the current revision and review the new
preview before executing. The sheet is limited to 12 samples and a maximum of 640 × 360 pixels per
sample. It does not show motion or audio, and frame-rate conversion can select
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

For a Framekit-owned headless project, pass its `projectId` and a registered
`mediaId` to `speech.analyze`, `audio.analyze`, or `media.understand`. Speech
and audio also accept an optional source-relative `range`. The project is
reopened before and after analysis, so an observed missing or changed source or
project revision fails the request before a new understanding is saved. This is a source-file check, not proof of
native Final Cut occurrence identity or continuous filesystem fencing.

To find events across registered videos, run `media.understand` for each source
with a configured visual provider. Call `headless.media.events` with `projectId`,
`sequenceId`, current `expectedRevision`, up to 32 `mediaIds` and 1–12 short
event phrases in `queries` (for example `["lifting the lid", "pouring water"]`).
Choose `k` from 1–10 per phrase (default 3). Search checks local bytes and pins
existing observations without running a model or editing. Cancel the request
to interrupt source verification.

Search compares normalized English terms within one model scene description
and, when needed, one overlapping subject label.
Use the vocabulary of the observations. Synonyms can be missed. Scores weight
model confidence at 85% and term specificity at 15%. Equal source bytes and
intervals count once. Inspect each result's observation, timebase, reference
and sampling limits before selecting a range. `no-match` applies only to the
sampled descriptions. `insufficient-evidence` calls for checking unavailable
sources or improving coverage. Neither result proves an action never occurred.

Set `selectRanges: true` on `headless.media.events` to review source in/out
points without giving timestamps. Each hit's `selection` either requests
review or shows a frame-aligned range, handles, excluded spans and protected
action and speech intervals. Contiguous descriptions of the same action can
extend a selection up to a shot boundary. Quality flags are observations for
review and never subtract footage inside that action. The frame grid uses the
project's frame duration and requires a zero origin. Missing speech coverage
requires listening. Re-run the query after any source, provider or revision
change, then preview a separate edit before approving it.

For an empty sequence, store the creative brief with `headless.brief.create`.
Use `headless.media.assemble` with the inspected project target, `mediaIds`
and an agent's ordered interpretation of the brief in `events`. Each event has
a `name` and one or more search `phrases` from visual descriptions. Use the
exact required-content names from the brief. Mark discretionary events
`optional: true`. Supply up to 12 distinct phrases total. No input timestamps
are needed. Framekit searches joint alternatives using distinct source
digests, the duration budget and protected intervals. It can shorten handles
while keeping the observed action. A bounded search can miss valid edits.

Choose an event `mode` only when the brief supports that interpretation.
For a one-off action, `complete` protects an extra semantic sample before
the observed onset, up to half a second and bounded by the preceding cut.
For a repeatable action, `highlight` allows an excerpt of at least 1.5 seconds
and declines candidates containing known speech. For one continuous take
from one source, `between-holds` requires measured quiet holds corroborated by
frozen pictures. Check that both holds really are disposable. Missing or
ambiguous evidence can leave the request without a proposal.

Check `needs-input` for missing coverage. Review proposed coverage, listen for
speech and inspect alternatives. If needed, revise the draft with the proposed
source coverage and replan. Accept the current brief explicitly, then pass the
returned plan unchanged to `headless.rough-cut.preview`. No extra operations
are supported on this path. Only after approval use the same request and its
preview digest with `headless.rough-cut.execute`. Both calls recheck the brief
and indexed candidates. Excluded terms are checked against observed scene
and subject labels across the proposed range, including its handles. Inspect
the actual render. To restore the prior timeline, pass the returned `undoId`
and committed revision to `headless.edit.undo`. Render files remain on disk.

To pin existing provider-reported analysis, call `headless.analysis.pin` with
`projectId`, `sequenceId`, the current `expectedRevision`, registered `mediaId`,
`kind` (`speech`, `vad`, `visual`, or `audio`), and a source-relative `range`. The tool
returns a content-addressed `ref` containing source, provider, revision, range,
and artifact identities. It checks the registered source, current project, and configured analyzer descriptor;
missing, incomplete, inferred, or conflicting analysis is rejected. Re-analyze when the source, provider, or coverage changes; pin again for the
current project revision.
Pinning is not an edit approval, native occurrence proof, or proof of an edited
mix; editing workflows must verify the reference again at their own boundary.

When a placed video has indexed visual observations, pass its pinned
`visualRef` to `headless.decision.plan` alongside speech and VAD evidence.
Read `visualRanking` for the ranked removal alternatives. Decisions stay in
timeline order. Scores start with speech confidence. Motion, a transition or
close-up detail can lower the preference for a removal. A strong shake or
refocusing observation can slightly raise it. Review the individual weights,
source and sequence intervals and sampled observations. A gap or weak scene
leaves the speech score unchanged. A protected alternative has no score.
Visual observations cannot create a speech cut. Omit the reference for
speech-only planning, or reanalyze and pin again if evidence is stale.

#### Measuring repeated frames and quiet audio

For a registered local MP4 or MOV, call `media.understand` with `projectId`,
`mediaId` and `activityOnly: true`. Framekit verifies the source digest
before and after using FFmpeg and ffprobe to locate repeated pictures
with quiet audio. This mode bypasses the semantic index and model. It requires
one zero-origin constant-rate video stream (1–60 fps), one aligned mono or
stereo track (8–48 kHz), and at most 60 seconds of media.

The `activity.frozenQuiet` intervals cover at least 0.4 seconds of similar
160×90 grayscale frames and per-channel RMS at or below −50 dBFS.
Separate `activity.quiet` observations apply only the audio and minimum
duration checks, so they may include important moving pictures. Results
include the source, configuration and evidence digest, coverage and exact
frame duration. Missing audio, ambiguous clocks or incomplete coverage
cannot establish an interval. Review intentional pauses, captions and holds
before proposing any trim. These measurements do not authorize edits.

#### Local visual observations

For a registered headless video, use `media.understand` with `projectId` and
`mediaId`. In the server environment, point `FRAMEKIT_VISUAL_ANALYZER` to
the packaged executable `dist-package/apps/mcp-server/runtime/local-visual-backend.py`.
Use an isolated Python 3.12 environment on the server's `PATH`. For example,
from the installed package directory:

```sh
python3.12 -m venv .visual
. .visual/bin/activate
python -m pip install av==19.1.0 numpy==2.5.5
export FRAMEKIT_VISUAL_ANALYZER="$PWD/dist-package/apps/mcp-server/runtime/local-visual-backend.py"
export FRAMEKIT_VISUAL_ANALYZER_VERSION="visual-1+pyav-19.1.0+numpy-2.5.5"
export FRAMEKIT_VISUAL_ANALYZER_MODEL_ID=signal-v1
export FRAMEKIT_VISUAL_INTERVAL_SECONDS=0.125 FRAMEKIT_VISUAL_MAX_FRAMES=240
export FRAMEKIT_VISUAL_SCENE_CHANGES=1
```

This opt-in local provider samples the first video stream of a single-stream,
unrotated video with known origin. It reports source-clock keyframes, possible
shot changes, movement and review cues for low detail, focus changes, reversing
camera shake, unstable setup, and still tails. Rate limits are 0.05–30 seconds
per sample and 1–600 frames. The default budget covers about 30 seconds at
8 Hz. Actual presentation times and `sampling.observedRange` are authoritative.
Truncation, sparse sampling, transitions, intentional stillness or blur and
smooth camera motion can obscure or mimic problems. No cue authorizes deletion.

The packaged decoder requires matching video and container start times.
Observed coverage stops at the video end even when other streams continue.

For action descriptions, framing and sparse subject boxes on Apple Silicon,
add `mlx-vlm==0.8.5` to that environment. Set `FRAMEKIT_VISUAL_MODEL_PATH` to
an absolute, already installed, trusted local MLX vision model directory,
`FRAMEKIT_VISUAL_ANALYZER_MODEL_ID` to its name and exact revision and append
the inference library version to `FRAMEKIT_VISUAL_ANALYZER_VERSION`.
Update these declarations when changing the command, model or dependencies.
The tested Apache-2.0 model was `mlx-community/Qwen3.8-27B-4bit` at
`10c35caafbb80f7dc6a7a432cdd11af10a6d4818`. It needs about 20 GB of
memory. No weights ship or download at runtime. Allow a longer server and
client deadline for inference, for example `FRAMEKIT_ANALYZER_TIMEOUT_MS=420000`.
The model samples at `FRAMEKIT_VISUAL_SEMANTIC_SECONDS` (default 1, range
0.05–60) and at detected shot changes. Missing dependencies or failed
descriptions leave measured evidence available with explicit limitations.
Only labeled keyframes were semantically described. Treat labels, normalized
top-left boxes, inferred spans and model confidence as hypotheses.

Use `headless.analysis.pin` with `kind: "visual"` inside the observed range.
The artifact references sampled observations, not verified frame coverage.
Cancellation stops the configured visual process. Standard project edits still
require their own preview and approval.

#### Preview portrait framing

After visual analysis, call `headless.analysis.pin` with `kind: "visual"`
and `cropPreview: "9:16"` (also `"4:5"` or `"1:1"`). Use the same
project, sequence, revision, media ID and observed source range. Inspect
`cropPreview.segments` in timeline order. Each supported interval includes
a normalized source rectangle (`x`, `y`, `width`, `height`, top-left origin),
the observed subject, confidence and source times. For every enabled
placement, inspect the occurrence ID, mapped timeline interval and first
frame inside it. Frame error is relative to the mapped start. Unplaced
sources use their video frame rate and report `SOURCE_ONLY`.

Review shot changes and the 5% safe inset before using a crop. Scores
below 0.65, overlapping subjects, missing observations, possible occlusion,
existing transforms or intervals with no supported frame yield gaps,
without interpolation. The proposal cannot execute animated transforms
and leaves the project unchanged. Re-pin after a trim or reorder.

When the subject nearly fills the crop width, `contextAlternative` can
suggest room for an interacting subject from the next sample within one
second. It requires overlapping boxes in the same sampled shot and keeps
both centers inside the inset. Check the referenced sample time and
clipped edges. This option does not establish simultaneous visibility or
fill tracking gaps. Geometry assumes square pixels.

#### Speech and audio provider identity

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

#### Inspect music timing

Register a local WAV or MP3 with `headless.media.register`, then call
`audio.analyze` with `{ "projectId": "demo", "mediaId": "<registered ID>", "mode": "rhythm" }`.
Omit `range`. The default `levels` mode is unchanged. Rhythm uses local FFmpeg
(`FFMPEG_BIN` or PATH, no model or upload), decoding up to 120 seconds of mono
16 kHz PCM in 20 seconds with a 3.84 MB PCM limit. Cancellation stops decoding.
A missing binary is unavailable. Invalid or unsupported decodes fail explicitly.

Read `rhythm.onsets` separately from `rhythm.beats`. At least six strong
attacks must agree on a stable pulse within 25 ms, covering at least 80% of
expected positions. Dense offbeat attacks require additional precise matches. The estimate can miss rubato,
subdivisions and quiet music or mistake periodic noise for music.
An unstable pulse returns `UNAVAILABLE` with onsets and no invented beats.
`PARTIAL` marks a measured prefix. Treat the rest as unknown.
`mapping.sourceFrames` and `occurrenceFrames` report nearest frames, signed
error and half-frame tolerance separately from rational source times.
The source digest, decoder configuration and immutable evidence are checked
on reuse. The returned `analysisRef` binds this observation to the revision.
Analysis never places music or authorizes an edit.

#### Search registered music offline

For an optional English text search, use [Google YAMNet](https://www.kaggle.com/models/google/yamnet)
(Apache 2.0, AudioSet classes). In an isolated Python 3.12 environment install
`ai-edge-litert==2.5.0` and `numpy==2.5.5`. Set these server variables to
absolute local paths after reviewing the provider and asset licenses.

- `FRAMEKIT_YAMNET_PYTHON` points to that Python executable.
- `FRAMEKIT_YAMNET_MODEL` points to
  [yamnet.tflite](https://storage.googleapis.com/audioset/yamnet.tflite)
  (SHA-256 `e193da5676a2fdb7a3702c10fba62aa27d76f64e4534467443811c1a2ff1667d`).
- `FRAMEKIT_YAMNET_CLASSES` points to its
  [class map](https://raw.githubusercontent.com/tensorflow/models/master/research/audioset/yamnet/yamnet_class_map.csv)
  (SHA-256 `cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2`).

Call `music.search` with `{"projectId":"demo","query":"relaxing piano","tracks":[{"mediaId":"<registered ID>","range":{"start":0,"end":8}}]}`.
Use 1–12 registered WAV or MP3 tracks. Omit the range for a whole-track request.
Each request analyzes up to the first 30 seconds per range, rounded inward
to 16 kHz samples. Partial coverage and intervals under 0.975 seconds are
reported. The provider runs sequentially with one inference thread,
10 seconds per FFmpeg decode and 15 seconds per inference process.
No automatic downloads, uploads or placement. Missing configuration
returns `UNAVAILABLE`.

The index stores a vector of mean class activations, keyed by source,
requested range, model, labels, decoder, preprocessing and library versions.
Query terms select the strongest matching class each (weight 1 for a direct
word, 0.6 for a related concept). The score averages matched contributions.
Partially supported queries and weak matches (score <0.025 or music
activation <0.25) return `LOW_CONFIDENCE`. Possible speech (peak ≥0.4)
takes precedence as `POSSIBLE_DIALOGUE` for any matched query. Inspect
the unmatched terms before relying on approximate mood associations.
Listen before using a candidate in a music plan.

#### Preview a beat-aligned cut

After placing a music bed and two adjacent video-only shots, use
`audio.analyze` in rhythm mode. Supply its `analysisRef.artifactDigest`
to `music.beat.preview` along with `projectId`, `sequenceId`, the complete
`expectedRevision`, `musicOccurrenceId`, adjacent occurrence IDs `leftId`
and `rightId`, and `maxShiftFrames` (1–120). Pass all required speech and
action spans as `protectedRanges`, for example
`[{"kind":"action","startFrame":12,"endFrame":22}]`. These are half-open
sequence-frame ranges. Supply an empty list only after checking that no
necessary event is at risk. The tool does not infer missing constraints.

Review the original cut, the nearest eligible measured beat, confidence,
signed conversion error, alternatives, and proposed trim/move operations.
Both outer shot boundaries and the soundtrack stay fixed. This limited roll
skips uncertain beats, inadequate handles, nonzero sequence grid origins,
video with audio streams, other audio layers and complex layouts.
Only after explicit approval pass its single-use token to
`headless.edit.approved-execute`. Stale media, analysis or revision requires
a new preview. Reinspect, render and retain the returned undo ID.

### Narration, music ducking and a timed chime

For a local review on macOS, install an appropriate voice, set
`FRAMEKIT_TTS_PROVIDER=say` and `FRAMEKIT_TTS_VOICE=Samantha` (or another installed
voice) in the server environment and restart it. Narration is unavailable by
default. Check the voice license before use or distribution. Framekit grants
no rights to system voices. FFmpeg is required for decoding and rendering.

1. Call `audio.generate` with `{"kind":"narration","text":"Welcome back.","wordsPerMinute":160}`
   (1–600 plain text characters, 100–250 words/minute, up to 60 seconds).
   For a half-second procedural effect, call it with `{"kind":"chime"}`.
   Review each local WAV and its adjacent provenance file. These remain in
   the server state directory. Narration provenance includes the voice,
   synthesis rate and SHA-256 of the text. Treat the recording and digest
   as sensitive. Generation alone does not register media.
2. Pass each `sourcePath` and its `outputDigest` as `expectedDigest` to
   `headless.media.register` with the project ID and latest revision.
   Register the music bed the same way. Keep the source files available.
3. In a single `headless.edit.approved-preview`, insert a registered
   `role: "audio"` narration with ID `voice`, then a `role: "music"` bed on
   another positive track. Set this field on the music occurrence:
   `"ducking":{"narrationId":"voice","attackMs":400,"holdMs":200,"releaseMs":500,"reductionDb":12}`.
   Insert the chime as a separate `audio` occurrence with its own start
   time and track. Check timings and gain before approving, then render.

The bed ramps down linearly in dB before the narration, stays reduced for
its full placed duration plus the hold, and returns to its static gain.
Allow room for both ramps. Attack and release are 1–5000 ms, hold is
0–5000 ms and reduction is greater than 0 through 60 dB. Ducking follows
one occurrence per bed, including any pauses. A peak limiter protects
the mixed signal. Check the encoded result for peaks and intelligibility.
This envelope is headless-only and cannot be exported to FCPXML.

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

### Diagnostics for separate native builds

Skip this section for v0.3.2 and v0.3.3. For a version that distributes a signed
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

Register the published package as a user-scoped stdio server:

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

For a development extension, build it from the checkout:

```sh
pnpm run xcode:check
bash adapters/final-cut/swift-bridge/FinalCutWorkflowExtension/build.sh
pnpm run framekit -- connect finalcut --development
```

The explicit development connect command may gracefully reload Final Cut so
it loads the selected extension. Native editing remains a separate, explicitly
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
