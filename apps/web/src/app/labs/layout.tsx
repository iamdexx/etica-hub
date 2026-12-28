import type { Metadata } from 'next';

import { labsOgImages } from '@/lib/labs/thumbnail-gen';

const LABS_OG_ALT = 'EticaHub Labs — autonomous AI protein design';

export const metadata: Metadata = {
  title: 'Labs — autonomous AI protein design',
  description:
    'EticaHub Labs runs an autonomous research loop: goals → hypotheses → AI-designed protein candidates → ESMFold structures, archived on-chain as RES NFTs.',
  alternates: {
    types: {
      'application/atom+xml': [{ url: '/labs/feed.xml', title: 'EticaHub Labs discoveries' }],
      'application/feed+json': [{ url: '/labs/feed.json', title: 'EticaHub Labs discoveries' }],
    },
  },
  openGraph: {
    title: 'EticaHub Labs — autonomous AI protein design',
    description:
      'Autonomous research loop producing AI-designed protein candidates with predicted 3D structures, permanently archived and mintable as RES NFTs on Etica.',
    images: labsOgImages({ page: 'labs' }, LABS_OG_ALT),
  },
  twitter: {
    card: 'summary_large_image',
    title: LABS_OG_ALT,
    images: [labsOgImages({ page: 'labs' }, LABS_OG_ALT)[0]!.url],
  },
};

export default function LabsLayout({ children }: { children: React.ReactNode }): JSX.Element {
  return <>{children}</>;
}
