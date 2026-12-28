import type { Metadata } from 'next';

import { labsOgImages } from '@/lib/labs/thumbnail-gen';

const ARCHIVE_OG_ALT = 'EticaHub Labs research archive';

export const metadata: Metadata = {
  title: 'Research Archive',
  description:
    'Permanent, searchable archive of every completed EticaHub Labs discovery — filter by disease, molecular target and source database.',
  alternates: {
    canonical: '/labs/archive',
    types: {
      'application/atom+xml': [{ url: '/labs/feed.xml', title: 'EticaHub Labs discoveries' }],
      'application/feed+json': [{ url: '/labs/feed.json', title: 'EticaHub Labs discoveries' }],
    },
  },
  openGraph: {
    title: ARCHIVE_OG_ALT,
    images: labsOgImages({ page: 'archive' }, ARCHIVE_OG_ALT),
  },
  twitter: {
    card: 'summary_large_image',
    images: [labsOgImages({ page: 'archive' }, ARCHIVE_OG_ALT)[0]!.url],
  },
};

export default function ArchiveLayout({ children }: { children: React.ReactNode }): JSX.Element {
  return <>{children}</>;
}
