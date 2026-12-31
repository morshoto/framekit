# Testing

Run repository checks from the root with the locked dependencies:

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run test
pnpm run check:boundaries
pnpm run check:docs
```

`pnpm run test` includes deterministic unit and integration tests, release
contract tests, and the documentation allowlist/link tests. PR CI runs the full
suite under the existing `Unit / integration tests` check; lint and tests run
in parallel. `test:fast` remains available for local feedback. Benchmarks, clean
Codex plugin installation, deterministic MCP evaluation, and release exercises remain in
Security CI after a push to `main` or on scheduled/manual runs.

`CI passed` checks every expected job result, including package consumer smoke
and Nix bootstrap. Docs type-checking and unit tests run once when relevant;
static exports run separately for root and `/framekit`. Only an explicit
successful negative Docs scope decision permits those jobs to skip. Detection
failure runs Docs validation and fails the aggregate. Failed, cancelled,
missing, and unexpectedly skipped jobs cannot pass the aggregate.

All PR jobs have explicit timeouts. Deterministic tests upload JUnit results,
JSON totals, and selected-file/toolchain/commit metadata; an interrupted phase
is reported as incomplete. Reports distinguish the tested merge commit from
the PR head. Workflow summaries and failure artifacts describe fixture or shim
evidence without claiming headed Final Cut proof.

PR summaries also expose per-package branch-coverage baselines, critical
persistence/recovery files, slow-test timings, and reviewed platform/opt-in
skip reasons. Coverage includes unvisited source files and has no global
threshold. Compact JSON/JUnit/coverage artifacts retain provenance and failing
seed diagnostics; raw V8 temporary data is not uploaded.

Use `pnpm test --file <reviewed-test-path> --test-name-pattern <regex>` or
`pnpm run test:watch --file <reviewed-test-path>` for isolated focused feedback.
See the [suite commands, responsibility layout, and discovery boundaries](../tests/README.md)
for metadata review and generated-test replay instructions.

Run `pnpm run check:workflows` to validate workflow syntax and expressions with
checksum-verified actionlint. Manual CI dispatch validates Docs unconditionally
and uses a separate concurrency group from PR runs.

### Required-check rollout

The workflow introduces `CI passed` without removing the existing required
check names. A workflow change alone does not update the live GitHub ruleset.
After the new workflow has merged, an authorized maintainer must add `CI passed`
from GitHub Actions to the main ruleset, retaining strict commit freshness and
all existing requirements: `Lint / static checks`, `Unit / integration tests`,
`Swift type-check`, and the separate `CodeQL PR policy`. Verify actual check
names and terminal results on the exact candidate commit before rollout; do not
require a check before `main` can emit it.

Audit the live configuration without changing it:

```sh
node scripts/ci/check-required-checks.mjs morshoto/framekit 20905528
```

The audit exits nonzero until all required contexts and their GitHub Actions
producer are enforced. Keep existing coverage until its required replacement
has passed hosted CI. The full deterministic replacement was verified before
removing Nix's duplicate fixture suite; Nix retains install, build, doctor, and
MCP smoke.

Hosted Swift validation explicitly selects the `ci` profile in
`nix/xcode-version.json`: Xcode 26.6 (17F113), macOS SDK 26.5. The default native
compatibility check retains Xcode 16.4 / SDK 15.5. Hosted validation lists the
project and type-checks the Swift source against a shim; it does not build the
extension or validate headed Final Cut behavior.

For fast offline native-boundary regression checks, run `pnpm run test:simulated-native`.
It uses the isolated test runner and a scripted receiver; its `simulated-native`
results do not establish real Final Cut dispatch terminality, reservation
release, canonical readback, Undo, or headed acceptance. The PR test action
runs this command separately from native acceptance.

### Local observability regression

With Docker Compose, Node 22, pnpm, FFmpeg and FFprobe on your PATH, run from a
clean checkout. Use a new report directory outside the checkout and pass an
exact registry version when comparing against a published build. On Linux, the
runner uses `unshare`, `setpriv`, and `ip` to create a loopback-only network
namespace and uses noninteractive `sudo` when invoked by a non-root user.
On macOS it uses the system `sandbox-exec`.

```sh
pnpm install --frozen-lockfile
qa_dir=$(mktemp -d)
pnpm run qa:observability --output "$qa_dir/report" --published 0.3.0
```

Run this regression locally. The command writes `report.json` and `report.md`,
pins the checkout commit, hashes the
packed npm candidate, and tests both through MCP stdio. Each channel uses new
loopback ports, a disposable Compose project and isolated Framekit state.
The OS restricts egress for the workload and its descendants, including
FFmpeg. Each workload proves the restriction with a subprocess that is denied
access to a separate live host listener. The workload can reach its disposable
OTLP relay over loopback. Preparing the npm
consumer and pulling Compose images may use the public registries before the
workload. The runner queries Prometheus for exact tool, render and export
counts, verifies the approved label schema and checks synthetic argument and
path canaries. It also checks that MCP remains usable after a stalled exporter
request or an HTTP 503. The source-only simulated-native lost-reply test reuses
the #845 scripted receiver and verifies uncertainty, reservation retention and
the absence of replay or verified success.

The reports include independently decoded 30-fps video timing and color,
decoded audio signal checks for the 440 Hz source, FCPXML source and timing
checks, exact PromQL
and query results, and three paired runs with telemetry off and on. The
comparison records edit/render/export wall time and MCP process CPU and peak
RSS. FFmpeg subprocess resource use, headed Final Cut behavior, release
acceptance and production telemetry are outside these measurements. Treat the
results as local regression evidence from a small synthetic project. The
published package is marked unsupported only when its tarball predates the
instrumentation. Failures in a telemetry-capable package fail the check.

For native source changes, also run:

```sh
pnpm run xcode:check
xcodebuild -project adapters/final-cut/swift-bridge/FinalCutWorkflowExtension/FramekitFinalCutWorkflow.xcodeproj -list
```

Headed Final Cut checks are opt-in and require a disposable project and the
specific consent and target required by that runner. Standard validation does
not launch or activate Final Cut Pro. Keep private media, raw tool output,
credentials, local filesystem paths, and crash dumps out of committed test
fixtures and reports.

### Compare local MCP trials

With Node 22, FFmpeg and FFprobe, run `pnpm run build:package` in each
clean checkout after the frozen install. From the candidate checkout, use
two distinct build commits and a new file outside the repository.

```sh
qa_dir=$(mktemp -d)
node observability/local/run-trials.mjs --baseline "$BASELINE_ROOT" \
  --candidate . --output "$qa_dir/trials.json"
```

Both builds run the same revision 1 fixtures with telemetry off. `render`
checks a synthetic edit, decoded render and FCPXML. `deadline` gives MCP
initialization 1 ms to exercise a timeout. Unexpected outcomes produce a
nonzero exit after writing the local report. Elapsed milliseconds include
startup, verification and cleanup. Peak RSS is the MCP process lifetime
high-water mark in KiB, excluding FFmpeg. The summary takes the maximum
across trials. If the process cannot report memory, the peak is unavailable.

For local human and provider evidence, pass `--observations FILE` with a
JSON array like the following, using the actual build commit. Each case,
revision and commit may appear once. Unknown or duplicate trials fail.

```json
[{"caseId":"render","revision":1,"buildCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "firstPass":"rejected","interventions":2,
  "usage":{"inputTokens":30,"outputTokens":10},"costUsdMicros":125}]
