# Prior-art source research

This probe reads Git objects only; it does not install, patch, inject, re-sign, build or run either external application. From this worktree, with two existing local Git repositories containing the pinned commits:

```sh
node --test scripts/research/prior-art/inspect.test.mjs
node scripts/research/prior-art/inspect.mjs /path/to/SpliceKit /path/to/CommandPost
```

The inspector reads SpliceKit commit `3bb929a4681c0225db19a51b2fb9931fea2c2522` and CommandPost commit `54750e571a427340775028a75e10d17ae0c58f34` directly using `git show`. Selected string anchors and source digests are useful review aids, not semantic proof of control flow, runtime compatibility, source identity, completeness, safe Undo, crash behavior or receiver terminality; absence of an anchor does not prove absence of a feature. The pinned source was also manually reviewed in [#904](https://github.com/morshoto/framekit/issues/904#issuecomment-7237920998), with [security and maintenance limits](https://github.com/morshoto/framekit/issues/904#issuecomment-7238245298).

No private injection, app modification, security-control change, native dispatch or access to an existing reservation is authorized by these commands. A separately reviewed environment and exact-operation authorization are required before any live follow-up.

A separate read-only review of [`zh30/fcptool-mcp` commit `16803b7e14e948f6133a4052aafbf70bc68d674e`](https://github.com/zh30/fcptool-mcp/tree/16803b7e14e948f6133a4052aafbf70bc68d674e) found that its in-process keyed locks coordinate only one wrapper process, and its timeout can signal an import child despite `killable: false` guarding client cancellation. The author's 13.0 report also describes mtime changes during nominal listing. These are pinned third-party source and report observations, not our runtime verification, an Apple terminality guarantee or evidence of a damaged library. The installed 10.7.1 app does not contain `fcptool` at the reported path. See [#904](https://github.com/morshoto/framekit/issues/904#issuecomment-7241509910) for source links, hashes and limits. Do not run the wrapper or `fcptool` against existing libraries; the native safety and historical reservation gates remain unchanged.

## XML-free assembly decision for #904

**GO for isolated replay and static research. NO-GO for production assembly or recovery from this evidence. BLOCKED for live behavior on any build.** The fake editor can assemble the cut without XML when given exact source, target, revision and ownership information. None of the routes below establishes all those inputs and a durable receiver outcome. No operation in the model is qualified for native use.

### Reproduction and handoff

From the repository root after frozen install, with Node 22 and no editor:

```sh
node --test scripts/research/prior-art/*.test.mjs
dir=$(mktemp -d)
node scripts/research/prior-art/assembly.mjs > "$dir/trials.json"
node scripts/research/prior-art/assembly.mjs | cmp - "$dir/trials.json"
shasum -a 256 "$dir/trials.json" scripts/research/prior-art/inspect.mjs
```

- Team C (#703) can replay each ordered `trace` with its job, attempt, target, expected revision, effect revision, last confirmation and warnings. An append acknowledgement precedes verification. A lost reply is unknown even if the test oracle saw an edit. A restart consumes serialized mock evidence only. Job IDs identify logical scenarios, not unique durable executions.
- Team D (#900) can inspect `manifest`, `assembled`, `trimmed` and `observed`. These arrays use half-open frame ranges. The manifest comes from [#908](https://github.com/morshoto/framekit/pull/908). The digest hashes the toy label, not media bytes. The Browser has a second same-name item. Each append derives its source from the current selection and its offset from the live fake spine. Neither assembly nor observation reads or writes XML. No library database is opened.
- Team E (#1318) can compare the trial outcomes and focus counts with its own rubric. The clean case has nine linked uses of one original, eight cuts, 680 silent frames at 1920×1080 and 24 fps. A one-frame tail trim leaves 679 frames. Undo restores the occurrence data at revision 11. This fixture is distinct from the approved First Light II edit and other 680-frame answer tables.

### Route and operation matrix

| Route | Candidate actions and observations | Decision, side effects and maintenance |
| --- | --- | --- |
| Menu and Accessibility | Launch, new library/event/project, import, Browser discovery, range selection, append, trim and Undo are modeled. AX tree reads might help recheck the active window and sheet. | **GO** for fake tree tests. **BLOCKED** for nonselecting source identity, stable handles, exact effects and safe native Undo. Permission, localized labels, focus and modal state require per-build verification. |
| Keyboard | Range marks, append and Undo depend on the responder, bindings and selection. | **NO-GO** as an unattended identity or acknowledgement mechanism. Recheck shortcuts, layouts and focus before every operation. |
| [Workflow Extension](https://developer.apple.com/documentation/professional-video-applications/interacting-with-the-final-cut-pro-timeline) | Active sequence, selected range and playhead metadata could corroborate context. | **GO** for limited metadata research. **NO-GO** for complete occurrence readback, original identity or general mutation from that interface. Maintain the signed extension, SDK and host compatibility separately. |
| Pasteboard | [#416](https://github.com/morshoto/framekit/issues/416) and [#439](https://github.com/morshoto/framekit/pull/439) isolate sanitized observation. Copy/paste may change selection, clipboard and focus. | **GO** for fixture corroboration. **BLOCKED** for passive acquisition, restoration and complete target binding. Payload formats can drift. |
| Drag and drop | A possible media-registration or placement gesture. | **BLOCKED** for exact drop target, range, lane and receiver outcome. Geometry, scroll position and display scaling can change between checks. |
| Vision assistance | Could recognize a modal or suggest a UI location. | **NO-GO** as original-byte, exact-frame or operation proof. Screen permission, private content, layouts and localization add cost. No screen was captured. |
| SQLite and WAL | [#310](https://github.com/morshoto/framekit/issues/310), [#493](https://github.com/morshoto/framekit/issues/493) and [#668](https://github.com/morshoto/framekit/pull/668) keep structural observations experimental and isolated. | **GO** for offline corroboration only. Schema, snapshot freshness and association with the foreground project remain unproven. Direct writes excluded. |
| FCPXML | Independent export may compare library contents separately. | **BLOCKED** as proof of foreground identity, late-effect exclusion or import completion. No XML fallback was used. |

### Results and limits

The synthetic run contains 16 cases. One verified the expected model effects, 12 blocked and three ended with unknown outcomes. There were zero native trials. The clean case counts 24 focus-sensitive actions assuming a menu/AX route: three creations, one registration, nine range selections, nine appends, trim and Undo. Launch establishes focus separately. Fake reads are nonselecting by construction. Counts exclude failed preconditions and include dispatched appends with lost replies. They are neither measured focus changes nor native intervention counts.

| Injection | Last confirmation | Focus-sensitive actions | Observed limit |
| --- | --- | ---: | --- |
| Occupied library | Launch | 0 | No replacement or project creation |
| Focus switch, modal, wrong project, stale revision, wrong selection, changed original, ambiguous source or wrong range | Second selection | 7 | One append only, no fallback |
| Timeout or crash on second append | Second selection | 8 | Sender holds the job. Receiver-only oracle shows one or two occurrences. |
| One-frame drift | Second append acknowledgement | 8 | Verification fails before further selection |
| Target switch before trim | Ninth active verification | 22 | No trim |
| Another job owns Undo | Trim verification | 23 | No Undo |

The two crash controls have identical sender action histories. Only the test oracle sees the delayed second effect. Replay reloads a serialized pending append, invalidates handles and always holds. This fixed policy does not infer the receiver outcome. It does not exercise process durability, a real queue, receiver cancellation or durable deduplication. The prior project is a synthetic sentinel. Its contents stayed unchanged in these trials. No trial injects a write to the sentinel, so detection of misdirected writes remains untested. The fake AX tree exposes stronger identities than the inspected APIs guarantee. Real time, native focus changes, operator interventions, preserved libraries, media availability, playback and unattended success remain unmeasured.

### Pinned implementations

| Evidence | Observation | Consequence |
| --- | --- | --- |
| SpliceKit [license](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/LICENSE), [packaging](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/patcher/patch_fcp.sh), [MCP dependencies](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/README.md#L182), [changelog](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/CHANGELOG.md#L42) | MIT source. A modified, re-signed app copy loads in-process code. The optional MCP layer requires a Python environment. A 12.3-specific fix is not a maintained compatibility matrix. | **NO-GO** for deployment. Private API drift, host crash coupling, sandbox and signing review, redistribution rights and user trust must be assessed separately for every build. The source license makes no decision about Apple software. |
| SpliceKit [timeline](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/Sources/SpliceKitServer.m#L1092), [handles](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/Sources/SpliceKitServer.m#L120), [media](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/Sources/SpliceKitServer.m#L8304) | Active sequence traversal defaults to 200 items. Handles are process-local. Selected-item lookup can fall back from original media to a current representation. The detailed-state path invokes a method-replacement installer. | **BLOCKED** for passive observation, complete live snapshot, stable occurrence and original-source identity. No existing host was probed with this code. |
| SpliceKit [mutation](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/Sources/SpliceKitServer.m#L1618), [Undo](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/Sources/SpliceKitServer.m#L2933), [queues](https://github.com/elliotttate/SpliceKit/blob/3bb929a4681c0225db19a51b2fb9931fea2c2522/Sources/SpliceKitServer.m#L292) | Conditional Undo grouping, a first-active-library fallback and serialized client writes are visible. | **NO-GO** as proof of exact-target rollback, transaction boundaries or a durable operation receipt. |
| CommandPost [license](https://github.com/CommandPost/CommandPost/blob/54750e571a427340775028a75e10d17ae0c58f34/LICENSE.md), [runtime and version](https://github.com/CommandPost/CommandPost/blob/54750e571a427340775028a75e10d17ae0c58f34/src/extensions/cp/apple/finalcutpro/init.lua#L209), [AX invalidation](https://github.com/CommandPost/CommandPost/blob/54750e571a427340775028a75e10d17ae0c58f34/src/extensions/cp/apple/finalcutpro/timeline/Contents.lua#L90), [selection](https://github.com/CommandPost/CommandPost/blob/54750e571a427340775028a75e10d17ae0c58f34/src/extensions/cp/apple/finalcutpro/timeline/Contents.lua#L440) | MIT source. Mac app with Lua and Hammerspoon modules, AX permissions and a declared 10.4.4 floor. Watches destroyed elements and can set selected children. | **GO** for separate synthetic AX stabilization. Reacquire stale handles and verify target and selection independently. **BLOCKED** for supported per-build operation, canonical source identity, durable deduplication and restart recovery. External automation separates processes but cannot retract a delivered action. |

### Evidence and follow-up

Baseline `2d9642aafb8103f62b41104bbae9fa8b2010f300`, installed Final Cut Pro 10.7.1 build 410082, ProExtensionHost 41000.8.16, macOS 26.5.1 (25F80), Xcode 16.4 (16F6), macOS SDK 15.5. Static observations only. All 12 selected anchors were present. SHA-256 values use the raw stdout including its final newline for JSON.

| Artifact | SHA-256 |
| --- | --- |
| `inspect.mjs` | `5c8df4781e1bd23d411cd464149a3fc6850197c1ac10bcb6c3b11b0e526baae9` |
| Pinned source report with four per-file digests | `834f65c7535ad3bbeee667e73a904a5c9da4c487b07bdf2bd2061ea57374ff71` |
| `node scripts/final-cut-supported-read-probe.mjs` | `675344d5fdfc4f5cdb038de368d3b61cb97118b37009b37c21faa076dd8baec8` |
| `assembly.mjs` | `749d619ffdf25ced501694045377b535c9c41214d8054737605d6abff992fe4e` |
| Assembly replay | `c7fff4fc674b4dfeb4bcde1c2eaa28bc86f8eae2b814d86e5798abbca9ae45c7` |

The [10.7.1 background read decision](https://github.com/morshoto/framekit/pull/462) for #452 remains in force. Missing field coverage and unresolved hosting, signing and maintenance costs leave #453/#454 blocked. Keep #620 and #868 native acceptance separate. #671/#754 need independently observed original bytes and per-use identity, #755 exact placement, #756 nonselecting Browser completeness and #759 import terminality. #757 reorder and #758 split require their own effect and restoration tests. The trim experiment satisfies neither. Retain #676 and #670 safe failure. #703 needs receiver-owned correlation, durable exclusion of duplicates and late effects across clients and restart.

A future pilot needs a separately reviewed disposable machine, explicit security and distribution approval, an eligible exact build, a fresh synthetic library and separate authorization for each target and operation. Start with one nonselecting observation against an independent reference, then verify an induced focus change stops before dispatch. Only with separate approval test one append, compare independent before/after snapshots and an adjacent sentinel, then test one owned Undo. Stop on ambiguous identity, unverified ownership, delayed effects or any unintended change. Preserve both historical reservations and ttys006. No real experiment, release change or fallback follows from this report.
