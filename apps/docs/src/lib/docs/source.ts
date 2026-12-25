import { locales, isLocale, type Locale } from '../i18n/locales';
import { editorialNavigation } from '../editorial';

export const sections = [
  { key: 'getting-started', titles: { en: 'Getting Started', ja: 'はじめに' } },
  { key: 'guides', titles: { en: 'Guides', ja: 'ガイド' } },
  { key: 'concepts', titles: { en: 'Concepts', ja: '概念' } },
  { key: 'reference', titles: { en: 'Reference', ja: 'リファレンス' } },
  { key: 'contributing', titles: { en: 'Contributing', ja: 'コントリビューション' } },
] as const;
type Section = typeof sections[number]['key'];
export interface DocumentMeta { locale: Locale; slug: string; title: string; description: string; section: Section; order: number; status: 'draft' | 'ready'; translatedFrom?: string; acknowledgedSource?: string }
type Page = { slug: string; section: Section; order: number; translations: Partial<Record<Locale, Pick<DocumentMeta, 'title' | 'description' | 'status' | 'translatedFrom' | 'acknowledgedSource'>>> };
const pages: Page[] = [
  { slug: 'introduction', section: 'getting-started', order: 0, translations: {
    en: { title: 'Introduction', description: 'Preview, approve, and verify a first edit with Framekit.', status: 'ready' },
    ja: { title: 'Framekit の概要', description: 'Framekit で最初の編集をプレビューし、書き出した動画を確認します。', status: 'ready', translatedFrom: '018cbc8120f1d5eea96fe7de1554fba864a4286b50a0f164af599e1cb707d53e' },
  } },
  { slug: 'installation', section: 'getting-started', order: 1, translations: {
    en: { title: 'Installation', description: 'Install Framekit and prepare your environment.', status: 'ready' },
    ja: { title: 'インストール', description: '必要な環境を確認し、Framekit をインストールします。', status: 'ready', translatedFrom: '1338687c26c4d91bf7b8d690ba8cce3cdf9366076a04f9393bf60fab04e2e55c' },
  } },
  { slug: 'quick-start', section: 'getting-started', order: 2, translations: {
    en: { title: 'Quick Start', description: 'Connect an MCP client and inspect your editing capabilities.', status: 'ready' },
    ja: { title: 'クイックスタート', description: 'Codex から接続状態と使える編集機能を確認します。', status: 'ready', translatedFrom: '5295aa5f4b2bc608fac454b0ab4c8c1c25304a8e9222e6b20998e8a8d2d6624b' },
  } },
  { slug: 'codex-integration', section: 'guides', order: 0, translations: {
    en: { title: 'Codex Integration', description: 'Connect the Framekit plugin to Codex.', status: 'ready' },
    ja: { title: 'Codex 連携', description: 'Codex に Framekit プラグインを追加して接続します。', status: 'ready', translatedFrom: '00aa3b9e610644cf7107c8ba730780b00acb435635ba4df9036323a2b4f43608' },
  } },
  { slug: 'headless-editing', section: 'guides', order: 1, translations: {
    en: { title: 'Headless Editing', description: 'First rough cut with sample media, a reviewed timeline and a playable MP4.', status: 'ready' },
    ja: { title: 'ヘッドレス編集', description: '初めてのラフカットで、サンプルの順序を決めて MP4 を確認します。', status: 'ready', translatedFrom: 'c96ac5e3a83092c20e3e24bcdabdd01a50659b6c53ad63452ba91854665d67fa' },
  } },
  { slug: 'final-cut-pro', section: 'guides', order: 2, translations: {
    en: { title: 'Final Cut Pro', description: 'Final Cut Pro handoff, manual FCPXML import and native capability limits.', status: 'ready' },
    ja: { title: 'Final Cut Pro', description: 'Final Cut Pro への受け渡し、FCPXML の手動読み込み、ネイティブ操作の制約を確認します。', status: 'ready', translatedFrom: '7dcbd73a006cee75b3145cf3fce0a56fee57b2b0e5621865d7cebe160e1cbac2' },
  } },
  { slug: 'projects-and-timeline', section: 'concepts', order: 0, translations: {
    en: { title: 'Projects & Timeline IR', description: 'Understand projects, sequences, and Timeline IR.', status: 'ready' },
    ja: { title: 'プロジェクトとタイムライン IR', description: 'シーケンス、オカレンス、リビジョンの関係を説明します。', status: 'ready', translatedFrom: 'c83d371b83b71a621c51723ebc7afed0c22dded23c6e2a4cbd646d90b66d8949' },
  } },
  { slug: 'revisions-and-safety', section: 'concepts', order: 1, translations: {
    en: { title: 'Revisions & Safety', description: 'Approved revision of a rough cut with a shorter ending and a new render.', status: 'ready' },
    ja: { title: 'リビジョンと安全性', description: '承認後の修正でラフカットの末尾を短くし、新しい動画を確認します。', status: 'ready', translatedFrom: 'fcc75ed35ce184fccf5b53a787f1fb6c8673af5cebaf1307749a6adddf56dc2b' },
  } },
  { slug: 'cli', section: 'reference', order: 0, translations: {
    en: { title: 'CLI Reference', description: 'Find the supported Framekit command-line entry points.', status: 'ready' },
    ja: { title: 'CLI リファレンス', description: 'Framekit のコマンドと引数を確認できます。', status: 'ready', translatedFrom: 'generated' },
  } },
  { slug: 'mcp-tools', section: 'reference', order: 1, translations: {
    en: { title: 'MCP Tools', description: 'Discover MCP tools, capabilities, and operation lifecycles.', status: 'ready' },
    ja: { title: 'MCP ツール', description: 'MCP ツールを調べ、目的の操作に使える経路を確認します。', status: 'ready', translatedFrom: 'generated' },
  } },
  { slug: 'configuration', section: 'reference', order: 2, translations: {
    en: { title: 'Configuration', description: 'Configure the editor, connection, and optional analyzers.', status: 'ready' },
    ja: { title: '設定', description: 'バックエンド、接続先、解析コマンドの環境変数を確認できます。', status: 'ready', translatedFrom: '92caeffe971afbb9af900d1c8097c78ce9895c50b2e357d3e21f75734d874786' },
  } },
  { slug: 'error-reference', section: 'reference', order: 3, translations: {
    en: { title: 'Error Reference', description: 'Find error meanings, project state, and recovery steps.', status: 'ready' },
    ja: { title: 'エラーリファレンス', description: 'エラーコードから編集の状態と次に確認する項目を調べます。', status: 'ready', translatedFrom: '9fc7dbcf919be0978851f7c55c815132092e4cb3d75c803a08ce665d1c898b11' },
  } },
  { slug: 'development', section: 'contributing', order: 0, translations: {
    en: { title: 'Development', description: 'Set up the repository and contribute changes.', status: 'ready' },
    ja: { title: '開発', description: '開発ツールを準備し、変更を加える場所を確認します。', status: 'ready', translatedFrom: '9c04dab8d11ce84122f79dbedaca4bc70841c76bb73a5729522dc488bb051777' },
  } },
  { slug: 'testing', section: 'contributing', order: 1, translations: {
    en: { title: 'Testing', description: 'Run checks and interpret evidence levels.', status: 'ready' },
    ja: { title: 'テスト', description: '必須のチェックと、各テストで確認できる範囲を説明します。', status: 'ready', translatedFrom: '1aa3ae5052b031f7f0d746278dbdfac3bbb23733c99867a0e618da699df4b4d5' },
  } },
  { slug: 'architecture', section: 'contributing', order: 2, translations: {
    en: { title: 'Architecture', description: 'Understand Framekit components and dependency boundaries.', status: 'ready' },
    ja: { title: 'アーキテクチャ', description: 'Framekit の各コンポーネントの役割と依存関係を説明します。', status: 'ready', translatedFrom: '8ab99a6bf37fff237164da2603ce4e3c85e7aa0e87f2338aa55ebea8bdf2d64c' },
  } },
  { slug: 'getting-started', section: 'getting-started', order: 3, translations: {
    en: { title: 'Fixture setup', description: 'Set up a development checkout and run the fixture server.', status: 'ready' },
    ja: { title: 'フィクスチャのセットアップ', description: '開発環境でフィクスチャサーバーを起動し、応答を確認します。', status: 'ready', translatedFrom: '944db29708dae18d2ae0b174c11dc9ea1a18943ec87cb8aeb0207181b2f2213e' },
  } },
  { slug: 'examples', section: 'guides', order: 3, translations: {
    en: { title: 'Examples', description: 'Explore safe, practical Framekit workflows.', status: 'ready' },
    // The added English-only tutorial link has no Japanese destination.
    ja: { title: 'サンプル', description: '接続の診断、フィクスチャの起動、手元のメディアの編集を試します。', status: 'ready', translatedFrom: '66ff8945e7533e2c96e2ec78270e086a918abef00763e49f6165cfb446c9ffd2', acknowledgedSource: 'fec48ffdd99c306d12898dc2962edadccf03067dab3782a2cea29e58898aae7a' },
  } },
  { slug: 'troubleshooting', section: 'guides', order: 4, translations: {
    en: { title: 'Troubleshooting', description: 'Diagnose symptoms and recover safely.', status: 'ready' },
  } },
  { slug: 'editing-capabilities', section: 'guides', order: 5, translations: {
    en: { title: 'Editing Capabilities', description: 'Compare editing workflows and their limits.', status: 'ready' },
  } },
  { slug: 'your-first-video', section: 'guides', order: 6, translations: {
    en: { title: 'Your First Video', description: 'Run and verify a disposable headless video example.', status: 'ready' },
  } },
];
export function validateRegistry(docs: DocumentMeta[]) {
  const routes = new Set<string>(); const positions = new Set<string>(); const concepts = new Map<string, DocumentMeta>();
  for (const doc of docs) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(doc.slug)) throw new Error(`Invalid slug: ${doc.slug}`);
    if (!isLocale(doc.locale) || !sections.some(section => section.key === doc.section) || !['draft', 'ready'].includes(doc.status) || !doc.title?.trim() || !doc.description?.trim()) throw new Error(`Invalid metadata: ${doc.slug}`);
    if (!Number.isSafeInteger(doc.order) || doc.order < 0) throw new Error(`Invalid order: ${doc.slug}`);
    const concept = concepts.get(doc.slug); if (concept && (concept.section !== doc.section || concept.order !== doc.order)) throw new Error(`Inconsistent page: ${doc.slug}`); concepts.set(doc.slug, doc);
    const route = `${doc.locale}/${doc.slug}`; if (routes.has(route)) throw new Error(`Duplicate route: ${route}`); routes.add(route);
    const position = `${doc.locale}/${doc.section}/${doc.order}`; if (positions.has(position)) throw new Error(`Duplicate order: ${position}`); positions.add(position);
  }
}
export function validatePages(entries: Page[]) {
  const slugs = new Set<string>(); const positions = new Set<string>();
  for (const page of entries) {
    if (slugs.has(page.slug)) throw new Error(`Duplicate page: ${page.slug}`); slugs.add(page.slug);
    const position = `${page.section}/${page.order}`; if (positions.has(position)) throw new Error(`Duplicate order: ${position}`); positions.add(position);
    const entries = Object.entries(page.translations); if (!entries.length) throw new Error(`Missing locale: ${page.slug}`);
    for (const [locale, translation] of entries) {
      if (!isLocale(locale)) throw new Error(`Invalid locale: ${locale}`);
      if (typeof translation?.title !== 'string' || !translation.title.trim()) throw new Error(`Invalid title: ${page.slug}`);
    }
  }
}
validatePages(pages);
export const documents: DocumentMeta[] = pages.flatMap(page => locales.flatMap(locale => {
  const translation = page.translations[locale];
  return translation ? [{ locale, slug: page.slug, section: page.section, order: page.order, ...translation }] : [];
}));
validateRegistry(documents);
export function getDocument(locale: string, slug: string) { return documents.find(doc => doc.locale === locale && doc.slug === slug); }
export function getNavigationGroups(locale: Locale, entries = documents) { return [...sections.map(section => ({ title: section.titles[locale], items: entries.filter(doc => doc.locale === locale && doc.status === 'ready' && doc.section === section.key).sort((a, b) => a.order - b.order).map(doc => ({ title: doc.title, href: `/${locale}/docs/${doc.slug}/` })) })).filter(group => group.items.length), { title: locale === 'ja' ? '学ぶ' : 'Explore', items: editorialNavigation(locale) }]; }
export function getNavigation(locale: Locale) { return getNavigationGroups(locale).flatMap(group => group.items).filter(item => item.href.startsWith(`/${locale}/docs/`)); }
export function localeTarget(locale: Locale, slug?: string, entries = documents) { return slug && entries.some(doc => doc.locale === locale && doc.slug === slug && doc.status === 'ready') ? { href: `/${locale}/docs/${slug}/`, fallback: false } : { href: `/${locale}/`, fallback: Boolean(slug) }; }
