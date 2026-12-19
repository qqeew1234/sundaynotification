import { sanitizeUrl } from './nexon.ts';
import type { SundayEventNotice } from './nexon.ts';

export const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
export const GEMINI_DEFAULT_MODEL = 'gemini-helium';
// 무료 티어(Free tier)에서 호출 가능한 모델만 설정해야 한다 (gemini-4-neon, gemini-4-carbon 등 유료 전용 모델 제외).
// 모델 한도(쿼터/레이트리밋) 메시지를 받으면 바로 다음 모델로 폴백한다.
// 인증/권한 오류(401/403)는 재시도·폴백 없이 즉시 실패하고, 그 외 비재시도 4xx(400/404 등)는
// 같은 모델 재시도 없이 바로 다음 모델로 폴백한다.
// 일시 오류(408·5xx·타임아웃·네트워크·파싱 실패)도 같은 모델에서 재시도까지 모두 실패하면 다음 모델로 넘어간다.
// GEMINI_MODEL로 시작 모델을 바꾸면(무료 티어 가능 모델만 지정) 그 모델부터 체인 끝까지 시도한다.
export const GEMINI_MODEL_CHAIN = [
  GEMINI_DEFAULT_MODEL,
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
] as const;
export const GEMINI_FETCH_TIMEOUT_MS = 60_000;
export const GEMINI_IMAGE_HEAD_TIMEOUT_MS = 10_000;
// 모델 한도 외 오류(5xx, 타임아웃, 네트워크, 파싱 실패)는 모델별로 10초 간격으로 3회 재시도한다.
export const GEMINI_OTHER_ERROR_RETRIES = 3;
export const GEMINI_RETRY_DELAY_MS = 10_000;
export const SUMMARY_MAX_IMAGES = 5;
export const SUMMARY_MAX_CHARS = 300;
export const HIGHLIGHT_MAX_ITEMS = 5;
export const HIGHLIGHT_MAX_CHARS = 80;

const GEMINI_MODEL_LIMIT_PATTERN =
  /RESOURCE_EXHAUSTED|QUOTA_EXCEEDED|RATE_LIMIT_EXCEEDED|resource has been exhausted|\bquota\b|rate[\s_-]*limit|too many requests|(?:daily|usage|request|model)\s+limit|한도|할당량/i;

export function isGeminiModelLimitResponse(status: number, bodyText = ''): boolean {
  if (status === 429) return true;
  return GEMINI_MODEL_LIMIT_PATTERN.test(bodyText);
}

export function geminiModelCandidates(config?: GeminiConfig | null): string[] {
  const primary = config?.model?.trim() || GEMINI_DEFAULT_MODEL;
  const chain: readonly string[] = GEMINI_MODEL_CHAIN;
  const index = chain.indexOf(primary);
  return index >= 0 ? [...chain.slice(index)] : [primary, ...chain];
}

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
  // 테스트/운영 조정용. 미지정 시 GEMINI_RETRY_DELAY_MS(10초).
  retryDelayMs?: number;
}

export interface SundaySummary {
  summary: string;
  highlights: string[];
}

export interface SundaySummaryWithModel extends SundaySummary {
  model: string;
}

export type GeminiSummaryFailureCode =
  | 'missing_api_key'
  | 'no_images'
  | 'model_limit_exhausted'
  | 'http_error'
  | 'timeout'
  | 'network_error'
  | 'parse_failed'
  | 'unexpected_error';

export interface GeminiSummaryFailure {
  code: GeminiSummaryFailureCode;
  // GitHub Actions 실패 요약·KV lastError에 그대로 실을 사람이 읽을 수 있는 원인.
  message: string;
  model?: string;
  status?: number;
  attempts?: number;
  modelsTried?: string[];
  detail?: string;
}

