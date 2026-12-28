/**
 * POST /api/labs/parse-document
 *
 * Accepts one scientific paper page as JSON or multipart form data and
 * returns structured text, extracted tables, and a figure summary.
 *
 * JSON body:
 *   { mimeType, dataBase64 }  or  { image | document | pdfPage: data-URL or base64 }
 *
 * Multipart fields:
 *   file | document | image | pdfPage
 *
 * Missing NVIDIA_API_KEY fails soft with HTTP 503. The route never throws
 * out of the handler.
 */

import { NextRequest } from 'next/server';

import {
  MAX_DOCUMENT_BYTES,
  normalizeMimeType,
  parseDocument,
  validateDocumentPayload,
  type DocumentPayloadInput,
} from '@/lib/labs/document-parser';
import { consumeLabsRateLimit } from '@/lib/labs/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function json(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, init);
}

export async function POST(req: NextRequest): Promise<Response> {
  try {
    const limit = await consumeLabsRateLimit(req, { scope: 'parse-document', limit: 10 });
    if (!limit.ok) {
      return json(limit.body, { status: limit.status, headers: limit.headers });
    }

    const payload = await readPayload(req);
    if (!payload.ok) {
      return json({ ok: false, error: payload.error }, { status: payload.status, headers: limit.headers });
    }

    const validated = validateDocumentPayload(payload.input);
    if (!validated.ok) {
      return json(
        { ok: false, error: validated.error },
        { status: validated.status, headers: limit.headers },
      );
    }

    const result = await parseDocument(payload.input);
    if (!result.ok) {
      return json(
        {
          ok: false,
          error: result.error,
          unavailable: result.unavailable === true,
        },
        { status: result.status, headers: limit.headers },
      );
    }

    return json(
      {
        ok: true,
        text: result.text,
        tables: result.tables,
        figureSummary: result.figureSummary,
        figures: result.figures,
        mimeType: result.mimeType,
        models: result.models,
        finishReason: result.finishReason,
      },
      { headers: limit.headers },
    );
  } catch {
    return json(
      { ok: false, error: 'Document parser failed unexpectedly.' },
      { status: 500 },
    );
  }
}

async function readPayload(
  req: NextRequest,
): Promise<
  | { ok: true; input: DocumentPayloadInput }
  | { ok: false; status: number; error: string }
> {
  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.toLowerCase().includes('multipart/form-data')) {
    return readMultipart(req);
  }
  return readJson(req);
}

async function readJson(
  req: NextRequest,
): Promise<
  | { ok: true; input: DocumentPayloadInput }
  | { ok: false; status: number; error: string }
> {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON payload.' };
  }

  const mimeType = firstString(body.mimeType, body.mime, body.contentType);
  const dataBase64 = firstString(
    body.dataBase64,
    body.base64,
    body.image,
    body.document,
    body.pdfPage,
    body.data,
  );
  if (!dataBase64) {
    return { ok: false, status: 400, error: 'A document payload is required.' };
  }
  if (dataBase64.length > Math.ceil(MAX_DOCUMENT_BYTES * 1.4) + 128) {
    return { ok: false, status: 413, error: `Document payload exceeds the ${MAX_DOCUMENT_BYTES} byte limit.` };
  }

  const inferredMime = mimeFromDataUrl(dataBase64) || mimeType;
  return { ok: true, input: { mimeType: inferredMime, dataBase64 } };
}

async function readMultipart(
  req: NextRequest,
): Promise<
  | { ok: true; input: DocumentPayloadInput }
  | { ok: false; status: number; error: string }
> {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return { ok: false, status: 400, error: 'Invalid multipart payload.' };
  }

  const file = firstFile(form, ['file', 'document', 'image', 'pdfPage', 'page']);
  if (!file) {
    return { ok: false, status: 400, error: 'A document file is required.' };
  }
  if (file.size > MAX_DOCUMENT_BYTES) {
    return { ok: false, status: 413, error: `Document payload exceeds the ${MAX_DOCUMENT_BYTES} byte limit.` };
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const mimeType = normalizeMimeType(file.type) || undefined;
  return { ok: true, input: { mimeType, bytes } };
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function firstFile(form: FormData, names: string[]): File | null {
  for (const name of names) {
    const value = form.get(name);
    if (value instanceof File && value.size > 0) return value;
  }
  return null;
}

function mimeFromDataUrl(value: string): string {
  const match = value.match(/^data:([^;,]+)[;,]/i);
  return match?.[1] ? normalizeMimeType(match[1]) : '';
}
