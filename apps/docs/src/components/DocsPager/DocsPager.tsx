import Link from 'next/link';
import type { Locale } from '../../lib/i18n/locales';
import type { NavItem } from '../../lib/navigation';
import styles from './DocsPager.module.scss';

export interface DocsPagerProps { previous?: NavItem; next?: NavItem; locale?: Locale }

export function DocsPager({ previous, next, locale }: DocsPagerProps) {
  if (!previous && !next) return null;
  const previousLabel = locale === 'ja' ? '前へ' : 'Previous';
  const nextLabel = locale === 'ja' ? '次へ' : 'Next';

  return (
    <nav className={styles.pager} aria-label={locale === 'ja' ? 'ページナビゲーション' : 'Page navigation'}>
      {previous && <Link href={previous.href} aria-label={`${previousLabel}: ${previous.title}`}>
        <span className={styles.arrow} aria-hidden="true">←</span>
        <span className={styles.title}>{previous.title}</span>
      </Link>}
      {next && <Link className={styles.next} href={next.href} aria-label={`${nextLabel}: ${next.title}`}>
        <span className={styles.title}>{next.title}</span>
        <span className={styles.arrow} aria-hidden="true">→</span>
      </Link>}
    </nav>
  );
}
