import { NotFoundPage } from '../../components/NotFoundPage';
import { notFoundMetadata, notFoundSuggestions } from '../../lib/docs/not-found';
import { getNavigationGroups } from '../../lib/docs/source';

export const metadata = notFoundMetadata;

export default function NotFound() {
  return (
    <NotFoundPage
      locale="en"
      groups={getNavigationGroups('en')}
      suggestions={notFoundSuggestions('en')}
    />
  );
}
