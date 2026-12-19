import Link from 'next/link';
import { localeTarget } from '../../lib/docs/source';
import { locales, localeLabels, type Locale } from '../../lib/i18n/locales';
import styles from './LanguageSwitcher.module.scss';
export interface LanguageSwitcherProps { locale: Locale; slug?: string }
export function LanguageSwitcher({ locale, slug }: LanguageSwitcherProps) {
  return <>{locales.filter(target => target !== locale).map(target => {
    const destination = localeTarget(target, slug);
    const label = localeLabels[target];
    return <Link key={target} className={styles.link} href={destination.fallback ? `${destination.href}?fallback=1` : destination.href}
      hrefLang={target} aria-label={`${label}${destination.fallback ? ' (overview fallback)' : ''}`}>{label}</Link>;
  })}</>;
}
