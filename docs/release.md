# Release and provenance

Release notes place the description of the milestone titled `Release for
vX.Y.Z` before the changelog. If no unique milestone with a nonempty
description exists, automation warns and retains the changelog without a
description. For artifact-only releases the approved version-specific summary takes precedence
over generated milestone text.

## Isolated v0.3.5 and linear history

The publishing workflow stays off main pushes through v0.3.6. After the
v0.3.5 metadata sync, prepare-v036.yml runs tagpr in plan mode on main
to maintain the release PR only. Verify the generated version, both
manifests and the changelog before retiring the manual draft. Never
merge the old v0.3.5 PR or rerun old preparation jobs. The normal
automated steps below apply only after resumption.

1. Extend the existing main ruleset to include `release/v0.3.5` without
   removing the default branch. Require the same strict checks and squash
   policy. Preserve the branch for recovery. Keep tag protections intact.
2. Preserve the exact chain from #1361 through the #1384 safety squash
   and #1385 metadata squash. The latter failed unaided QA. Only one
   reviewed correction squash directly on that metadata commit is eligible.
   Reject extra commits and merge parents. Never merge main into this branch.
3. Rebuild and qualify the **actual correction squash SHA** including
   installed and independent QA. Compare its tree to the reviewed result.
   Only after acceptance, propose a separate reviewed main PR replacing
   the null approval in [ancestry.mjs](../.github/release/ancestry.mjs)
   with `{ sha, tree }` using full lowercase Git IDs. Validate on trusted
   main. The release tip must stay fixed and diverge exactly at #1361.
   Supply the exact tag and SHA for every isolated recovery mode.
4. After publication authorization, check for existing Git refs, drafts,
   published releases, npm versions and running deployments. Stop on any
   conflict or uncertain write. Have an authorized signer create the
   protected tag once at that exact SHA. Verify the peeled remote commit.
   Create one non-prerelease draft with that tag, full SHA target, no assets
   and only the reviewed changes. Wrap the approved entries between
   `## What's Changed` and `**Full Changelog**: <compare URL>` with a
   leading `<!-- Release notes generated -->` line and a blank line.
   Pipe this into `RELEASE_VERSION=v0.3.5 node scripts/format-release-notes.mjs`.
   Verify every included PR and the artifact-only summary before use.
   Check the stored target and notes. Run Manual npm recovery on main in
   `preflight` with the exact tag and SHA. Only after successful readback
   dispatch Release once on main with explicit `release_tag`, `expected_sha`,
   `confirm_publish=true` and audit reason. Keep mode empty and MCPB off.
   Verify release, npm provenance and installed behavior. Use the existing
   recovery flow for retries. Never move or recreate a tag.
5. Sync the version fields and changelog into main by a separate squash PR.
   Keep newer dependencies and code. Reconcile v0.3.6 manually from
   `8704300c3..main`, excluding metadata sync and already shipped fixes.
   Review its notes and qualify its main squash. Use the same protected
   tag, draft and deployment procedure with v0.3.6 and its own main SHA.
   Remove prepare-v036.yml and its test when restoring the publishing
   workflow's main push trigger and updating its suspension test, only after
   v0.3.6 is published and its tag is an ancestor of main. The pinned
   tagpr requires this ancestry for the next release.

## Normal automated preparation

Release preparation manages the tagpr pull request and formats release notes.
On ordinary pushes tagpr updates the release PR. When a release PR merges,
tagpr plans the tag. Before applying the plan, preparation checks its tag,
push commit, package and plugin versions against the policy on `main`.
When tagpr produces a tag, preparation dispatches one `release.yml` run from
`main`. The deployment independently resolves the scope from trusted code.

### Temporary tagpr draft names

Before dispatch, preparation checks that the package version, stable Git tag
and push commit agree and that the commit is reachable from main. It binds
a single empty, non-prerelease draft named for that version with a temporary
`untagged-<20 hex digits>` tag to the existing Git tag. Preparation formats generated notes first,
rechecks the draft, then writes any changed notes and association in one
request and verifies both. It preserves manual notes byte for byte. Only
GitHub-generated notes with a leading generation marker may be formatted.
Their comparison converts CRLF to LF and ignores terminal LF characters.
Spaces, internal blank lines and all other changes remain significant.
Formatting must leave previously formatted notes intact.

