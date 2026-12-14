import Link from 'next/link';
import { DocsLayout } from '../DocsLayout';
import { getNavigationGroups } from '../../lib/docs/source';
import { GitHubCommunity } from '../GitHubCommunity';
import { WorkflowDemo } from '../WorkflowDemo';
import { Heading, Text } from '../Typography';
import styles from './EnglishOverview.module.scss';

const ecosystem = [
	{ label: 'AI', path: 'M3 5h18v14H3z M7 9l3 3-3 3m6 0h4' },
	{
		label: 'Model Context Protocol',
		path: 'M9 15l6-6m-8 6l-1 1a3 3 0 0 0 4 4l4-4a3 3 0 0 0 0-4m3-3 1-1a3 3 0 0 0-4-4l-4 4a3 3 0 0 0 0 4',
	},
	{ label: 'Your media', path: 'M3 6h7l2 2h9v12H3z M9 11l6 3-6 3z' },
	{
		label: 'Final Cut Pro',
		path: 'M3 10h18v10H3z M3 10 2 6l17-4 1 4-17 4m3-5 3 3m3-4 3 3',
	},
];

export function EnglishOverview() {
	return (
		<DocsLayout
			landing
			customHeading
			locale="en"
			title="Video editing with AI"
			groups={getNavigationGroups('en')}
			headings={[]}
		>
			<div className={styles.overview}>
				<section
					className={styles['hero']}
					aria-labelledby="hero-title"
				>
					<Heading level={1} id="hero-title" variant="display">Video editing with AI</Heading>
					<Text variant="lead" className={styles['hero-description']}>
						Use Framekit to inspect your project, preview a timeline
						change, and verify the export.
					</Text>
					<div className={styles['hero-actions']}>
						<Link
							className={`${styles.button} ${styles.primary}`}
							href="/en/docs/introduction/#make-your-first-edit"
						>
							Try a sample edit
						</Link>
						<Link
							className={`${styles.button} ${styles.secondary}`}
							href="/en/docs/installation/"
						>
							Install Framekit
						</Link>
					</div>
				</section>
				<WorkflowDemo />

				<section
					className={styles['features']}
					aria-labelledby="features-title"
				>
					<div className={styles['section-intro']}>
						<h2 id="features-title">Less friction. More making.</h2>
						<p>
							A clear next step, from your first connection to
							your next edit.
						</p>
					</div>
					<div className={styles['feature-grid']}>
						<Link
							className={styles['feature']}
							href="/en/docs/quick-start/"
						>
							<span
								className={styles['feature-icon']}
								aria-hidden="true"
							>
								⌁
							</span>
							<h3>Start with a conversation</h3>
							<p>
								Ask AI to check your connection and explain
								which operations your setup supports.
							</p>
							<span className={styles['feature-link']}>
								Try your first prompt →
							</span>
						</Link>
						<Link
							className={styles['feature']}
							href="/en/docs/headless-editing/"
						>
							<span
								className={styles['feature-icon']}
								aria-hidden="true"
							>
								▤
							</span>
							<h3>Your media. Your project.</h3>
							<p>
								Create a Framekit project and work with your own
								media without opening Final Cut Pro.
							</p>
							<span className={styles['feature-link']}>
								Explore headless editing →
							</span>
						</Link>
						<Link
							className={styles['feature']}
							href="/en/docs/revisions-and-safety/"
						>
							<span
								className={styles['feature-icon']}
								aria-hidden="true"
							>
								◇
							</span>
							<h3>Preview before you change</h3>
							<p>
								Inspect the current revision, preview your edit,
								and verify the result after execution.
							</p>
							<span className={styles['feature-link']}>
								Understand the workflow →
							</span>
						</Link>
					</div>
				</section>
				<section
					className={styles['paths']}
					aria-labelledby="paths-title"
				>
					<h2 id="paths-title">Make it fit your workflow.</h2>
					<div className={styles['path-grid']}>
						<article className={styles['path']}>
							<span
								className={styles['path-number']}
								aria-hidden="true"
							>
								↳
							</span>
							<div>
								<h3>Edit without Final Cut Pro</h3>
								<p>
									Start with the plugin and your media.
									Configure a rendering provider when you’re
									ready to produce output.
								</p>
								<Link href="/en/docs/headless-editing/">
									Work with a Framekit project →
								</Link>
							</div>
						</article>
						<article className={styles['path']}>
							<span
								className={styles['path-number']}
								aria-hidden="true"
							>
								↳
							</span>
							<div>
								<h3>Connect to Final Cut Pro</h3>
								<p>
									Use the matching Workflow Extension on macOS
									to inspect a live connection and its
									available capabilities.
								</p>
								<Link href="/en/docs/final-cut-pro/">
									Set up the integration →
								</Link>
							</div>
						</article>
					</div>
					<p className={styles['safety']}>
						A ready Final Cut connection doesn’t mean every edit is
						available. Check the reported capabilities before
						editing.{' '}
						<Link href="/en/docs/revisions-and-safety/">
							Learn more about revisions and safety.
						</Link>
					</p>
				</section>

				<GitHubCommunity />
			</div>
		</DocsLayout>
	);
}
