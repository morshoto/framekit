import Link from 'next/link';
import { localeTarget } from '../../lib/docs/source';
import type { Locale } from '../../lib/i18n/locales';
import styles from './LanguageSwitcher.module.scss';
export interface LanguageSwitcherProps { locale: Locale; slug?: string }
export function LanguageSwitcher({ locale, slug }: LanguageSwitcherProps) {
  const target = locale === 'en' ? 'ja' : 'en';
  const destination = localeTarget(target, slug);
  const label = target === 'ja' ? '日本語' : 'English';

  return (
    <Link
      className={styles.link}
      href={destination.fallback ? `${destination.href}?fallback=1` : destination.href}
      hrefLang={target}
      aria-label={destination.fallback ? `${label} (overview fallback)` : label}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <ellipse cx="12" cy="12" rx="4" ry="9" />
        <path d="M3 12h18" />
      </svg>
      {label}
    </Link>
  );
}
