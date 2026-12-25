# Framekit community launch kit

**Unpublished.** The release maintainer owns this log. Before sharing anything, confirm authorship, recheck the venue rules and links, and obtain separate maintainer approval for the exact text, account, destination and attachments. Record the approved revision and decision link below. A merge gives no publication permission. Skip uncertain venues. No automated posts, mass outreach, vote requests, incentives or tracking links.

## Try the edit

[Sample and step-by-step guide](https://morshoto.github.io/framekit/en/docs/your-first-video/) · [Troubleshooting](https://morshoto.github.io/framekit/en/docs/troubleshooting/) · [Source repository](https://github.com/morshoto/framekit)

Download the guide’s sample as `sample.webm`. In a headless MCP session with access to that file, try this narrower version of the [README exercise](../../README.md). Use absolute paths locally and omit them from posts.

> Create a fresh Framekit project. Register sample.webm and show me a timeline with only its first two seconds, starting at zero. Wait for my approval. Then render that exact edit to a new 400 × 290 MP4 at 12 fps. Stop if the revision changes.

> Framekit で新規プロジェクトを作り、sample.webm を登録して。冒頭の 2 秒だけを先頭に置いたタイムラインを見せて、私の承認を待って。承認後、その内容を 400 × 290、12 fps の新しい MP4 に書き出して。リビジョンが変わったら中止して。

Expect one clip and 24 silent frames. Declining leaves the project and registration in place. The scripted check below tests the edit, not how an agent interprets the prompt.

## Evidence and media

[Framekit v0.3.4](https://github.com/morshoto/framekit/releases/tag/v0.3.4) supports headless MP4 rendering and separate FCPXML file export. No Workflow Extension ships here. This exercise checks only MP4. Final Cut import, playback, editability and Undo remain unverified. Do not promise client parity or live editing.

On 2026-12-26 JST the published package matched tag commit `df5443d9e0be40a27c27f1b7cdf0acae2b15bf95`. To repeat the stdio check with Node 22.24.0, FFmpeg and ffprobe, follow the guide’s download and SHA-256 checks in an empty directory. Keep SDK 1.32.2 and install @morshoto/framekit@0.3.4 instead of 0.2.6. In the downloaded client only, replace all occurrences of `0.2.6` with `0.3.4` and the old 40-character build commit with the tag commit above. Keep both identity checks enabled. Run `node first-video.mjs sample.webm` twice. Decline once, then inspect the fresh preview and approve only the requested trim. Run the guide’s probe. Observed declined, then passed, 2.000 seconds. Compare decoded video using `ffmpeg -v error -i FILE -map 0:v -f hash -` on each MP4. Both returned SHA-256 `fbb0cfcc1cb6607a2db0f0a4c7bb27f1ddd0e61520ad7ed1158c2fbde753f3b7`. Container bytes differed.

Use [#1237](https://github.com/morshoto/framekit/issues/1237)’s v0.2.6 poster and [silent MP4](https://morshoto.github.io/framekit/images/first-video-cc0-output.mp4) from [Sample Flash Animation by H0iadfpwijdf](https://commons.wikimedia.org/wiki/File:Sample_Flash_Animation.webm) ([CC0](https://creativecommons.org/publicdomain/zero/1.0/)). Prefer the poster with the corresponding alt text and link. For playback include the timed description below. The audio stream is silent throughout, with no speech to transcribe.

![A black stick figure stands on a white background.](../../apps/docs/public/images/first-video-cc0-output.png)

代替テキスト：白い背景に黒い棒人間が立っている。

| Time | English captions | 日本語字幕 |
| --- | --- | --- |
| 0:00–0:01 | [Silent] A stick figure waves. | ［無音］棒人間が手を振る。 |
| 0:01–0:02 | It lifts its head off and tosses it out of view. | 頭を持ち上げて画面の外に投げる。 |

Keep [#979’s publication checklist](https://github.com/morshoto/framekit/issues/979#issuecomment-7879412902) with its tutorial owner. Its three-shot master, music, captions and YouTube links are excluded pending rights, version, approval and signed-out playback checks. Reconcile the sample with [#1235](https://github.com/morshoto/framekit/issues/1235) before changing it. Check [#1234](https://github.com/morshoto/framekit/issues/1234) with the directory submission owner before scheduling. Reuse the same release scope, avoid duplicate announcements and record any overlapping listing dates.

## Channel log

| Draft | Approval | Publication URL | Date (UTC) | Feedback | Follow-up |
| --- | --- | --- | --- | --- | --- |
| [X](#x) | Pending | Unpublished | Unscheduled | None yet | Verify poster alt text |
| [r/mcp](#mcp) | Pending | Unpublished | Unscheduled | None yet | Author rewrite and Showcase flair |
| [Show HN](#show-hn) | Pending | Unpublished | Unscheduled | None yet | Maker writes original submission |
| [r/finalcutpro](#final-cut-pro) | Pending | Unpublished | Unscheduled | None yet | Locate current monthly thread |

## Drafts and rule checks

Reviewed 2026-12-26 JST. Choose one appropriate language per audience. Japanese versions for English-only discussions are internal translations. For longer posts include the guide and troubleshooting links above where allowed.

### X

[X authenticity policy](https://help.x.com/en/rules-and-policies/authenticity) — post once from the maker’s account, avoid duplicate replies and coordinated engagement.

EN: I maintain Framekit. Can you catch the moment the stick figure loses its head? Preview a two-second cut with an MCP agent, then approve the MP4 render. https://morshoto.github.io/framekit/en/docs/your-first-video/

JA: Framekit を開発しています。棒人間の頭が飛ぶのは何秒目？ MCP エージェントに冒頭 2 秒の編集案を出してもらい、確認してから MP4 に書き出せます。手順（英語） https://morshoto.github.io/framekit/en/docs/your-first-video/

### MCP

[r/mcp rules](https://www.reddit.com/r/mcp/) — use Showcase, disclose authorship and share working software. The maker should rewrite these notes from their own run. Avoid generated promotional copy and waitlists.

EN: I maintain Framekit. What should an MCP client show before applying a video edit? Our sample registers a local clip, previews a two-second trim and waits for approval. Try declining first. The project exists, but there’s no render. Is that distinction clear in your client?

JA: Framekit を開発しています。編集を承認する前に MCP クライアントで何を確認したいですか？ 素材を登録して冒頭 2 秒の編集案を一度断ってみてください。プロジェクトは残り、動画は書き出されません。この違いは画面から読み取れますか？

### Show HN

[Show HN](https://news.ycombinator.com/showhn.html) · [HN guidelines](https://news.ycombinator.com/newsguidelines.html) — **brief only, never paste generated text**. The maker must personally write the title beginning with “Show HN” and discussion, link the runnable repository, explain the design choice and be available for questions. Skip routine version announcements and vote solicitation.

EN: I maintain Framekit. How can a human review an agent’s proposed cut before rendering? Walk through a local MCP edit, explain why approval is tied to a revision and invite readers to try the decline path without Final Cut.

JA: Framekit を開発しています。エージェントの編集案をどう確認するかを題材に、承認をリビジョンに結び付けた理由と、Final Cut を開かずに編集を断る手順を自分の言葉で紹介します。

### Final Cut Pro

[r/finalcutpro rules 5–6](https://www.reddit.com/r/finalcutpro/) — only comment in the monthly **Dev & Tools Megathread**. No standalone promotion or creative feedback request. Participate in technical discussion and respect moderator discretion.

EN: I maintain Framekit. For editors checking a cut before handoff, the sample produces a two-second review MP4. FCPXML is a separate file export. We haven’t verified import or editability in Final Cut. Which timing details do you check against a reference movie before import?

JA: Framekit を開発しています。受け渡し前の確認用に 2 秒の MP4 を作る例です。FCPXML は別に書き出します。Final Cut への読み込みや再編集は未検証です。読み込み前に確認用動画と照合するタイミング情報は何ですか？

## Review schedule

For each authorized publication record the public URL and UTC date (day 0), owner and actual day 7 and day 30 due dates in Follow-up. Preserve a pre-post baseline and weekly snapshots using [#980 aggregate reporting](./reporting.md). Keep raw data private. Log only sanitized themes, actions, owner and next check.

- **Day 7** — compare the first seven complete UTC days after publication with the previous seven before publication. Review referrers, views, clones and repeated setup questions. Fix misleading instructions and record what changed.
- **Day 30** — compare equivalent 30-day windows where preserved. Review npm downloads, star deltas, search clicks and any authorized video aggregates alongside feedback. Record keep, revise or retire per channel and why.

Record source, window, capture time and gaps. Mark missing data unavailable with a reason, never zero. Do not sum overlapping uniques. Note concurrent releases and directory listings. Treat changes as correlations only. Referrals cannot establish attribution for installs or completed edits. Never join individual identities across services.
