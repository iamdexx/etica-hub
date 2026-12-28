/**
 * Model-agnostic Labs OpenGraph thumbnail adapter.
 *
 * Default backend: NVIDIA NIM visual GenAI
 *   POST https://ai.api.nvidia.com/v1/genai/{NVIDIA_IMAGE_MODEL}
 *   default model: black-forest-labs/flux-3-image-klein
 *
 * The hosted invoke path is `{base}/{publisher}/{model}` as documented at
 * https://build.nvidia.com/black-forest-labs/flux-3-image-klein/apireference
 *
 * Swap the model or host without a code change:
 *   NVIDIA_IMAGE_MODEL     default black-forest-labs/flux-3-image-klein
 *   NVIDIA_IMAGE_BASE_URL  default https://ai.api.nvidia.com/v1/genai
 *
 * Auth uses the existing NVIDIA_API_KEY (NVIDIA_API_KEYS pool as fallback).
 * This module never logs or returns key material.
 *
 * build.nvidia.com free endpoints are prototyping-only. For paid production,
 * self-host open weights (Modal / RunPod) or use NVIDIA AI Enterprise, then
 * point NVIDIA_IMAGE_BASE_URL at that host.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_NVIDIA_IMAGE_MODEL = 'black-forest-labs/flux-3-image-klein';
export const DEFAULT_NVIDIA_IMAGE_BASE_URL = 'https://ai.api.nvidia.com/v1/genai';

/** Landscape OG size that satisfies NIM constraints (multiples of 16, ≤1,062,400 px). */
export const LABS_OG_WIDTH = 1216;
export const LABS_OG_HEIGHT = 640;

export const LABS_OG_SUCCESS_CACHE_CONTROL =
  'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800';
export const LABS_OG_FALLBACK_CACHE_CONTROL =
  'public, max-age=60, s-maxage=300, stale-while-revalidate=3600';

const PROMPT_MAX = 2000;
const TITLE_MAX = 160;
const TOPIC_MAX = 80;
const DEFAULT_STEPS = 20;
const DEFAULT_TIMEOUT_MS = 25_000;
const MEMORY_TTL_MS = 60 * 60 * 1000;

const MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type LabsThumbnailSource = 'nvidia' | 'fallback';

export interface LabsThumbnailInput {
  title: string;
  topic?: string;
}

export interface LabsThumbnailImage {
  bytes: Uint8Array;
  contentType: string;
  source: LabsThumbnailSource;
  cacheControl: string;
  model: string;
}

export interface GenerateLabsThumbnailOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  readFallback?: (input: LabsThumbnailInput) => Promise<Pick<LabsThumbnailImage, 'bytes' | 'contentType'>>;
  timeoutMs?: number;
  skipCache?: boolean;
}

export const LABS_OG_PAGE_PRESETS = {
  labs: { title: 'EticaHub Labs autonomous protein design', topic: 'computational biology' },
  archive: { title: 'EticaHub Labs research archive', topic: 'archived discoveries' },
  feed: { title: 'EticaHub Labs autopilot feed', topic: 'live research runs' },
  diseases: { title: 'Diseases researched by EticaHub Labs', topic: 'disease-target protein design' },
  goals: { title: 'EticaHub Labs research goals', topic: 'long-running research objectives' },
  market: { title: 'EticaHub Labs research market', topic: 'RES NFT research market' },
} as const;

export type LabsOgPage = keyof typeof LABS_OG_PAGE_PRESETS;

interface MemoryEntry {
  image: LabsThumbnailImage;
  expiresAt: number;
}

const memoryCache = new Map<string, MemoryEntry>();

export function nvidiaImageModel(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.NVIDIA_IMAGE_MODEL ?? DEFAULT_NVIDIA_IMAGE_MODEL).trim();
  return MODEL_SLUG_RE.test(raw) ? raw : DEFAULT_NVIDIA_IMAGE_MODEL;
}

export function nvidiaImageBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.NVIDIA_IMAGE_BASE_URL ?? DEFAULT_NVIDIA_IMAGE_BASE_URL).trim().replace(/\/$/, '');
  if (!raw) return DEFAULT_NVIDIA_IMAGE_BASE_URL;
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' || url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
      return raw;
    }
  } catch {
    /* fall through to default */
  }
  return DEFAULT_NVIDIA_IMAGE_BASE_URL;
}