The v0.3.2 draft had a temporary association. The v0.3.3 preparation log
reported a combined persistence failure. It did not identify the field.
Offline fixtures simulate each difference independently. `DRAFT_TAG`,
`DRAFT_NOTES` and `DRAFT_TAG_AND_NOTES` distinguish readback differences.
`DRAFT_TARGET`, `DRAFT_PERMISSION`, `DRAFT_CONFLICT`, `DRAFT_MISSING` and
`DRAFT_READ_ERROR` stop the job before dispatch. Preparation and manual
repair use the same reconciler. Each invocation sends at most one PATCH,
then reads the same draft ID immediately and after delays of 250 ms, 1 s
and 2 s if needed. An unconfirmed request ends in
`DRAFT_AMBIGUOUS_WRITE`. A fresh invocation checks the inventory, identity,
remote tag and notes again and sends no PATCH if already converged.

Preparation owns the draft exclusively while the job runs. Before changing
it manually, stop preparation and wait for it to finish. The final read and
write are separate requests, so concurrent manual edits can still race.

If preparation stops, inspect the release inventory, draft target SHA,
attachments and remote tag before retrying. Resolve conflicts with a
maintainer. Never create or move a tag to repair a draft. After an uncertain
write, read back the draft first. Use deployment recovery only after the
stable association and intended release notes are both verified.

## Artifact-only distribution

Starting with **v0.3.5**, merging a tagpr release PR for a stable version
defaults to `artifact-only`. No per-version policy change is needed. After
the release checks pass, Framekit publishes the headless npm package and
a GitHub release with zero attachments. Swift CodeQL and release security
checks still apply. Native signing, notarization and archive upload are skipped.

