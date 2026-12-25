# First Light · Framekit community launch kit

**Unpublished.** The release maintainer owns the log. Before sharing, confirm authorship, recheck rules and links, and obtain separate maintainer approval for the exact text, account, destination and attachments. Record the approved revision and decision link. A merge gives no publication permission. No automated posts, mass outreach, vote requests, incentives or tracking links.

## The film

A maker asks for a short coffee film with one constraint. Hold the pour for six seconds. A Framekit card suggests a duration, then the camera pulls back to show where the shot fits in the edit.

**Internal review only.** First Light V3.1 (`Framekit-V3-1-Motion-Test.mp4`) is a silent 12-second motion study, 288 frames at 24 fps, 1280 × 720. The windows, suggestion and timeline are simulated. The six seconds refer to the proposed edit. The study shows no real inference, approval, software interaction or Final Cut import.

- [English captions](./first-light.en.vtt) · [日本語字幕](./first-light.ja.vtt). The four visual cues follow cuts at frames 66, 120 and 198. There is no audio track.
- Poster at 0:06.5 · A stream of coffee falls into a white cup beside a Framekit card suggesting a six-second shot.
- 代替テキスト · 白いカップにコーヒーが注がれ、隣の Framekit のカードに「6.0 秒」と表示されている。
- Credit with every approved adaptation: *First Light* adapts [Brewing Coffee with Moka Alessi and Peugeot Bresil Mill](https://commons.wikimedia.org/wiki/File:Brewing_Coffee_with_Moka_Alessi_and_Peugeot_Bresil_Mill_-_ASMR_Coffee_Making.webm) by [Shokuiku Cuisine](https://www.youtube.com/watch?v=cEo86BFOlIg), [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). Changes include transcoding, excerpts, audio removal, crops, stills, editing and 3D presentation.
- The Codex icon is for internal review. Clear or replace it, review brand permissions, font licensing and privacy, and recheck captions against the final cut before distribution. Keep the study and its stills private. Share only the credited public source link until clearance and publication approval.

## Try the six-second pour

[Public sample](https://upload.wikimedia.org/wikipedia/commons/transcoded/c/c5/Brewing_Coffee_with_Moka_Alessi_and_Peugeot_Bresil_Mill_-_ASMR_Coffee_Making.webm/Brewing_Coffee_with_Moka_Alessi_and_Peugeot_Bresil_Mill_-_ASMR_Coffee_Making.webm.480p.vp9.webm) · [Setup](https://morshoto.github.io/framekit/en/docs/installation/) · [Troubleshooting](https://morshoto.github.io/framekit/en/docs/troubleshooting/)

Save the 480p VP9 WebM as `coffee.webm`. Give a headless MCP client access to the file. Use this prompt for the individual shot illustrated in the film.

> In a new Framekit project, preview coffee.webm from 04:23 up to 04:29 at normal speed. Place that one shot at zero. Wait for my approval, then render the same revision to a new 854 × 480 MP4 at 24 fps. Stop if the revision changes. Leave Final Cut closed.

> Framekit の新規プロジェクトで、coffee.webm の 4 分 23 秒から 4 分 29 秒までを等速で先頭に置き、編集案を見せて。私の承認後、同じリビジョンを 854 × 480、24 fps の新しい MP4 に書き出して。変更があれば中止して。Final Cut は開かないで。

### Release check

On 2026-12-26 JST, the published [Framekit v0.3.4](https://github.com/morshoto/framekit/releases/tag/v0.3.4) matched tag commit `df5443d9e0be40a27c27f1b7cdf0acae2b15bf95`. A scripted stdio run with Node 22.24.0 and MCP SDK 1.32.2 checked the edit independently of the film. Natural-language client behavior may vary. FCPXML is a separate export. This release ships no Workflow Extension. Final Cut import, playback, editability and Undo remain unverified.

To reproduce with FFmpeg and ffprobe, start in an empty folder with the [example client](https://github.com/morshoto/framekit/blob/0b876c9ef2a314b6c2601eabc980b74c3b3fcc14/apps/docs/public/examples/first-video.mjs). Save a local copy as `coffee.mjs`. Install with `npm install --no-save --no-package-lock @morshoto/framekit@0.3.4 @modelcontextprotocol/sdk@1.32.2`.

1. Check `shasum -a 256 coffee.webm` against `b1ba1e9c8d04f4cb1a83eef82bcd1019fd3d22cbb27080404e264e10919aa168`. Stop on mismatch. Set `sampleDigest` to that value. Update the client’s version and commit pins to the release above, retaining both identity checks.
2. Name the occurrence “Coffee pour”. Keep its start at zero. Set source start to 263 seconds and duration to 6 seconds, both at timescale 1. Use frame duration 1/24, render rate 24/1 and dimensions 854 × 480.
3. Run `node coffee.mjs coffee.webm`. Decline once. The project and registration remain without a render. Run again, inspect the single shot and approve only a matching preview. Expect `passed`. In the printed folder run `ffprobe -v error -count_frames -show_entries stream=codec_type,width,height,avg_frame_rate,nb_read_frames:format=duration first-video.mp4`. Observed 144 video frames, 6.000 seconds, with an audio stream. Check the pour into the white cup at normal speed.

This exercise uses the source behind [#1175](https://github.com/morshoto/framekit/issues/1175) with different timing. Keep [#1237’s README walkthrough](https://github.com/morshoto/framekit/issues/1237) and [#1235’s bundled exercise](https://github.com/morshoto/framekit/issues/1235) separate. [#979’s tutorial owner](https://github.com/morshoto/framekit/issues/979#issuecomment-7879412902) retains recording, rights, caption review, approval and signed-out playback checks. Coordinate dates with [#1234](https://github.com/morshoto/framekit/issues/1234) and record overlapping directory listings.

## Channel log

The release maintainer keeps this log on main after [#1239](https://github.com/morshoto/framekit/issues/1239) closes. For each approved post, use a follow-up PR to replace the relative checkpoints with UTC dates (YYYY-MM-DD) and link the aggregate review outcomes. Append a row for a later publication so earlier decisions remain visible. Before scheduling, compare the listing status in [#1249](https://github.com/morshoto/framekit/pull/1249) and capture the [#980 baseline](./reporting.md).

| Draft | Approval | Publication URL | Date (UTC) | Feedback | Follow-up | First review | Monthly review |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [X](#x) | Pending | Unpublished | Unscheduled | None yet | Verify poster alt text | Day 7 · Check available referrals | Day 30 · Review referral trend |
| [r/mcp](#mcp) | Pending | Unpublished | Unscheduled | None yet | Author rewrite and Showcase flair | Day 7 · Collect preview questions | Day 30 · Review setup friction |
| [Show HN](#show-hn) | Pending | Unpublished | Unscheduled | None yet | Maker writes original submission | Day 7 · Group technical questions | Day 30 · Review reproducibility reports |
| [r/finalcutpro](#final-cut-pro) | Pending | Unpublished | Unscheduled | None yet | Locate current monthly thread | Day 7 · Collect handoff questions | Day 30 · Review timing terminology |

## Drafts and rule checks

Reviewed 2026-12-26 JST. Choose one appropriate language per audience. Japanese versions for English-only discussions are internal translations. For longer posts include the sample and troubleshooting links above where allowed.

### X

[X authenticity policy](https://help.x.com/en/rules-and-policies/authenticity) — post once from the maker’s account, avoid duplicate replies and coordinated engagement.

EN: I maintain Framekit. How long would you hold a coffee pour? Try six seconds. Preview one shot, check the timing and approve the MP4 render. https://github.com/morshoto/framekit/blob/main/.github/growth/launch.md#try-the-six-second-pour

JA: Framekit を開発しています。コーヒーを注ぐ場面、何秒見せますか？ まずは 6 秒。編集案で尺を確かめ、承認してから MP4 に書き出す手順です。 https://github.com/morshoto/framekit/blob/main/.github/growth/launch.md#try-the-six-second-pour

### MCP

[r/mcp rules](https://www.reddit.com/r/mcp/) — use Showcase, disclose authorship and share working software. The maker should rewrite these notes from their own run. Avoid generated promotional copy and waitlists.

EN: I maintain Framekit. What should an MCP client show before a cut? Our coffee example takes 04:23–04:29 and puts it at 00:00. Can you distinguish source time from timeline time in the preview? Try declining first. The project remains without a render.

JA: Framekit を開発しています。コーヒーの素材の 4 分 23 秒から 6 秒間を先頭に置きます。MCP クライアントの編集案で、素材の時刻とタイムラインの時刻を区別できますか？ 一度断ると、プロジェクトは残りますが動画は書き出されません。

### Show HN

[Show HN](https://news.ycombinator.com/showhn.html) · [HN guidelines](https://news.ycombinator.com/newsguidelines.html) — **brief only, never paste generated text**. The maker must personally write the title beginning with “Show HN” and discussion, link the runnable repository, explain the design choice and be available for questions. Skip routine version announcements and vote solicitation.

EN: I maintain Framekit. Use the coffee pour to explain why an edit needs two clocks and why approval is tied to a revision. Invite readers to change the proposed timing and inspect the result before rendering.

JA: Framekit を開発しています。コーヒーを注ぐ場面を例に、素材とタイムラインで時刻が異なる理由と、承認をリビジョンに結び付けた理由を自分の言葉で紹介します。

### Final Cut Pro

[r/finalcutpro rules 5–6](https://www.reddit.com/r/finalcutpro/) — only comment in the monthly **Dev & Tools Megathread**. No standalone promotion or creative feedback request. Participate in technical discussion and respect moderator discretion.

EN: I maintain Framekit. For a handoff, would you label this coffee pour by source time (04:23) or sequence time (00:00)? The example renders a six-second reference MP4. FCPXML export is separate. Import and editability in Final Cut are unverified.

JA: Framekit を開発しています。コーヒーを注ぐ 6 秒の確認用 MP4 を渡すとき、素材の 4 分 23 秒とシーケンスの 0 秒、どちらを伝えますか？ FCPXML は別途書き出します。Final Cut での読み込みと再編集は未検証です。

## Review schedule

For each authorized publication record the public URL and UTC date (day 0), owner in Follow-up and both review dates in their columns. Preserve a pre-post baseline and weekly snapshots using [#980 aggregate reporting](./reporting.md). Keep raw data private. Log only sanitized themes, actions, owner and next check.

- **Day 7** — compare the first seven complete UTC days after publication with the previous seven before publication. Review referrers, views, clones and repeated setup questions. Fix misleading instructions and record what changed.
- **Day 30** — compare equivalent 30-day windows where preserved. Review npm downloads, star deltas, search clicks and any authorized video aggregates alongside feedback. Record keep, revise or retire per channel and why.

Record source, window, capture time and gaps. Mark missing data unavailable with a reason, never zero. Do not sum overlapping uniques. Note concurrent releases and directory listings. Treat changes as correlations only. Referrals cannot establish attribution for installs or completed edits. Never join individual identities across services.