export interface GeminiSummaryOutcome {
  summary: SundaySummaryWithModel | null;
  failure: GeminiSummaryFailure | null;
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

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 여러 모델을 거쳐 실패했으면 어떤 모델들을 시도했는지 메시지 끝에 붙인다.
function withModelsTried(message: string, modelsTried: readonly string[]): string {
  return modelsTried.length > 1 ? `${message} (시도한 모델: ${modelsTried.join(', ')})` : message;
}

export async function summarizeSundayNoticeWithDiagnostics(
  config: GeminiConfig | null | undefined,
  notice: SundayEventNotice,
  imageUrls: string[],
  fetchImpl: typeof fetch = fetch
): Promise<GeminiSummaryOutcome> {
  const apiKey = config?.apiKey?.trim();
  if (!apiKey) {
    return {
      summary: null,
      failure: { code: 'missing_api_key', message: 'GEMINI_API_KEY가 설정되지 않았습니다.' },
    };
  }

  try {
    const imageParts = await buildImageParts(imageUrls, fetchImpl);
    if (imageParts.length === 0) {
      console.warn(JSON.stringify({ message: 'gemini_summary_no_images', noticeId: notice.noticeId }));
      return {
        summary: null,
        failure: { code: 'no_images', message: '요약에 사용할 수 있는 공지 이미지가 없습니다.' },
      };
    }

    const input = [{ type: 'text', text: buildPrompt(notice) }, ...imageParts];
    const models = geminiModelCandidates(config);
    const retryDelayMs = config?.retryDelayMs ?? GEMINI_RETRY_DELAY_MS;
    const maxAttempts = GEMINI_OTHER_ERROR_RETRIES + 1;
    const limitedModels: Array<{ model: string; status: number }> = [];
    let lastLimit: { model: string; status: number; detail: string } | null = null;
    // 한도 외 오류로 재시도까지 모두 실패한 모델들. 모든 모델이 끝난 뒤 사유를 합쳐 돌려준다.
    const failedModels: Array<{ model: string; code: GeminiSummaryFailureCode; status?: number }> = [];
    let lastFailure: GeminiSummaryFailure | null = null;
    const modelsTried: string[] = [];

    for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
      const model = models[modelIndex]!;
      const nextModel = models[modelIndex + 1] ?? null;
      lastFailure = null;
      modelsTried.push(model);
      const body = {
        model,
        input,
        generation_config: { thinking_level: 'low' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: SUMMARY_SCHEMA,
        },
      };

      // 모델 한도 메시지는 즉시 다음 모델로 폴백한다.
      // 그 외 오류(5xx, 타임아웃, 네트워크, 파싱 실패)는 10초 간격으로 3회 재시도하고,
      // 그래도 실패하면 다음 모델로 넘어간다 (모델별로 최대 4회).
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const willRetry = attempt < maxAttempts;
        let res: Response;
        try {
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
        } catch (err) {
          const errorText = err instanceof Error ? err.message : String(err);
          const isTimeout = /abort|timeout|timed out/i.test(errorText);
          console.error(
            JSON.stringify({
              message: 'gemini_summary_error',
              noticeId: notice.noticeId,
              model,
              attempt,
              willRetry,
              error: errorText,
            })
          );
          if (!willRetry) {
            const code = isTimeout ? 'timeout' : 'network_error';
            failedModels.push({ model, code });
            lastFailure = {
              code,
              model,
              attempts: attempt,
              modelsTried: [...modelsTried],
              message: withModelsTried(
                isTimeout
                  ? `${model} 요청 타임아웃 (${attempt}회 시도): ${errorText}`
                  : `${model} 네트워크 오류 (${attempt}회 시도): ${errorText}`,
                modelsTried
              ),
            };
            break;
          }
          await waitMs(retryDelayMs);
          continue;
        }

        if (res.ok) {
          const payload: unknown = await res.json().catch(() => null);
          const summary = parseGeminiSummary(extractGeminiOutputText(payload));
          if (!summary) {
            console.error(
              JSON.stringify({
                message: 'gemini_summary_parse_failed',
                noticeId: notice.noticeId,
                model,
                attempt,
                willRetry,
              })
            );
            if (!willRetry) {
              failedModels.push({ model, code: 'parse_failed' });
              lastFailure = {
                code: 'parse_failed',
                model,
                attempts: attempt,
                modelsTried: [...modelsTried],
                message: withModelsTried(
                  `${model} 응답에서 요약 JSON을 해석하지 못했습니다 (${attempt}회 시도).`,
                  modelsTried
                ),
              };
              break;
            }
            await waitMs(retryDelayMs);
            continue;
          }

          console.log(
            JSON.stringify({
              message: 'gemini_summary_created',
              noticeId: notice.noticeId,
              model,
              imageCount: imageParts.length,
              highlightCount: summary.highlights.length,
            })
          );
          return { summary: { ...summary, model }, failure: null };
        }

        const rawDetail = await res.text().catch(() => '');
        const detail = rawDetail.replace(/\s+/g, ' ').trim().slice(0, 300);
        if (isGeminiModelLimitResponse(res.status, rawDetail)) {
          console.error(
            JSON.stringify({
              message: 'gemini_summary_model_limit',
              noticeId: notice.noticeId,
              model,
              status: res.status,
              nextModel,
              detail,
            })
          );
          lastLimit = { model, status: res.status, detail };
          limitedModels.push({ model, status: res.status });
          break;
        }

        // 401/403(인증·권한)은 다른 모델로 넘어가도 해결되지 않으므로 재시도·폴백 없이 즉시 실패한다.
        // 400/404 등 그 외 비재시도 4xx(408 제외)는 같은 모델 재시도 없이 즉시 다음 모델로 폴백한다.
        const isAuthError = res.status === 401 || res.status === 403;
        const isNonRetryableClientError =
          res.status >= 400 && res.status < 500 && res.status !== 408;
        const shouldRetryHttp = !isNonRetryableClientError && willRetry;
        console.error(
          JSON.stringify({
            message: 'gemini_summary_failed',
            noticeId: notice.noticeId,
            model,
            status: res.status,
            attempt,
            willRetry: shouldRetryHttp,
            detail,
          })
        );
        if (isAuthError) {
          return {
            summary: null,
            failure: {
              code: 'http_error',
              model,
              status: res.status,
              attempts: attempt,
              modelsTried: [...modelsTried],
              detail,
              message: withModelsTried(
                `${model} 인증/권한 오류 (HTTP ${res.status}, ${attempt}회 시도)${detail ? `: ${detail}` : ''}`,
                modelsTried
              ),
            },
          };
        }
        if (!shouldRetryHttp) {
          failedModels.push({ model, code: 'http_error', status: res.status });
          lastFailure = {
            code: 'http_error',
            model,
            status: res.status,
            attempts: attempt,
            modelsTried: [...modelsTried],
            detail,
            message: withModelsTried(
              `${model} 요청 실패 (HTTP ${res.status}, ${attempt}회 시도)${detail ? `: ${detail}` : ''}`,
              modelsTried
            ),
          };
          break;
        }
        await waitMs(retryDelayMs);
      }

      if (lastFailure && nextModel) {
        console.error(
          JSON.stringify({
            message: 'gemini_summary_model_fallback',
            noticeId: notice.noticeId,
            model,
            nextModel,
            code: lastFailure.code,
            status: lastFailure.status,
          })
        );
      }
    }

