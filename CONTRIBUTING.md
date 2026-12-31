# Contributing to Framekit

For first-time setup, install the local Git hooks with
`pnpm run hooks:install` after installing dependencies.

When linked worktrees are in use, `hooks:install` also enables Git's
worktree-local configuration and protects the current worktree with
`core.bare=false` and `core.hooksPath=.githooks`. Check the repository state with:

```sh
pnpm run check:git-config
```

If the check reports shared Git corruption, run `pnpm run hooks:install`. If Git
cannot enter the checkout, use the explicit `git config --file` repair commands
printed by the guard before retrying.

## Contribution rights

Check the [license map and approval status](https://github.com/morshoto/framekit/issues/1251)
before submitting. The [initial path map](https://github.com/morshoto/framekit/blob/a1f3e7ceff842df36cf862e922565604923b5e8a/NOTICE)
lists original runtime, CLI, MCP server and listed TypeScript adapter code
under AGPL-3.0-only. It excludes the Swift bridge, plugins and documentation
and gives no independent SDK grant. Use the approved `NOTICE` and exceptions
for the target revision. If the map is pending, a path is excluded or its terms are
unclear, keep the PR in draft until the owner confirms applicable terms.
A proposed license grants no rights.

By submitting, you offer your new work under the same terms Framekit
uses to distribute that path. Copyright stays with its owner. Confirm that
you can make that offer, including employer or client permission where
needed. Each coauthor confirms their own part. Prior contributions and
historical consent stay with #1251. No retroactive sign-off is requested.

We use manual review without mandatory [DCO](https://developercertificate.org/)
sign-off or a CLA. This avoids per-commit paperwork but requires reviewers to
check origin on every PR. A DCO records origin and authority to submit. It
does not grant extra relicensing rights. A CLA could negotiate additional
rights but would require separate approval and agreement management.

| Example | What to check before review |
| --- | --- |
| Original timeline fix in `packages/runtime` | Confirm authorship. If the approved core entry specifies AGPL-3.0-only, offer the patch under AGPL-3.0-only. Check MCP and adapter paths separately, especially vendor code. |
| New [SDK](https://github.com/morshoto/framekit/issues/1256) helper | Ask the SDK maintainer to confirm independent authorship and the SDK entry. Keep copied runtime code out. Use Apache-2.0 only if separately approved for that path. Check standalone examples separately. |
| Documentation or translation | The core grant does not cover excluded docs. Confirm separate terms for the text, snippets and screenshots. |
| External clip | For the [CC0 sample](https://commons.wikimedia.org/wiki/File:Sample_Flash_Animation.webm), retain the source and CC0 designation. For each new asset list creator, public source, terms, edits and required credit. Check audio separately. |

For third-party material preserve notices and verify permission to modify
and redistribute it. Public availability alone is insufficient.

**Maintainer review.** Apply the same checklist to forks. For a bot update,
a human maintainer checks the upstream diff, terms and notices on the bot's
behalf. Match each path to the map and check packaged notices with
[#1254](https://github.com/morshoto/framekit/issues/1254). The repository
owner reviews exceptions with the affected maintainer, including the SDK
maintainer for SDK changes.

If permission is missing or conflicts, block merge. Name only the affected
path and missing right publicly. For example, “Redistribution permission
for the soundtrack is unclear.” Ask the owner to arrange private review if
needed. Never upload contracts, correspondence or private media to GitHub.
Remove or replace the material, or obtain clearance privately. Recheck the
updated diff and credits, then record only the decision and scope in the PR.

## Contribution rights (JA)

**貢献時の権利確認**
提出前に[ライセンス対応表の進捗](https://github.com/morshoto/framekit/issues/1251)を確認してください。
[初回の対応表](https://github.com/morshoto/framekit/blob/a1f3e7ceff842df36cf862e922565604923b5e8a/NOTICE)では、
ランタイム、CLI、MCP サーバー、記載された TypeScript アダプターの独自コードが AGPL-3.0-only の対象です。
Swift ブリッジ、プラグイン、文書は対象外で、独立 SDK への許諾もありません。
対象リビジョンの承認済み `NOTICE` と例外を確認します。対応表が未承認の場合や、対象外または条件不明のパスがある場合は、所有者が条件を確認するまで PR をドラフトのままにしてください。
候補のライセンスだけでは利用許諾は成立しません。

新規の貢献は、提出時に対象パスの配布条件と同じ条件で提供します。著作権は権利者に残ります。
必要に応じて勤務先や委託元の許可を得て、共著者も各自の担当分を確認してください。
過去の貢献への同意は #1251 で扱い、遡って署名を求めません。

[DCO](https://developercertificate.org/) による署名や CLA を必須とせず、手動で確認します。
コミットごとの手間は減りますが、レビュー担当者は毎回出所を確認します。
DCO は出所と提出権限の証明で、追加の再ライセンス権を与えるものではありません。
CLA で追加の権利を取り決める場合は、別途承認と契約管理が必要です。

| 例 | レビュー前の確認事項 |
| --- | --- |
| `packages/runtime` のタイムライン修正 | 自作であることを確認し、承認済みのコアの条件が AGPL-3.0-only なら同じ条件で提供します。MCP、アダプター、特にベンダーのコードは個別に確認します。 |
| [SDK](https://github.com/morshoto/framekit/issues/1256) の関数追加 | ランタイムから転載せず、独自実装であることと SDK の条件を SDK 担当者に確認します。Apache-2.0 は対象パスで別途承認された場合に限ります。単体のサンプルは別に扱います。 |
| ドキュメントや翻訳 | 対象外の文書にコアの条件は適用されません。原文、コード例、画面画像の条件を個別に確認します。 |
| 外部映像 | [CC0 のサンプル](https://commons.wikimedia.org/wiki/File:Sample_Flash_Animation.webm)には出典と CC0 表示を残します。新しい素材ごとに作者、公開元、条件、変更点、必要なクレジットを明記し、音声も別途確認します。 |

第三者の素材は権利表示を残し、改変と再配布の許可を確認してください。公開されているだけでは不十分です。

**メンテナーの手順**。フォークにも同じチェックリストを適用します。ボットの場合は人間のメンテナーが
上流の差分、条件、権利表示を確認します。各パスを対応表と照合し、配布物の表示は
[#1254](https://github.com/morshoto/framekit/issues/1254) で確認します。
例外はリポジトリ所有者が対象領域の担当者（SDK なら SDK 担当者）と審査します。

許可の不足や矛盾があればマージを止めます。公開するのは「音源の再配布許可が未確認」など、
対象パスと不足する権利だけです。必要なら所有者に非公開での確認を依頼し、契約書、私信、
非公開素材は GitHub に載せません。削除、差し替え、または非公開での許諾取得後に差分と
クレジットを再確認し、判断結果と対象範囲だけを PR に記録します。

## Development setup

Requirements:

Contributor toolchain: Node.js 22.23.5 and pnpm 12.18.0.
Consumer runtime: Node.js >=20.
CI tests this contributor pair; the pre-commit hook accepts Node.js 22.23 or newer.
Install pnpm 12.18.0 using Corepack or your preferred package manager.

Xcode 16.4 and the macOS 15.5 SDK are required for native work.

Install dependencies and run the standard checks:

```sh
pnpm install --frozen-lockfile
pnpm run hooks:install
pnpm run build
pnpm run test
pnpm run check:boundaries
pnpm run check:docs
```

The maintained documentation set is [indexed here](docs/README.md):
[architecture](docs/architecture.md), [getting started](docs/getting-started.md),
[testing](docs/testing.md), and [release](docs/release.md).

The deterministic MCP fixture is available with:

```sh
pnpm run mcp
```

## Where changes belong

- Put editor-independent behavior in `packages/runtime`.
- Put MCP schemas, tool registration, and stdio transport in
  `apps/mcp-server`.
- Put Final Cut document/live/session behavior in
  `adapters/final-cut/typescript`.
- Put Workflow Extension and Xcode changes in
  `adapters/final-cut/swift-bridge`.
- Put deterministic adapters and analyzer fixtures in `packages/testkit`.

Do not make the runtime depend on MCP SDK or editor-specific adapter code.

## Documentation changes

Update documentation only when a change affects user-facing setup or commands,
supported public MCP contracts or behavior, production architecture invariants
or capability boundaries, or the release process. Internal refactors, test
additions, and bug fixes with unchanged external behavior do not need a docs
edit. If no tracked documentation file changes, no declaration is required in
the pull request.

When documentation is needed, update only the canonical document that owns the
information and the smallest relevant section. Avoid unrelated rewrites, broad
formatting, duplicate explanations, new ADRs, and one-off feature documents.
Put implementation rationale in the issue, pull request, review discussion,
and tests. Keep durable QA and release evidence linked from issues, pull
requests, workflow artifacts, or releases so its source and status remain
auditable. Keep TDD plans, detailed QA transcripts, run logs, generated tool
catalogs, and ephemeral evidence out of tracked docs; retain them in tests,
workflow artifacts, issues, pull requests, or releases according to their
audit needs. Preserve required user-facing, safety, compatibility, legal,
security, and release provenance information.

For the one-time documentation consolidation, follow the five-file target and
evidence-retention requirements in issue #572.

## Native Final Cut work

Validate the toolchain first:

```sh
pnpm run xcode:check
```

Build the Workflow Extension with:

```sh
bash adapters/final-cut/swift-bridge/FinalCutWorkflowExtension/build.sh
```

The native bridge is intentionally fail-closed when Final Cut does not expose
complete timeline or media enumeration.

## What the hooks check

Run `pnpm hooks:check` to repeat pre-commit locally. Add `--explain` for a
dry run showing the selection reason, dependencies and commands, `--profile`
for total time after bootstrap, or `--full` for all checks including Xcode
on macOS. Flags can be combined.

Git configuration and staged-content checks must both pass before other
checks start. Up to three checks run at once. Selection uses the Git index,
including both sides of renames. Builds and tests use the working tree.

- README, CONTRIBUTING, CHANGELOG and Markdown under `docs/` run the docs check.
- Docs site content and components also run staged structure checks and Vitest.
- Reviewed test changes run those files through the isolated test runner.
  TypeScript tests and package sources use an incremental build in `dist/`.
- Package source edits run boundaries and tests for the package and its
  downstream consumers using the boundary policy and reviewed test inventory.
- Native edits select the native suite. Deletions, shared configuration,
  dependencies and unknown paths trigger the full build, boundaries, docs
  checks and aggregate suite. The Xcode checks below follow native changes.

Pre-push runs full validation on the current checkout, including Xcode on
macOS, without rechecking staged content. Deletion-only pushes skip it.
When pushing another ref, validate that checkout separately. CI remains
authoritative for the pushed revision.

The staged-content step inspects the staged commit payload, including staged filenames
and added text, and fails closed for credentials, user-specific paths, private
media files, diagnostic dump files, and binary content. It reports only the
affected repository path, line, and category; matched values are never printed.
Sanitize or remove the affected content from the index, then stage the safe
replacement before retrying the commit.

When staged files include the Swift Workflow Extension, Xcode project, or
native toolchain configuration, macOS contributors also run:

```sh
pnpm run xcode:check
xcodebuild -project adapters/final-cut/swift-bridge/FinalCutWorkflowExtension/FramekitFinalCutWorkflow.xcodeproj -list
```

The hook does not run headed Final Cut Pro tests. Those require a local Final
Cut installation, an active library, Accessibility permissions, and private
media/project state. On non-macOS systems, native checks are reported as a CI
requirement instead of blocking the commit.

The hook also forces `FRAMEKIT_EDITOR=fixture`,
`FRAMEKIT_COMMIT_VALIDATION=1`,
`FRAMEKIT_FINAL_CUT_HEADLESS=1`, `FRAMEKIT_FINAL_CUT_NATIVE_WRITES=0`, and
`FRAMEKIT_AUTO_CONNECT=0` while running validation. This prevents inherited
shell configuration from launching or activating Final Cut Pro during a
commit.

When attached to an interactive terminal, the hook displays colored stages and
an animated spinner while each check runs. Set `NO_COLOR=1` to disable both
colors and animation.


## Pull requests

Start PRs as Draft, including agent-created PRs. Mark Ready for review once

implementation and fast CI are complete; this triggers CodeQL. The
JavaScript/TypeScript results are evaluated by the trusted `security.yml`
workflow after CodeQL completes. Its `CodeQL PR policy` status fails on new
error or high-or-higher security alerts and becomes the required CodeQL merge
check during the fast-CI rollout. During the transition, Swift CodeQL runs for
Swift-affecting paths, including native and CodeQL extraction inputs; it also
runs if change detection returns no paths or fails. The Security workflow runs
both scans after pushes to `main`, weekly, and on manual request.


Every pull request should explain the behavior or structure being changed,
include the commands used for validation, and call out MCP, package, or native
compatibility impact. Keep unrelated refactors out of feature changes.

Do not include credentials, private media, raw crash dumps, or machine-specific
paths in commits, tests, logs, or documentation.
