import '../styles/globals.scss';
import { NotFoundPage } from '../components/NotFoundPage';
import { notFoundMetadata, notFoundSuggestions } from '../lib/docs/not-found';
import { getNavigationGroups } from '../lib/docs/source';
import { themeScript } from '../lib/theme-script';

export const metadata = notFoundMetadata;

export default function GlobalNotFound() {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <NotFoundPage
          locale="en"
          groups={getNavigationGroups('en')}
          suggestions={notFoundSuggestions('en')}
        />
      </body>
    </html>
  );
}
