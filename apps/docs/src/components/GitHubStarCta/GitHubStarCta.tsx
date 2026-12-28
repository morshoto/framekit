import { defaultLocale, type Locale } from '../../lib/i18n/locales';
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
    articleAction: 'Star on GitHub',
    headerAction: 'Star on GitHub',
    headerAriaLabel: 'Star on GitHub (opens in a new tab)',
    footerPrompt: 'Support Framekit:',
    footerAction: 'Star on GitHub',
    ariaLabel: 'Star on GitHub (opens in a new tab)',
  },
  ja: {
    regionLabel: 'GitHub で Framekit を応援する',
    articleAction: 'GitHub でスターを付ける',
    headerAction: 'GitHub でスター',
    headerAriaLabel: 'GitHub でスター（新しいタブで開きます）',
    footerPrompt: 'Framekit を応援する:',
    footerAction: 'GitHub でスターを付ける',
    ariaLabel: 'GitHub でスターを付ける（新しいタブで開きます）',
  },
};

function joinClasses(...names: Array<string | undefined>): string {
  return names.filter(Boolean).join(' ');
}

export function GitHubStarCta({
  locale = defaultLocale,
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
          ☆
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
        <span>{copy.footerPrompt}</span>
        <a
          className={styles.footerLink}
          href={GITHUB_REPOSITORY_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={copy.ariaLabel}
          onClick={handleClick}
        >
          <span className={styles.star} aria-hidden="true">
            ☆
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
      <a
        className={styles.articleLink}
        href={GITHUB_REPOSITORY_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={copy.ariaLabel}
        onClick={handleClick}
      >
        <span className={styles.star} aria-hidden="true">
          ☆
        </span>
        <span>{copy.articleAction}</span>
        <span className={styles.external} aria-hidden="true">
          ↗
        </span>
      </a>
    </section>
  );
}