/** Hosted NIM invoke URL: `{base}/{publisher}/{model}`. */
export function nvidiaImageInvokeUrl(env: NodeJS.ProcessEnv = process.env): string {
  return `${nvidiaImageBaseUrl(env)}/${nvidiaImageModel(env)}`;
}

export function hasNvidiaImageKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return readNvidiaImageKey(env).length > 0;
}

function readNvidiaImageKey(env: NodeJS.ProcessEnv): string {
  const single = (env.NVIDIA_API_KEY ?? '').trim();
  if (single) return single;
  const multi = env.NVIDIA_API_KEYS ?? '';
  for (const piece of multi.split(',')) {
    const key = piece.trim();
    if (key) return key;
  }
  return '';
}

export function sanitizeThumbnailText(value: string | undefined, max: number): string {
  return (value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function labsThumbnailCacheKey(input: LabsThumbnailInput, model: string): string {
  const title = sanitizeThumbnailText(input.title, TITLE_MAX).toLowerCase();
  const topic = sanitizeThumbnailText(input.topic, TOPIC_MAX).toLowerCase();
  return createHash('sha256').update(`${model}\n${title}\n${topic}`).digest('hex');
}

/**
 * Deterministic, brand-consistent scientific prompt. Image models garble
 * lettering, so the prompt forbids readable text; page metadata carries the
 * research title separately.
 */
export function buildLabsThumbnailPrompt(input: LabsThumbnailInput): string {
  const title = sanitizeThumbnailText(input.title, TITLE_MAX) || 'computational protein design';
  const topic = sanitizeThumbnailText(input.topic, TOPIC_MAX) || 'structural biology';
  const prompt = [
    'Scientific editorial thumbnail for EticaHub Labs, a computational protein-design research archive.',
    `Research subject: ${title}.`,
    `Topic: ${topic}.`,
    'Visual style: dark navy laboratory backdrop, cyan and ice-blue molecular lighting,',
    'translucent protein ribbon diagrams, subtle lattice and microscopy motifs,',
    'precise, calm, high-end scientific journal cover aesthetic.',
    'Composition: wide cinematic frame, generous negative space, no people, no logos,',
    'no watermarks, no readable text, no letters, no UI chrome.',
  ].join(' ');
  return prompt.length <= PROMPT_MAX ? prompt : prompt.slice(0, PROMPT_MAX);
}

export function labsOgImagePath(query: {
  id?: string;
  page?: LabsOgPage;
  disease?: string;
  title?: string;
  topic?: string;
}): string {
  const params = new URLSearchParams();
  if (query.id) params.set('id', query.id);
  else if (query.page) params.set('page', query.page);
  else if (query.disease) params.set('disease', query.disease);
  else {
    if (query.title) params.set('title', sanitizeThumbnailText(query.title, TITLE_MAX));
    if (query.topic) params.set('topic', sanitizeThumbnailText(query.topic, TOPIC_MAX));
  }
  const qs = params.toString();
  return qs ? `/api/labs/og?${qs}` : '/api/labs/og?page=labs';
}

export function labsOgImages(
  query: Parameters<typeof labsOgImagePath>[0],
  alt: string,
): Array<{ url: string; width: number; height: number; alt: string }> {
  return [{ url: labsOgImagePath(query), width: 1200, height: 630, alt }];
}

export function isLabsOgPage(value: string | null): value is LabsOgPage {
  return !!value && value in LABS_OG_PAGE_PRESETS;
}

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildFallbackSvg(input: LabsThumbnailInput): string {
  const title = xmlEscape(sanitizeThumbnailText(input.title, 72) || 'EticaHub Labs');
  const topic = xmlEscape(sanitizeThumbnailText(input.topic, 48) || 'computational research');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0a0e1a"/>
      <stop offset="100%" stop-color="#141e30"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <text x="64" y="96" fill="#7fd8ff" font-family="sans-serif" font-size="22" letter-spacing="6">ETICAHUB LABS</text>
  <text x="64" y="150" fill="rgba(255,255,255,0.65)" font-family="sans-serif" font-size="20" letter-spacing="3">${topic}</text>
  <text x="64" y="340" fill="#ffffff" font-family="sans-serif" font-size="48" font-weight="700">${title}</text>
  <text x="64" y="560" fill="#7fd8ff" font-family="sans-serif" font-size="20" opacity="0.7">eticahub.com/labs</text>
</svg>`;
}

export async function readStaticOgFallback(
  input: LabsThumbnailInput,
): Promise<Pick<LabsThumbnailImage, 'bytes' | 'contentType'>> {
  const candidates = [
    path.join(process.cwd(), 'public/brand/og.png'),
    path.join(process.cwd(), 'apps/web/public/brand/og.png'),
  ];
  for (const file of candidates) {
    try {
      const buf = await readFile(file);
      if (buf.length > 0) return { bytes: new Uint8Array(buf), contentType: 'image/png' };
    } catch {
      /* try next candidate, then SVG */
    }
  }
  return {
    bytes: new TextEncoder().encode(buildFallbackSvg(input)),
    contentType: 'image/svg+xml; charset=utf-8',
  };
}

function fallbackImage(
  partial: Pick<LabsThumbnailImage, 'bytes' | 'contentType'>,
  model: string,
): LabsThumbnailImage {
  return {
    ...partial,
    source: 'fallback',
    cacheControl: LABS_OG_FALLBACK_CACHE_CONTROL,
    model,
  };
}

function decodeBase64Image(b64: string): Uint8Array | null {
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 24) return null;
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

function contentTypeFor(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  return 'image/jpeg';
}

async function readNvidiaArtifact(res: Response): Promise<Uint8Array | null> {
  const payload = (await res.json().catch(() => null)) as {
    artifacts?: Array<{ base64?: string; finishReason?: string }>;
  } | null;
  const artifact = payload?.artifacts?.[0];
  if (!artifact?.base64) return null;
  if (artifact.finishReason && artifact.finishReason !== 'SUCCESS') return null;
  return decodeBase64Image(artifact.base64);
}

/**
 * Generate a Labs OG thumbnail. Missing keys, rate limits, timeouts, and
 * upstream errors all resolve to the static/SVG fallback instead of throwing.
 */
export async function generateLabsThumbnail(
  input: LabsThumbnailInput,
  opts: GenerateLabsThumbnailOptions = {},
): Promise<LabsThumbnailImage> {
  const env = opts.env ?? process.env;
  const model = nvidiaImageModel(env);
  const title = sanitizeThumbnailText(input.title, TITLE_MAX) || 'EticaHub Labs';
  const topic = sanitizeThumbnailText(input.topic, TOPIC_MAX);
  const normalized = { title, topic };
  const cacheKey = labsThumbnailCacheKey(normalized, model);
  const readFallback = opts.readFallback ?? readStaticOgFallback;

  if (!opts.skipCache) {
    const hit = memoryCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) return hit.image;
  }

  const fallback = async (): Promise<LabsThumbnailImage> =>
    fallbackImage(await readFallback(normalized), model);

  const apiKey = readNvidiaImageKey(env);
  if (!apiKey) {
    const image = await fallback();
    remember(cacheKey, image, opts.skipCache);
    return image;
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const res = await fetchImpl(nvidiaImageInvokeUrl(env), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        prompt: buildLabsThumbnailPrompt(normalized),
        width: LABS_OG_WIDTH,
        height: LABS_OG_HEIGHT,
        cfg_scale: 3.5,
        samples: 1,
        steps: DEFAULT_STEPS,
      }),
      signal: ctrl.signal,
      cache: 'no-store',
    });

    if (!res.ok) {
      const image = await fallback();
      remember(cacheKey, image, opts.skipCache);
      return image;
    }

    const bytes = await readNvidiaArtifact(res);
    if (!bytes) {
      const image = await fallback();
      remember(cacheKey, image, opts.skipCache);
      return image;
    }

    const image: LabsThumbnailImage = {
      bytes,
      contentType: contentTypeFor(bytes),
      source: 'nvidia',
      cacheControl: LABS_OG_SUCCESS_CACHE_CONTROL,
      model,
    };
    remember(cacheKey, image, opts.skipCache);
    return image;
  } catch {
    const image = await fallback();
    remember(cacheKey, image, opts.skipCache);
    return image;
  } finally {
    clearTimeout(timer);
  }
}

function remember(key: string, image: LabsThumbnailImage, skipCache?: boolean): void {
  if (skipCache) return;
  memoryCache.set(key, { image, expiresAt: Date.now() + MEMORY_TTL_MS });
}

/** Test helper: drop the in-process thumbnail cache. */
export function resetLabsThumbnailCache(): void {
  memoryCache.clear();
}
