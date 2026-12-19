// 이미지 파일 앞부분(시그니처·헤더)에서 가로·세로 크기를 읽는다. PNG·GIF·JPEG·WebP.
// 대표 이미지 크기를 미리 알면 <img>에 width/height 를 싣어 브라우저가 로드 전에 종횡비만큼
// 공간을 확보한다 (레이아스트 이동 방지). Cloudflare Image Resizing 같은 유료 기능 없이 쓸 수 있는 방법이다.

export interface ImageDimensions {
  width: number;
  height: number;
}

// 시그니처·헤더는 앞 64KB 안에 있으므로 그 이상은 받지 않는다.
export const IMAGE_PROBE_BYTES = 65_536;
const PROBE_TIMEOUT_MS = 10_000;
const MAX_IMAGE_EDGE = 100_000;
// 조회 대상은 넥슨 CDN으로 한정한다 (API 응답에 든 임의 주소를 러너가 조회하지 않게).
const PROBE_HOST_SUFFIXES = ['nexon.com'];

function valid(width: number, height: number): ImageDimensions | null {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    width <= MAX_IMAGE_EDGE && height <= MAX_IMAGE_EDGE
    ? { width, height }
    : null;
}

function u16le(b: Uint8Array, i: number): number {
  return (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
}

function u24le(b: Uint8Array, i: number): number {
  return (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8) | ((b[i + 2] ?? 0) << 16);
}

function u16be(b: Uint8Array, i: number): number {
  return ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
}

function u32be(b: Uint8Array, i: number): number {
  return (((b[i] ?? 0) * 0x1000000) | ((b[i + 1] ?? 0) << 16) | ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0)) >>> 0;
}

function ascii(b: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(b[offset + i] ?? 0);
  return out;
}

export function parseImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const b = bytes;
  // PNG: 시그니처 8바이트 뒤 IHDR 청크의 폭·높이 (빅엔디안)
  if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === 'PNG') {
    return valid(u32be(b, 16), u32be(b, 20));
  }
  // GIF: 논리 화면 크기 (리틀엔디안)
  if (b.length >= 10 && ascii(b, 0, 4) === 'GIF8') {
    return valid(u16le(b, 6), u16le(b, 8));
  }
  // JPEG: SOF(프레임 헤더) 마커까지 순회. 세로가 먼저, 가로가 나중이다.
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 <= b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1];
      if (marker === 0xff) {
        i++;
        continue;
      }
      // 단독 마커(SOI, RSTn, TEM)는 길이 필드가 없다.
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const isStartOfFrame =
        marker !== undefined && marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isStartOfFrame) return valid(u16be(b, i + 7), u16be(b, i + 5));
      const length = u16be(b, i + 2);
      if (length < 2) break;
      i += 2 + length;
    }
    return null;
  }
  // WebP: RIFF 컨테이너. VP8(손실), VP8L(무손실), VP8X(확장) 세 형식의 캔버스 크기
  if (b.length >= 30 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') {
    const kind = ascii(b, 12, 4);
    if (kind === 'VP8 ') return valid(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
    if (kind === 'VP8L') {
      const bits = u24le(b, 21) | ((b[24] ?? 0) << 24);
      return valid((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (kind === 'VP8X') return valid(u24le(b, 24) + 1, u24le(b, 27) + 1);
  }
  return null;
}

export function isProbeableImageUrl(imageUrl: string): boolean {
  try {
    const parsed = new URL(imageUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return PROBE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

// 대표 이미지 앞부분만 Range 로 받아 크기를 구한다. 실패는 조용히 null (동기화를 막지 않는다).
// 스케줄 러너 전용이며, Worker 런타임(방문자 요청)에서는 호출하지 않는다.
export async function probeImageDimensions(
  imageUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = PROBE_TIMEOUT_MS
): Promise<ImageDimensions | null> {
  if (!isProbeableImageUrl(imageUrl)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(imageUrl, {
      headers: { range: `bytes=0-${IMAGE_PROBE_BYTES - 1}`, accept: 'image/*' },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    while (received < IMAGE_PROBE_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      received += value.byteLength;
    }
    // 원본 서버가 Range 를 무시하고 전체를 보내면 남은 본문은 닫아 버린다.
    await reader.cancel().catch(() => {});
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk.subarray(0, Math.min(chunk.byteLength, received - offset)), offset);
      offset += chunk.byteLength;
    }
    return parseImageDimensions(bytes);
  } catch (err) {
    console.warn(
      JSON.stringify({
        message: 'nexon_image_probe_failed',
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}
