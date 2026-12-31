# Framekit

English | [日本語](./README.ja.md)

Edit local video with an MCP agent. Describe the cut you want, review the timeline, then export.

![“Open with the pour.” A blue playhead selects the coffee pour and moves it ahead of the beans and the finished cup.](./.github/media/open-with-the-pour.webp)

This silent 10-second animation illustrates the edit. Adapted from Shokuiku Cuisine’s [Brewing Coffee with Moka Alessi and Peugeot Bresil Mill](https://commons.wikimedia.org/wiki/File:Brewing_Coffee_with_Moka_Alessi_and_Peugeot_Bresil_Mill_-_ASMR_Coffee_Making.webm) ([CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)) with excerpts, cropping, audio removal and 3D animation.

<details>
<summary>Try it yourself — trim a sample video to two seconds</summary>

> Show me a preview using only the first two seconds of sample.webm. Once I approve it, export an MP4 for review and an FCPXML file for Final Cut Pro.

[Original animation (CC0)](https://commons.wikimedia.org/wiki/File:Sample_Flash_Animation.webm) → [Play the cut (MP4, 2 seconds, silent)](https://morshoto.github.io/framekit/images/first-video-cc0-output.mp4)

![A black stick figure standing against a white background](./apps/docs/public/images/first-video-cc0-output.png)

[Get the sample and reproduce the edit](./apps/docs/content/docs/en/your-first-video.mdx). The v0.2.6 walkthrough verified the first 24 frames as an MP4. The still shows the same edit. FCPXML is a separate export. [First-edit timing checks](https://github.com/morshoto/framekit/issues/1236)

</details>

## Quick start

Install the Codex plugin marketplace (Node.js 20 or newer is required):

```sh
codex plugin marketplace add morshoto/framekit
```

For Claude Code, [install the editing skill and headless MCP server together](./docs/getting-started.md#connect-claude-code).

In Codex, open `/plugins`, install **Framekit**, and start a new Codex session. The plugin uses the published package without a repository checkout. For a stdio MCP client pinned to v0.3.4, use this server command:

```sh
npx -y @morshoto/framekit@0.3.4 mcp --headless
```

Install FFmpeg and ffprobe for local media and rendering. See [installation and other MCP clients](./docs/getting-started.md).

## What you can do

- Register local media, analyze it with configured providers, and review a rough-cut plan before applying edits.
- Render an MP4 and export a versioned FCPXML interchange artifact from a Framekit-owned project without opening Final Cut Pro.
- Connect supported MCP clients, including Codex and Claude Code.

[Make a nine-second film from three Blender shots](https://morshoto.github.io/framekit/en/blog/make-your-first-ai-edited-video/).

[Framekit v0.3.4](https://github.com/morshoto/framekit/releases/tag/v0.3.4) supports headless editing and file exchange. Use the `@morshoto/framekit/fcpxml` JavaScript API to review explicit clip mappings for [supported FCPXML revisions](./docs/testing.md#reviewed-fcpxml-occurrence-mapping) and publish to a new destination. Keep the earlier revision for restoration.

This version ships no Workflow Extension. Final Cut import, playback, editability, live round trips and native Undo remain unverified. See [capability boundaries](./docs/architecture.md#headless-and-native-editing).

[How four shots were chosen for a coffee film](https://github.com/morshoto/framekit/issues/1175)

For the fuller production workflow, see the [Codex video production runbook](./plugins/framekit/references/tests/codex-video-production-e2e.md). If Framekit is useful to you, consider [giving the project a Star](https://github.com/morshoto/framekit).

## Contributor setup

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white" alt="Node.js 20 or newer" />
  <img src="https://img.shields.io/badge/pnpm-12.18.0-F69220?logo=pnpm&logoColor=white" alt="pnpm 12.18.0" />
  <img src="https://img.shields.io/badge/Final%20Cut%20Pro-macOS-000000?logo=apple&logoColor=white" alt="Final Cut Pro on macOS" />
  <a href="https://discord.gg/Dmp8FSF4vg"><img src="https://img.shields.io/badge/Discord-Join%20Chat-5865F2?logo=discord&logoColor=white" alt="Join the Framekit Discord" /></a>
</p>

Contributor toolchain: Node.js 22.23.5 and pnpm 12.18.0.
Consumer runtime: Node.js >=20.
CI tests this contributor pair; the pre-commit hook accepts Node.js 22.23 or newer.
Install pnpm 12.18.0 using Corepack or your preferred package manager.
Xcode 16.4 and the macOS 15.5 SDK are required only for native Workflow Extension development. The optional Nix environment is available with `nix develop ./nix`.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the repository workflow. To run the deterministic checks:

```sh
pnpm install --frozen-lockfile
pnpm run hooks:install
pnpm run check:git-config
pnpm run build
pnpm run test
pnpm run check:boundaries
pnpm run check:docs
```

For an in-memory fixture MCP server, run `pnpm run mcp`; see [Getting started](./docs/getting-started.md) for client and live-backend configuration.

### Preview a title from an external TypeScript plugin

After the frozen install above, run this from the repository root. It packs
[`@morshoto/framekit-sdk`](./packages/sdk/src/index.ts) locally (unpublished,
[Apache-2.0](./packages/sdk/LICENSE)) and compiles the [MIT example](./examples/sdk-preview/LICENSE)
in a temporary directory. The host uses the upstream MCP client.

```sh
root="$PWD"
demo="$(mktemp -d)"
npm pack ./packages/sdk --pack-destination "$demo"
cp examples/sdk-preview/* "$demo/"
(
  cd "$demo" || exit 1
  printf '%s\n' '{"private":true,"type":"module"}' > package.json
  npm install --ignore-scripts ./*.tgz @modelcontextprotocol/sdk@1.32.2
  "$root/node_modules/.bin/tsc" --strict --skipLibCheck --module nodenext --target es2022 plugin.ts
  node run.mjs "$root/bin/framekit.mjs" 1
)
```

The [plugin](./examples/sdk-preview/plugin.ts) declares API v1 and requires
`headless.edit.preview` on a stable Framekit server from 0.3.4 up to but
excluding 0.4.0. The host creates a disposable project after negotiation,
previews a title against its inspected revision and checks that the stored
timeline stays unchanged. Change the last argument to `2` to see
`UNSUPPORTED_VERSION` before project creation. For `MISSING_CAPABILITY`,
check the server’s advertised tools and input schema. For `TOOL_ERROR`,
inspect the project again and check the target and revision. Preview grants
no approval token. Confirmation, execution, verification and undo stay in
Framekit’s separate workflow. No Final Cut connection is needed.

## Further Docs

- [English Docs source](./apps/docs/content/docs/en/introduction.mdx) and [Japanese Docs source](./apps/docs/content/docs/ja/introduction.mdx) (site deployment status is tracked separately)
- [Documentation index](./docs/README.md)
- [Getting started](./docs/getting-started.md)
- [Architecture](./docs/architecture.md)
- [Testing](./docs/testing.md)
- [Release](./docs/release.md)
- [Trademarks and attribution](./TRADEMARKS.md#english)

## Development

Contributor setup, repository layout, native checks, and the local pre-commit
hook are documented in [CONTRIBUTING.md](CONTRIBUTING.md).

When changing public setup, commands, or capability descriptions, update both
README language entry points together.

## License and source

The [NOTICE](./NOTICE) lists the code covered by [AGPL-3.0-only](./LICENSE)
and the exceptions. The following examples apply to that code.

- **Paid editing.** You can charge for editing. Ordinary MP4 and FCPXML exports
  do not inherit the license just because Framekit produced them. Check rights
  to the footage, music and any embedded material separately.
- **Redistribution.** If you ship a modified binary, retain notices, include
  the license, identify changes and dates, and provide Corresponding Source
  under §§4–6, including the scripts needed to build and install it.
- **Hosted edits.** If you modify Framekit and let users interact with it
  over a network, §13 requires a prominent offer to all those users to download
  that version’s Corresponding Source free of charge. A visible “Source” link
  in the editing UI can serve those users. Public posting to everyone and
  upstream pull requests are not required.
- **Independent clients.** A separate client exchanging MCP messages does
  not automatically inherit the server license. Review combined works or
  clients that incorporate covered code separately.

Official packaged MCP servers expose the source link in initialization
instructions and `serverInfo.websiteUrl`. See NOTICE for the exact checkout
and build commands. A modified service must point users to its own version.

In the npm package, open `dist-package/SOURCE.txt` for the exact source revision
and build commands. In the desktop bundle, follow the manifest homepage and
the build steps in NOTICE. For a local Codex installation, record the checkout
with `git rev-parse HEAD` and run `pnpm run test:codex-plugin` after installing
dependencies. The plugin loads the npm server separately. Check the running
server’s source link for its revision.
