import type { Decorator } from '@storybook/nextjs-vite';
import styles from './ArticleExample.module.scss';

export const articleExample: Decorator = Story => (
  <div className={styles.paper}><div className={styles.column}><Story /></div></div>
);
