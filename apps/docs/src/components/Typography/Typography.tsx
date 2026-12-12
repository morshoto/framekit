import type { ComponentPropsWithoutRef } from 'react';
import styles from './Typography.module.scss';

export interface HeadingProps extends ComponentPropsWithoutRef<'h1'> {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  variant?: 'default' | 'display';
}

export function Heading({ level, variant = 'default', className, ...props }: HeadingProps) {
  const Tag = `h${level}` as const;
  const classes = [variant === 'display' && styles.display, className].filter(Boolean).join(' ');
  return <Tag {...props} className={classes || undefined} />;
}

export interface TextProps extends ComponentPropsWithoutRef<'p'> {
  variant?: 'body' | 'lead';
}

export function Text({ variant = 'body', className, ...props }: TextProps) {
  const classes = [variant === 'lead' && styles.lead, className].filter(Boolean).join(' ');
  return <p {...props} className={classes || undefined} />;
}