Native distribution requires a maintainer decision, applicable
[#1045 evidence](https://github.com/morshoto/framekit/issues/1045) and a
reviewed `full` record for the exact tag in
[the trusted policy](../.github/release/scope.mjs). PR labels and workflow
inputs cannot enable native distribution. A failed signing job cannot
fall back to artifact-only publication.

The individual approvals for [v0.3.2](https://github.com/morshoto/framekit/issues/899#issuecomment-7866811396),
[v0.3.3](https://github.com/morshoto/framekit/issues/899#issuecomment-7880551996)
and v0.3.4 remain in effect for retries. Earlier versions, prereleases,
build metadata and malformed tags do not inherit the default.

To check a release PR from an up-to-date `main` checkout, substitute its
number and tag below. Inspection reads the package and plugin manifests
without running candidate code. Confirm the printed tag, reviewed commit
and scope after each PR refresh.

```sh
pr=1201
tag=v0.3.5
git fetch --no-tags origin "refs/pull/$pr/head"
candidate=$(git rev-parse FETCH_HEAD)
node .github/release/scope.mjs inspect "$tag" "$candidate"
pnpm exec tsx --test tests/tooling/ci/release-workflow.test.ts tests/release/gate/native-editing.test.ts
```

Verify the installed MCP version, preview and approval flow, rendered
output, versioned FCPXML, supported reconciliation and revision restoration.
Check that production telemetry stays off and uncertain native operations
remain blocked. Keep live import, playback, editability, native Undo,
round trips and assisted recovery outside the release claims. The
[separate native gate](https://github.com/morshoto/framekit/issues/1045)
remains open.

## First MCP Registry listing

Use a clean checkout with the repository toolchain, npm/npx and network
access. The [official publisher](https://modelcontextprotocol.io/registry/quickstart)
requires GitHub authentication as the repository owner and an exact
`mcpName` match in the public npm package. Search the registry for Framekit,
the npm identifier and the GitHub owner first. Reuse an existing identity
and stop if ownership is ambiguous.

Run `node scripts/mcp-registry.mjs VERSION check` with the exact stable
npm latest version. It checks the official schema and public lookup, then
runs `npx -y @morshoto/framekit@VERSION mcp --headless` over stdio with a
temporary home, working directory and npm cache. It checks initialization
and tool discovery, then rejects a missing ownership marker. Wait for a
regular release containing the marker if necessary. Never republish a
historical version.

The server requires Node.js 20 or later and runs with the invoking user's
permissions. Limit access to intended project, media and output paths.
No credentials or Final Cut installation are required for discovery.
Tool discovery grants no edit approval and provides no native acceptance.

For an unlisted server, run the same command with `prepare` in place of
`check` to create a new local `server.json`. Review it and obtain separate
maintainer authorization before running `mcp-publisher login github` and
`mcp-publisher publish` from that directory. Keep the file out of Git.
Run the checker with `verify` after submission. Record the printed lookup
URL, version, command and redacted results in the issue. Keep review pending
until the active latest entry matches and the clean client passes.

## npm trusted publishing

Configure npm Trusted Publishing for `@morshoto/framekit` with provider
GitHub Actions, repository `morshoto/framekit`, workflow `release.yml`, and
direct `npm publish` permission. The workflow uses GitHub's OIDC identity and
does not require an `NPM_TOKEN` repository secret. Keep the package's
`repository.url` aligned with the GitHub repository. An optional
`NPM_LIFECYCLE_TOKEN` enables npm lifecycle-status checks. With a configured
token, verification requires `published` and matching public registry evidence.
The workflow waits up to 16 minutes for a `validating` package. Endpoint failures,
unknown states and malformed responses block publication. Without a token, the
workflow checks the public registry and audits signatures and provenance.

The equivalent one-time npm CLI configuration is:

```sh
npm trust github @morshoto/framekit \
  --repo morshoto/framekit \
  --file release.yml \
  --allow-publish \
  --yes
```

## Refresh MCP directory listings

1. After npm publication, run `npm view @morshoto/framekit@latest version repository bin engines`.
   Check the repository owner against the maintainer in [glama.json](../glama.json)
   and the [Glama schema](https://glama.ai/mcp/schemas/server.json).
   Update the [stdio command](./getting-started.md), both READMEs and both
   installation pages together. Run `node --test apps/docs/test/capabilities-guide.test.mjs`.
2. Search [Glama](https://glama.ai/mcp/servers?query=framekit),
   [MCP.so](https://mcp.so/search?q=framekit) and the
   [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=framekit)
   by package and repository. Check the source before trusting a name match.
   Record the URL, owner, version, command and discrepancies in the release issue.
   Compare the [automatic npm mirror](https://data.jsdelivr.com/v1/package/npm/@morshoto/framekit)
   separately from manual submissions and pending reviews.
3. Fix upstream metadata first. Wait for automatic indexes to refresh. Only
   with separate maintainer authorization, [claim or refresh](https://glama.ai/blog/2025-07-08-what-is-glamajson)
   an existing record or submit a missing one after checking pending requests.
   If blocked, record the lookup and next owner. Avoid duplicate submissions.
4. Compare the public instructions with npm before running them. In an empty
   directory with a fresh home and npm cache, run the displayed headless command
   through a stdio client. Check the exact version in `initialize`, send
   `notifications/initialized` and confirm `tools/list` includes
   `headless.project.create`. Record sanitized results. Add a Glama backlink
   only after the public page resolves to this repository and the command passes.
   Discovery does not verify native support or authorize edits.
5. Before proposing Framekit to [awesome-mcp-servers](https://github.com/punkpeye/awesome-mcp-servers),
   check the current [contribution rules](https://github.com/punkpeye/awesome-mcp-servers/blob/main/CONTRIBUTING.md),
   README and open PRs for the repository and package. Update an existing entry
   or pending PR instead of adding a duplicate. Wait for a verified Glama listing,
   a real quality score (the unlisted badge also returns HTTP 200) and a merged
   README backlink. The [candidate patch](../scripts/release/awesome-mcp-servers.patch)
   assumes the repository slug matches the Glama slug. Check both links and
   the description against the current release before use.
   From a clean upstream checkout, run `git apply --check "$PATCH"` with
   `PATCH` set to the absolute path of the candidate. Recheck alphabetical
   placement in Multimedia Process and refresh the context if needed.
   With separate maintainer authorization, apply the patch and submit one PR
   mentioning the backlink. Track its URL, review status and follow-up owner
   in the issue. Upstream acceptance does not gate a Framekit release.

## Release flow

1. **Merge the tagpr release PR** into `main` to ship a new version.
   Preparation supplies the tag automatically. The deployment run displays the
   tag and the resolved SHA, verifies the commit is reachable from `main`, and
   pins candidate checkouts to that commit.
2. **Build and check.** Linux builds the npm tarball and tests a clean
   installation, package, plugin, MCP version, headless workflows, and the
   release gate. Swift CodeQL and the trusted release policy must pass
   for every version. Native signing is required for full releases only.
   A failed signing job blocks a full release.
3. **Deploy.** For a full release, attach the checked native archive and
   checksum to the draft. For artifact-only versions, stop if any assets are attached.
   Publish the checked npm tarball through OIDC, verify public registry
   integrity and a clean Codex MCP installation, then publish the GitHub
   release. The workflow then runs `pnpm run verify-release-provenance`
   automatically with `RELEASE_TAG` and `GITHUB_REPOSITORY` set. It verifies
   the tag, commit, npm package and public asset list.
   Full releases also require downloading and checking both native assets.

## Optional Claude Desktop bundle

Run `pnpm run build:package` then `node scripts/mcpb/check.mjs` with Python 3 and unzip
available. The check builds twice, compares bytes, inspects the archive and starts the
extracted server in an isolated home without media tools. Outputs are in `artifacts/mcpb/`.
This checks stdio only. Before distribution, follow the installation guide in a clean
macOS Claude Desktop profile. Record app, Node and bundle versions, checksum, tool count,
disconnected status, missing dependency guidance, upgrade and removal results with paths
redacted. Verify a disposable media file remains unchanged.

Only with separate maintainer authorization and successful Desktop QA, dispatch Release
from main with the explicit approved full release tag and `attach_mcpb` enabled.
The workflow attaches the checked bundle and SHA-256 file to the draft and downloads
both for comparison after publication. Artifact-only releases and npm-only recovery
cannot attach this bundle. All native release checks still apply.

## Native release assets

For full releases, native packaging requires the dedicated runner labelled
`self-hosted`, `macOS`, and `framekit-release` with Xcode command-line tools and Final Cut
Pro. Configure the `FRAMEKIT_CODESIGN_IDENTITY` secret and
`FRAMEKIT_NOTARY_PROFILE` variable. The runner checks the archive checksum,
Developer ID signature, stapled notarization ticket, extension version, and
source commit before deployment. The public archive is
`FramekitFinalCutWorkflow-<version>.zip` with a matching `.sha256` file.
The distribution checks establish release provenance. Authorized headed
Final Cut observation and mutation have separate acceptance checks.

## Validation and retries

For the MCP TypeScript SDK v2 migration, include the SDK change and any verified
client compatibility differences in the release notes. Validate clean Codex and
Claude Code startup and representative calls against the exact candidate; a
published-package run at a different commit is not candidate evidence.

Before a release pull request is merged, the release owner must audit the [Editing Capabilities guide](../apps/docs/content/docs/en/editing-capabilities.mdx) against the exact candidate, update its verified version, commit and evidence links, and retain any unverified native limitations. Run the standard checks in
[Testing](./testing.md), then validate package and release metadata:

```sh
pnpm run build:package
node scripts/validate-mcp-server-version.mjs
npm pack --dry-run
FRAMEKIT_TEST_MCP_ENTRYPOINT="$PWD/dist-package/apps/mcp-server/src/main.js" pnpm run test:headless
pnpm run release-gate --output-dir artifacts/release-gate/local-run
```

The release workflow runs `node scripts/validate-mcp-server-version.mjs` and
the headless suite before `npm publish`. The artifact workflow's production
MCP client starts the built package rather than the source loader. The
headless suite includes artifact-first editing, verified
Undo, FCPXML readback, and rendered-output test. Its result does not verify a
manual handoff or any native Final Cut operation; record those separately.

For Final Cut distribution, review the three candidate verdicts in
[#1045](https://github.com/morshoto/framekit/issues/1045). The
[offline contributor checks](./testing.md#offline-contributor-checks)
cover fixtures and artifacts. Editable delivery requires preservation (A)
and one-way delivery (B). Round-trip distribution also requires stage C.
Evaluate each claim on its own candidate. A blocked or inconclusive required
stage keeps that claim at **NO-GO**. The [artifact-only policy](#artifact-only-distribution)
leaves those requirements in place for native distribution.

For v0.2.2, artifact-first editing is the required delivery scope. The
headless workflow and artifact generation gates must pass on the exact merged
candidate, with independent restoration and output checks. Manual handoff,
native observation and native mutation remain independent capabilities. The
legacy release gate reports deterministic and native tiers separately; an
unrun native tier provides no native acceptance and does not by itself block
the artifact-first verdict. Review and release approval are still required.

Inspect the original run and use the recovery procedure below. **Re-run failed jobs**
retains the workflow revision and may reuse prior artifacts.
Check the version-specific policy before resuming. Older workflows may select
Native packaging for artifact-only versions. **Resume pending release** with a blank tag requires
one eligible draft, a confirmed publication request and a reason. Use the
manual entry point for an explicit target and SHA.

Deployment retries compare the existing npm version's registry integrity with
the checked tarball. Reuse an identical published version and stop on an
integrity conflict. Recheck the draft or public release for unexpected
attachments on every artifact-only retry. Full releases also revalidate attached
native assets and upload any missing checksum for a verified archive.
Keep the original run and its artifacts available while a release is pending.

After successful provenance verification, minor and major releases trigger the
independent **Release milestone report** workflow. Download the report from
the workflow run’s `milestone-report-<tag>` artifact. Only full releases also
receive report attachments on GitHub. To recover a report failure
or a failed report dispatch, open that workflow, select **Run workflow** on
`main`, and enter the published tag. Report failures leave deployment
successful.

Keep sanitized report manifests, package checksums and verification output
on the relevant workflow run. Retain signed native archives only for full
releases. Preserve the tested tag, source commit, artifact digest, verification status,
and any remaining blocker with the evidence. Never present fixture success,
artifact dispatch, or metadata observation as a completed native import.

## MCP Registry synchronization

After release provenance succeeds, **Release → Check MCP Registry and report
readback** checks the public release and npm package. This separate job can
fail while npm and the GitHub release remain successful. Check its summary
even when Release is green. An npm-only repair does not run this job.

Use **Actions → Manual npm recovery** on `main` with the stable `release_tag`,
full `expected_sha` and `confirm_publish=false`. Select `registry-dry-run`
first. It has read-only access and never authenticates to the catalog.
`would-publish` means the target is missing. `unchanged` means the exact and
latest records match. `stale` means a newer version takes precedence.

For an authorized listing, a maintainer sets the repository variable
`MCP_REGISTRY_APPROVED_TARGET` to `vX.Y.Z@FULL_COMMIT_SHA` for that release.
Without an exact match, automatic sync is a dry run and `registry-only`
refuses to write. Use `registry-only` to recover a missing listing and clear
the variable after verification. Both write paths share one queue and use
read-only repository access plus GitHub OIDC (`id-token: write`) with a
checksum-pinned publisher. No npm token, PAT or registry secret is required.

Each visibility check makes at most six attempts ten seconds apart. For
`NPM_TIMEOUT`, check npm propagation. For conflicts, inspect the package
ownership, commit, provenance and advertised command. After an uncertain
write or `READBACK_TIMEOUT`, check pending review and both public lookups
before retrying. Only `verified` confirms matching readback after a change.
Record the tag, SHA, run link and sanitized outcome. Never rerun npm
publication or move a tag to repair a listing.

## Maintainer recovery / メンテナー向け復旧手順

Open **Actions → Manual npm recovery → Run workflow** and select `main`.
Enter the existing `release_tag` and the full verified commit in `expected_sha`.
Leave `mode` at **preflight** and `confirm_publish` unchecked for the first run.
Check the job summary and the versioned `release-recovery.json` artifact.
`NOT_CHECKED` means there was no observation. It cannot establish absence.
Read the downstream run before drawing a conclusion about publication.

GitHub の **Actions → Manual npm recovery → Run workflow** で `main` を選びます。
既存のタグを `release_tag` に、確認済みの40桁のコミットを `expected_sha` に
入力します。初回は **preflight** のまま、`confirm_publish` をオフにします。
ジョブのサマリーと `release-recovery.json` を確認します。`NOT_CHECKED` は未確認です。
起動に成功しても公開済みとは限りません。リンク先の実行結果も確認してください。

| Mode | GitHub UI and effect | 操作と確認 |
|---|---|---|
| `preflight` | Inspect identity and eligibility. No writes. | 対象と実行条件を読み取り専用で確認します。 |
| `verify-only` | Read existing evidence. No writes. | 既存の公開状態を確認します。書き込みはありません。 |
| `repair-draft` | Give a reason. Repair only a uniquely verified empty draft. Leave publication unchecked. | 理由を記入し、一意に確認できた空の下書きだけを修復します。公開確認はオフのままです。 |
| `publish-npm` | Enter a reason and check publication confirmation. npm only. Leave the GitHub release and assets untouched. | 理由と公開確認が必要です。npmのみが対象で、GitHub Releaseと添付ファイルは変更しません。 |
| `resume-release` | Enter a reason and check publication confirmation. Continue eligible deployment and GitHub steps. | 理由と公開確認が必要です。条件を満たす公開処理をGitHub側も含めて再開します。 |

For the CLI, set `tag` to the existing stable tag, `sha` to the verified full
commit and `reason` to a short, non-sensitive incident reference. Choose **one**
command. Only a maintainer may select a write after reviewing the evidence.
CLI では既存の安定版タグ、確認済みのコミット、機密情報を含まない理由を
それぞれ設定し、該当するコマンドを**1つだけ**実行します。書き込みは管理者が判断します。

```sh
gh workflow run deploy-npm-manual.yml --ref main -f release_tag="$tag" -f expected_sha="$sha" -f mode=preflight -F confirm_publish=false
gh workflow run deploy-npm-manual.yml --ref main -f release_tag="$tag" -f expected_sha="$sha" -f mode=verify-only -F confirm_publish=false
gh workflow run deploy-npm-manual.yml --ref main -f release_tag="$tag" -f expected_sha="$sha" -f mode=repair-draft -f reason="$reason" -F confirm_publish=false
gh workflow run deploy-npm-manual.yml --ref main -f release_tag="$tag" -f expected_sha="$sha" -f mode=publish-npm -f reason="$reason" -F confirm_publish=true
gh workflow run deploy-npm-manual.yml --ref main -f release_tag="$tag" -f expected_sha="$sha" -f mode=resume-release -f reason="$reason" -F confirm_publish=true
```

For regular Release dispatches leave mode and caller ID blank. Only Manual npm
recovery supplies both, with a tag and full commit pin. If the receipt is lost,
a matching caller, mode, tag and SHA can identify a candidate for inspection.
Do not redispatch. Wait for a pending child, check permissions on rejection,
and escalate unknown outcomes. Rerunning the caller only performs lookup.
通常の Release ではモードと呼び出し元 ID を空欄にします。復旧時は Manual npm
recovery がタグと完全な SHA を含めて指定します。応答が不明なら再送せず、
候補を確認して管理者に相談します。実行中なら待ち、拒否なら権限を確認します。
呼び出し元の再実行では検索のみ行います。

### Interrupted runs / 中断時の判断

- **v0.3.2**. For a partial publication, inspect the original run, stable tag,
  draft association and npm version. If npm already exists, verify the checked
  bytes, provenance and clean installation. With those checks green, choose
  `resume-release` for outstanding GitHub steps. For an already public release
  missing only npm, choose `publish-npm` only on confirmed absence without an
  earlier ambiguous write. Older versions must not move `latest` backwards.
  一部だけ公開された場合、元の実行、タグ、下書きとnpmを確認します。npmが存在すれば
  整合性、来歴、クリーンインストールを検証し、GitHub側だけが未完了なら
  `resume-release` を選びます。npmだけが確実に未公開で過去の書き込みに疑いが
  なければ `publish-npm` を使います。旧版の復旧で `latest` を巻き戻しません。
- **v0.3.3**. [Preparation failed](https://github.com/morshoto/framekit/actions/runs/50599500137)
  before npm deployment. The historical error did not distinguish a tag mismatch
  from changed notes. Compare both fields and the target independently. Only
  `repair-draft` can reconcile an eligible draft. Stop if it is already public,
  attached to an unexpected target or has attachments. Never recreate the tag.
  準備段階で止まり、当時のエラーだけではタグと本文のどちらが違ったかは不明です。
  タグ、本文、対象コミットを別々に確認します。条件を満たす下書きだけを修復します。
  公開済み、対象違い、添付ありの場合は中止し、タグを作り直しません。
- **Ambiguous or conflicting evidence**. Stop writes on timeouts, pending
  validation, a prior `framekit/npm/vX.Y.Z` reservation, an integrity conflict
  or missing provenance. Use `verify-only`, preserve run links and escalate
  to the maintainer. A single registry miss cannot justify another publish.
  If dispatch failed, check downstream runs before any new request.
  タイムアウト、検証待ち、書き込み予約、ハッシュ不一致、来歴不足では再公開を
  中止します。`verify-only` を使い、実行リンクを保全して管理者へ引き継ぎます。
  起動失敗時も後続処理の有無を先に確認します。

## Emergency release rollback

Use this runbook when a merged release PR may have shipped a severe regression,
unsafe native extension, exposed secret, or destructive editing behavior. A
release can be public on npm before the clean-client check or GitHub publication finishes. Treat those as separate distribution surfaces.
Assign an incident owner, record the affected version and commit, and announce
the incident through the project's normal channels. Tell users to stop using
the affected version while its impact is investigated. Do not post secrets,
private media, or project contents in public incident records.

### 1. Stop further distribution and establish state

1. Cancel all active or queued Release workflow runs for the affected tag,
   including manual retries. Check their final status:
   cancellation can race with an already running publish or asset upload.
   Coordinate with maintainers to pause merges and manual release retries
   until containment is verified. The workflow has no bad-tag quarantine or
   global kill switch; cancellation alone does not prevent a new run.
2. Record the merged PR, tag, resolved commit, workflow run URLs and timestamps.
   Inspect the npm version and dist-tags, GitHub release and assets, and native
   packaging status separately. Repeat these checks after cancellation settles.
   For example, substitute the affected tag and version below:

   ```sh
   gh run list --workflow release.yml --limit 30
   gh release view vX.Y.Z --json tagName,isDraft,isPrerelease,assets,url
   gh api repos/morshoto/framekit/releases/latest --jq .tag_name
   git ls-remote origin 'refs/tags/vX.Y.Z*'
   npm view @morshoto/framekit@X.Y.Z version dist.integrity --json
   npm view @morshoto/framekit dist-tags --json
   ```

   A failed query is not proof that publication did not happen: distinguish a
   confirmed registry 404 from authentication, network, or registry errors.
3. Select a known-good fallback from actual release evidence. Verify its npm
   version and integrity, GitHub release, and, if needed, the matching native
   archive, checksum, signature and source identity. Check its known defects
   and compatibility with the user's projects. Do not assume the preceding
   version is safe or that npm and native assets are both available.

### 2. Contain each affected surface

**npm:** If the affected version is published, an authorized npm maintainer can
move `latest` to the verified fallback and deprecate the exact bad version:

```sh
npm dist-tag add @morshoto/framekit@GOOD_VERSION latest
npm deprecate @morshoto/framekit@BAD_VERSION "Do not use: INCIDENT. Use GOOD_VERSION or a verified fixed release."
npm view @morshoto/framekit dist-tags --json
npm view @morshoto/framekit@BAD_VERSION deprecated
```

Replace every placeholder, including the message, before running these
commands. Trusted publishing grants the workflow publish access; it does not
establish that an incident responder can change dist-tags or deprecate. Verify
maintainer access in advance. Moving `latest` affects future resolution of
that tag, not already installed or cached packages, lockfiles, explicit version
pins, or all semver range resolution. Deprecation warns but does not prevent
installation. Tell affected users the exact safe version and how to update or
pin their client, and have them restart it and verify the installed version.

Prefer deprecation to unpublishing. Consider unpublishing only when continued
availability poses a greater risk than breaking consumers, and check the
[npm unpublish policy](https://docs.npmjs.com/policies/unpublish/) first. A
published package/version cannot be reused, even after unpublishing.

**GitHub and native assets:** Add a prominent warning and safe-version guidance
to the affected GitHub release. Set the verified fallback as the latest release
if appropriate, and verify what GitHub displays. If an asset is dangerous,
remove it from distribution after preserving its digest and incident evidence;
downloads and installed copies cannot be recalled. Instruct users to replace
the extension with a verified matching fallback and restart the relevant apps.
Check package/extension build alignment; a mismatched pair may fail closed.
The [GitHub release management guide](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository?tool=cli)
describes editing releases and their latest status.

**Projects and secrets:** Stop further edits to affected projects. Preserve
copies and available logs, then restore from a verified backup or use Undo only
when its applicability and result can be independently verified. Do not claim
that downgrading restores media or timelines. For a suspected credential leak,
revoke and rotate the affected credentials, investigate access, and follow the
project's security disclosure process. Removing an artifact cannot retract
copies already downloaded.

### 3. Repair, release and verify

Identify and revert or fix the actual faulty changes on `main` through a
reviewed PR; reverting the tagpr merge alone may only revert version metadata.
Preserve the release tag and incident evidence rather than moving or reusing
the tag. Quarantine the affected tag operationally: do not dispatch a retry for
it, because the existing `release_tag` input accepts reachable tags and may
publish or resume publication. Review active runs again before and after the
repair.

If the release candidate is sound and only publication infrastructure failed,
the retry procedure in [Validation and retries](#validation-and-retries) is
appropriate after confirming the partial publication state. If the published
candidate itself is bad, validate and publish a **new version** through the
normal release process. Verify its exact tag and commit, npm version and
dist-tags, clean-client installation, GitHub release, and native assets and
provenance separately. Perform any required headed Final Cut acceptance
separately; package or fixture checks do not establish it.

Close the incident only after containment and the chosen recovery are verified.
Record the affected and fallback versions, user impact, remaining risks,
timestamps, links to evidence and follow-up work. Notify users when a verified
fix is available, including whether they need to restore a project or replace
an installed extension.

Milestone reports are generated from explicit baseline/current coverage,
GitHub milestone activity, and the corresponding tags. Store their JSON,
Markdown, and chart assets with the published release. Exact reruns from the same
inputs should remain reproducible.

## Verify a proposed visual capability

Use a trusted checkout with full Git history, the reviewed PR commits, Node
22.23.5 or newer, frozen dependencies, npm, FFmpeg and ffprobe. Fetch missing
PR heads by their numbered GitHub pull refs. Run from the checkout. Use the
exact `candidate.tgz` from the release build and an independently reviewed
manifest. Never derive the expected pins from the archive under test.

```sh
node --import tsx scripts/release/check-feature-parity.mjs manifest.json candidate.tgz qa.json
node --import tsx scripts/release/check-feature-parity.mjs manifest.json candidate.tgz qa.json --published
```

Use the second command only after publication with authenticated GitHub CLI
access. It downloads the pinned npm version independently, verifies registry
signatures and the signed SLSA subject against the trusted Release workflow,
then repeats the same isolated headless smoke. The workflow runs on main. Its
signing revision may differ from the checked-out tag. The command never
publishes or retags. For full releases the separate archive attestation job
binds the ZIP and any authorized MCPB to the release tag and commit. Deployment
verifies the public downloads against that signed claim as well as the existing
checksums. This does not establish a signed extension installation.

If the authenticated registry archive differs, compare it with the download
from the trusted release run. To diagnose matching workflow and registry
bytes, set `publishedSha256` in the manifest to the independently verified
workflow archive digest. Keep `sha256` pinned to the blind candidate. Only
the public smoke uses the second pin. A digest difference still blocks
parity and requires fresh QA before claiming the capability.

The [worked comparison](https://github.com/morshoto/framekit/issues/554#issuecomment-8099402124)
includes a manifest. Use complete lowercase Git object IDs for `commit` and
`tree`, a stable package `version`, the exact archive `sha256` and the
`platform` reported by Node as OS-architecture. List required regular files
relative to `dist-package` in `modules`. Each entry in `changes` needs a PR
`head`. For a squash supply the PR merge base as `base` and the landed commit
as `merge`. Use Git with `merge-tree --write-tree` support. The verifier
replays the PR against the landed commit’s first parent and checks the
entire resulting tree. Investigate conflicts, empty changes or mismatches
before rerunning.

Supply the trusted evaluator's redacted #1290 record as `qa.json` with the
same five identity fields, numeric `issue` 1290 and independent `unaided`,
`delivery` and `noVision` verdicts. Only three `PASS` values qualify. Use
`-` for missing QA to collect diagnostics. Missing or unreadable reports
leave QA unqualified. The JSON `identity` describes the observed archive,
with unavailable or invalid fields redacted. A nonzero exit blocks the visual
capability claim. Inspect the indexed module and change differences against
the manifest. Requalify every changed archive, tree, revision or platform.
Artifact availability and native acceptance have independent verdicts.
