import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/labs/rate-limit', () => ({
  consumeLabsRateLimit: async () => ({ ok: true, headers: {} }),
}));

const {
  DEFAULT_PARSE_MODEL,
  DEFAULT_VISION_MODEL,
  MAX_DOCUMENT_BYTES,
  extractTablesFromText,
  hasDocumentParserKey,
  normalizeOcrResponse,
  normalizeParseResponse,
  normalizeVisionResponse,
  parseDocument,
  readParseModel,
  readVisionModel,
  stripParseControlTokens,
  validateDocumentPayload,
} = await import('@/lib/labs/document-parser');
const { POST } = await import('@/app/api/labs/parse-document/route');

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...Array.from({ length: 40 }, (_, i) => i + 1),
  0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const JPEG_BYTES = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0,
  ...Array.from({ length: 40 }, (_, i) => i + 2),
  0xff, 0xd9,
]);
const GIF_BYTES = Uint8Array.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
  ...Array.from({ length: 40 }, (_, i) => i + 3),
]);

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function pngPdfPage(): Uint8Array {
  const prefix = Buffer.from('%PDF-1.1\n1 0 obj\n<< /Type /Page >>\nendobj\nstream\n', 'latin1');
  const suffix = Buffer.from('\nendstream\n%%EOF\n', 'latin1');
  return new Uint8Array(Buffer.concat([prefix, Buffer.from(PNG_BYTES), suffix]));
}

function multiPagePdf(): Uint8Array {
  return new Uint8Array(Buffer.from(
    '%PDF-1.1\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF\n' +
      'x'.repeat(40),
    'latin1',
  ));
}

const PARSE_CONTENT = [
  '<x_0.06><y_0.03>Kinase assay results<x_0.40><y_0.08><class_Section-header>',
  '',
  '<x_0.06><y_0.12>Figure 1. Dose response<x_0.40><y_0.16><class_Caption>',
  '',
  '<x_0.06><y_0.18><x_0.48><y_0.55><class_Picture>',
  '',
  '<x_0.50><y_0.18>\\begin{tabular}{cc}\nCompound & IC50\\\\\nA & 12 nM\\\\\nB & 40 nM\\\\\n\\end{tabular}<x_0.90><y_0.50><class_Table>',
].join('\n');

describe('document parser validation', () => {
  it('accepts PNG and JPEG page images', () => {
    const png = validateDocumentPayload({ mimeType: 'image/png', bytes: PNG_BYTES });
    const jpeg = validateDocumentPayload({ mimeType: 'image/jpeg', dataBase64: b64(JPEG_BYTES) });
    const jpg = validateDocumentPayload({ mimeType: 'image/jpg', bytes: JPEG_BYTES });
    expect(png.ok).toBe(true);
    expect(jpeg.ok).toBe(true);
    expect(jpg.ok).toBe(true);
    if (png.ok) expect(png.document.rasterMimeType).toBe('image/png');
    if (jpeg.ok) expect(jpeg.document.rasterMimeType).toBe('image/jpeg');
  });

  it('rejects unsupported MIME types and mismatched contents', () => {
    const gif = validateDocumentPayload({ mimeType: 'image/gif', bytes: GIF_BYTES });
    const mismatch = validateDocumentPayload({ mimeType: 'image/png', bytes: JPEG_BYTES });
    expect(gif).toMatchObject({ ok: false, status: 415 });
    expect(mismatch).toMatchObject({ ok: false, status: 415 });
  });

  it('rejects empty and oversized payloads', () => {
    const empty = validateDocumentPayload({ mimeType: 'image/png', dataBase64: '' });
    const tiny = validateDocumentPayload({ mimeType: 'image/png', bytes: PNG_BYTES.slice(0, 8) });
    const huge = validateDocumentPayload({
      mimeType: 'image/png',
      bytes: Uint8Array.from([...PNG_BYTES, ...new Uint8Array(MAX_DOCUMENT_BYTES)]),
    });
    expect(empty).toMatchObject({ ok: false, status: 400 });
    expect(tiny).toMatchObject({ ok: false, status: 400 });
    expect(huge).toMatchObject({ ok: false, status: 413 });
  });

  it('accepts a single PDF page that embeds a raster image', () => {
    const pdf = validateDocumentPayload({ mimeType: 'application/pdf', bytes: pngPdfPage() });
    expect(pdf.ok).toBe(true);
    if (pdf.ok) {
      expect(pdf.document.mimeType).toBe('application/pdf');
      expect(pdf.document.rasterMimeType).toBe('image/png');
    }
  });

  it('rejects multi-page PDFs and PDFs without a raster page image', () => {
    const multi = validateDocumentPayload({ mimeType: 'application/pdf', bytes: multiPagePdf() });
    const bare = validateDocumentPayload({
      mimeType: 'application/pdf',
      bytes: new Uint8Array(Buffer.from('%PDF-1.1\n1 0 obj << /Type /Page >> endobj\n%%EOF\n' + 'x'.repeat(40))),
    });
    expect(multi).toMatchObject({ ok: false, status: 400 });
    expect(bare).toMatchObject({ ok: false, status: 415 });
  });
});

