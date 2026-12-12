'use client';
import { useEffect, useRef, type ReactNode } from 'react';
import styles from './MobileNavDrawer.module.scss';

export interface MobileNavDrawerProps { open: boolean; onClose: () => void; children: ReactNode; locale?: 'en' | 'ja' }
export function MobileNavDrawer({ open, onClose, children, locale }: MobileNavDrawerProps) {
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose); closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panel.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); closeRef.current(); return; }
      if (event.key !== 'Tab' || !panel.current) return;
      const candidates = panel.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
      );
      // Only the summary of a collapsed disclosure is in the tab order.
      const focusable = [...candidates].filter(element => !element.closest('details:not([open]) > :not(summary)'));
      if (!focusable.length) { event.preventDefault(); panel.current.focus(); return; }
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('keydown', onKeyDown); document.body.style.overflow = overflow; previous?.focus(); };
  }, [open]);
  if (!open) return null;
  return <div className={styles.overlay} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={panel} className={styles.panel} role="dialog" aria-modal="true" aria-label="Documentation navigation" tabIndex={-1}>
      <div className={styles.heading}><strong>{locale === 'ja' ? 'ドキュメント' : 'Documentation'}</strong><button className={styles.close} type="button" onClick={onClose} aria-label="Close navigation">×</button></div>{children}
    </div>
  </div>;
}
