import Link from 'next/link';
import type { Locale } from '../../lib/i18n/locales';
import { GitHubStarCta } from '../GitHubStarCta';
import packageInfo from '../../../../../package.json';
import styles from './SiteFooter.module.scss';

export function SiteFooter({ locale }: { locale: Locale }) {
  return <footer className={styles.footer} data-pagefind-ignore>
    <nav aria-label={locale === 'ja' ? 'フッターナビゲーション' : 'Footer navigation'}>
      <Link href={`/${locale}/docs/installation/`}>{locale === 'ja' ? 'インストール' : 'Installation'}</Link>
      <Link href={`/${locale}/docs/quick-start/`}>{locale === 'ja' ? 'クイックスタート' : 'Quick Start'}</Link>
      <a href="https://github.com/morshoto/framekit">GitHub</a>
      <a href="https://github.com/morshoto/framekit/releases">Releases</a>
      <a href="https://github.com/sponsors/morshoto">Sponsors</a>
    </nav>
    <p>Framekit v{packageInfo.version} · <a href="https://github.com/morshoto/framekit/blob/main/NOTICE">
      {locale === 'ja' ? 'コアコード' : 'Core code'} · {packageInfo.license}
    </a></p>
    <GitHubStarCta placement="footer" locale={locale} />
  </footer>;
}