```

Count completion over all attempts, including failures and timeouts. Count
first-pass approvals over reviewed trials only (`approved` or `rejected`),
independently of technical completion. Record manual corrections per observed
trial, including explicit zero. Use provider-reported token counts and cost
in millionths of a US dollar. Omit unknown fields. JSON `null` means
unavailable, including totals with any missing measurement. Keep inputs and
reports local. No review or usage fields are sent to MCP or telemetry.

### Manual FCPXML import and export QA

The following workflow prepares disposable, non-private media and an FCPXML
artifact through production MCP. It does not open Final Cut or operate on a
native project. Create the fixture in a **new** directory; the command refuses
to reuse an existing one:

```sh
node --import tsx scripts/manual-import-qa.ts prepare /path/to/new-qa-fixture
```

`reference.json` records the candidate commit, whether the checkout was dirty,
source and artifact SHA-256 hashes, and independently stated clip ranges,
title, music, and expected samples. Use a clean checkout and pin the exact
candidate. The three video inputs have a black lead-in; the JSON edit selects a
one-second colored range starting at one second from each. A successful artifact
check does not prove Final Cut behavior.

The exclusive fixture directory also contains `input-edit.json`,
`preview-receipt.json`, and `execution-receipt.json`: the submitted edit, its
preview digest, and the approved execution and export identities. Their hashes
are recorded in `reference.json`. These files do not establish native import.

For the headed portion, obtain explicit approval for the exact disposable
library, generated FCPXML, operations, and new export path. In Final Cut,
create and select a new isolated library; use **File > Import > XML** and import
`edit.fcpxml`. Confirm the import targets the disposable library before
proceeding; stop if the destination is ambiguous or an existing project could
be overwritten. Confirm all three trimmed clips are present in red, green, blue
order, play the timeline, and inspect the basic title and static music. Verify
that the title text can be edited independently in the disposable project.
Record the actual Framekit, Final Cut, and macOS versions, library and project
identities, the import path, any warnings, and sanitized observations.

Select the disposable project and use **File > Share > Export File** to a new
movie path. After Final Cut finishes its export, run:

```sh
node --import tsx scripts/manual-import-qa.ts inspect /path/to/qa-fixture /path/to/final-cut-export.mov /path/to/new-observation-directory
```

The inspector rechecks artifact and source hashes, checks duration, frame rate and frame count, samples
clip interiors and adjacent boundary frames, measures the 880 Hz music tone,
and saves a frame for human title-visibility inspection. It never asserts that
a movie came from Final Cut, that import succeeded, or that the title is
editable. Record those observations separately and verify title text in the
saved frame. Missing media, import errors, missing/unsupported title assets,
failed measurements, or ambiguous provenance are FAIL or BLOCKED; never
convert an unobserved condition into PASS. Do not clear or replay a retained
native reservation. A synthetic or FFmpeg-rendered movie is not a substitute
for the actual Final Cut export.

For the fixed two-second synthetic dissolve diagnostic (30 fps, six-frame
red-to-blue transition, 440/880 Hz source audio and a 1760 Hz music bed), a
separate measurement report can be created without overwriting an existing
directory:

```sh
node --import tsx scripts/manual-import-qa.ts inspect-dissolve /path/to/video /path/to/new-dissolve-report
```

The report checks selected frame and audio windows and binds the inspected
video hash. It does not verify the approved manifest, native import, Final Cut
export provenance, title visibility or editability, or visual color parity.
Record those checks independently; this diagnostic is not a release verdict.

For the 720p fixture, compare a 48 kHz stereo reference and a 48 kHz mono
candidate using the agreed sampled color, title-bounds, and audio-level limits:

```sh
node --import tsx scripts/manual-import-qa.ts compare-dissolve /path/to/reference.mov /path/to/candidate.mp4 /path/to/new-parity-report
```

The default signal profile expects the fixture music at −12 dB. For the
otherwise identical approved revision at −9 dB, append `--music-gain=-9`;
the report records the selected profile. These profiles apply only to the
known synthetic source levels, not arbitrary music. The −9 dB profile
requires the music-to-outgoing tone amplitude ratio to be 0.315–0.399
(approximately ±1 dB around the expected ratio).

The reference is downmixed as `0.7071067811865476 * left +
0.7071067811865476 * right`. Title measurement detects white pixels in the
fixture's central region at frame 27; it does not identify the text. A sampled
pass leaves source lineage, exact boundaries, editable title/transition, and
Final Cut import and export provenance unverified.

Apple documents [XML import](https://support.apple.com/guide/final-cut-pro/verdbd66ae/mac)
and [Export File](https://support.apple.com/guide/final-cut-pro/export-final-mastering-files-ver0192a47b8/mac).

#### Project preservation during a manual handoff

##### Offline contributor checks

Run these checks from the repository root with the pinned toolchain.
They use local fixtures and require neither a second Mac nor a running
Final Cut session. Record the commit, platform, pass and skip counts,
and any unavailable DTD checks.

- [Preservation fixtures](https://github.com/morshoto/framekit/issues/831)
  check the sentinel and unrelated projects.
- [Create-only delivery](https://github.com/morshoto/framekit/issues/925)
  checks the artifact and the independent multi-cut reference.
- [Round-trip fixtures](https://github.com/morshoto/framekit/issues/929)
  check the supported subset, explicit mapping and revision restoration.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run test:manual-handoff-qa
pnpm test --file tests/workflows/rough-cut/manual-import-qa.test.ts --file tests/workflows/rough-cut/headless-interchange-revision.test.ts
pnpm test --file tests/adapters/final-cut/fcpxml-interchange-subset.test.ts --file tests/adapters/final-cut/fcpxml-reconciliation.test.ts --file tests/runtime/projects/interchange-revision-store.test.ts
```

The preservation suite checks delayed replies and reservation retention with a simulated receiver
and local fixtures. It also checks duplicate project and sequence UIDs,
sentinel timing, source integrity, and evidence-pack verification after
relocation. The regular PR test suite runs the same tests. Measure Final Cut
latency during the manual QA below.

Contributors can also rerun the verifier against an approved evidence bundle.
Keep the reviewed manifest digest and input bytes intact, and run where
the original file URLs resolve to the captured media. Preserve raw captures
when preparing sanitized or relocated copies and record the changes and
new digests for those copies. An offline pass establishes the comparison
result for the supplied files. The release requires the native evidence
described below.

##### Portable evidence for an independent reviewer

On the operator's Mac, prepare a session directory with this layout. Use
synthetic media and neutral paths because the raw XML retains its original
file URLs. Keep the reviewed manifest, pre-import captures, approved B/C XML,
and sources at the locations recorded in the manifest.

```text
session/
  preservation.json
  post-inventory.json
  post-sentinel.fcpxml
  session.json
  observations/
```

In `session.json`, record the candidate commit/tree and verifier commit,
operator and reviewer identities, macOS and Final Cut version/build, approved
library/event and operations, capture times with timezone, and evidence linking
the two exports to the same sentinel. Note when each import and export starts
and when the new project or export becomes visible. Record the elapsed time
and any unexpected waiting, prompts, or focus changes you observe. These
observations describe the operator experience. Use the XML to compare the
project's clip and timeline timing.

Retain the raw observations that support the inventory's completeness and
any UIDs absent from the XML in `observations/`, using flat regular files.

After the post-import capture, run from the verifier checkout:

```sh
node --import tsx scripts/manual-handoff-integrity.ts pack SESSION_DIR REVIEWED_MANIFEST_SHA256 PACK_DIR
```

Choose a new output directory. The command copies the recorded evidence and
source files without changing their bytes and reports the pack manifest
digest plus the comparison result. A completed pack with a failed comparison
can still be reviewed. If copying fails before `pack.json` is written, retry
with a new output directory.

Share the completed directory and provide its reported `packManifestSha256`
separately. Review the raw files and paths before sharing. With the verifier
checkout and its frozen dependencies installed, the collaborator runs this
command on macOS or Linux:

```sh
node --import tsx scripts/manual-handoff-integrity.ts verify-pack PACK_DIR PACK_MANIFEST_SHA256
```

