# Framekit Docs

This workspace publishes the English and Japanese Framekit documentation. Detailed engineering references are in the top-level `docs/` directory.

Use the repository's pinned Node and pnpm versions, then run:

```sh
pnpm install --frozen-lockfile
pnpm --filter @framekit/docs dev
pnpm --filter @framekit/docs typecheck
pnpm --filter @framekit/docs build
pnpm --filter @framekit/docs test:export
DOCS_BASE_PATH=/framekit pnpm --filter @framekit/docs build
DOCS_BASE_PATH=/framekit pnpm --filter @framekit/docs test:export
```

The export is written to `out/`; an empty `DOCS_BASE_PATH` produces root-relative assets. Next 16.4.5 supports Node 20.9 and newer and React 19; the repository's contributor baseline is Node 22.23.5 and pnpm 12.18.0. React 19.3.1 and Sass 1.107.1 satisfy Next's peer requirements. Versions are pinned for reproducible builds. Sass's optional watcher build script is disabled because static compilation does not require it.

## Components and Storybook

Run `pnpm --filter @framekit/docs storybook` and open **Start Here** for links to the page layouts, typography, search states, and mobile drawer. The toolbar has light and dark themes and phone through desktop viewports.

Each folder in `src/components` needs an `index.ts`, a `*.module.scss`, a `*.stories.tsx`, a `*.test.tsx`, and a separate component `*.tsx`. Run `pnpm run check:docs` from the repository root to check this structure.

Give distinct states their own story so reviewers can link to them. Run `pnpm --filter @framekit/docs test` for unit tests.

Build Storybook with `pnpm --filter @framekit/docs build-storybook`. After installing Chromium with `pnpm --filter @framekit/docs exec playwright install chromium`, run `pnpm --filter @framekit/docs test:stories` to check the review guide, story rendering, interactions, and responsive layouts. The script also captures light and dark screenshots. The docs workspace pins TypeScript 5.9 for its Storybook/Vite tooling, independently of the root compiler.

For each shared visual component, create a directory containing `Component.tsx`, `Component.module.scss`, `Component.stories.tsx`, `Component.test.tsx`, and `index.ts`. Export the component and its props through the barrel; consumers should use that public entry. Write behavior and accessible-name tests and add stories for meaningful interactive states. `IconButton` requires a descriptive `label`; `Button` disables activation while loading.

## Localized content

The files in `content/docs/en` and `content/docs/ja` contain the English and Japanese articles. `pnpm --filter @framekit/docs check:content` checks local article links, anchors and images and runs as part of the build. Register each document and its available locales in the content registry as well as adding its content file. `pnpm --filter @framekit/docs test:locales` exercises a built export using Chromium. Set `DOCS_SITE_ORIGIN` at build time when publishing under a different origin; combine it with `DOCS_BASE_PATH` for canonical and language-alternate URLs.

## Static search

The docs build indexes the static export with Pagefind after Next completes and reports the index size. Pagefind reads `html lang` and creates separate English and Japanese indexes; only article bodies are indexed. Search assets are loaded lazily from the configured base path, and unavailable assets leave navigation usable. `pnpm --filter @framekit/docs test:search` exercises the built export; run it once with `DOCS_BASE_PATH` unset and once after a `/framekit` build with that variable set.

## Static-site browser checks

Install the Playwright browsers, then test each build with the same base path used to build it:

```sh
pnpm --filter @framekit/docs exec playwright install chromium firefox webkit
pnpm --filter @framekit/docs build
pnpm --filter @framekit/docs test:e2e
DOCS_BASE_PATH=/framekit pnpm --filter @framekit/docs build
DOCS_BASE_PATH=/framekit pnpm --filter @framekit/docs test:e2e
```

The tests start ephemeral localhost servers over the actual export; the project profile mounts it under `/framekit/`. The five projects cover desktop Chromium, Firefox and WebKit and emulated iPhone WebKit and Android Chromium. Playwright pins browser revisions; inspect the test report for the current run. Failure screenshots, traces, and videos and visual review screenshots are retained in CI for seven days. External GitHub links are checked as links without navigating to external services.

### Real-device record

| Device | Browser version | Date | Result | Screenshot |
| --- | --- | --- | --- | --- |
| macOS Safari | — | — | NOT TESTED | — |
| iPhone Safari | — | — | NOT TESTED | — |
| Android Chrome | — | — | NOT TESTED | — |

