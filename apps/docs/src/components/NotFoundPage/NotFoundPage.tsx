'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { NotFoundSuggestion } from '../../lib/docs/not-found';
import { defaultLocale, type Locale } from '../../lib/i18n/locales';
import type { NavGroup } from '../../lib/navigation';
import { Button } from '../Button';
import layoutStyles from '../DocsLayout/DocsLayout.module.scss';
import { DocsSidebar } from '../DocsSidebar';
import { MobileNavDrawer } from '../MobileNavDrawer';
import { SearchDialog } from '../SearchDialog';
import { SiteHeader } from '../SiteHeader';
import styles from './NotFoundPage.module.scss';

export interface NotFoundPageProps {
  locale?: Locale;
  groups: NavGroup[];
  suggestions: NotFoundSuggestion[];
}

export function NotFoundPage({ locale = defaultLocale, groups, suggestions }: NotFoundPageProps) {
  const [open, setOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.key.toLowerCase() !== 'k' ||
        target?.isContentEditable ||
        target?.closest('input, textarea, select, [contenteditable=true]')
      ) {
        return;
      }
      event.preventDefault();
      setOpen(false);
      setSearchOpen(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      <SiteHeader mainContentId="main-content" onMenu={() => setOpen(true)} onSearch={() => setSearchOpen(true)} locale={locale} />
      <div className={layoutStyles.layout}>
        <aside className={layoutStyles.sidebar} aria-label="Documentation sidebar">
          <DocsSidebar groups={groups} />
        </aside>
        <main id="main-content" tabIndex={-1} className={layoutStyles.main}>
          <article className={layoutStyles.article} data-pagefind-ignore>
            <p className={styles.eyebrow}>404 · Framekit Docs</p>
            <h1>Page not found</h1>
            <p className={styles.lead}>
              This page may have moved, been renamed, or never existed. Search the documentation or jump to a page below.
            </p>
            <div className={styles.actions}>
              <Button type="button" onClick={() => setSearchOpen(true)}>
                Search the documentation
              </Button>
              <Link className={styles.homeLink} href={`/${locale}/`}>
                Go to the documentation home
              </Link>
            </div>
            <section className={styles.suggestions} aria-labelledby="not-found-suggestions">
              <h2 id="not-found-suggestions">Popular pages</h2>
              <ul className={styles.list} aria-label="Suggested pages">
                {suggestions.map(item => (
                  <li key={item.href}>
                    <Link className={styles.card} href={item.href}>
                      <span className={styles.cardTitle}>{item.title}</span>
                      <span className={styles.cardDescription}>{item.description}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          </article>
        </main>
      </div>
      <MobileNavDrawer open={open} onClose={() => setOpen(false)}>
        <DocsSidebar groups={groups} onNavigate={() => setOpen(false)} />
      </MobileNavDrawer>
      <SearchDialog open={searchOpen} locale={locale} onClose={() => setSearchOpen(false)} />
    </>
  );
}
