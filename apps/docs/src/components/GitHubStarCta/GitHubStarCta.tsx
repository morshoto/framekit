import type { Locale } from '../../lib/i18n/locales';
import styles from './GitHubStarCta.module.scss';

export const GITHUB_REPOSITORY_URL = 'https://github.com/morshoto/framekit';

export type GitHubStarCtaPlacement = 'article' | 'header' | 'footer';

export interface GitHubStarCtaInteraction {
  placement: GitHubStarCtaPlacement;
  locale: Locale;
}

export interface GitHubStarCtaProps {
  locale?: Locale;
  placement?: GitHubStarCtaPlacement;
  className?: string;
  onInteract?: (event: GitHubStarCtaInteraction) => void;
}

interface CtaCopy {
  regionLabel: string;
  articlePrompt: string;
  articleAction: string;
  headerAction: string;
  headerAriaLabel: string;
  footerPrompt: string;
  footerAction: string;
  ariaLabel: string;
}

const copyByLocale: Record<Locale, CtaCopy> = {
  en: {
    regionLabel: 'Support Framekit on GitHub',
    articlePrompt:
      'Was this guide helpful? Support Framekit by giving it a star on GitHub.',
    articleAction: 'Star on GitHub',
    headerAction: 'Star on GitHub',
    headerAriaLabel: 'Star on GitHub (opens in a new tab)',
    footerPrompt: 'Support Framekit:',
    footerAction: 'Star on GitHub',
    ariaLabel: 'Star Framekit on GitHub (opens in a new tab)',
  },
  ja: {
    regionLabel: 'GitHub で Framekit を応援する',
    articlePrompt:
      'このガイドは役に立ちましたか？GitHub でスターを付けて Framekit を応援できます。',
    articleAction: 'GitHub でスターを付ける',
    headerAction: 'GitHub でスター',
    headerAriaLabel: 'GitHub でスターを付ける（新しいタブで開きます）',
    footerPrompt: 'Framekit を応援する:',
    footerAction: 'GitHub でスターを付ける',
    ariaLabel: 'GitHub で Framekit にスターを付ける（新しいタブで開きます）',
  },
};

function joinClasses(...names: Array<string | undefined>): string {
  return names.filter(Boolean).join(' ');
}

export function GitHubStarCta({
  locale = 'en',
  placement = 'article',
  className,
  onInteract,
}: GitHubStarCtaProps) {
  const copy = copyByLocale[locale];
  const handleClick = onInteract
    ? () => {
        onInteract({ placement, locale });
      }
    : undefined;

  if (placement === 'header') {
    return (
      <a
        className={joinClasses(styles.headerLink, className)}
        href={GITHUB_REPOSITORY_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={copy.headerAriaLabel}
        onClick={handleClick}
      >
        <span className={styles.star} aria-hidden="true">
          ★
        </span>
        <span>{copy.headerAction}</span>
        <span className={styles.external} aria-hidden="true">
          ↗
        </span>
      </a>
    );
  }

  if (placement === 'footer') {
    return (
      <div className={joinClasses(styles.footer, className)}>
        <span className={styles.footerPrompt}>{copy.footerPrompt}</span>
        <a
          className={styles.footerLink}
          href={GITHUB_REPOSITORY_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={copy.ariaLabel}
          onClick={handleClick}
        >
          <span className={styles.star} aria-hidden="true">
            ★
          </span>
          <span>{copy.footerAction}</span>
          <span className={styles.external} aria-hidden="true">
            ↗
          </span>
        </a>
      </div>
    );
  }

  return (
    <section
      className={joinClasses(styles.article, className)}
      aria-label={copy.regionLabel}
      data-pagefind-ignore
    >
      <p className={styles.prompt}>{copy.articlePrompt}</p>
      <a
        className={styles.articleLink}
        href={GITHUB_REPOSITORY_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={copy.ariaLabel}
        onClick={handleClick}
      >
        <span className={styles.star} aria-hidden="true">
          ★
        </span>
        <span>{copy.articleAction}</span>
        <span className={styles.external} aria-hidden="true">
          ↗
        </span>
      </a>
    </section>
  );
}
