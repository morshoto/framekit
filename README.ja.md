# Framekit

[English](./README.md) | 日本語

Framekit は、MCP 対応の AI エージェントと一緒にローカル動画を編集するツールです。

![「コーヒーを注ぐ場面から始めて」という指示で、青い再生ヘッドがそのカットを選び、タイムラインの先頭に移す様子](./.github/media/open-with-the-pour.webp)

編集の流れを表した無音のアニメーション（10 秒）。Shokuiku Cuisine の [Brewing Coffee with Moka Alessi and Peugeot Bresil Mill](https://commons.wikimedia.org/wiki/File:Brewing_Coffee_with_Moka_Alessi_and_Peugeot_Bresil_Mill_-_ASMR_Coffee_Making.webm)（[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)）を抜粋し、音声を除いてトリミングし、3D で再構成しました。

<details>
<summary>試してみる — サンプル動画の冒頭 2 秒を切り出す</summary>

> sample.webm の冒頭 2 秒だけを使う編集案を見せて。私が承認したら、確認用の MP4 と Final Cut Pro に渡す FCPXML を書き出して。

[元のアニメ（CC0）](https://commons.wikimedia.org/wiki/File:Sample_Flash_Animation.webm) → [切り出した動画を再生（MP4、2 秒、無音）](https://morshoto.github.io/framekit/images/first-video-cc0-output.mp4)

![白い背景に黒い線で描いた棒人間が立っている場面](./apps/docs/public/images/first-video-cc0-output.png)

[素材の取得と再現手順（英語）](./apps/docs/content/docs/en/your-first-video.mdx)では v0.2.6 で冒頭 24 フレームを MP4 に書き出しました。画像は同じ編集の出力例です。FCPXML は別途書き出します。[初回編集の所要時間の検証状況](https://github.com/morshoto/framekit/issues/1236)

</details>

## クイックスタート

Node.js 20 以上を用意し、Codex のプラグインマーケットプレイスを追加します。

```sh
codex plugin marketplace add morshoto/framekit
```

Claude Code では[編集スキルとヘッドレス MCP サーバーをまとめてインストール](./docs/getting-started.md#connect-claude-code)できます。

Codex の `/plugins` で **Framekit** をインストールし、新しい Codex セッションを開始します。公開パッケージを使うため、リポジトリのチェックアウトは不要です。v0.3.4 を指定する場合は、stdio 対応 MCP クライアントに次の起動コマンドを設定してください。

```sh
npx -y @morshoto/framekit@0.3.4 mcp --headless
```

ローカルメディアの読み込みと動画の書き出しには FFmpeg と ffprobe を用意してください。[インストールと他の MCP クライアントの設定](./docs/getting-started.md)を参照してください。

## できること

- ローカルメディアを登録し、設定したプロバイダーで解析して、適用前にラフカットのプランを確認できます。
- Final Cut Pro を開かずに、Framekit 管理のプロジェクトから MP4 とバージョン付き FCPXML 交換ファイルを出力できます。
- Codex や Claude Code などの MCP クライアントから利用できます。

[Blenderの3カットで9秒の映像を作る（英語）](https://morshoto.github.io/framekit/en/blog/make-your-first-ai-edited-video/)。

[Framekit v0.3.4](https://github.com/morshoto/framekit/releases/tag/v0.3.4) はヘッドレス編集とファイル交換に対応しています。JavaScript API `@morshoto/framekit/fcpxml` では、[対応する FCPXML](./docs/testing.md#reviewed-fcpxml-occurrence-mapping) に含まれるクリップの対応付けを確認し、新しい保存先に書き出せます。復元用に以前のリビジョンを保管してください。

このバージョンでは Workflow Extension を配布していません。Final Cut での読み込み、再生、編集、往復作業、Undo は未検証です。[機能の制約](./docs/architecture.md#headless-and-native-editing)を参照してください。

[コーヒーの映像で見るカットの選び方（英語）](https://github.com/morshoto/framekit/issues/1175)

より詳しい制作手順は [Codex 動画制作ランブック](./plugins/framekit/references/tests/codex-video-production-e2e.md)を参照してください。Framekit が役に立ったら、[Star](https://github.com/morshoto/framekit) で応援していただけるとうれしいです。

## 開発への参加

開発には Node.js 22.23.5 と pnpm 12.18.0 を使用します。利用時は Node.js 20 以上が必要です。ネイティブ Workflow Extension の開発には Xcode 16.4 と macOS 15.5 SDK も必要です。任意の Nix 環境は `nix develop ./nix` で利用できます。

開発手順は [CONTRIBUTING.md](./CONTRIBUTING.md) を参照してください。決定的な検証はリポジトリのルートで実行します。

```sh
pnpm install --frozen-lockfile
pnpm run hooks:install
pnpm run check:git-config
pnpm run build
pnpm run test
pnpm run check:boundaries
pnpm run check:docs
```

インメモリのフィクスチャ MCP サーバーは `pnpm run mcp` で起動します。クライアントやライブ接続の設定は [Getting started](./docs/getting-started.md) を参照してください。

### 外部 TypeScript プラグインでタイトルをプレビューする

上記の依存関係をインストールした後、リポジトリのルートで次のコマンドを実行します。
未公開の [`@morshoto/framekit-sdk`](./packages/sdk/src/index.ts)（[Apache-2.0](./packages/sdk/LICENSE)）
をローカルでパッケージ化し、一時ディレクトリで [MIT のサンプル](./examples/sdk-preview/LICENSE)
をコンパイルします。ホストは公式の MCP クライアントを使います。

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

[プラグイン](./examples/sdk-preview/plugin.ts)は API v1 を宣言し、Framekit 0.3.4 以上
0.4.0 未満の安定版で `headless.edit.preview` を要求します。互換性を確認した後、
ホストは一時プロジェクトを作成し、取得したリビジョンでタイトルをプレビューして、
保存済みのタイムラインが変わっていないことを確認します。最後の引数を `2` にすると
プロジェクト作成前に `UNSUPPORTED_VERSION` で停止します。`MISSING_CAPABILITY` の場合は
サーバーのツール一覧と入力スキーマを確認してください。`TOOL_ERROR` の場合は
プロジェクトを再取得し、対象とリビジョンを確認してください。プレビューは承認トークンを
発行しません。承認、実行、検証、取り消しは Framekit の別の手順で行います。
Final Cut への接続は不要です。

## ドキュメント

- [日本語 Docs ソース](./apps/docs/content/docs/ja/introduction.mdx) / [英語 Docs ソース](./apps/docs/content/docs/en/introduction.mdx)（サイトの公開状況は別途管理）
- [ドキュメント一覧](./docs/README.md)、[Getting started](./docs/getting-started.md)、[Architecture](./docs/architecture.md)、[Testing](./docs/testing.md)、[Release](./docs/release.md)
- [名称・ロゴと出典の表示](./TRADEMARKS.md#日本語)

公開向けの設定、コマンド、機能説明を変更する際は、両言語の README を併せて更新してください。

## ライセンスとソースコード

[AGPL-3.0-only](./LICENSE) の対象となるコードと例外は [NOTICE](./NOTICE)
に記載しています。以下は対象コードの利用例です。

- **商用編集**　有料で編集を請け負えます。Framekit で書き出しただけで、通常の
  MP4 や FCPXML に同じライセンスが適用されることはありません。映像や音楽など、
  素材の権利は個別に確認してください。
- **再配布**　改変したバイナリを配布する場合は、既存の表示を残し、ライセンスを同梱し、
  変更内容と日付を明記します。第4〜6条に従い、ビルドやインストールに必要な
  スクリプトを含む「対応するソース」を提供してください。
- **ネットワーク経由の編集**　改変版をネットワーク経由で利用できるようにした場合、
  §13 により、その版の「対応するソース」を無償で取得する方法を、実際にやり取りする
  すべての利用者に目立つ形で提示します。例えば、編集画面に「ソースコード」への
  リンクを設置します。一般公開や上流へのプルリクエストは必須ではありません。
- **独立したクライアント**　MCP で通信するだけで、独立したクライアントにサーバーと
  同じライセンスが自動的に適用されることはありません。対象コードを組み込む場合や
  一体の著作物になる場合は別途確認してください。

公式配布版の MCP サーバーは初期化時の説明と `serverInfo.websiteUrl` にソースへの
リンクを返します。該当する版の取得とビルドの手順は NOTICE を参照してください。
改変版を提供する場合は、その版に対応するリンクを利用者に案内してください。

npm パッケージの `dist-package/SOURCE.txt` に、ソースのリビジョンとビルド手順が
記載されています。デスクトップ版では、マニフェストの homepage と NOTICE の
ビルド手順を参照してください。Codex にローカルから導入する場合は、
`git rev-parse HEAD` でリビジョンを記録し、依存関係をインストールしてから
`pnpm run test:codex-plugin` で確認します。プラグインは npm サーバーを別途読み込むため、
実行中のサーバーのリビジョンはサーバーが返すソースへのリンクで確認してください。
