export const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "font-src 'self' https://cdn.jsdelivr.net data:",
  "img-src 'self' https: data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  'upgrade-insecure-requests',
].join('; ');

// 로컬 dev(localhost) 전용 CSP. Vite dev는 인라인 프리앰블/React Refresh와
// HMR 웹소켓(ws:)이 필요하고, upgrade-insecure-requests를 걸면 http dev 자산이
// https로 강제 업그레이드돼 로딩이 깨진다. 운영 도메인에서는 절대 쓰지 않는다.
export const DEV_CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "font-src 'self' https://cdn.jsdelivr.net data:",
  "img-src 'self' https: data:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

const LOCAL_DEV_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLocalDevHost(hostname: string): boolean {
  return LOCAL_DEV_HOSTS.has(hostname.toLowerCase());
}

// 시크릿 비교: 두 값을 항상 해시해 전체 바이트를 XOR하므로, 비교 시간이
// 시크릿 내용이나 일치하는 앞부분 길이에 따라 달라지지 않는다 (상수 시간 비교).
export async function secretsMatch(provided: string, expected: string): Promise<boolean> {
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([digest(provided), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function withSecurityHeaders(response: Response, options?: { dev?: boolean }): Response {
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', options?.dev ? DEV_CSP_POLICY : CSP_POLICY);
  if (!options?.dev) {
    headers.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  // 이 사이트의 리소스는 같은 출처에서만 불러올 수 있다 (다른 사이트의 페이지에 섞여 쓰이는 것 차단)
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('X-Permitted-Cross-Domain-Policies', 'none');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
