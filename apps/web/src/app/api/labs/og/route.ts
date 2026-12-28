/**
 * GET /api/labs/og
 *
 * Deterministic Labs OpenGraph thumbnail. Resolves a research title/topic
 * from `id` (archive record), `page` (Labs listing preset), `disease`, or
 * explicit `title`/`topic`, then asks the NVIDIA NIM image adapter.
 *
 * Missing NVIDIA_API_KEY, rate limits, and upstream errors return the
 * existing static/SVG fallback with a short cache so crawlers still get
 * an image and Vercel Function invocations stay bounded.
 *
 * Query:
 *   id       archived discovery id
 *   page     labs | archive | feed | diseases | goals | market
 *   disease  disease slug
 *   title    research title (ignored when id/page/disease is set)
 *   topic    optional topic
 */

import { getArchivedResearch } from '@/lib/labs/archive';
import { discoveryTitle } from '@/lib/labs/discovery-meta';
import {
  LABS_OG_PAGE_PRESETS,
  generateLabsThumbnail,
  isLabsOgPage,
  sanitizeThumbnailText,
  type LabsThumbnailInput,
} from '@/lib/labs/thumbnail-gen';
import { resolveDisease } from '@/lib/seo/labs';

export const runtime = 'nodejs';
export const maxDuration = 60;

const ID_RE = /^[\w.:-]{1,128}$/;
const SLUG_RE = /^[a-z0-9-]{1,80}$/;

async function resolveInput(url: URL): Promise<LabsThumbnailInput> {
  const id = url.searchParams.get('id');
  if (id) {
    if (!ID_RE.test(id)) return LABS_OG_PAGE_PRESETS.labs;
    const record = await getArchivedResearch(id).catch(() => null);
    if (!record) return LABS_OG_PAGE_PRESETS.archive;
    return { title: discoveryTitle(record), topic: record.disease ?? 'protein design' };
  }

  const page = url.searchParams.get('page');
  if (isLabsOgPage(page)) return LABS_OG_PAGE_PRESETS[page];

  const disease = url.searchParams.get('disease');
  if (disease && SLUG_RE.test(disease)) {
    const facet = await resolveDisease(disease).catch(() => null);
    if (facet) {
      return {
        title: `${facet.name} protein-design research`,
        topic: facet.name,
      };
    }
    return { title: `${disease.replace(/-/g, ' ')} protein-design research`, topic: disease };
  }

  const title = sanitizeThumbnailText(url.searchParams.get('title') ?? '', 160);
  const topic = sanitizeThumbnailText(url.searchParams.get('topic') ?? '', 80);
  if (title) return { title, topic: topic || undefined };
  return LABS_OG_PAGE_PRESETS.labs;
}

export async function GET(req: Request): Promise<Response> {
  const input = await resolveInput(new URL(req.url));
  const image = await generateLabsThumbnail(input);
  return new Response(Buffer.from(image.bytes), {
    status: 200,
    headers: {
      'content-type': image.contentType,
      'cache-control': image.cacheControl,
      'x-content-type-options': 'nosniff',
    },
  });
}