The emulated browser projects do not establish real-device coverage. Published-site smoke evidence, including the deployment workflow run and exact deployed commit, must be recorded when the Pages deployment is available.

To smoke-test the latest published build, supply the successful Pages workflow run ID and its full commit SHA:

```sh
DOCS_DEPLOY_RUN_ID=123 DOCS_EXPECTED_SHA=<full-commit-sha> pnpm --filter @framekit/docs test:pages
```

The command requires `gh` authentication and a Playwright Chromium installation. It checks the workflow run and latest Pages deployment metadata before visiting localized articles and searching the published site. It reports BLOCKED if the deployment cannot be tied to the supplied run and SHA.

## GitHub Pages

`.github/workflows/gh-pages.yml` builds and verifies the project-path export on pushes to `main` and publishes `out/` using GitHub Pages. Pull requests run the export checks in CI but do not deploy. The repository site is enabled in **Settings → Pages → Build and deployment → GitHub Actions**. The workflow's environment reports the deployed URL; check it after the deploy succeeds. For a future root-domain host, build with `DOCS_BASE_PATH` unset and publish the resulting `out/` directory.

`test:export` checks generated local asset and route references; external URLs are not fetched by that check. Nested routes and production refresh must also be checked after they exist and are deployed.

## Search indexing

Build with `DOCS_SITE_ORIGIN` set to the HTTPS origin and `DOCS_BASE_PATH` set to the public mount path. GitHub Pages uses `https://morshoto.github.io` and `/framekit`. These settings drive absolute canonical URLs, Open Graph URLs, language alternatives and the sitemap. Language alternatives connect published versions of the same page. Empty editorial listings with a link to the available language use `noindex, follow` until localized content is published.

