import Link from 'next/link';
import { GitHubStarCta } from '../GitHubStarCta';
import { IconButton } from '../IconButton';
import { SearchTrigger } from '../SearchTrigger';
import { ThemeToggle } from '../ThemeToggle';
import { LanguageSwitcher } from '../LanguageSwitcher';
import type { Locale } from '../../lib/i18n/locales';
import styles from './SiteHeader.module.scss';
export interface SiteHeaderProps { onMenu: () => void; onSearch?: () => void; locale?: Locale; slug?: string; mainContentId?: string }
export function SiteHeader({ onMenu, onSearch, locale, slug, mainContentId }: SiteHeaderProps) { return <header className={styles.header}>{mainContentId && (
  <a href={`#${mainContentId}`} className={styles.skipLink}>
    {locale === 'ja' ? 'メインコンテンツへ移動' : 'Skip to main content'}
  </a>
)}<div className={styles.inner}><span className={styles.menu}><IconButton label="Open navigation" onClick={event => { event.currentTarget.focus(); onMenu(); }}>☰</IconButton></span><Link href="/" className={styles.brand}>Framekit <span>Docs</span></Link><div className={styles.actions}><SearchTrigger disabled={!onSearch} onClick={onSearch} />{locale ? <LanguageSwitcher locale={locale} slug={slug} /> : <span className={styles.locale} aria-label="Language: English">EN</span>}<ThemeToggle /><GitHubStarCta placement="header" locale={locale} className={styles.github} /></div></div></header>; }
