import type { Metadata } from 'next';
import '../../styles/globals.scss';
import { redirectMetadata } from '../../lib/docs/metadata';
import { themeScript } from '../../lib/theme-script';

export const metadata: Metadata = redirectMetadata('/en/');

export default function RootLayout({
	children,
}: Readonly<{ children: React.ReactNode }>) {
	return (
		<html
			lang="en"
			suppressHydrationWarning
		>
			<body>
				<script dangerouslySetInnerHTML={{ __html: themeScript }} />
				{children}
			</body>
		</html>
	);
}
