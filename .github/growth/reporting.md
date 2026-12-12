# Growth reporting

Maintainer runbook for [#980](https://github.com/morshoto/framekit/issues/980). The maintainer performing the review owns the capture and access checks; repository traffic requires GitHub repository access. Keep credentials, raw exports with sensitive details and restricted analytics in an access-controlled location, never in this repository. Publish only appropriate aggregates. Do not create a new telemetry pipeline or track individuals across services.

## Capture cadence and preservation

- At least every 7 days, capture GitHub views, clones and referrers. GitHub traffic is a rolling, limited history; monthly capture alone can lose data. Record the UTC capture time, repository, full returned date range and response totals and daily buckets. Save each immutable snapshot in an access-controlled archive; append approved aggregates to the baseline/history below or a review record. Never overwrite an earlier snapshot. If a capture fails or access is lost, record the gap and reason; do not fill it with zero. Overlapping snapshots are observations of the same days, not additive totals. Prefer the latest observation for a day and retain the original snapshots for revisions/audit.
- At each monthly review, capture stars and forks as point-in-time counts, npm downloads for a named date range, and available Search Console and YouTube Analytics aggregates for the previous calendar month. Record collection time, reporting period, property/channel/package, access status and source for each number. Record publication counts and links to the actual published articles/videos. If there is no published video, mark YouTube reporting not yet applicable; after publication, verify channel access and report available aggregate views, watch time and traffic sources, with dates and limitations.
- Do not add daily unique visitors or overlapping window uniques to estimate monthly unique visitors: the same visitor can occur on multiple days. GitHub's rolling-window unique count is not a calendar-month unique count. Mark the 200/month hypothesis unavailable unless a source provides that exact period and definition.

Example read-only capture commands (authenticated GitHub account with repository traffic access):

```sh
date -u '+%Y-%m-%dT%H:%M:%SZ'
gh api repos/morshoto/framekit --jq '{stargazers_count,forks_count}'
gh api 'repos/morshoto/framekit/traffic/views?per=day'
gh api 'repos/morshoto/framekit/traffic/clones?per=day'
gh api repos/morshoto/framekit/traffic/popular/referrers
curl -fsS 'https://api.npmjs.org/downloads/point/last-month/%40morshoto%2Fframekit'
```

Archive the complete responses securely with capture time; these commands print to the terminal and do not themselves preserve history. `last-month` is npm's rolling period, so use the returned start/end dates. For calendar-month reviews request `https://api.npmjs.org/downloads/point/YYYY-MM-DD:YYYY-MM-DD/%40morshoto%2Fframekit` for the desired dates and preserve the returned interval. Check access to the correct Search Console property and YouTube channel through their authorized interfaces; record unavailable or unverified access and the next owner/action without putting credentials or restricted exports in Git. No access in this environment is evidence of unavailability here, not evidence that no owner has access.

## Definitions and interpretation

| Signal | Meaning and limitation |
| --- | --- |
| Stars, forks | GitHub repository counts at capture time; stars are voluntary support, not users or successful edits. |
| Views, unique visitors, referrers | GitHub traffic aggregates for the returned rolling window; referrers need not account for all traffic. Daily uniques overlap and cannot be summed into period uniques. API retention and delayed updates can leave gaps. |
| Clones | GitHub clone activity, including automation; neither clones nor clone uniques establish actual users. |
| npm downloads | Registry package download requests over the returned interval; caches, CI and repeated installs affect counts. Not installations, people, or actual usage. |
| Organic search clicks | Search Console clicks for the chosen property, search type and date range; record filters and coverage. Not GitHub visitors or users. |
| YouTube | Channel analytics after publication; record video, date range, availability and aggregation. Views and watch time are not product usage. |
| Actual usage | Only separately approved aggregate runtime evidence under [#939](https://github.com/morshoto/framekit/issues/939) and [#940](https://github.com/morshoto/framekit/issues/940), when available and authorized. Coordinate with [#947](https://github.com/morshoto/framekit/issues/947); do not duplicate its dashboards or infer unique users, retention, or individual funnels from events. |

Planning hypotheses, not acceptance thresholds: 100 stars by 2027-12-05, 200 monthly GitHub unique visitors, 300 monthly organic clicks, 12 articles/year and 12 videos/year. Revisit definitions and targets when evidence warrants; do not compare incompatible windows.

## Monthly review template

Copy into an appropriate access-controlled review record. Publish only approved aggregates.

```text
Review month / capture UTC / maintainer:
Source, property or package / period / value / access status / limitations:
- GitHub stars and forks (point in time):
- GitHub views, window uniques, referrers and snapshot gaps:
- GitHub clone total, window uniques and reporting period:
- npm downloads:
- Search Console organic clicks and filters:
- YouTube video views, watch time and traffic sources (after publication):
- Published articles and videos (links and dates):
- Approved aggregate runtime usage evidence, or unavailable:
Comparison with prior compatible periods and hypotheses:
Findings, uncertainties, decisions, owner and next review:
```

Use `unavailable`, `unverified`, `not applicable`, or `missing` with the reason rather than zero when a value is not observed. A measured zero is valid only when the source actually reports zero for the stated period.

## Initial baseline

Captured 2026-12-12 02:27 UTC using the commands above, repository `morshoto/framekit`. This is the first baseline recorded here, **not** a pre-change baseline: some related discoverability changes had already merged. GitHub returned daily buckets only through 2026-12-09; do not assume the missing later days are zero.

- Stars: 13; forks: 2 (point-in-time GitHub repository API).
- GitHub views: 50, 27 window uniques; clones: 25,999, 1,253 window uniques. The returned daily range is 2026-11-26 through 2026-12-09 UTC. Referrers: `github.com` 5 views, 4 uniques; no other entries returned. Counts can include automation, and no referrer inference should be made for unlisted traffic.
- Daily GitHub buckets below are `views / view uniques / clones / clone uniques`; preserve window totals separately because daily uniques overlap.

| UTC day | Views / uniques | Clones / uniques |
| --- | --- | --- |
| 2026-11-26 | 1 / 1 | 608 / 27 |
| 2026-11-27 | 1 / 1 | 2327 / 67 |
| 2026-11-28 | 1 / 1 | 7153 / 226 |
| 2026-11-29 | 1 / 1 | 9248 / 415 |
| 2026-11-30 | 1 / 1 | 1380 / 350 |
| 2026-12-01 | 1 / 1 | 607 / 156 |
| 2026-12-02 | 4 / 4 | 254 / 32 |
| 2026-12-03 | 2 / 2 | 280 / 48 |
| 2026-12-04 | 1 / 1 | 274 / 89 |
| 2026-12-05 | 33 / 11 | 76 / 18 |
| 2026-12-06 | 3 / 3 | 1358 / 86 |
| 2026-12-07 | 0 / 0 | 1480 / 149 |
| 2026-12-08 | 0 / 0 | 752 / 90 |
| 2026-12-09 | 1 / 1 | 202 / 58 |

- npm `@morshoto/framekit`: 1,404 downloads, 2026-11-11 through 2026-12-10, npm downloads API.
- Published article count and links: unverified. The content owner should inventory published articles and their dates at the next review; do not assume zero.
- Search Console: access and property unverified in this environment; organic clicks unavailable. Maintainer to verify the property and access at the next review.
- YouTube Analytics: channel access and publication status unverified in this environment; post-publication metrics unavailable. #979 tracks the first tutorial; its owner should verify channel access after publication.
- Actual runtime usage: unavailable in this baseline; follow the separate consent and activation gates in #939 and #947.
