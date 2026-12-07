import type { Metadata } from 'next';
import '../../styles/globals.scss';
import { overviewMetadata } from '../../lib/docs/metadata';
import { themeScript } from '../../lib/theme-script';

export const metadata: Metadata = { ...overviewMetadata('en', process.env.DOCS_SITE_ORIGIN || 'https://morshoto.github.io', process.env.DOCS_BASE_PATH || ''), robots: { index: false, follow: true } };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en" suppressHydrationWarning><body><script dangerouslySetInnerHTML={{ __html: themeScript }} />{children}</body></html>;
}
