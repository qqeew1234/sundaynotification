import { sanitizeUrl } from './nexon.ts';
import type { SundayEventNotice } from './nexon.ts';

export const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
export const GEMINI_DEFAULT_MODEL = 'gemini-4-hydrogen';
export const GEMINI_FETCH_TIMEOUT_MS = 60_000;
export const GEMINI_IMAGE_HEAD_TIMEOUT_MS = 10_000;
export const SUMMARY_MAX_IMAGES = 5;
export const SUMMARY_MAX_CHARS = 300;
export const HIGHLIGHT_MAX_ITEMS = 5;
export const HIGHLIGHT_MAX_CHARS = 80;

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export interface GeminiConfig {
  apiKey: string;
  model?: string;
  fetchTimeoutMs?: number;
}

export interface SundaySummary {
  summary: string;
  highlights: string[];
}

export interface GeminiImagePart {
  type: 'image';
  uri: string;
  mime_type: string;
}

const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: '푸시 알림 본문에 쓸 핵심 요약 1~2문장. 제목과 이벤트 기간은 넣지 말 것.',
    },
    highlights: {
      type: 'array',
      items: { type: 'string' },
      description: '이미지에 실제로 보이는 혜택·보상·횟수·조건·주의사항 항목 목록 (최대 5개).',
    },
  },
  required: ['summary', 'highlights'],
} as const;

export function mimeTypeForImageUrl(url: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return null;
  }
  const dotIndex = pathname.lastIndexOf('.');
  if (dotIndex < 0) return null;
  return IMAGE_MIME_BY_EXTENSION[pathname.slice(dotIndex)] ?? null;
}

function clampText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveMimeTypeByHead(url: string, fetchImpl: typeof fetch): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(fetchImpl, url, { method: 'HEAD' }, GEMINI_IMAGE_HEAD_TIMEOUT_MS);
    if (!res.ok) return null;
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    return contentType && Object.values(IMAGE_MIME_BY_EXTENSION).includes(contentType) ? contentType : null;
  } catch {
    return null;
  }
}

export async function buildImageParts(
  imageUrls: string[],
  fetchImpl: typeof fetch = fetch,
  limit: number = SUMMARY_MAX_IMAGES
): Promise<GeminiImagePart[]> {
  const parts: GeminiImagePart[] = [];
  const seen = new Set<string>();
  for (const rawUrl of imageUrls) {
    if (parts.length >= limit) break;
    const uri = sanitizeUrl(rawUrl);
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    const mimeType = mimeTypeForImageUrl(uri) ?? (await resolveMimeTypeByHead(uri, fetchImpl));
    if (!mimeType) continue;
    parts.push({ type: 'image', uri, mime_type: mimeType });
  }
  return parts;
}

export function extractGeminiOutputText(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const record = payload as Record<string, unknown>;

  for (const field of ['output_text', 'outputText']) {
    const value = record[field];
    if (typeof value === 'string' && value.trim()) return value;
  }

  const stepsText: string[] = [];
  if (Array.isArray(record.steps)) {
    for (const step of record.steps) {
      if (!step || typeof step !== 'object') continue;
      const stepRecord = step as Record<string, unknown>;
      if (stepRecord.type !== 'model_output' || !Array.isArray(stepRecord.content)) continue;
      for (const content of stepRecord.content) {
        if (!content || typeof content !== 'object') continue;
        const contentRecord = content as Record<string, unknown>;
        if (contentRecord.type === 'text' && typeof contentRecord.text === 'string') {
          stepsText.push(contentRecord.text);
        }
      }
    }
  }
  if (stepsText.length > 0) return stepsText.join('');

  const candidatesText: string[] = [];
  if (Array.isArray(record.candidates)) {
    for (const candidate of record.candidates) {
      if (!candidate || typeof candidate !== 'object') continue;
      const content = (candidate as Record<string, unknown>).content;
      if (!content || typeof content !== 'object') continue;
      const parts = (content as Record<string, unknown>).parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        const text = (part as Record<string, unknown>).text;
        if (typeof text === 'string') candidatesText.push(text);
      }
    }
  }
  return candidatesText.join('');
}

