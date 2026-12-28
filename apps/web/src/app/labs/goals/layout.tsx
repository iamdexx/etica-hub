import type { Metadata } from 'next';

import { labsOgImages } from '@/lib/labs/thumbnail-gen';

const GOALS_OG_ALT = 'EticaHub Labs research goals';

export const metadata: Metadata = {
  title: 'Research Goals',
  description:
    'Long-running EticaHub Labs research objectives aggregating autonomous protein-design runs, related goals, and community moderation.',
  alternates: { canonical: '/labs/goals' },
  openGraph: {
    title: GOALS_OG_ALT,
    images: labsOgImages({ page: 'goals' }, GOALS_OG_ALT),
  },
  twitter: {
    card: 'summary_large_image',
    images: [labsOgImages({ page: 'goals' }, GOALS_OG_ALT)[0]!.url],
  },
};

export default function GoalsLayout({ children }: { children: React.ReactNode }): JSX.Element {
  return <>{children}</>;
}