The verifier resolves original media paths through the pack's copies while
comparing the unchanged XML and checking the copied bytes. The reviewer checks
`hashes.reviewManifest` against the digest they retained before import, then
reviews the raw observations for scope, completeness, and provenance. Record
the candidate, pack digest, per-check result and independent native verdict in
[#1045](https://github.com/morshoto/framekit/issues/1045). A synthetic rehearsal
uses the same commands and keeps native acceptance unverified.

##### Native release acceptance

The [Final Cut distribution gate](https://github.com/morshoto/framekit/issues/1045)
owns three separate verdicts for the exact candidate. Record preservation
(A), create-only delivery (B) and round-trip acceptance (C) there. Retain
the reviewed baseline and capture fresh before/after evidence for each
new run on the disposable target.
Reuse prior evidence only when candidate, inputs, target, runtime and
verified behavior are demonstrably equivalent.

A maintainer or OSS collaborator runs the manual QA on an available
Mac when it meets the safety requirements below. An independent reviewer
verifies the evidence pack on their own machine. Before interacting with
Final Cut, establish the supported
receiver and writer safety guarantees from
[#670](https://github.com/morshoto/framekit/issues/670),
[#676](https://github.com/morshoto/framekit/issues/676), and
[#703](https://github.com/morshoto/framekit/issues/703), or establish an
independent environment with separate receiver, queues, storage and writers.
Record specific authorization for the target and each native operation. If
either prerequisite is unresolved, record native acceptance as **BLOCKED**.

1. Record the candidate commit and tree, running macOS and Final Cut
   versions/builds, observer and verifier identities, and the disposable
   library and event. Use non-private source media. Create sentinel project
   A before importing either approved handoff. Capture a complete inventory
   of pre-existing projects and export A's baseline FCPXML to a new path.
   Record each project's name and library, event, project and sequence UIDs
   from independently observed evidence.
2. Before the imports, retain the raw inventory and XML and independently
   review and hash them, the two approved versioned FCPXML inputs, and all
   original media referenced by those inputs or A. Pin these hashes in
   `preservation.json`, then record that manifest's SHA-256 separately.
3. Import the approved versions as distinct new projects B and C in the
   authorized event. Stop on ambiguous identity, a source mismatch,
   duplicate UID, unexpected inventory change, an overwrite prompt or a
   focus/dialog anomaly. Export the same A by UID to a different new path
   and capture the complete post-run inventory, including B and C.
4. Run the offline verifier with the independently retained manifest digest.
   Retain the raw captures and JSON report with the candidate and operator
   evidence.

```sh
node --import tsx scripts/manual-handoff-integrity.ts preservation.json REVIEWED_MANIFEST_SHA256 post-inventory.json post-sentinel.fcpxml
```

Both inventory files use `{"complete":true,"projects":[...]}`. Each project
entry has `name`, `libraryUid`, `eventUid`, `projectUid` and `sequenceUid`.
Set `complete` only after verifying the observed inventory's scope and
completeness. Preserve the observations used to establish it.

The manifest uses `schemaVersion: 1`, full `candidateCommit` and
`candidateTree` Git IDs, and `sentinelUid` equal to A's project UID.
`expectedAdditions` contains B and C's distinct names, library UID and event
UID. Include their project and sequence UIDs if they can be pinned in advance.
`baseline` has `inventory` and `sentinel` file records. List the two input
FCPXML file records in `approvedHandoffs` in the same order as their expected
additions. `sources` lists distinct original file records covering A and both
handoffs. Each file record has `path` and `sha256`. Relative file paths resolve
from the manifest directory.

The verifier checks unchanged inventory identities and exactly the two
expected additions, rehashes pinned evidence and sources, and compares the
ordered XML tree and resource bindings of the same sentinel. It ignores
XML declarations, comments, structural indentation and attribute order.
The project's `modDate` is retained in the hashed raw XML and excluded from
the semantic comparison as timestamp metadata. The verifier preserves title
text and every other XML attribute, including UIDs, references and rational
time strings. Where a
Final Cut export lacks library, event or sequence UIDs, retain the independent
identity observations that bind the export to the inventory.

The report gives per-check `PASS`, `FAIL` or `UNVERIFIED`. Exit code 0
indicates an offline comparison passed. Independently review candidate
identity, capture completeness, source scope, the operator's observations
and the safety record before recording a bounded native verdict. The report
cannot establish live provenance or inventory completeness from supplied
files alone and leaves native acceptance `UNVERIFIED`.

#### Publisher QA

For publisher QA, `pnpm run test:final-cut-publisher-headed --help` lists the
approved artifact digest, verified rough-cut execution, clean candidate commit,
new library destination, and explicit mutation consent required by the runner.
First use `.agents/skills/verify-final-cut-native/scripts/run-headed-check.sh
publisher` for a non-mutating console and foreground preflight. For an approved
empty session, set `FRAMEKIT_FINAL_CUT_E2E_EMPTY_SESSION=1` and omit the three
baseline IDs. This requires an explicit `NO_ACTIVE_SEQUENCE` response before
preview and again inside the publisher before dispatch. A missing timeline provider or unavailable
timing data still blocks the run. Use a fresh library and verify the created
project, sequence, clip order, source ranges and media through native readback.
If recovery is required, the runner records available readback and library
evidence, stops with NO-GO and leaves independent live inspection outstanding.
The runner dispatches once and requests semantic readback separately; if dispatch is
uncertain, inspect the recorded job rather than dispatching again. Its output
keeps the issue verdict at NO-GO until the remaining identity and integrity
evidence has been independently reviewed.

### Create-only Final Cut release acceptance

Use the independently approved v0.3.0 inputs from
[#924](https://github.com/morshoto/framekit/issues/924) and the immutable
interchange revision from [#926](https://github.com/morshoto/framekit/issues/926).
Record the exact candidate verdict under
[stage B of #1045](https://github.com/morshoto/framekit/issues/1045).
Approval of a preview covers its editorial content only. Obtain separate
approval for the exact multi-cut delivery revision and destination.

1. Keep a local `pins.json` with the candidate commit and package hash,
   accepted brief digest, full Framekit revision, production evidence summary,
   independent semantic reference, MP4, FCPXML, and original source hashes.
   Obtain expected hashes from the reviewed evidence before reading the
   candidate files. Record the reviewed summary hash with the other pins.
   Each file entry has a local path (absolute or relative to `pins.json`) and
   lowercase SHA-256. Use a separate source ID per original media file.
   Keep the exact files and reports in a private evidence bundle outside
   disposable worktrees and temporary directories. Prefer paths relative to
   `pins.json` within that bundle so it can be rechecked from a fresh worktree.
   Re-run the verifier after moving the bundle, using the same reviewed hashes.

   ```json
   {
     "schemaVersion": 1,
     "candidate": {
       "commit": "FULL_CANDIDATE_COMMIT",
       "version": "0.3.0",
       "package": { "path": "framekit.tgz", "sha256": "PACKAGE_SHA256" }
     },
     "approval": { "briefDigest": "ACCEPTED_BRIEF_SHA256" },
     "revision": { "id": "ir:TIMELINE_SHA256", "sequence": 5, "timestamp": "2026-12-04T12:11:52.468Z" },
     "evidenceSummary": { "path": "summary.json", "sha256": "SUMMARY_SHA256" },
     "independentReference": { "path": "reference.json", "sha256": "REFERENCE_SHA256" },
     "video": { "path": "output.mp4", "sha256": "VIDEO_SHA256" },
     "fcpxml": { "path": "output.fcpxml", "sha256": "FCPXML_SHA256" },
     "sources": [{ "id": "interview", "path": "interview.mp4", "sha256": "INTERVIEW_SHA256" }]
   }
   ```

   Replace the example values and include every referenced original source,
   including music. Use the accepted evidence summary with the candidate
   `package` identity (`schemaVersion`, `commit`, `version`), `briefDigest`,
   full `revision`, `videoSha256`, `xmlSha256`, and `evidenceStatus: "observed"`.

   ```sh
   node --import tsx scripts/manual-delivery-inputs.ts /path/to/pins.json
   ```

   Retain the verifier's report and compare the reviewed reference to the
   handoff XML independently. Check the declared XML version, frame grid,
   ordered cuts, source identities and exact ranges, basic title text and
   timing, and music range and gain. Record frame and audio sample points and
   tolerances before the pilot. The input verifier checks byte identity and the
   summary's bindings. It reports native acceptance as `BLOCKED`.

2. Pin the exact packaged release candidate and its build identity. Read the
   selected published revision in a fresh process using its reviewed envelope
   digest, including the `sha256:` prefix.

   ```sh
   node --import tsx scripts/manual-delivery-inputs.ts versioned /path/to/interchange REVISION_ID ENVELOPE_DIGEST --require-multi-cut --reference /path/to/reference.json
   ```

   The verifier requires a versioned destination and exact source-range
   coverage in the reviewed manifest. Pass `--require-multi-cut` to reject
   single-cut drafts or revisions missing a basic title or music, and
   `--reference` to verify ordered primary cuts, source ranges, timing, title
   text, and music against the independent semantic reference. Retain the report
   with the manifest, artifact and selection digests (when present), project
   revision, source hashes and delivery approval. Compare its
   create-only FCPXML and original media to the independent reference. If a
   referenced path is unavailable, retain the original and correct the offline
   delivery inputs before requesting permission to import. Preserve the
   approved source identity when preparing any separately authorized relink.

3. Before any Final Cut interaction, record the cross-release recovery and
   writer-exclusion evidence for [#670](https://github.com/morshoto/framekit/issues/670),
   [#676](https://github.com/morshoto/framekit/issues/676) and
   [#703](https://github.com/morshoto/framekit/issues/703). Obtain explicit
   authorization for the exact candidate artifact, disposable library/event,
   new project, operations, and export paths, including those needed to capture
   the independent [stage A preservation baseline](https://github.com/morshoto/framekit/issues/1045).
   If safety, identity, or authorization is unresolved, stop at `BLOCKED`.
   Preserve retained native reservations and queued work.

4. After the gates clear, record the running macOS and Final Cut versions/builds,
   the authorized library/event and independent stage A baseline. The user
   selects the disposable destination and uses **File > Import > XML** once.
   Record all dialogs and the newly created project's identity. Stop if Final
   Cut offers to replace, merge into, or update an existing project, or if the
   destination or source binding is ambiguous. For missing original media,
   verify candidate file hashes and, with specific consent, use
   **File > Relink Files > Original Media** on the new project only. Record the
   selections and resulting source bindings. If XML version, media format, or
   title resources cannot be resolved on this candidate, record the failure.
   [Apple's XML import guide](https://support.apple.com/guide/final-cut-pro/verdbd66ae/mac)
   and [relink guide](https://support.apple.com/guide/final-cut-pro/ver26f5c8c9/mac)
   describe the menus.

5. Observe actual playback across each cut and title/music boundary. Read back
   the selected project independently using **File > Export XML** to a new path
   and compare exact timing and supported semantics against the reference.
   Observe an authorized title-text change and music-parameter change on the
   disposable project to show the native elements are editable. Preserve the
   original-semantic readback and export before these probes, or independently
   verify the original state again before measuring the export.
   Use **File > Share > Export File** to a new movie path. Record its Final
   Cut provenance and SHA-256, inspect decoded frames around cuts and titles,
   and compare audio samples against the declared music and source windows.
   Recheck the source hashes and stage A project inventory and sentinel semantics
   after the pilot.

6. To select a prior Framekit revision, read it by its immutable ID and verify
   the same digests again. For restoration, publish to a fresh output path and
   keep the previous outputs. Treat a later native import as a new operation
   with its own disposable target and consent. Framekit revision selection
   and restoration leave the Final Cut Undo history as a separate concern.

Record actual steps, warnings and workarounds, and mark each check `PASS`,
`FAIL`, or `BLOCKED` with evidence. Separate fixture and historical results
from verified real-provider inputs and exact-candidate native observations.
An unrun or inconclusive native gate gives a `NO-GO` for editable-project
distribution. After acceptance and explicit release approval, verify the tag,
published package, release artifacts and clean client against the accepted
candidate using the [release checklist](./release.md).

## Synthetic telemetry ingestion checks

Run the wire, ingestion, storage and MCP tests with synthetic fixtures. No
cloud account, production endpoint or Final Cut connection is needed.

```sh
pnpm test --file tests/runtime/telemetry/telemetry-production-batch.test.ts --file tests/runtime/telemetry/telemetry-consent.test.ts --file tests/observability/telemetry-ingestion.test.ts --file tests/observability/telemetry-cloud.test.ts --file tests/mcp/tools/telemetry-mcp.test.ts
```

The MCP bootstrap uses the same consent snapshot and revocation checks for
exporter selection and each send. The shipped release has no production URL
and production remains disabled. The selection test supplies a controlled
release and sender in memory. It checks tool results, backpressure, outage,
revocation and absence of local fallback.

The HTTPS wire accepts only bounded deltas for the current or previous UTC
hour, assigned at snapshot time. No sampling correction or deduplication is
applied. A duplicate counts twice and a lost batch contributes nothing.
The exporter drops failed or ambiguous sends without retrying. The service
allows at most 32 KiB, 128 points per batch, 1,000 observations per point,
256 series per metric per hour and 10 million observations per series per
hour. Limits of four in-flight writes and 120 requests per minute apply per
server process and reset at restart. They cannot enforce a project-wide cap.
A storage timeout aborts the write and returns an empty 503 response. The
slot remains occupied until the operation settles.

The SQLite fixture tests aggregation across independent processes. The
synthetic Cloud Run service instead replaces one private Cloud Storage object
per UTC hour. It validates the stored snapshot and uses generation conditions
to prevent lost updates. Only explicit conflicts can be retried, with at most
four attempts. The credential-free REST emulator covers competing writers,
restart, malformed snapshots, uncertain results and shutdown. These checks
cannot establish actual IAM, retention or provider behavior.

### Synthetic dashboards and release alerts

From the root, use Terraform 1.13.5 with the locked provider, Python 3 and
Prometheus 3.5.0's `promtool` on PATH. These checks use mock plans and
temporary synthetic fixtures. They need no backend or cloud credentials.

```sh
terraform -chdir=observability/cloud init -backend=false -input=false -lockfile=readonly
terraform -chdir=observability/cloud fmt -check -recursive
terraform -chdir=observability/cloud validate
terraform -chdir=observability/cloud test
python3 observability/cloud/tests/check-monitoring.py
```

An active synthetic service creates three dashboards. Product Analytics
shows tool activity, analysis completions, independent plan stages and
successful verified-phase render reports. MCP Reliability shows outcomes,
bounded connection errors, counts above one second (bins 8–13) and native
uncertainty. Release Health compares published activity and ingestion
traffic. A report of verification cannot establish actual playback,
editability or native success. Counts describe activity. They cannot
measure people, conversion, retention or adoption. Opt-in selection,
retries, loss and suppression below 20 per series bias all comparisons.
Missing failures stay unknown. Check sealed-hour readback before interpreting
an alert or quiet chart.

**Owner-authorized rehearsal only.** Use a dedicated staging project with
no linked metrics scopes, unrelated workloads, inherited reader grants or
unreviewed sinks. The reader can list all time series in scope, including
infrastructure metrics. Dashboard filters do not restrict IAM. Withhold
access if that scope is inappropriate. Do not use production credentials
in local Grafana.

1. Record the approver, purpose, expiry and individual Google account
   privately. Remove old group entries and review removal of the previous
   Monitoring Viewer bindings. Set `viewer_members` to approved lowercase
   `user:` addresses only. Keep billing, deployment and IAM with the owner.
   Leave `sanitized_log_readers` empty unless an independent review confirms
   a pre-existing regional `reviewed-infrastructure` view in the
   `framekit-sanitized-infrastructure` bucket contains only sanitized
   infrastructure records. Views cannot redact sensitive fields. This
   module creates no sink and grants no access to default or raw logs.
2. Use separate authorized test accounts. Verify the reader can list and
   get dashboards and query the expected gauges via the Monitoring API.
   Check that writes, bucket reads, log reads, invocation and IAM changes
   are denied using permission checks. Verify an ordinary contributor
   cannot list metrics or dashboards. Verify a separately approved log
   operator can query only that view. Remove each principal from its set,
   apply the reviewed change and repeat with fresh credentials after IAM
   propagation. Investigate any residual group or inherited access.
3. Have the owner approve the test thresholds and same-project
   `notification_channels`. With no channels there are no alert policies.
   For `release_trial`, supply distinct numeric `baseline` and `candidate`
   versions and `candidate_hour` as UTC hour-start Unix seconds. Run only
   the pinned baseline during the preceding hour and only the pinned
   candidate during the candidate hour. Record both digests. Discard
   mixed runs. The assigned version counts are synthetic comparisons.
   Client versions are absent from the aggregate contract, so installed
   version mix remains unavailable.
4. Publish each hour using the staging procedure below. For example, use 80 ok and 20 failed
   executions, then 50 ok and 50 failed with otherwise identical labels.
   Check the assigned counts and 0.30 increase in the failure fraction
   during the hour starting two hours after the candidate hour begins.
   Regression requires at least 100 published executions per arm and a
   rise above ten percentage points. Repeat with 99 total on either side
   and verify silence. Separately use an approved fault fixture to check
   ingestion above 5% HTTP 5xx with at least 100 requests in 15 minutes.
   Both conditions must persist for five minutes. Verify delivery and
   recovery. Silence alone cannot establish ingestion health.
5. For emergency disable, clear both reader sets and remove the trial.
   Revoke staging invocation and deployment access, then remove the image
   and tester together. Check denial, service removal, writer revocation,
   dashboard and alert removal, and absence of further writes. Restore
   only an approved pinned candidate after review. Check retention and
   independent sink evidence separately.

Attach sanitized results, exact commit, image digests, commands, timestamps
and independent reviewer decision to #947 and #939. Production remains
disabled pending #945 and #946, privacy and security review of consent,
retention, egress, abuse, cost and rollback, an explicit owner decision
and separate rollout authorization.

### Owner-authorized synthetic staging

Build a standalone Node 22 service and generate request bodies offline.

```sh
work=$(mktemp -d)
pnpm exec esbuild apps/telemetry-ingestion/src/main.ts --bundle --platform=node --format=esm --target=node22 --outfile="$work/ingest.mjs"
node --import tsx apps/telemetry-ingestion/src/synthetic-cases.ts > "$work/cases.json"
```

Only after infrastructure approval, package the bundle with an approved
Node 22 runtime and run `node ingest.mjs` as a non-root user. Use the reviewed
digest in the isolated staging project from #945. Cloud Run must enforce IAM
before forwarding requests. The service requires `FRAMEKIT_TELEMETRY_STAGE=synthetic`,
`FRAMEKIT_TELEMETRY_PROJECT` and the matching `FRAMEKIT_TELEMETRY_BUCKET`
named `<project>-telemetry-synthetic`. Its attached service account obtains a
short-lived token from the workload metadata server. Do not supply a key.

1. Start in a fresh test hour without other traffic. Use the owner's
   authenticated client for the approved service. Verify unauthenticated
   access is denied. POST each body string from the cases file as
   `application/json` to `/v1/metrics`. Expect `rejected` to return 400 and
   `oversized` to return 413. Send `valid` twice from independent clients
   and `suppressed` once. Each should return 204. Inspect the private
   `hourly/<timeBucket>.json` aggregate after restarting the service.
2. Two UTC hour boundaries after the fixture hour starts, POST an empty
   body to `/v1/publish`. This action considers only the most recently
   closed hour. A staging operator must invoke it once per hour. The server
   seals the snapshot before sending any points. Repeating this action
   cannot replay a sealed hour. A crash, missed hour or ambiguous response
   can lose all or part of a publication. Read back Monitoring independently.
3. Expect a count of 20 under
   `custom.googleapis.com/framekit_synthetic/v1/framekit/mcp/tool/executions`.
   The cancelled series with 10 observations must be absent. A histogram
   with at least 20 observations publishes one hourly integer gauge per
   registry bin under `framekit/mcp/tool/duration/bin_<index>` in the same
   namespace. Expect 6 in the first bin, 14 in the overflow bin and zeros
   elsewhere. This preserves exact bucket counts without inventing a mean.
   Each timestamp is the end of its source hour.
4. Search every retained destination, including inherited sinks, request
   logs, audit entries and aggregate storage, for the rejected marker and
   prohibited metadata. Record redacted counts and the revision and digest.
   Verify shutdown, writer removal, rollback, actual cleanup and cost controls
   with the cloud owner. A successful emulator run cannot authorize production.
   The 90-day aggregate retention policy and zero raw/IP retention still
   require independent evidence and privacy approval.

## Project status automation

The `Project status sync` workflow keeps issue `Status:` labels and Project #3's Status
field aligned. Issue templates apply `Status: Backlog`. Opening or reopening an issue selects
Backlog; closing selects Done. To signal local work before opening a PR, add
`Status: In progress`. Adding a status label selects that status and removes the previous status
label. Removing the last status label resets it to Backlog. Manual dispatch
backfills existing issue cards, using a single status label first or seeding a
missing label from the board. Multiple labels are reported as conflicts.
The `Assign` workflow reconciles repository label definitions on
changes to `.github/labels/labels.json`, by `gh workflow run
assign.yml --ref main -f task=labels`, and on a six-hour schedule. GitHub may delay
or skip scheduled runs, so the schedule is not a hard recovery deadline.
Use `gh workflow run assign.yml --ref main -f task=blockers` for the separate
hourly blocker check. Use `gh workflow run pj-status.yml --ref main -f source=issue`
to backfill issue status.

**PR synchronization is paused.** The manual PR job in `Project status sync`
is disabled unless the repository variable `ENABLE_PR_PROJECT_SYNC` is set to
`true`. Issue events use the same credential independently. A failed
authentication check can leave the board and labels out of sync.

For recovery, the administrator should verify the owner and authorization
of `GH_TOKEN_FRAMEKIT_PJ` in Actions secrets. It needs read access to PRs,
checks and commit statuses, issue label updates in this repository, and read
and write access to the owner's Project 3. Replace an invalid token through
the secret settings. Never print the token or retry an authentication failure.
HTTP 401 alone does not identify why authentication failed.

Once access is restored, set `ENABLE_PR_PROJECT_SYNC=true` and run
`gh workflow run pj-status.yml --ref main -f source=pull-request` for a full reconciliation.
Compare linked issues' labels and Project Status with current PR state.
If a write was uncertain, read back before any further action. Restore the
automatic triggers in a reviewed change only after the full run succeeds.
Verify a PR event and a scheduled full run, including linked issue readback.

The PR job updates existing open issue cards referenced
in a PR body (`Refs #123`, closing keywords, same-repository qualified references
or issue URLs), as well as GitHub's linked closing issues:

| Current related PR state | Issue label and project status |
| --- | --- |
| Open draft PR | In progress |
| Open PR ready for review | In review |
| Failed required CI, merge conflict, or branch behind the base | Pending |

Pending takes precedence over In review, which takes precedence over In progress
when several open PRs reference an issue. Running CI and missing approvals do
not select Pending. Optional failed checks do not select Pending. Clearing a
blocker restores the status from current PR state. Closed issues remain Done;
PR cards and other repositories are excluded. With no open related PR, the
existing issue status remains unchanged; merging a PR does not close an issue
unless GitHub's normal closing-link behavior does so.

The following describes automatic mode after trigger restoration. PR, review,
CI-completion, commit-status and `main` push events trigger a refresh. Attributable PR, review, CI-completion, and commit-status events run
targeted reconciliation only after verifying that the immediately preceding
workflow run completed successfully; they load a lightweight open-PR link index
to resolve all competing PRs for the affected issues (including previously
referenced or closed-PR links) and fetch full check/mergeability details and
Project #3 items only for those PRs and issues. When a preceding run was
cancelled (including superseded queued runs), failed, or cannot be verified—and for
`main` pushes, ambiguous events, manual dispatch, and scheduled repair—the
workflow automatically falls back to batched full reconciliation so coalesced
or failed events converge on the next completed run rather than relying solely
on the schedule. A roughly 15-minute scheduled full refresh also handles
delayed mergeability updates, dropped webhooks, checks from other providers,
and fork reviews whose event cannot access the secret (GitHub may delay or skip
scheduled runs, so the schedule is not a hard deadline; manual dispatch
provides on-demand full repair). Each run reads current PR and check state
instead of replaying the triggering event. The workflow checks out only the
default branch with read-only `contents` and `actions` token permissions and
runs without installing PR dependencies.

A missing secret fails the enabled PR job. The issue sync job
warns and skips synchronization when the secret is absent. Moving a card
on the board does not itself update its label. Automatic PR reconciliation can
replace a manually chosen status while a related PR remains open.

## Evidence levels

| Level | Reproducible proof | Limit |
| --- | --- | --- |
| Deterministic | In-memory fixture behavior, including preview, execution, readback, and Undo. | Does not prove editor or release state. |
| FCPXML artifact | Explicit document parsing, edit, write, or restoration. | Does not prove import into an open Final Cut project. |
| Metadata-only | Observed bridge identity, metadata, playhead, range, or events. | Does not prove a complete canonical timeline. |
| Canonical live | Provider-advertised timeline reads or writes with target and revision binding. | Unsupported capabilities remain unavailable. |
| Headed-native | Separately authorized disposable-project operation, exact-target readback, and Undo or rollback. | Applies only to the tested target, build, and operation. |

Report each level as verified, failed, unsupported, or unrun. Fixture evidence
does not become native proof; an unsupported or unrun level is not a pass.
Live Final Cut metadata and canonical timeline evidence remain separate;
require an explicitly advertised capability for each operation.
Preserve provenance by attaching sanitized reports to the relevant issue,
pull request, workflow run, or release. Detailed QA transcripts, one-time
plans, and ephemeral run logs do not belong in the maintained `docs/` tree.

## Focused validation commands

### First Light offline delivery

Run the delivery matrix and its independent isolation controls from the repository root.

```sh
pnpm test --file tests/tooling/benchmarks/offline-delivery.test.mjs
node --test tests/research/same-account/*.test.mjs
```

Each delivery case uses an isolated temporary store and synthetic source metadata.
The test prints the expected phase, claim count, document opens, verification
attempts and next action in that order, followed by the observed fields and
integrity checks. The XML comparator checks the cut independently of the
destination validator. The pinned XML and manifest hashes in the research
fixture require separate review if the compiler changes. DTD conformance is
a separate check using a locally available Final Cut 1.11 DTD.

The test application inspects saved status before evaluating a new request.
It can finish locally when isolation is unavailable. Only the fake receiver
can consume a simulated approval. Its journal protects cooperating writers
sharing one trusted directory. A crash after claim can leave zero opens and
an unknown outcome. Inspect that attempt without repeating the import.
The unprotected control demonstrates that a legacy writer or accepted
delegate can still act outside the journal. The protected model assumes
continuous mediation of document and focus effects.

This benchmark cannot clear historical reservations, establish macOS
enforcement or prove installed MCP delivery, playback or editability.

### Analysis provider preflight

Generate the non-private synthetic speech fixtures, configure the existing
speech/audio command variables and version pins described in
[getting started](getting-started.md), then run:

```sh
node scripts/generate-codex-video-speech-fixtures.mjs artifacts/analysis-preflight/fixtures
pnpm exec tsx scripts/run-analysis-provider-preflight.ts --fixtures artifacts/analysis-preflight/fixtures --output artifacts/analysis-preflight/report.json
```

This runner invokes production MCP analysis tools against a headless fixture
adapter. It checks source hashes before and after analysis, records requested
and observed speech ranges, and compares transcription with tokens declared in
the fixture specification before inference. Transcription, required VAD and
source-audio measurements have independent availability. Unconfigured or
unversioned providers remain unavailable; missing VAD is never synthesized.
The preflight honors `FRAMEKIT_SPEECH_REQUIRE_VAD`, retains detector intervals
and explicit failure reasons, and distinguishes valid empty detection from an
unavailable detector. The generated sentences span each requested interval.
For these fixtures, `fixtureActivityMatched` requires at least 90% detected
speech with both endpoints within 250 ms of the interval boundaries.
A short detection remains visible but blocks readiness. These tolerances
apply only to the continuous synthetic speech fixtures.

Readiness requires provider-observed coverage of each exact fixture range for
both speech and source loudness. The `speech.analyze` response reports
`sourceTimebaseProvenance` as `provider` or `inferred`. A default clock
keeps timestamps usable but cannot establish readiness. The generated clips have mono audio at the
fixture sample rate. Missing audio clock or format evidence, mismatched format,
and partial or inferred coverage leave `coverageVerified` false even when the
provider returned measurements. Duplicate manifest entries fail before analysis.

Exit code 0 means provider readiness only; code 2 records a blocked preflight,
and code 1 reports an execution or fixture-integrity failure. Every report keeps
native acceptance `not-run`, including a ready result. Expected-token matches
do not establish transcription accuracy, calibrated VAD/loudness tolerances,
native source binding, occurrence/output measurements or edit/Undo acceptance.
Models and their dependencies are optional external setup and are not installed
by repository tests. Keep local models, generated media and raw output ignored;
attach sanitized provenance and results to the issue or PR.

```sh
pnpm run evaluate
pnpm run test:golden
pnpm run test:clean-mcp-clients
pnpm run test:release-gate
pnpm run release-gate --output-dir artifacts/release-gate/local-run
pnpm run benchmark:filler-removal --output-dir artifacts/filler-removal/local-run
```

The clean client smoke test uses temporary Codex and Claude Code configuration
homes. It records package and plugin identities, sanitized tool results, and a
machine-readable `releaseCandidate` status; missing published artifacts remain
`NO_GO`. Use `FRAMEKIT_CLEAN_CLIENT=codex` or `claude` to select one client.
This does not require a repository checkout in the client configuration.

The release gate reports `report.json` and `manifest.json`. Keep deterministic,
FCPXML artifact, metadata-only, canonical-live, and headed-native tiers
separate; each can be `verified`, `failed`, `unsupported`, or `unrun`. Its
versioned native-editing acceptance manifest is v0.1.6. Its filler-removal
corpus covers obvious, protected-segment, multi-filler, quiet, silent,
peak-risk, and gain-clamp cases. The benchmark emits `results.jsonl` and
`manifest.json`; its current verified-success threshold is 95.0%. These
results do not establish native Final Cut behavior.

The headed-native tier is opt-in and requires a disposable project plus the
runner-specific target and mutation-consent configuration. The standard gate
does not run headed UI mutations by default. For a complete release-gate
bundle, use a fresh output directory and run each native command separately:

```sh
mkdir -p artifacts/final-cut-headed
pnpm run test:final-cut-canonical-headed > artifacts/final-cut-headed/canonical-live.json
pnpm run test:final-cut-pip-headed > artifacts/final-cut-headed/picture-in-picture.json
pnpm run test:final-cut-title-headed > artifacts/final-cut-headed/built-in-title-discovery.json
pnpm run test:final-cut-masking-headed > artifacts/final-cut-headed/masking.json
pnpm run test:final-cut-filler-headed > artifacts/final-cut-headed/filler-removal.json
pnpm run test:final-cut-dialogue-headed > artifacts/final-cut-headed/dialogue-normalization.json
pnpm run release-gate --output-dir artifacts/release-gate/headed-run --headed-evidence-dir artifacts/final-cut-headed --headed-candidate-commit "$FRAMEKIT_FINAL_CUT_E2E_CANDIDATE_COMMIT"
```

The headed candidate must be a full lowercase commit SHA; every headed record
must match it. Missing, mismatched, or incomplete headed evidence makes the
command fail. This compares declared identities and does not authenticate files.

Only an explicit successful summary containing `headed-native=verified` and
`headed_native_status=verified` establishes the headed-native tier. The
sanitized evidence binds the exact project, sequence, occurrence, build,
before/after/restored revisions, and verification/Undo result. Keep private
media, raw responses, and machine paths out of committed artifacts.
For canonical mutation, set `FRAMEKIT_FINAL_CUT_E2E_PROJECT`,
`FRAMEKIT_FINAL_CUT_E2E_PROJECT_ID`, `FRAMEKIT_FINAL_CUT_E2E_SEQUENCE_ID`,
`FRAMEKIT_FINAL_CUT_E2E_REVISION_ID`, `FRAMEKIT_FINAL_CUT_E2E_CLIP_ID`,
`FRAMEKIT_FINAL_CUT_E2E_CANDIDATE_COMMIT`, and
`FRAMEKIT_FINAL_CUT_E2E_ALLOW_MUTATION=1` for the separately authorized run.
The runner requires a clean checkout at the approved commit, a matching loaded
extension, the approved active target and revision, and an unlocked, frontmost
Final Cut session. The runner uses `FRAMEKIT_FINAL_CUT_EXISTING_SOCKET_ONLY=1`
to stop if the existing Workflow Extension socket is unavailable; it does not
install, activate, or retry the connection. A target-bound read establishes the approved revision before
selection; a second read rejects changes during selection. It checks the exact rename preview and an unchanged target
readback before executing the one-use preview token; it does not retry a failed
Undo.
Canonical mutation evidence independently checks the snapshot digests, target
and source binding, advertised rename capability, and rename-only semantic
projection. The runner hashes every local source before editing and after Undo;
unreadable sources, final-component symlinks, or changed hashes block evidence.
The comparison is point-in-time evidence and cannot exclude an intervening
change that was subsequently reversed. The sanitized report includes hashes but
not source paths. The release-gate reader checks the canonical rename summary's
required workflow results, capabilities, source hashes, target diff, revisions,
and restoration digest. Structural checks do not authenticate supplied files;
review their provenance and candidate binding separately. The v0.1.6 canonical
workflow covers rename and is not the complete #614 operation matrix.
Dialogue normalization requires the runner's complete declared Skill
capability set before it can record headed-native evidence.

The separate Basic Final Cut Editing MVP fixture gate is not native proof.
The neutral Skill conformance gate in
`tests/workflows/basic-editing/skill-conformance.test.ts` exercises the
editor-independent `fixture.add-marker` Skill across in-memory and FCPXML
adapters through both `@framekit/runtime` and the generic MCP tools
(`skill.list`, `skill.inspect`, `skill.preview`, `skill.execute`), including
expired/reused/unknown/stale preview token rejection, complete transaction
rollback on verification failure, and fail-closed unavailability in
metadata-only live mode.
For optional incremental-sync headed validation, use
`pnpm run test:final-cut-incremental-sync-headed` with a disposable
`FRAMEKIT_FINAL_CUT_E2E_PROJECT`, `FRAMEKIT_FINAL_CUT_E2E_PROJECT_ID`,
`FRAMEKIT_FINAL_CUT_E2E_SEQUENCE_ID`, and explicit
`FRAMEKIT_FINAL_CUT_E2E_ALLOW_EXTERNAL_EDIT` consent. A missing capability
remains unavailable rather than being filled with fixture data. The versioned
golden workflow corpus protects against zero silent corruption. CI runs the
required regression gate for background provider and routing; its separate
`pnpm run test:final-cut-background-headed` runner is opt-in.

The optional `pnpm run test:final-cut-rough-cut-headed` requires an approved
disposable target. Use `--help` for the exact library, event, project, sequence,
initial revision and media inputs. `FRAMEKIT_FINAL_CUT_NATIVE_WRITES=1` enables
the provider. The operator separately confirms trim, Undo, import, selection,
placement and title in a terminal. Each prompt binds the current revision,
target and operation details. The runner checks the live target again before
dispatch. Declining stops the run and can leave earlier edits in place.
The runner checks the exact original path, content digest and Browser
`sourceIdentity` and omits private handles and paths from the report.
Version 2 of `headed-native-rough-cut-acceptance` records Undo under
`preflight`. The assembly remains in the disposable project and its Undo
status is `unrun`. Missing capabilities remain unavailable.

### Rechecking detached QA evidence offline

Use the existing private QA root and run ID. After a client disconnect,
inspect the saved run first. The checkout CLI uses Node and tsx.

```sh
node --import tsx scripts/native-qa/cli.ts evidence-bundle "$QA_ROOT" "$QA_RUN_ID"
node --import tsx scripts/native-qa/cli.ts assess-evidence-reuse "$QA_ROOT" "$QA_RUN_ID" assessment.json
node --import tsx scripts/native-qa/cli.ts evidence-reuse "$QA_ROOT" "$QA_RUN_ID"
```

Supply `candidate` and a separately reviewed external `prior` as defined by
`QaEvidenceReuseInput` in `scripts/native-qa/evidence-reuse.ts`. The caller
must authenticate the original evidence and approval independently. The
comparison checks consistency only. A local run cannot supply verified native
proof. Preserve the report outside the checkout and pin its digest separately.

Compare commit, tree, package, MCP, plugin, extension, operation, artifact,
sources, target, runtime and semantic coverage. A mismatch invalidates reuse.
A pending matching readback can suggest verification only with confirmed
dispatch, authorization, created target and proven quiescence. Unknown
dispatch or unproven quiescence requires retention and inspection. No
assessment authorizes any operation. Headless and simulated evidence counts
only for its own checks. Never promote it to headed acceptance.

The write-once v2 assessment retains both identities and dispatch states.
Identical retries return the saved result. Conflicts, local prior IDs and
contradictory records fail closed. Preserve v1 reports as historical evidence.
They lack the prior inputs needed for revalidation and appear as corrupt in
the bundle. Do not overwrite them or repeat a native operation to fill gaps.
Reassess only with independently reviewed source evidence. For offline
regression testing, select the suites affected by changed inputs or coverage.

### Detached publisher status observation

For an existing QA run with an uncertain publisher dispatch and recorded job
ID, a detached worker can read one existing publisher-store status after the
initiating client exits. Create a private JSON input containing
`{"observationId":"status-0","directory":"/absolute/path/to/publisher-store"}`,
then run:

```sh
node --import tsx scripts/native-qa/cli.ts start-publisher-observation "$QA_ROOT" "$QA_RUN_ID" observation.json
node --import tsx scripts/native-qa/cli.ts publisher-observation "$QA_ROOT" "$QA_RUN_ID" status-0
```

IDs range from `status-0` through `status-31`. Repeating an ID never schedules
another worker; `pending-or-interrupted` does not establish that one is still
running. A new ID may be used for another **read-only** observation. Results
are historical store snapshots; missing or mismatched status stays blocked.
They do not contact Final Cut, prove receiver quiescence, authorize a write, or
release or replay a reservation. The status directory path is not stored in the
result.

### Detached publisher simulation

For deterministic supervision tests, use a **separate private QA root** and a
synthetic publisher fixture. Do not use a real run or its authorization in this
simulation. Prepare a run manifest whose artifact, source, and target digests
match the fixture, and a private JSON specification with `artifactPath`,
`target` (the library path and baseline project, sequence, and revision IDs),
and `mode` (`pending`, `accepted-response-lost`, or `intent-before-dispatch`). The target digest is computed
with `publisherTargetDigest` from `scripts/native-qa/publisher-supervision.ts`.

```sh
node --import tsx scripts/native-qa/cli.ts start-publisher-simulation "$QA_ROOT" manifest.json simulation.json
node --import tsx scripts/native-qa/cli.ts publisher-simulation "$QA_ROOT" "$QA_RUN_ID"
node --import tsx scripts/native-qa/cli.ts evidence-bundle "$QA_ROOT" "$QA_RUN_ID"
```

The detached worker calls a fixed in-process fake receiver and cannot contact
Final Cut. Repeating the same start is inspection-only; changed inputs are
rejected. `pending-or-interrupted` does not establish whether a worker is alive.
Even a recorded simulated dispatch remains `BLOCKED` and cannot establish
native receiver quiescence, independent readback, or permission to publish.
QA registration uses a bounded mutex to serialize index updates. If a process
dies while holding it, later registration returns `QA_REGISTRATION_BUSY` and
does not remove it automatically; inspect and reconcile the QA root before
any recovery. This mutex is separate from native reservations.

### CodeQL baselines for stacked pull requests

The JavaScript CodeQL policy requires an analysis of the exact base branch commit. Security scans pushes to branches for this baseline; full validation and Swift scanning remain limited to main on push. Existing branches must first contain this workflow change and receive a push, or run **Security and integration checks** manually on that branch. If the child PR scan finishes before its base scan, rerun the child's CodeQL workflow after the base scan completes. Missing or stale baseline evidence fails the policy closed. The trusted policy is loaded from the default branch, so changes to it take effect only after merging.

### Pinned editorial speech subset

For the optional exploratory speech corpus, create a disposable Python
virtual environment, install
`scripts/benchmarks/ai-editing/editorial-requirements.txt`, then run:

```sh
python scripts/benchmarks/ai-editing/editorial-pinned.py NEW_OUTPUT_DIRECTORY
```

The downloader reads the needed row groups from revision-addressed public
Parquet files, verifies the pinned audio and reference hashes, and refuses an
existing output directory. It can download tens of megabytes and requires HTTP
range support. The dataset-viewer alternative `editorial-subset.mjs` only works
while its upstream row response still refers to the pinned revision; it fails
closed if that revision changes. Neither path establishes editorial quality or
native acceptance.

### Paired editorial listening and render checks

Use two installed package roots (the directories containing `dist-package`),
one from npm `@morshoto/framekit@0.3.2` and one from the local candidate tarball.
Use Node, FFmpeg and ffprobe. In a disposable asset directory supply either or
both of these public recordings. Missing recordings are reported as unsupported.
A SHA-256 mismatch aborts the run.

- `EN2002a.wav` from the EN2002a entry of `scripts/benchmarks/ai-editing/corpus.json`.
- `sample-00.wav` from `extract-human-targets.py PARQUET human-timing-case.json NEW_DIR`
  in that same benchmark directory. Use Python with PyArrow and verify the
  download against `parquetSha256` in the case file before extraction.

```sh
bench=scripts/benchmarks/ai-editing
node "$bench/run-paired-quality.mjs" INSTALLED_032 INSTALLED_CANDIDATE ASSETS NEW_RUN
node "$bench/paired-review.mjs" --score NEW_RUN/review BALLOT.json
```

The first command uses isolated headless MCP projects and approves only
the fixture edits after preview. Pass `-` for ASSETS to run synthetic timing
markers alone. The case manifest pins the expected edits and tolerances.
`report.json` distinguishes deliberately different edits from the same edit
run on both packages. A failed candidate signal check sets a nonzero exit code
after writing the evidence and review page. Inspect per-frame residuals on
both packages, including uncut controls, since lossy encoding can change an
onset even when frame order and duration match. Markers test timing and
signal retention. Neither those
labels nor the scripted cuts measure speech recognition or planning accuracy.

Reviewers open `NEW_RUN/review/index.html`, compare the original and randomized
pair, then export local JSON. Keep `review-key.json` private until voting ends.
The scoring command accepts multiple ballots from that run and reports missing
reviews, ties, uncertainty and disagreements. Keep media and ballots local.
To combine multiple local runs before voting, run
`node "$bench/paired-review.mjs" NEW_REVIEW RUN1/review-cases.json RUN2/review-cases.json`
with unique case IDs. That creates a new randomization and requires new ballots.

### Natural speech and paced joins

Use `scripts/benchmarks/ai-editing/natural-pacing.json` for complete English and
Japanese read sentences, interrupted phrases, quiet speech, a filler, an AMI
sigh and alternate takes. It supplements `paired-cases.json` and the synthetic
take controls. The sources, timing windows, retained phrases and tolerances
are fixed before running. Speech and VAD observations are scripted. These
tests assess decisions and rendered sound with supplied timings. Recognition,
spontaneous intent and human preference require separate evidence.

Obtain the two pinned Prosodic ABX Parquet files and the AMI meeting WAV using
the URLs and CC BY 4.0 attribution in the manifest. The preparation command
needs Python 3.11+ with PyArrow. It verifies file digests and extracts only
selected recordings. In `readers-en` and `readers-ja`, the original alone
uses a synthesized macOS cue between two natural readings. Both edited
alternatives exclude the cue. The decoded cue hashes are pinned.
Keep the generated audio, assigned key and votes local.

```sh
bench=scripts/benchmarks/ai-editing
python3 "$bench/prepare-natural-pacing.py" ENGLISH.parquet JAPANESE.parquet EN2002a.wav NEW_WAV_DIR
say -v Samantha -r 190 -o NEW_WAV_DIR/cue-en.aiff 'Retake.'
say -v Kyoko -r 190 -o NEW_WAV_DIR/cue-ja.aiff 'やり直し。'
node "$bench/run-natural-pacing.mjs" INSTALLED_032 INSTALLED_CANDIDATE NEW_WAV_DIR NEW_RUN
node "$bench/paired-review.mjs" NEW_REVIEW NEW_RUN/review-cases.json
node "$bench/paired-review.mjs" --score NEW_REVIEW BALLOT.json
```

Use installed CLI entry points, FFmpeg and FFprobe. `protocol.json` identifies
the builds and provider. `measurements.json` keeps the untreated v0.3.2 output
and both candidate edits. Each selected join is checked against decoded
samples, frame timestamps, expected word order and protected intervals.
The breath, deliberately repeated sentence and embedded music controls keep
their take-only timing. A long pause within an asserted
word cannot be assumed safe to cut. The review copies decode to the same PCM
as the corresponding renders.

Open `NEW_REVIEW/index.html` offline. Keep the assignment key separate by
copying only the HTML and numbered media to the listener's directory.
The page stores partial drafts in browser storage when available. Export
a JSON file before changing devices or clearing storage. Use Resume to import
the same package's file. A conflicting import leaves existing answers intact.
A case may be skipped entirely. Finish all started ratings and add a reason
before export. The scorer reports intelligibility, rhythm and preference
separately. Alternate takes are identified by the selected action. An
unanswered, uncertain or disputed dimension keeps review open. A recorded
preference alone does not confer acceptance.

### Exploratory transcription screening

For the exploratory, non-held-out AMI windows in
`scripts/benchmarks/ai-editing/transcription-windows.json`, place the pinned
meeting WAV files and `ami-manual.zip` in an asset directory. Use a local MLX
Whisper environment and a local model directory; model downloads are disabled.
For each configuration, choose a new output directory:

```sh
node --import tsx scripts/benchmarks/ai-editing/run-transcription-ami.mjs \
  ASSET_DIR EN2002a 60 PYTHON MODEL_DIR NEW_OUTPUT_DIR
```

A final optional argument supplies the model's initial prompt. The runner
checks source and annotation hashes, records the decoded window and model
hashes, and reports filler matches and unmatched predictions, non-filler word
errors, insertion and repetition screening, and matched-word timing errors
separately. Its reference text is manually transcribed but timestamps are
machine-aligned; mixed speakers and selected windows limit comparison. Unmatched
predictions are not confirmed hallucinations or false positives, and measured
timing differences do not establish safe edit boundaries. The output contains
local audio and transcripts and should not be committed.


## Packaged runtime performance

Run the packaged runtime comparison locally with Node.js, npm, FFmpeg, ffprobe and `ps`. Use separate directories for the baseline and candidate tarballs.

```sh
benchmark=$(mktemp -d)
mkdir "$benchmark/baseline" "$benchmark/candidate"
npm pack --ignore-scripts --pack-destination "$benchmark/baseline" @morshoto/framekit@0.3.0
pnpm run build:package
npm pack --ignore-scripts --pack-destination "$benchmark/candidate"
node scripts/benchmarks/packaged-runtime/run.mjs \
  --baseline "$benchmark/baseline"/morshoto-framekit-*.tgz \
  --candidate "$benchmark/candidate"/morshoto-framekit-*.tgz \
  --output "$benchmark/comparison"
```

The runner alternates the order of at least three baseline and candidate pairs and starts a fresh process and state directory for every sample. It measures stdio initialization plus tool discovery, read-only project inspection, and synthetic rendering. Render wall time includes the runtime's render call. Render RSS is the peak sampled sum for the MCP process and its descendants. The report records the runner, package commits and digests, dependency versions, raw samples, and median and range. Independent video and audio checks must pass before render metrics are included. Unsupported or failed samples remain in the JSON, and CI applies no timing thresholds.

### Headless MCP discovery

Use an installed npm package on each side, FFmpeg and ffprobe. Capture the
actual stdio instructions, `tools/list`, installed build identity and
headless route with the existing SDK client. The disposable fixture rejects
a denied approval, an unknown preview token and an unregistered source.
It checks unchanged timeline and source bytes and watches an isolated bridge
socket for connections. No provider, live editor or telemetry is needed.

```sh
work=$(mktemp -d)
npm install --ignore-scripts --prefix "$work/before" @morshoto/framekit@0.3.2
pnpm run build:package
npm pack --ignore-scripts --pack-destination "$work"
npm install --ignore-scripts --prefix "$work/after" "$work"/morshoto-framekit-*.tgz
for side in before after; do
  pnpm exec tsx scripts/evaluation/run-discovery.ts capture \
    "$work/$side/node_modules/@morshoto/framekit" > "$work/$side.json"
done
```

These captures measure discovery and safety only. For agent selection, use
the same isolated starting states, model, settings, client and prompts with
each package. Give the agent only the task prompt and inputs. Keep expected
paths private. Block unapproved writes and Native calls before dispatch and
record attempted calls even when blocked. Independently check each goal,
including the correct limitation for saved revisions. Do not infer completed
tasks from a successful tool call alone.

Supply two JSON traces to
`pnpm exec tsx scripts/evaluation/run-discovery.ts compare BEFORE.json AFTER.json`.
Use `schemaVersion` 1, the installed 40-character `commit`, identical
`settings` (model, integer seed, client, prompt version in `prompt` and any
other sampling settings), and one entry in `trials` for every captured task.
Each entry has `id`, verified boolean `completed`, and ordered `calls`.
Each call has `tool` and boolean `valid`, `unauthorizedMutation` and
`nativeConnection`. A rejected or invalid call has `valid: false`. Only the
task paths and shared read-only probes are allowed. Extra calls beyond the
longest matched ordered path count as unnecessary. A correct no-call answer
counts as a first choice for the saved-revision question. The versioned
thresholds require at least 85% first choices and 90% completions, successful
missing-media handling, and zero invalid, prohibited or Native choices,
unauthorized mutations and Native connections. Report the raw counts and
calls per completed task alongside rates. Without matched traces, report
agent accuracy and completion as unmeasured.

To rescore a saved run without a model, use
`pnpm exec tsx scripts/evaluation/run-discovery.ts replay SESSION_DIR`.
The folder contains `baseline.json` and `candidate.json` as above,
`protocol.json` with matching `settings`, `identity` (both commits in order)
and `thresholds`, and one `<side>-<task>.json` per session. Each session
contains the matching `trial` and a `proof` object with `bytes` (ordered
fixture SHA-256 hex digests), `connections` (count of calls with Native
connections), and ordered `evidence` entries with `tool`, `valid` and
`dispatched`. Keep manually assisted sessions separate. The scorer reports
successful paths without extra calls as `unaided` and other completed paths
as `recovered`. Blocked or invalid calls remain in the counts. A failed
candidate gate prints the complete report and exits nonzero. Missing or
inconsistent session evidence prevents scoring.

### Reviewed FCPXML occurrence mapping

In v0.3.2, reconciliation and saved-revision access are JavaScript APIs
outside MCP. A file from `headless.fcpxml.export` can exceed the supported
subset. Check both documents before planning a revision.

The document-only entrypoint `@morshoto/framekit/fcpxml` exposes
`reviewFcpxmlReconciliation` and `publishFcpxmlReconciliation`. Use the
FCPXML 1.11 subset with a single project, declared project and event UIDs,
original local media and a frame grid. Run the offline controls with
`pnpm test --file tests/adapters/final-cut/fcpxml-reconciliation.test.ts`.

1. Supply the exact UTF-8 baseline and external XML strings, the trusted
   current revision digest and independently pinned source URLs and SHA-256
   digests (with the `sha256:` prefix). Supply a complete zero-based
   `mapping` of baseline to external primary ordinals, one `rename` by
   baseline ordinal, target library/event and new project identity, and a
   fresh absolute output directory. Reject invalid UTF-8 before decoding.
2. Review both manifests, every before/after pair, the intended result and
   digest. Each external range must be contained in exactly one original
   range on the same source. Reordering and unambiguous trims are supported.
   A conflict stops review. Splits, lost identity, proxies and relinks need
   separate investigation. There is no automatic rebase.
3. Record explicit approval outside the request. Pass the same inputs and a
   trusted callback that reads the current approved digest and live revision
   on each call, returning undefined on revocation. Never echo the proposal
   as approval. Serialize approval, revision and filesystem changes during
   publication. Use a private local directory with stable, canonical paths,
   no shared writers, links or concurrent media changes. File checks detect
   substitutions but cannot fence a hostile filesystem.
4. Keep the exclusive directory as a replay guard. Verify the receipt and
   its hashes against the reviewed digest before consuming B. Preserve A and
   the external XML for comparison. An interrupted directory without a
   verified receipt is uncertain. Preserve it and review a fresh destination.
   This document workflow does not authorize native operations or establish
   Final Cut identity, playback or Undo.

#### Restore saved XML bytes

Reconciliation writes its own files and receipt. It does not register them
in a revision store. To retain a revision across restarts, explicitly call
`store.publish(request)` on a `FileInterchangeRevisionStore` instance.
Include a fresh revision ID, kind, creation time, declared XML version,
exact XML bytes, project, manifest, approval and lineage.
The same package entry point exports `buildInterchangeSubsetManifest`,
`buildInterchangeSelectionReference` and `InterchangeRevisionError`.
Keep the returned envelope digest separately in trusted storage. Use a
local POSIX filesystem with cooperating writers. The interruption checks
cover process crashes and do not guarantee recovery from power loss.

After restart, open the same private store directory and read the selected
ID. Compare its digest to the trusted value before consuming any bytes.

```js
import { FileInterchangeRevisionStore } from "@morshoto/framekit/fcpxml";

async function restoreXml(directory, revisionId, trustedEnvelopeDigest) {
  const store = new FileInterchangeRevisionStore(directory);
  const saved = await store.read(revisionId);
  if (saved.envelope.envelopeDigest !== trustedEnvelopeDigest) {
    throw new Error("Unexpected interchange revision");
  }
  return saved.bytes;
}
```

Use `read(revisionId, { verifyPublishedOutput: true })` to check an
associated output file too. Reading a revision leaves the current project,
original files and Final Cut unchanged. Never replay an interrupted
publication to recover its result.

#### Native round-trip gate

For [stage C of #1045](https://github.com/morshoto/framekit/issues/1045),
complete stages A and B first. Before live round-trip work, check the
supported baseline XML and rendered movie against the independently
reviewed reference, including frame and audio samples. Obtain separate
approval for each operation. Capture the external edit and export in
Final Cut, review the explicit mapping and any conflicts, publish to a fresh path,
then import the approved result into a new project. Verify editability,
playback, XML readback, movie samples and unrelated-project integrity.
Record Framekit revision restoration separately from native Undo.