export function parseGeminiSummary(rawText: string): SundaySummary | null {
  const text = rawText.trim();
  if (!text) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.summary !== 'string' || !record.summary.trim()) return null;

  const highlights: string[] = [];
  if (Array.isArray(record.highlights)) {
    for (const item of record.highlights) {
      if (typeof item !== 'string' || !item.trim()) continue;
      highlights.push(clampText(item, HIGHLIGHT_MAX_CHARS));
      if (highlights.length >= HIGHLIGHT_MAX_ITEMS) break;
    }
  }

  return { summary: clampText(record.summary, SUMMARY_MAX_CHARS), highlights };
}

function buildPrompt(notice: SundayEventNotice): string {
  return [
    '메이플스토리 썬데이 이벤트 공지 이미지에서 주요 내용만 추출해 주세요.',
    `제목: ${notice.title}`,
    `이벤트 기간: ${notice.startAt} ~ ${notice.endAt} (Nexon API 기준값이며 이미지 표기와 다르면 이 값을 우선하세요)`,
    '규칙:',
    '- 이미지에 실제로 보이는 혜택, 보상, 횟수, 조건, 주의사항만 적으세요. 보이지 않는 내용은 추측하지 마세요.',
    '- 숫자(횟수, 개수, 확률, 날짜)는 이미지의 표기를 그대로 정확히 쓰세요.',
    '- summary는 푸시 알림 본문용 핵심 요약으로 1~2문장, 제목과 기간은 반복하지 마세요.',
    '- highlights는 최대 5개 항목으로, 각 항목은 40자 이내로 쓰세요.',
  ].join('\n');
}

export async function summarizeSundayNotice(
  config: GeminiConfig | null | undefined,
  notice: SundayEventNotice,
  imageUrls: string[],
  fetchImpl: typeof fetch = fetch
): Promise<SundaySummary | null> {
  const apiKey = config?.apiKey?.trim();
  if (!apiKey) return null;

  try {
    const imageParts = await buildImageParts(imageUrls, fetchImpl);
    if (imageParts.length === 0) {
      console.warn(JSON.stringify({ message: 'gemini_summary_no_images', noticeId: notice.noticeId }));
      return null;
    }

    const body = {
      model: config?.model?.trim() || GEMINI_DEFAULT_MODEL,
      input: [{ type: 'text', text: buildPrompt(notice) }, ...imageParts],
      generation_config: { thinking_level: 'low' },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: SUMMARY_SCHEMA,
      },
    };

    // 503/429(과부하·속도 제한성 빠른 실패)는 짧은 백오프 후 1회 재시도한다.
    // 타임아웃 abort는 이미 예산을 소진했으므로 재시도하지 않고 상위로 넘긴다.
    let res: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await fetchWithTimeout(
        fetchImpl,
        GEMINI_INTERACTIONS_URL,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'Api-Revision': '2026-05-20',
          },
          body: JSON.stringify(body),
        },
        config?.fetchTimeoutMs ?? GEMINI_FETCH_TIMEOUT_MS
      );
      if (res.ok) break;
      const retryable = res.status === 503 || res.status === 429;
      console.error(
        JSON.stringify({
          message: 'gemini_summary_failed',
          noticeId: notice.noticeId,
          status: res.status,
          attempt: attempt + 1,
          retryable,
        })
      );
      if (!retryable || attempt === 1) return null;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (!res?.ok) return null;

    const payload: unknown = await res.json().catch(() => null);
    const summary = parseGeminiSummary(extractGeminiOutputText(payload));
    if (!summary) {
      console.error(JSON.stringify({ message: 'gemini_summary_parse_failed', noticeId: notice.noticeId }));
      return null;
    }

    console.log(
      JSON.stringify({
        message: 'gemini_summary_created',
        noticeId: notice.noticeId,
        imageCount: imageParts.length,
        highlightCount: summary.highlights.length,
      })
    );
    return summary;
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'gemini_summary_error',
        noticeId: notice.noticeId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  }
}