Build public beta or staging exports with `DOCS_NOINDEX=1` and their own `DOCS_SITE_ORIGIN`. Pages then emit `noindex, follow`, the sitemap has no URLs, and robots.txt omits the sitemap directive. Keep those pages crawlable so search engines can read `noindex`. Use hosting access controls for private material. [Google Search indexing guidance](https://developers.google.com/search/docs/crawling-indexing/block-indexing)

For production, `robots.txt` advertises the sitemap when the export is mounted at the host root. GitHub Pages serves the project copy at `/framekit/robots.txt`. Crawlers read robots.txt at the origin root, so submit `/framekit/sitemap.xml` directly through Search Console for project-path deployments. [Robots.txt placement and scope](https://developers.google.com/crawling/docs/robots-txt/create-robots-txt)

### SEO regression checklist

- Run `build` and `test:export` for the root, `/framekit` and beta profiles. Use the same environment variables for each build and its test. CI checks absolute URLs, the sitemap's ready-only membership, reciprocal language alternatives, page-level indexing rules, social cards and structured data.
- For a Pages rollout, run `test:pages` with the successful run ID and its deployed SHA. Fetch the published `sitemap.xml` and `robots.txt`. Inspect the HTML of a reciprocal English/Japanese guide, the Editorial article, and a fallback listing. Check the HTTP status, canonical, hreflang, robots and Article metadata against the export. Record the run, SHA, URL, date and results in the delivery issue or PR.
- Article markup describes the published headline, description, date, locale and canonical page. Review the visible page against the JSON-LD when those fields change. Apply VideoObject only when a published page has a qualifying video and verified title, thumbnail and upload date. The first editorial article has no embedded video. [Article markup](https://developers.google.com/search/docs/appearance/structured-data/article) · [Video markup](https://developers.google.com/search/docs/appearance/structured-data/video)

### Search Console

A maintainer with access can verify the URL-prefix property for `https://morshoto.github.io/framekit/`. Use the supplied HTML verification file in `apps/docs/public/` if ownership still needs verification. After deployment, submit `sitemap.xml` in the property's Sitemaps report and inspect an English guide, its Japanese counterpart and the editorial article. Record the submission and inspection date, property, sitemap status and observed canonical in the delivery issue or PR. Search Console access was unavailable for the #977 implementation, so verification and submission remain unconfirmed. [URL-prefix properties](https://support.google.com/webmasters/answer/34592) · [Site verification](https://support.google.com/webmasters/answer/9008080) · [Sitemaps report](https://support.google.com/webmasters/answer/7451001)

## Content registry and drafts

`src/lib/docs/source.ts` is the registry for stable slugs, section order, localized titles and editorial status. To add a page, choose a URL-safe slug and a unique nonnegative order within its section, add a registry entry, and add an MDX file under each locale listed in its `titles`. Add a translation by adding its localized title and corresponding file; locales may be omitted. The content check rejects missing or unregistered files and broken links. Reorder pages by changing their order values; the sidebar, breadcrumbs and pager follow the registry.

Draft pages are navigable for design review, visibly labeled, marked `noindex`, and excluded from Pagefind. The sitemap excludes drafts. Change a page to `ready` only after its content and translations have been reviewed. Readiness describes editorial state and does not establish native Final Cut capabilities. Missing translations link to the locale overview with a visible fallback notice. Run `check:content`, `test`, and both root and project-path builds and export checks after content changes.

To review error-reference coverage, run `pnpm --filter @framekit/docs report:error-reference` from the repository root. The report lists literal error-message prefixes and structured `code` values in server-side TypeScript that have no matching reference heading. It is a review aid: dynamic codes, other error construction patterns, internal paths, and false positives require manual inspection. Add entries only after checking the operation's commit state and recovery behavior.

## Tutorials and articles

The Tutorials index links to maintained, verified documentation; setup and commands remain in the existing guides. Discovery articles use `content/editorial/<locale>/<slug>.mdx` and a corresponding entry in `src/lib/editorial.ts`. Choose a unique URL-safe slug, title, description, category, publication date, tested Framekit version, kind, locale and readiness. Add a YouTube video ID only after its public video has been reviewed; the article template supplies the responsive embed and shared Star CTA. Translations are separate locale entries and must be reviewed independently.

Keep new entries `draft` until the content, media rights, links and claimed version have been reviewed against recorded evidence. Draft editorial entries are not exported, listed, indexed by Pagefind or included in the sitemap. Link to canonical setup and reference pages instead of copying their instructions. Distinguish headless rendering, FCPXML artifacts, independently verified manual delivery and native edits; never publish private prompts, paths, credentials or media. Record evidence and review rationale in the issue or PR. Run content checks, tests, root and project-path builds, export and browser checks before publication. Update or retire articles when their verified version or capability claims become stale.

### YouTube tutorial publication checklist

- [ ] Pick a maintained tutorial and an independently verified run. Reuse release QA footage when the version, commands, prompts and media rights match. Record the package version and commit, the approval and result, and an independent check such as `ffprobe` plus playback. Identify any excerpts or redactions. Describe what was actually exercised, including whether the session used a scripted client or an AI prompt. A native delivery tutorial requires the independent Final Cut evidence tracked in [#1045](https://github.com/morshoto/framekit/issues/1045).
- [ ] Capture only a disposable workspace and the relevant input, preview, approval, output and verification. Review the full recording, thumbnail and captions for local paths, usernames, notifications, credentials and private material. Check reuse rights for every source, including audio and fonts, and retain attribution and any required notices. Remove material that cannot be cleared or safely redacted.
- [ ] Give the video a task-focused title that includes Framekit. Put the verified version, workflow boundaries, GitHub URL, canonical Docs guide, companion article and media credits in the description. Start [YouTube chapters](https://support.google.com/youtube/answer/9884579) at `00:00`, with at least three ascending timestamps and at least ten seconds per chapter. Use a representative frame and a short, legible task label for the thumbnail. Review [timed captions](https://support.google.com/youtube/answer/2734796) at playback speed, including command spelling and the timing of important visual events.
- [ ] Confirm the target channel and maintainer authorization before accessing its account or uploading. Upload through YouTube Studio and review the processed video, captions, chapters, thumbnail, description links and platform checks before making it public. Verify signed-out playback and embedding, then record the public watch URL, version, video checksum and verification evidence in the tracking issue or PR.
- [ ] Add the verified video ID to the companion article registry entry and add the watch link to both repository READMEs. Use the same ID throughout. Check that the exported article renders the privacy-enhanced embed and links to the canonical guide, then check the links and playback on the published pages. Keep the high-resolution master and any short reusable excerpt outside Git.
