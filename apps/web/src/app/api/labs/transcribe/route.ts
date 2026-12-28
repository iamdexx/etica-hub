/**
 * POST /api/labs/transcribe
 *
 * Bounded speech-to-text for Labs research goals. Accepts a multipart
 * `file` (voice note) plus optional `language`, validates MIME type and
 * upload size, and returns transcribed text ready to populate a Labs
 * research prompt.
 *
 * Fail-soft: missing NVIDIA_API_KEY returns 503 and never throws.
 */

import { NextRequest } from 'next/server';

import { consumeLabsRateLimit } from '@/lib/labs/rate-limit';
import {
  hasNvidiaAsrKey,
  transcribeAudio,
  validateAudioUpload,
} from '@/lib/labs/transcribe';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function json(data: unknown, init?: ResponseInit): Response {
  return Response.json(data, init);
}

export async function POST(req: NextRequest): Promise<Response> {
  const limit = await consumeLabsRateLimit(req, { scope: 'transcribe', limit: 10 });
  if (!limit.ok) {
    return json(limit.body, { status: limit.status, headers: limit.headers });
  }

  if (!hasNvidiaAsrKey()) {
    return json(
      {
        ok: false,
        error: 'Speech transcription is unavailable because NVIDIA_API_KEY is not configured.',
        unavailable: true,
      },
      { status: 503, headers: limit.headers },
    );
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ ok: false, error: 'Invalid multipart payload.' }, { status: 400, headers: limit.headers });
  }

  const file = form.get('file');
  if (!(file instanceof File)) {
    return json({ ok: false, error: 'Missing `file` field.' }, { status: 400, headers: limit.headers });
  }

  const languageField = form.get('language');
  const language = typeof languageField === 'string' ? languageField.trim() : '';

  const validation = validateAudioUpload({
    mimeType: file.type,
    byteLength: file.size,
    filename: file.name,
  });
  if (!validation.ok) {
    return json({ ok: false, error: validation.error }, { status: validation.status, headers: limit.headers });
  }

  try {
    const result = await transcribeAudio({
      audio: file,
      mimeType: validation.mimeType,
      filename: file.name,
      language: language || undefined,
    });

    if (!result.ok) {
      return json(
        {
          ok: false,
          error: result.error,
          unavailable: result.unavailable ?? result.status === 503,
        },
        { status: result.status, headers: limit.headers },
      );
    }

    return json(
      {
        ok: true,
        text: result.text,
        prompt: result.prompt,
        model: result.model,
        language: result.language,
      },
      { headers: limit.headers },
    );
  } catch {
    return json(
      { ok: false, error: 'Speech transcription failed.', unavailable: true },
      { status: 503, headers: limit.headers },
    );
  }
}
