import type { ComponentPropsWithoutRef } from 'react';
import styles from './Typography.module.scss';

export interface HeadingProps extends ComponentPropsWithoutRef<'h1'> {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  variant?: 'default' | 'title' | 'display';
}

export function Heading({ level, variant = 'default', className, ...props }: HeadingProps) {
  const Tag = `h${level}` as const;
  const classes = [variant !== 'default' && styles[variant], className].filter(Boolean).join(' ');
  return <Tag {...props} className={classes || undefined} />;
}

export interface TextProps extends ComponentPropsWithoutRef<'p'> {
  variant?: 'body' | 'intro' | 'lead';
}

export function Text({ variant = 'body', className, ...props }: TextProps) {
  const classes = [variant !== 'body' && styles[variant], className].filter(Boolean).join(' ');
  return <p {...props} className={classes || undefined} />;
}
