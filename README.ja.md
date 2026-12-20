# Framekit

[English](./README.md) | 日本語

Framekit は MCP 対応の AI エージェントによる動画編集を支援します。ローカルメディアを整理し、編集プランを確認してから、ヘッドレス動画と Final Cut Pro 向けの FCPXML を生成できます。

## できること

- ローカルメディアを登録し、設定したプロバイダーで解析して、適用前にラフカットのプランを確認できます。
- Final Cut Pro を開かずに、Framekit 管理のプロジェクトから MP4 とバージョン付き FCPXML 交換ファイルを出力できます。
- Codex や Claude Code などの MCP クライアントから利用できます。

**Framekit v0.3.2** はヘッドレス編集とファイル交換に対応しています。JavaScript API `@morshoto/framekit/fcpxml` では、[対応する FCPXML](./docs/testing.md#reviewed-fcpxml-occurrence-mapping) に含まれるクリップの対応付けを確認し、新しい保存先に書き出せます。復元用に以前のリビジョンを保管してください。

このバージョンでは Workflow Extension を配布していません。Final Cut での読み込み、再生、編集、往復作業、Undo は未検証です。[機能の制約](./docs/architecture.md#headless-and-native-editing)を参照してください。

## クイックスタート

Node.js 20 以上を用意し、Codex のプラグインマーケットプレイスを追加します。

```sh
codex plugin marketplace add morshoto/framekit
```

Codex の `/plugins` で **Framekit** をインストールし、新しい Codex セッションを開始します。公開パッケージを使うため、リポジトリのチェックアウトは不要です。公開後に v0.3.2 を指定する場合は、stdio 対応 MCP クライアントに次の起動コマンドを設定してください。

```sh
npx -y @morshoto/framekit@0.3.2 mcp --headless
```

ローカルメディアの読み込みと動画の書き出しには FFmpeg と ffprobe を用意してください。[インストールと他の MCP クライアントの設定](./docs/getting-started.md)を参照してください。

## 検証済みの例を試す

[Your First Video（英語）](./apps/docs/content/docs/en/your-first-video.mdx)では、プレビューと承認から MP4 の確認まで、ヘッドレスの例を再現できます。下の画像は同じパブリックドメイン素材と編集を使った以前の v0.2.6 ヘッドレス出力から抽出したフレームで、Final Cut の画面ではありません。素材、検証方法、バージョンはチュートリアルに記載しています。

[作業の流れを確認し、サンプル MP4 をダウンロードできます（英語）](https://morshoto.github.io/framekit/en/blog/make-your-first-ai-edited-video/)。

![パブリックドメインのアニメーションをヘッドレス出力したフレーム](./apps/docs/public/images/first-video-cc0-output.png)

より詳しい制作手順は [Codex 動画制作ランブック](./plugins/framekit/references/tests/codex-video-production-e2e.md)を参照してください。Framekit が役に立ったら、[Star](https://github.com/morshoto/framekit/stargazers) で応援していただけるとうれしいです。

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

## ドキュメント

- [日本語 Docs ソース](./apps/docs/content/docs/ja/introduction.mdx) / [英語 Docs ソース](./apps/docs/content/docs/en/introduction.mdx)（サイトの公開状況は別途管理）
- [ドキュメント一覧](./docs/README.md)、[Getting started](./docs/getting-started.md)、[Architecture](./docs/architecture.md)、[Testing](./docs/testing.md)、[Release](./docs/release.md)

公開向けの設定、コマンド、機能説明を変更する際は、両言語の README を併せて更新してください。
