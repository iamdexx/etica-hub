/**
 * Read-only search corpus spanning the Labs archive, Explorer surfaces,
 * and SEO pages. Loaders fail soft: a Redis or facet error yields an
 * empty slice for that scope rather than throwing.
 */

import { DEPLOYMENTS, EXTERNAL_ADDRESSES } from '@etica-hub/shared';

import { searchArchive, type ArchivedResearch } from '@/lib/labs/archive';
import { discoveryTitle } from '@/lib/labs/discovery-meta';
import { ALL_LINKS } from '@/lib/nav';
import { diseasePath, listDiseases } from '@/lib/seo/labs';
import { TUTORIALS } from '@/lib/tutorials';

import type { RetrievalDocument, RetrievalScope } from './types';

const MAINNET_CHAIN_ID = 61803;
const ZERO = '0x0000000000000000000000000000000000000000';
/** `searchArchive` caps each page at 200; page until the published set is exhausted. */
const LABS_PAGE_SIZE = 200;
const LABS_CORPUS_MAX = 2_000;

const EXPLORER_PAGES: Array<{ href: string; title: string; text: string }> = [
  {
    href: '/explorer',
    title: 'Etica explorer',
    text: 'Search blocks, transactions, addresses, tokens, pairs, contracts, and gas on Etica mainnet.',
  },
  {
    href: '/explorer/blocks',
    title: 'Explorer blocks',
    text: 'Recent Etica mainnet blocks with timestamps, transaction counts, and proposers.',
  },
  {
    href: '/explorer/txs',
    title: 'Explorer transactions',
    text: 'Recent Etica transactions, hashes, from/to addresses, and native EGAZ value.',
  },
  {
    href: '/explorer/contracts',
    title: 'Explorer contracts',
    text: 'Known EticaHub contracts: swap factory, router, staking, farms, harvester, research NFT and marketplace.',
  },
  {
    href: '/explorer/tokens',
    title: 'Explorer tokens',
    text: 'ERC-20 tokens on Etica including ETX, ETI, WEGAZ, and research tokens.',
  },
  {
    href: '/explorer/pairs',
    title: 'Explorer pairs',
    text: 'EticaSwap liquidity pairs, reserves, and pool addresses.',
  },
  {
    href: '/explorer/verify',
    title: 'Verify contract',
    text: 'Verify contract source against deployed bytecode on the Etica explorer.',
  },
  {
    href: '/explorer/gas',
    title: 'Gas tracker',
    text: 'Etica mainnet gas prices and recent block gas usage.',
  },
];

const SEO_PAGES: Array<{ href: string; title: string; text: string }> = [
  {
    href: '/labs',
    title: 'EticaLabs',
    text: 'AI protein design workstation: plan a research goal, fold candidates, and archive discoveries.',
  },
  {
    href: '/labs/archive',
    title: 'Labs research archive',
    text: 'Searchable encyclopedia of completed EticaLabs discoveries, filterable by disease, target, and academic source.',
  },
  {
    href: '/labs/diseases',
    title: 'Diseases researched by EticaHub Labs',
    text: 'Index of diseases with archived AI protein-design research, linking to per-disease discovery pages.',
  },
  {
    href: '/whitepaper',
    title: 'EticaHub whitepaper',
    text: 'Protocol specification covering the ETX hub DEX, research hub, Labs, explorer, and treasury.',
  },
  {
    href: '/tutorials',
    title: 'Tutorials',
    text: 'Step-by-step video guides for bridging, swapping, and using EticaHub.',
  },
  {
    href: '/api',
    title: 'Public API',
    text: 'Read-only EticaHub HTTP endpoints for tokens, supply, Labs archive, and feeds.',
  },
];

function labsDocument(entry: ArchivedResearch): RetrievalDocument {
  const title = discoveryTitle(entry);
  const text = [
    title,
    entry.disease ?? '',
    entry.hypothesis,
    entry.approach,
    entry.summary,
    entry.prompt,
    entry.bestCandidate.rationale,
    entry.bestCandidate.analysis ?? '',
    entry.references.join(' '),
  ]
    .filter(Boolean)
    .join('\n');
  return {
    id: `labs:${entry.id}`,
    scope: 'labs',
    title,
    text,
    url: `/labs/archive/${encodeURIComponent(entry.id)}`,
  };
}

