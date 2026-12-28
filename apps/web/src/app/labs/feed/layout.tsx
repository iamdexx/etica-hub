import type { Metadata } from 'next';

import { labsOgImages } from '@/lib/labs/thumbnail-gen';

const FEED_OG_ALT = 'EticaHub Labs autopilot feed';

export const metadata: Metadata = {
  title: 'Autopilot Feed',
  description: 'Live feed of EticaHub Labs research runs: plans, candidates, folds and results as they happen.',
  alternates: { canonical: '/labs/feed' },
  openGraph: {
    title: FEED_OG_ALT,
    images: labsOgImages({ page: 'feed' }, FEED_OG_ALT),
  },
  twitter: {
    card: 'summary_large_image',
    images: [labsOgImages({ page: 'feed' }, FEED_OG_ALT)[0]!.url],
  },
};

export default function FeedLayout({ children }: { children: React.ReactNode }): JSX.Element {
  return <>{children}</>;
}
