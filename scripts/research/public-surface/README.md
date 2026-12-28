# Installed public surface research

From this worktree after frozen dependency installation:

```sh
node --test scripts/research/public-surface/*.test.mjs
node --import tsx --test tests/adapters/final-cut/final-cut-supported-read-probe.test.ts
node scripts/final-cut-supported-read-probe.mjs > /tmp/framekit-public-probe.json
node scripts/research/public-surface/compare.mjs tests/fixtures/final-cut-supported-read-probe-10.7.1.json /tmp/framekit-public-probe.json
```

The existing probe reads installed app metadata and scripting declarations plus checked-in Workflow Extension declarations. It does not send an editor command or establish runtime behavior. A missing app produces an unknown result and nonzero status. The comparison is advisory, order-sensitive, and affected by checked-in source as well as the installed app; it does not authenticate input reports or promote canonical capabilities. The 2026-12-29 read-only 10.7.1 build 410082 probe and checked-in baseline had identical SHA-256 `675344d5fdfc4f5cdb038de368d3b61cb97118b37009b37c21faa076dd8baec8`; that is not a comparison with a newer installed version. See [#901](https://github.com/morshoto/framekit/issues/901#issuecomment-7237797583) for candidate/toolchain, source links and the capability matrix.

A matching serialization does not prove original-source identity, proxy exclusion, completeness, target freshness, native mutation/Undo, or receiver terminality. A new declaration also does not prove behavior. Do not launch Final Cut or dispatch an event without independently verified safety prerequisites and separate exact-operation authorization.

Apple's FCPXML documentation distinguishes a resource [`id`](https://developer.apple.com/documentation/professional-video-applications/id), local to a document, from an asset [`uid`](https://developer.apple.com/documentation/professional-video-applications/asset), which can be used to relink the same asset at a different location, and a [`media-rep` `sig`](https://developer.apple.com/documentation/professional-video-applications/media-rep), described as a Final Cut-assigned representation identifier. These identifiers identify different entities; the documentation does not establish an independently authenticated content digest or a timeline occurrence identity. The asset documentation also describes an import case in which a third-party UID replaces a previously Final Cut-assigned asset UID after a URL match. These are documented interchange semantics, not a claim that this installed version was exercised or that arbitrary identities can be safely trusted.

The same `media-rep` documentation says remote media may initially import offline and download in the background. Thus an import-related response alone cannot be assumed to mean all documented media availability work is finished. This does not establish whether any particular response is terminal for any particular Final Cut operation, whether work survives a process exit, or whether the historical reservation involved remote media. The receipt/fencing and original-source questions remain open.

## Closed-library decision for #901

**NO-GO for unattended delivery on the installed Mac.** A dedicated library might be prepared before focus changes on another build. That route is **BLOCKED** pending a supported tool, exclusive creation and independent readback. Only offline replay and the limited static metadata inventory are **GO**. This is the Team A experiment for [#899](https://github.com/morshoto/framekit/issues/899). It does not change product capabilities.

### Version and evidence matrix

| Evidence | Edition and environment | Tool, support and decision |
| --- | --- | --- |
| Local static inspection, 2026-12-29, main `1a43452ac37f627d5a6f35d5982558c92ad0608b` | Final Cut Pro for Mac, `com.apple.FinalCut` 10.7.1 build 410082, ProExtensionHost 41000.8.16. macOS 26.5.1 (25F80), Xcode 16.4 (16F6), macOS SDK 15.5. Licensing entitlement untested. | No `fcptool` in the app, so no local help, catalog or process result. Highest bundled DTD found was 1.11. **NO-GO** for this CLI. Static probe matches the 10.7.1 fixture. |
| [Operator report](https://github.com/zh30/fcptool-mcp/blob/16803b7e14e948f6133a4052aafbf70bc68d674e/docs/fcptool-reference.md) and [help capture](https://github.com/zh30/fcptool-mcp/blob/16803b7e14e948f6133a4052aafbf70bc68d674e/research/fcptool-help-raw.txt), 2026-11-20 | Final Cut Pro 13.0 build 460023 on macOS 27.0.1, reported catalog 1220, oldest 730. Distribution channel unspecified. | Reported bundled tool. **GO for simulation only**. No Apple support guarantee located in the cited materials. No local installation or execution. |
| [Apple release notes](https://support.apple.com/en-us/102825) and [system requirements](https://support.apple.com/guide/final-cut-pro/ver19637ebab/mac), checked 2026-12-29 | Latest listed Mac release 13.0.1 (2026-12-14). 13.0 introduced FCPXML 1.15. Minimum macOS 26.6 exceeds this host. | **BLOCKED**. No 13.0.1 build, dictionary, header, catalog or help observed here. Do not extrapolate 13.0 command behavior. Other editions, builds and unknown inputs stay unqualified. |

The reported help has four groups. Library covers info, new, settings and update. Event covers list, new and copy. XML covers validate, import, export and versions. Metadata-view lists views. There is no registered direct timeline edit, Undo, movie render or active-project command in that transcript. The operator reports whole-library export at 1.13–1.15, lock failures with concurrent catalog access, and changed event-file modification times after listing. A changed timestamp alone does not prove changed content. Even the reported exception for library info is not permission to inspect an open library. Treat catalog access as exclusive and potentially mutating. Never auto-update a catalog.

### Public routes and capability decisions

| Capability | Evidence and limit | Decision |
| --- | --- | --- |
| Project, sequence, timing | Installed ProEditor.sdef declares read access, `get`, project/sequence IDs and sequence start, duration and frame duration. The checked-in shim exposes activeSequence, sequenceTimeRange and playheadTime. [Apple's timeline interface](https://developer.apple.com/documentation/professional-video-applications/interacting-with-the-final-cut-pro-timeline) describes limited observation and playhead movement. | **GO** for static metadata research. **BLOCKED** for exact foreground identity and revision. A notification cannot prove operation completion. |
| Nonselecting snapshot, occurrence identity, source URL, timing, roles and storyline | No sequence occurrence collection in the installed dictionary. Neither the host declarations nor the checked-in extension's metadata-only state supplies complete per-use timing, original bytes or source-bound revision. The installed framework has a module map but no exposed Headers directory. | **NO-GO** for canonical readback via the probed surface. Exported XML can carry candidate ranges and representations. Media identity, repeated uses, proxy exclusion and freshness require separate evidence. |
| Import and ownership | [NSWorkspace open](https://developer.apple.com/documentation/appkit/nsworkspace/open(_:withapplicationat:configuration:completionhandler:)) can request document handling. Apple Event transport does not make the receiver's import outcome observable here. The operator's XML import reports warnings and supports new or existing destinations. | **BLOCKED** for terminal import. Neither launch acknowledgement nor CLI exit proves that one approved target exists. No concurrent GUI access or silent route switch. |
| Export and Share | The reported CLI exports the library. [Custom Share](https://developer.apple.com/documentation/professional-video-applications/responding-to-apple-events-from-final-cut-pro) concerns a user-selected export and Open Document callback. [#905](https://github.com/morshoto/framekit/pull/905) observed duplicate acceptance across mock generations. | **GO** for synthetic inspection. **BLOCKED** for native target correlation. An export callback cannot establish import terminality or which project is open. |
| Content edit, Undo, playback | The public proxy's playhead operation does not demonstrate clip mutation. No command for direct assembly or verified rollback in the help capture. | **NO-GO** for direct editing on these declarations. **BLOCKED** for native editability, playback and Undo. |
| Operation ID, completion, cancellation, deduplication and no late execution | The mock has sender job and attempt IDs. None of the inspected sources supplies a durable, receiver-correlated fence for these operations. Killing a process may lose the response. | **NO-GO** for automatic retry, clearing reservations or same-account recovery on this evidence. Retain the unknown outcome. |

### Replay and handoff

Run from the repository root. The printed JSON contains synthetic values and no temporary host paths. No external binary is invoked by the simulator.

```sh
dir=$(mktemp -d)
node scripts/research/public-surface/library.mjs > "$dir/replay.json"
node scripts/research/public-surface/library.mjs | cmp - "$dir/replay.json"
node scripts/final-cut-supported-read-probe.mjs --app "$dir/Absent.app" > "$dir/missing.json" || test "$?" = 2
node scripts/research/public-surface/compare.mjs tests/fixtures/final-cut-supported-read-probe-10.7.1.json "$dir/missing.json"
shasum -a 256 scripts/final-cut-supported-read-probe.mjs tests/fixtures/final-cut-supported-read-probe-10.7.1.json "$dir/replay.json"
```

An explicitly unavailable app compares as unknown (`surfaceChanged: null`). A missing build field or malformed extension fails validation. Checked-in code and the installed app are distinct inputs. To reproduce the static check inspect `Contents/Info.plist`, `Contents/Resources/ProEditor.sdef`, `Contents/Frameworks/ProExtensionHost.framework` and the presence of `Contents/MacOS/fcptool` without opening a library. SHA-256 pins for this run:

| Input | SHA-256 |
| --- | --- |
| Probe script | `4760dae0733f85b75e8bf72f736dd5c5c5193b4327066dc9933b47be148e9671` |
| Installed sdef | `91a59d695bb807523da0eccac9a02b6302d0d2137e1f4c6037c3944096afe4af` |
| Checked-in shim header | `b2cc8edf75a3a5657a16f33961253825b9f34c6818e5aa5699e064ace032507e` |
| Checked-in extension Swift | `3ff9517500847dd0852223c017934d108b4fcb097c61c49672be07bf3ddd413c` |
| Operator reference / help (raw bytes at linked commit) | `c2a3ddeb07117ebab2f2b5ee1063cb031035dbbfdc8da6792b92bf9b3da9c135` / `a9c8b40c34948644fa0845ee415d89ddf05ebe0a3d09fc6e1adb049e766d7568` |
| Authored XML / replay JSON | `c6be0d1dd44cf7854b71b6cf8fc5135acc095bd7a805a3cd0fb7382e990bb62d` / `25f9bab7b9bd7643596d111f10b411e68cc1943b3a5019481e34d4fcc6c303ba` |

- **C / #703** — `trials` records route, reported build, logical job and attempt, revision, target, ordered events, warnings and last confirmed stage. CLI-shaped events separate stdout, stderr, exit and signal. Guard, comparison, release and open are simulated transitions. Job IDs identify fixed replay cases, not durable unique receipts. Interrupted import leaves ownership unknown. Temporary directory cleanup is test teardown only.
- **D / #900** — [silent-680.fcpxml](./silent-680.fcpxml) is a manually authored whole-library export fixture. Use the replacement pair in a trial's evidence to reproduce its exact negative XML, then verify the recorded hash. The manifest uses half-open frame ranges, nine uses of one synthetic source, eight cuts, 680 silent frames at 1920×1080 and 24 fps. Its digest hashes the bytes of the toy label `toy-source-S`, not a playable movie. It matches the shared synthetic inventory. The narrow fixture check is neither DTD 1.15 validation nor independent observation of native media. No real #1318 footage is involved.
- **E / #1318** — `versions` records the three evidence profiles. Of 17 simulated trials only the clean control reaches an open request. Invalid or malformed validation, existing directory, alias, competing creator, lock, GUI ownership, upgrade, missing media, warnings, interruption, permissions, wrong output, one-frame drift, wrong project and unknown release all stop. Zero native runs. Focus, interventions, runtime cost, prior-project integrity, unattended native success and recovery remain unmeasured. No prior project was accessed.

[PR #1272](https://github.com/morshoto/framekit/pull/1272) binds a canonical library URL into approved 1.11 XML before hashing and blocks absent control through creation. Here the reported `xml import --new` would select the destination externally. The experiment uses exclusive directory creation under a new temporary root and inserts a competing creator between inspection and creation. It never calls `library new` first, imports into an existing library, selects replace, retries or upgrades. Exclusive creation is a model assumption. The operator's occupied-path observation for `library new` cannot prove `xml import --new` atomicity, XML URL precedence or alias safety.

Keep #423 version-specific and the #452/#462 background-read decision intact. Keep #671/#754 independent source and occurrence verification, and #676/#703 recovery boundaries. Before any live pilot require a separately eligible host, verified support and exact build/help, independent review, explicit approval of one operation and disposable target, exclusive destination control through creation, original-media and unrelated-project baselines, terminal ownership release, independent export comparison and a separately observed foreground revision. Preserve both historical reservations and ttys006. No replay, reset, upgrade, direct database write or production wiring is justified here.