export function explorerDocuments(): RetrievalDocument[] {
  const docs: RetrievalDocument[] = EXPLORER_PAGES.map((page) => ({
    id: `explorer:${page.href}`,
    scope: 'explorer',
    title: page.title,
    text: `${page.title}. ${page.text}`,
    url: page.href,
  }));

  const deployments = DEPLOYMENTS[MAINNET_CHAIN_ID];
  if (deployments) {
    const labels: Array<[string | undefined, string]> = [
      [deployments.etx, 'ETX Token'],
      [deployments.wegaz, 'EGAZ wrapped token'],
      [deployments.swapFactory, 'EticaSwap Factory'],
      [deployments.swapRouter, 'EticaSwap Router'],
      [deployments.researchSubscription, 'Research Subscription'],
      [deployments.stakedETX, 'stETX liquid staking vault'],
      [deployments.treasuryHarvester, 'Treasury Harvester'],
      [deployments.etxFarms, 'ETX Farms'],
      [deployments.eticaStableSwap, 'Etica StableSwap'],
      [deployments.eticaResearchNft, 'Etica Research NFT'],
      [deployments.eticaResearchMarketplace, 'Etica Research Marketplace'],
      [deployments.eticaResearchMarkets, 'Etica Research Markets'],
    ];
    for (const [addr, label] of labels) {
      if (!addr || addr === ZERO) continue;
      docs.push({
        id: `explorer:contract:${addr.toLowerCase()}`,
        scope: 'explorer',
        title: label,
        text: `${label} contract ${addr} on Etica mainnet. Open in the explorer.`,
        url: `/explorer/address/${addr}`,
      });
    }
  }

  const ext = EXTERNAL_ADDRESSES[MAINNET_CHAIN_ID];
  if (ext?.eti && ext.eti !== ZERO) {
    docs.push({
      id: `explorer:contract:${ext.eti.toLowerCase()}`,
      scope: 'explorer',
      title: 'ETI Token',
      text: `ETI native-wrapped token ${ext.eti} on Etica mainnet.`,
      url: `/explorer/token/${ext.eti}`,
    });
  }

  return docs;
}

export function seoStaticDocuments(): RetrievalDocument[] {
  const docs: RetrievalDocument[] = [];
  const seen = new Set<string>();

  for (const page of SEO_PAGES) {
    seen.add(page.href);
    docs.push({
      id: `seo:${page.href}`,
      scope: 'seo',
      title: page.title,
      text: `${page.title}. ${page.text}`,
      url: page.href,
    });
  }

  for (const link of ALL_LINKS) {
    if (seen.has(link.href) || link.href.startsWith('/explorer')) continue;
    seen.add(link.href);
    docs.push({
      id: `seo:${link.href}`,
      scope: 'seo',
      title: link.label,
      text: `${link.label}. ${link.desc}`,
      url: link.href,
    });
  }

  for (const tutorial of TUTORIALS) {
    docs.push({
      id: `seo:tutorial:${tutorial.slug}`,
      scope: 'seo',
      title: tutorial.title,
      text: `${tutorial.title}. ${tutorial.summary} ${tutorial.steps.join(' ')}`,
      url: `/tutorials#${tutorial.slug}`,
    });
  }

  return docs;
}

export async function loadLabsDocuments(): Promise<RetrievalDocument[]> {
  try {
    const docs: RetrievalDocument[] = [];
    for (let offset = 0; offset < LABS_CORPUS_MAX; offset += LABS_PAGE_SIZE) {
      const archive = await searchArchive({
        status: 'published',
        sort: 'date',
        limit: LABS_PAGE_SIZE,
        offset,
      });
      docs.push(...archive.results.map(labsDocument));
      if (archive.results.length < LABS_PAGE_SIZE || docs.length >= archive.total) break;
    }
    return docs.slice(0, LABS_CORPUS_MAX);
  } catch {
    return [];
  }
}

export async function loadSeoDocuments(): Promise<RetrievalDocument[]> {
  const docs = seoStaticDocuments();
  try {
    const diseases = await listDiseases();
    for (const disease of diseases) {
      docs.push({
        id: `seo:disease:${disease.slug}`,
        scope: 'seo',
        title: `${disease.name} research`,
        text: `${disease.name}: ${disease.count} archived EticaHub Labs protein-design discoveries.`,
        url: diseasePath(disease.slug),
      });
    }
  } catch {
    // Disease hubs are optional; static SEO pages still search.
  }
  return docs;
}

export async function loadCorpus(scopes: RetrievalScope[]): Promise<RetrievalDocument[]> {
  const wanted = new Set(scopes);
  const docs: RetrievalDocument[] = [];
  if (wanted.has('labs')) docs.push(...(await loadLabsDocuments()));
  if (wanted.has('explorer')) docs.push(...explorerDocuments());
  if (wanted.has('seo')) docs.push(...(await loadSeoDocuments()));
  return docs;
}

export function labsDocumentFromArchive(entry: ArchivedResearch): RetrievalDocument {
  return labsDocument(entry);
}