describe('document parser response normalization', () => {
  it('strips parse control tokens and extracts tables plus figures', () => {
    expect(stripParseControlTokens('<x_0.1><y_0.2>Hello<x_0.3><y_0.4><class_Text>')).toBe('Hello');
    const normalized = normalizeParseResponse({
      content: PARSE_CONTENT,
      finish_reason: 'stop',
    });
    expect(normalized.text).toContain('Kinase assay results');
    expect(normalized.text).not.toContain('<class_');
    expect(normalized.tables).toHaveLength(1);
    expect(normalized.tables[0]?.headers).toEqual(['Compound', 'IC50']);
    expect(normalized.tables[0]?.rows).toEqual([['A', '12 nM'], ['B', '40 nM']]);
    expect(normalized.figures[0]?.caption).toContain('Figure 1');
    expect(normalized.finishReason).toBe('stop');
  });

  it('normalizes markdown tables, OCR detections, and vision JSON', () => {
    const markdown = extractTablesFromText('| Gene | Fold |\n| --- | --- |\n| KRAS | 3.2 |');
    expect(markdown[0]?.rows).toEqual([['KRAS', '3.2']]);

    expect(normalizeOcrResponse({
      data: [{ text_detections: [{ text_prediction: { text: 'Abstract' } }, { text_prediction: { text: 'Methods' } }] }],
    })).toBe('Abstract\nMethods');

    const vision = normalizeVisionResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            text: 'Page text',
            tables: [{ caption: 'Table 1', headers: ['A'], rows: [['1']] }],
            figureSummary: 'A western blot with two bands.',
          }),
        },
      }],
    });
    expect(vision).toEqual({
      text: 'Page text',
      tables: [expect.objectContaining({ caption: 'Table 1', headers: ['A'], rows: [['1']] })],
      figureSummary: 'A western blot with two bands.',
    });
  });
});

describe('document parser missing-key behavior', () => {
  const originalKey = process.env.NVIDIA_API_KEY;
  const originalKeys = process.env.NVIDIA_API_KEYS;
  const originalParse = process.env.NVIDIA_PARSE_MODEL;
  const originalVision = process.env.NVIDIA_VISION_MODEL;

  beforeEach(() => {
    delete process.env.NVIDIA_API_KEY;
    delete process.env.NVIDIA_API_KEYS;
    delete process.env.NVIDIA_PARSE_MODEL;
    delete process.env.NVIDIA_VISION_MODEL;
  });

  afterEach(() => {
    restoreEnv('NVIDIA_API_KEY', originalKey);
    restoreEnv('NVIDIA_API_KEYS', originalKeys);
    restoreEnv('NVIDIA_PARSE_MODEL', originalParse);
    restoreEnv('NVIDIA_VISION_MODEL', originalVision);
  });

  it('reports unavailable without calling NVIDIA when the key is unset', async () => {
    const fetchImpl = vi.fn();
    expect(hasDocumentParserKey()).toBe(false);
    const result = await parseDocument(
      { mimeType: 'image/png', bytes: PNG_BYTES },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(result).toMatchObject({
      ok: false,
      status: 503,
      unavailable: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns HTTP 503 from the API route when the key is unset', async () => {
    const req = new NextRequest('http://localhost/api/labs/parse-document', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mimeType: 'image/png', dataBase64: b64(PNG_BYTES) }),
    });
    const res = await POST(req);
    expect(res.status).toBe(503);
    const body = await res.json() as { ok: boolean; unavailable: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.unavailable).toBe(true);
    expect(body.error).toMatch(/NVIDIA_API_KEY/);
  });

  it('reads env-overridable model slugs', () => {
    expect(readParseModel()).toBe(DEFAULT_PARSE_MODEL);
    expect(readVisionModel()).toBe(DEFAULT_VISION_MODEL);
    process.env.NVIDIA_PARSE_MODEL = 'local/custom-parse';
    process.env.NVIDIA_VISION_MODEL = 'local/custom-vl';
    expect(readParseModel()).toBe('local/custom-parse');
    expect(readVisionModel()).toBe('local/custom-vl');
  });
});

describe('document parser orchestration', () => {
  const originalKey = process.env.NVIDIA_API_KEY;

  beforeEach(() => {
    process.env.NVIDIA_API_KEY = 'test-key-not-real';
  });

  afterEach(() => {
    restoreEnv('NVIDIA_API_KEY', originalKey);
  });

  it('merges parse text/tables with the vision figure summary', async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes('/parse')) {
        return Response.json({ content: PARSE_CONTENT, finish_reason: 'stop' });
      }
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              text: 'vision fallback',
              tables: [],
              figureSummary: 'Dose-response curve falling after 10 nM.',
            }),
          },
        }],
      });
    });

    const result = await parseDocument(
      { mimeType: 'image/png', bytes: PNG_BYTES },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toContain('Kinase assay results');
      expect(result.tables[0]?.headers).toEqual(['Compound', 'IC50']);
      expect(result.figureSummary).toContain('Dose-response');
      expect(result.models.parse).toBe(DEFAULT_PARSE_MODEL);
      expect(result.models.vision).toBe(DEFAULT_VISION_MODEL);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