    if (limitedModels.length === 0 && lastFailure) {
      return { summary: null, failure: lastFailure };
    }

    const triedSummary = limitedModels.map((item) => `${item.model}=${item.status}`).join(', ');
    const failedSummary = failedModels
      .map((item) => `${item.model}(${item.code}${item.status ? ` ${item.status}` : ''})`)
      .join(', ');
    const lastDetailValue = lastFailure?.detail ?? lastLimit?.detail;
    const lastDetail = lastDetailValue ? ` 마지막 응답: ${lastDetailValue}` : '';
    return {
      summary: null,
      failure: lastFailure
        ? {
            code: lastFailure.code,
            model: lastFailure.model,
            status: lastFailure.status,
            attempts: lastFailure.attempts,
            detail: lastFailure.detail,
            modelsTried: [...modelsTried],
            message: `모든 Gemini 모델이 실패했습니다 (한도/할당량 초과: ${triedSummary} / 오류: ${failedSummary}).${lastDetail}`,
          }
        : {
            code: 'model_limit_exhausted',
            model: lastLimit?.model,
            status: lastLimit?.status,
            detail: lastLimit?.detail,
            modelsTried: [...modelsTried],
            // 앞선 모델이 한도 외 오류로 실패한 경우에만 그 사실을 함께 적는다.
            message: failedSummary
              ? `모든 Gemini 모델이 실패했습니다 (한도/할당량 초과: ${triedSummary} / 오류: ${failedSummary}).${lastDetail}`
              : `모든 Gemini 모델이 한도/할당량 초과로 실패했습니다 (${triedSummary}).${lastDetail}`,
          },
    };
  } catch (err) {
    const errorText = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        message: 'gemini_summary_error',
        noticeId: notice.noticeId,
        error: errorText,
      })
    );
    return {
      summary: null,
      failure: { code: 'unexpected_error', message: `Gemini 요약 처리 중 예외: ${errorText}` },
    };
  }
}

export async function summarizeSundayNotice(
  config: GeminiConfig | null | undefined,
  notice: SundayEventNotice,
  imageUrls: string[],
  fetchImpl: typeof fetch = fetch
): Promise<SundaySummaryWithModel | null> {
  const outcome = await summarizeSundayNoticeWithDiagnostics(config, notice, imageUrls, fetchImpl);
  return outcome.summary;
}
