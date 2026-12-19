import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createHandler } from '../worker/handler.ts';
import type { WorkerEnv } from '../worker/handler.ts';
import { withLeadImageSize } from '../worker/nexon.ts';
import {
  ARCHIVE_PREFIX,
  getArchivedNotice,
  listArchivedNotices,
  refreshDueArchivedNotices,
  saveArchivedNotice,
} from '../worker/archive.ts';
import type { ArchiveKv, ArchivedSundayEvent } from '../worker/archive.ts';
import { CSP_POLICY, DEV_CSP_POLICY, isLocalDevHost, secretsMatch } from '../worker/security.ts';
import {
  DEFAULT_MAX_PUSH_SUBSCRIPTIONS,
  DEFAULT_PUSH_SERVICE_HOSTS,
  PUSH_SUB_COUNT_KEY,
  deleteSubscription,
  isAllowedPushServiceEndpoint,
  isBlockedIpAddress,
  isValidPushEndpoint,
  resolveAllowedPushHosts,
  resolveMaxSubscriptions,
  saveSubscription,
  validatePushSubscription,
} from '../worker/push.ts';
import type { StoredPushSubscription } from '../worker/push.ts';
import { unsubscribeEverywhere } from '../src/push-unsubscribe.ts';
import {
  applyMeta,
  applyOgTagsViaRewriter,
  ogTagsForPage,
  pageMetadata,
  renderSeoData,
  sundayTitle,
} from '../worker/seo.ts';
import { KV_CACHE_KEY, aiSummaryCacheKey, isSyncStale, readCachedSundayEvent } from '../worker/sync.ts';
import { buildShareText, shareUrlForNotice } from '../src/share.ts';
import { PRIVACY_CONTACT_EMAIL } from '../src/privacy.ts';
import type { SundayEventNotice } from '../worker/nexon.ts';
import { noticeHash } from '../worker/change.ts';
import { isIosNonStandaloneDevice } from '../src/ios-install.ts';
import {
  isAndroidMobileBrowserDevice,
  isStandaloneDisplay,
  resolvePwaInstallAction,
  resolvePwaInstallAvailability,
} from '../src/pwa-install.ts';
import { nextHeaderVisible } from '../src/scroll-progress.ts';
import { isBackdropClick, nextTrapFocus } from '../src/modal-focus.ts';
import type { FocusTarget } from '../src/modal-focus.ts';
import { getEventBadgeState, getEventEndMs, parseKstDateTime } from '../src/event-status.ts';
import { extractBundleAssetPath } from '../src/site-update.ts';
import type { InitialPage } from '../src/page-types.ts';

const now = new Date('2026-05-25T01:00:00+09:00');
const day = 24 * 60 * 60 * 1000;

function createMockKv(initial: Record<string, unknown> = {}): ArchiveKv {
  const map = new Map<string, string>(
    Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)])
  );
  return {
    async get<T>(key: string): Promise<T | null> {
      const raw = map.get(key);
      return raw ? (JSON.parse(raw) as T) : null;
    },
    async put(key: string, value: string): Promise<void> {
      map.set(key, value);
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
    async list(options?: { prefix?: string; cursor?: string }) {
      const prefix = options?.prefix ?? '';
      const keys = Array.from(map.keys())
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

function sampleNotice(id = 1421, title = '[썬데이 메이플] 테스트', summary?: string): SundayEventNotice {
  return {
    noticeId: id,
    title,
    url: 'https://maplestory.nexon.com/News/Event/1421',
    imageUrl: 'https://cdn.example.com/sunday.png',
    startAt: '2026-05-24 10:00',
    endAt: '2026-05-24 23:59',
    dateEventEnd: '2026-05-24T23:59:00+09:00',
    contentsHtml: '<p>공지 내용</p><img src="https://cdn.example.com/sunday.png">',
    ...(summary !== undefined ? { summary } : {}),
  };
}

const SHELL = [
  '<!doctype html><html lang="ko"><head>',
  '<title>기본 제목</title>',
  '<meta name="description" content="기본 설명" />',
  '<link rel="canonical" href="https://sundaynotification.yunyun.page/" />',
  '<meta property="og:url" content="https://sundaynotification.yunyun.page/" />',
  '<meta property="og:title" content="기본 제목" />',
  '<meta property="og:description" content="기본 설명" />',
  '<meta property="og:image" content="https://sundaynotification.yunyun.page/favicon.png" />',
  '<meta property="og:image:alt" content="일요일 요정 로고" />',
  '<meta property="og:site_name" content="일요일 요정" />',
  '<meta name="twitter:card" content="summary" />',
  '<meta name="twitter:title" content="기본 제목" />',
  '<meta name="twitter:description" content="기본 설명" />',
  '<meta name="twitter:image" content="https://sundaynotification.yunyun.page/favicon.png" />',
  '<meta name="twitter:image:alt" content="일요일 요정 로고" />',
  '</head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
].join('');

// 실제 index.ts 의 렌더러와 동일한 메타/초기데이터 주입을 흉내낸 스텁 (React SSR 본문은 kind 마커로 대체)
function stubRenderPage(_request: Request, _env: WorkerEnv, page: InitialPage, status = 200): Promise<Response> {
  const initialJson = JSON.stringify(page).replace(/</g, '\\u003c').replace(/&/g, '\\u0026');
  const body = applyMeta(SHELL, page).replace(
    '<div id="root"></div>',
    `<div id="root" data-server-rendered="true" data-page-kind="${page.kind}"></div>`
  ).replace('</body>', `<script type="application/json" id="initial-page">${initialJson}</script></body>`);
  return Promise.resolve(new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
}

function createEnv(kv: ArchiveKv, extra: Record<string, string> = {}): WorkerEnv {
  return {
    SUNDAY_KV: kv,
    ASSETS: {
      fetch: async () => new Response(SHELL, { headers: { 'Content-Type': 'text/html' } }),
    },
    ...extra,
  };
}

function createApp(kv: ArchiveKv, extra: Record<string, string> = {}) {
  const handler = createHandler({ renderPage: stubRenderPage });
  const env = createEnv(kv, extra);
  return (path: string, init?: RequestInit) =>
    handler.fetch(new Request(`https://sundaynotification.yunyun.page${path}`, init), env);
}

const ORIGIN = { Origin: 'https://sundaynotification.yunyun.page' };

// ---------- archive.ts ----------

test('saveArchivedNotice: 더 오래된 fetchedAt 은 기존 레코드를 덮어쓰지 않음', async () => {
  const kv = createMockKv();
  await saveArchivedNotice(kv, sampleNotice(1, '최신 제목'), now);
  await saveArchivedNotice(kv, sampleNotice(1, '구 제목'), new Date(now.getTime() - day));
  const record = await getArchivedNotice(kv, 1, now);
  assert.equal(record?.notice.title, '최신 제목');
});

test('saveArchivedNotice: 응답 조립용 summary는 저장하지 않음', async () => {
  const kv = createMockKv();
  await saveArchivedNotice(kv, sampleNotice(3, '요약 포함 공지', '저장되면 안 되는 요약'), now);
  const record = await getArchivedNotice(kv, 3, now);
  assert.equal(record?.notice.summary, undefined);
});

test('listArchivedNotices: 30일 초과 레코드 삭제 및 제외, 최신 종료일 순 정렬', async () => {
  const kv = createMockKv();
  await saveArchivedNotice(kv, sampleNotice(1), new Date(now.getTime() - 31 * day));
  await saveArchivedNotice(kv, { ...sampleNotice(2), dateEventEnd: '2026-05-20T23:59:00+09:00' }, new Date(now.getTime() - 2 * day));
  await saveArchivedNotice(kv, { ...sampleNotice(3), dateEventEnd: '2026-05-24T23:59:00+09:00' }, new Date(now.getTime() - day));

  const records = await listArchivedNotices(kv, now);
  assert.deepEqual(records.map((r) => r.notice.noticeId), [3, 2]);
  assert.equal(await kv.get(`${ARCHIVE_PREFIX}1`, 'json'), null);
  assert.equal(await getArchivedNotice(kv, 1, now), null);
});

test('refreshDueArchivedNotices: 신선한 레코드는 Nexon 재조회 없이 유지', async () => {
  const kv = createMockKv();
  await saveArchivedNotice(kv, sampleNotice(5), now);
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return Response.json({ contents: '<p>갱신</p>' });
  }) as typeof fetch;
  await refreshDueArchivedNotices(kv, 'k', now, fetchImpl);
  assert.equal(calls, 0);
});

test('refreshDueArchivedNotices: 25일 경과 레코드 상세 갱신 및 refreshedAt 전진', async () => {
  const kv = createMockKv();
  await saveArchivedNotice(kv, sampleNotice(6, '구 제목'), new Date(now.getTime() - 26 * day));
  const fetchImpl = (async () =>
    Response.json({ title: '신 제목', contents: '<p>새 내용</p><img src="https://cdn.example.com/new.png">' })) as typeof fetch;
  await refreshDueArchivedNotices(kv, 'k', now, fetchImpl);
  const record = await kv.get<ArchivedSundayEvent>(`${ARCHIVE_PREFIX}6`, 'json');
  assert.equal(record?.notice.title, '신 제목');
  assert.equal(record?.notice.imageUrl, 'https://cdn.example.com/new.png');
  assert.equal(record?.refreshedAt, now.toISOString());
});

test('refreshDueArchivedNotices: 전역 실행일 게이트가 남아 있어도(중간 종료 잔재) 미시도 공지는 처리', async () => {
  const kv = createMockKv({
    'sunday:archive-refresh-state:v1': { date: now.toISOString().slice(0, 10) },
  });
  await saveArchivedNotice(kv, sampleNotice(8, '구 제목'), new Date(now.getTime() - 26 * day));
  const fetchImpl = (async () =>
    Response.json({ title: '신 제목', contents: '<p>새 내용</p><img src="https://cdn.example.com/new.png">' })) as typeof fetch;
  await refreshDueArchivedNotices(kv, 'k', now, fetchImpl);
  const record = await kv.get<ArchivedSundayEvent>(`${ARCHIVE_PREFIX}8`, 'json');
  assert.equal(record?.notice.title, '신 제목');
});

// ---------- sync.ts 캐시 스키마 ----------

test('readCachedSundayEvent: 형식이 깨진 캐시 공지는 null 반환(재동기화 유도)', async () => {
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: now.toISOString(), notice: { noticeId: 'bad', title: 1 } },
  });
  assert.equal(await readCachedSundayEvent(kv), null);

  const good = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: now.toISOString(), notice: sampleNotice(7) },
  });
  assert.equal((await readCachedSundayEvent(good))?.notice?.noticeId, 7);
});

// ---------- ios-install.ts (푸시 안내 노출 판정) ----------

test('isIosNonStandaloneDevice: iOS 탭=true, 설치된 웹앱=false, iPadOS 데스크톱 UA 처리', () => {
  const iphoneSafari =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const ipadOsDesktopSafari =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
  const windowsChrome =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
  const androidChrome =
    'Mozilla/5.0 (Linux; Android 14; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

  assert.equal(isIosNonStandaloneDevice(iphoneSafari, 5, false), true);
  assert.equal(isIosNonStandaloneDevice(iphoneSafari, 5, true), false);
  // iPadOS: Macintosh UA + 터치 → 탭 상태, standalone이면 설치된 웹앱
  assert.equal(isIosNonStandaloneDevice(ipadOsDesktopSafari, 5, false), true);
  assert.equal(isIosNonStandaloneDevice(ipadOsDesktopSafari, 5, true), false);
  // 실제 Mac은 터치 포인트가 없음
  assert.equal(isIosNonStandaloneDevice(ipadOsDesktopSafari, 0, false), false);
  assert.equal(isIosNonStandaloneDevice(windowsChrome, 10, false), false);
  assert.equal(isIosNonStandaloneDevice(androidChrome, 5, false), false);
});

test('resolvePwaInstallAvailability: standalone 숨김, Chromium 우선, iOS, Android fallback, 그 외 숨김', () => {
  assert.equal(isStandaloneDisplay(true, undefined), true);
  assert.equal(isStandaloneDisplay(false, true), true);
  assert.equal(isStandaloneDisplay(false, false), false);
  assert.equal(isStandaloneDisplay(false, undefined), false);

  const base = { isStandalone: false, isIosNonStandalone: false, isAndroidMobileBrowser: false, hasDeferredPrompt: false };

  // 이미 PWA로 실행 중이면 설치 수단이 있어도 숨긴다
  assert.equal(
    resolvePwaInstallAvailability({ ...base, isStandalone: true, isIosNonStandalone: true, isAndroidMobileBrowser: true, hasDeferredPrompt: true }),
    'hidden'
  );
  assert.equal(
    resolvePwaInstallAvailability({ ...base, hasDeferredPrompt: true }),
    'chromium'
  );
  assert.equal(
    resolvePwaInstallAvailability({ ...base, isIosNonStandalone: true }),
    'ios'
  );
  // Chromium 프롬프트가 있으면 iOS 안내보다 우선한다
  assert.equal(
    resolvePwaInstallAvailability({ ...base, isIosNonStandalone: true, hasDeferredPrompt: true }),
    'chromium'
  );
  // Android 모바일은 프롬프트가 아직 없어도 fallback으로 버튼을 노출한다
  assert.equal(
    resolvePwaInstallAvailability({ ...base, isAndroidMobileBrowser: true }),
    'fallback'
  );
  // 프롬프트가 도착하면 fallback보다 네이티브 프롬프트가 우선한다
  assert.equal(
    resolvePwaInstallAvailability({ ...base, isAndroidMobileBrowser: true, hasDeferredPrompt: true }),
    'chromium'
  );
  assert.equal(resolvePwaInstallAvailability(base), 'hidden');
});

test('isAndroidMobileBrowserDevice: Android 크롬/삼성 인터넷 판정, 데스크탑·iOS·웹뷰 제외', () => {
  const androidChrome =
    'Mozilla/5.0 (Linux; Android 14; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
  const samsungInternet =
    'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0 Mobile Safari/537.36';
  const androidWebView =
    'Mozilla/5.0 (Linux; Android 14; SM-G991B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36';
  const windowsChrome =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
  const iphoneSafari =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

  assert.equal(isAndroidMobileBrowserDevice(androidChrome), true);
  assert.equal(isAndroidMobileBrowserDevice(samsungInternet), true);
  assert.equal(isAndroidMobileBrowserDevice(androidWebView), false);
  assert.equal(isAndroidMobileBrowserDevice(windowsChrome), false);
  assert.equal(isAndroidMobileBrowserDevice(iphoneSafari), false);
});

test('resolvePwaInstallAction: 캡처된 프롬프트가 안내 모달보다 우선, 없으면 navigator.install', () => {
  const base = {
    isStandalone: false,
    isIosNonStandalone: false,
    isAndroidMobileBrowser: false,
    hasDeferredPrompt: false,
    hasNavigatorInstall: false,
  };

  assert.equal(resolvePwaInstallAction({ ...base, isStandalone: true, hasDeferredPrompt: true }), 'none');
  assert.equal(resolvePwaInstallAction({ ...base, isIosNonStandalone: true, hasDeferredPrompt: true }), 'ios-guide');
  // 핵심: Android에서 이벤트를 캡처했으면 수동 안내가 아니라 네이티브 prompt()가 먼저다
  assert.equal(
    resolvePwaInstallAction({ ...base, isAndroidMobileBrowser: true, hasDeferredPrompt: true, hasNavigatorInstall: true }),
    'native-prompt'
  );
  // 이벤트가 아직 없으면 navigator.install()을 먼저 시도하고, 그것도 없으면 안내 모달이다
  assert.equal(
    resolvePwaInstallAction({ ...base, isAndroidMobileBrowser: true, hasNavigatorInstall: true }),
    'navigator-install'
  );
  assert.equal(
    resolvePwaInstallAction({ ...base, isAndroidMobileBrowser: true }),
    'android-guide'
  );
  assert.equal(resolvePwaInstallAction(base), 'none');
});

test('manifest icons: purpose any 192x192·512x512가 명시돼 있고 maskable도 포함됨', async () => {
  const raw = await readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8');
  const manifest = JSON.parse(raw) as { id?: string; icons: { sizes: string; purpose?: string }[] };
  // navigator.install() 무인자 호출이 현재 문서를 찾을 수 있도록 id를 둔다
  assert.equal(manifest.id, '/');
  const hasAny = (sizes: string) =>
    manifest.icons.some(
      (icon) => icon.sizes === sizes && (icon.purpose ?? 'any').split(/\s+/).includes('any')
    );
  assert.equal(hasAny('192x192'), true);
  assert.equal(hasAny('512x512'), true);
  // purpose any 항목이 명시돼 있어야 엄격한 모바일 파서에서도 설치 판정에 잡힌다
  assert.ok(manifest.icons.some((icon) => icon.purpose === 'any' && icon.sizes === '192x192'));
  assert.ok(manifest.icons.some((icon) => icon.purpose === 'any' && icon.sizes === '512x512'));
  assert.ok(manifest.icons.some((icon) => (icon.purpose ?? '').includes('maskable')));
});

test('sw.js: fetch 이벤트 리스너 존재 (모바일 브라우저 설치 판정)', async () => {
  const sw = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /addEventListener\('fetch'/);
});

test('설치 안내 모달 문구: iOS 3단계·하단 문구와 Android 앱 실행 중심 3단계로 분리됨', async () => {
  const modal = await readFile(new URL('../src/components/InstallGuideModal.tsx', import.meta.url), 'utf8');

  // iOS: Safari·Chrome 공통 3단계
  assert.match(modal, /공유 버튼 누르기/);
  assert.match(modal, /Safari는 화면 아래\(또는 위\) 툴바, Chrome은 주소창 오른쪽의 공유 아이콘을 눌러요\./);
  assert.match(modal, /'홈 화면에 추가' 선택/);
  assert.match(modal, /메뉴를 내려 '홈 화면에 추가'를 누른 뒤 오른쪽 위 '추가'를 눌러요\./);
  assert.match(modal, /홈 화면의 '일요일 요정' 앱으로 열어 알림 켜기/);
  assert.match(modal, /추가된 앱을 실행해 종 버튼을 켜면 알림을 받아요\./);
  // iOS 하단 문구는 유지된다
  assert.match(modal, /아이폰\/아이패드는 브라우저 탭에서 알림이 오지 않아요\. 홈 화면에 추가한 앱으로 열어 알림을 켜 주세요\./);

  // Android: 3단계는 앱 실행 편의성 중심, iOS 전용 하단 문구는 Android에 붙지 않는다
  assert.match(modal, /홈 화면에 추가된 '일요일 요정' 앱으로 바로 열기/);
  assert.doesNotMatch(modal, /브라우저 탭에서는 알림이 오지 않아요\. 설치된 앱으로 실행해 종 버튼을 켜 주세요\./);
});

test('nextTrapFocus: 모달 안 Tab 순환 — 가장자리에서 반대 끝으로, 가운데서는 브라우저 기본 동작', () => {
  const container = {} as FocusTarget;
  const first = {} as FocusTarget;
  const middle = {} as FocusTarget;
  const last = {} as FocusTarget;
  const list = [first, middle, last];
  assert.equal(nextTrapFocus(list, last, container, false), first); // 마지막에서 Tab → 첫 요소
  assert.equal(nextTrapFocus(list, first, container, true), last); // 첫 요소에서 Shift+Tab → 마지막
  assert.equal(nextTrapFocus(list, middle, container, false), null); // 가운데 이동은 기본 동작에 맡긴다
  assert.equal(nextTrapFocus(list, middle, container, true), null);
  assert.equal(nextTrapFocus(list, container, container, false), first); // 모달 자체에 포커스가 있을 때
  assert.equal(nextTrapFocus(list, null, container, true), null);
  assert.equal(nextTrapFocus([], null, container, false), container); // 포커스 가능 요소가 없으면 모달 자체
  assert.equal(isBackdropClick(container, container), true);
  assert.equal(isBackdropClick(middle, container), false);
  assert.equal(isBackdropClick(null, container), false);
});

test('모달 포커스 관리: 두 모달 모두 네이티브 <dialog> + 공용 훅을 쓰고 자체 Escape 리스너가 없다', async () => {
  const header = await readFile(new URL('../src/components/Header.tsx', import.meta.url), 'utf8');
  const modal = await readFile(new URL('../src/components/InstallGuideModal.tsx', import.meta.url), 'utf8');
  for (const [name, src] of [['Header', header], ['InstallGuideModal', modal]] as const) {
    assert.match(
      src,
      /<dialog\s+ref=\{\w+\.dialogRef\}\s+className="push-guide-backdrop"\s+tabIndex=\{-1\}\s+role="dialog"\s+aria-modal="true"/,
      name
    );
    assert.match(src, /onClose=\{\w+\.onNativeClose\}/);
    assert.match(src, /onClick=\{\w+\.onClick\}/);
    assert.match(src, /onKeyDown=\{\w+\.onKeyDown\}/);
    assert.doesNotMatch(src, /addEventListener\('keydown'/, name);
  }
  // 알림 모달: 열릴 당시 트리거(종 버튼)로 포커스 복귀, 모달 트리거에 aria-pressed 중복 없음
  assert.match(header, /returnFocusTo: pushButtonRef/);
  assert.match(header, /aria-label="썬데이 메이플 알림 안내"/);
  assert.doesNotMatch(header, /aria-pressed=/);
  assert.match(modal, /aria-labelledby="install-guide-title"/);

  // 훅: 열릴 때 첫 포커스 가능 요소로 이동, Escape·닫기는 close() 하나로, onNativeClose도 포커스 복귀
  const hook = await readFile(new URL('../src/hooks/useModalDialog.ts', import.meta.url), 'utf8');
  assert.match(hook, /dialog\.showModal\(\)/);
  assert.match(hook, /\(first \?\? dialog\)\.focus\(/);
  assert.match(hook, /if \(event\.key === 'Escape'\) close\(\)/);
  assert.match(hook, /if \(!open \|\| !dialog \|\| dialog\.open\) return;/);
  assert.match(hook, /target\?\.focus\(\{ preventScroll: true \}\)/);
  assert.match(hook, /onNativeClose = useCallback\(\(\) => \{\s*onCloseRef\.current\(\);\s*restoreFocus\(\);/);
});

test('index.html apple-touch-icon: 투명 favicon이 아닌 배경이 채워진 아이콘을 가리킴', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<link rel="apple-touch-icon" sizes="512x512" href="\/icon-maskable-512\.png" \/>/);
  const line = html.split('\n').find((l) => l.includes('apple-touch-icon')) ?? '';
  assert.doesNotMatch(line, /favicon/);
});

test('pwa-install-init.js: beforeinstallprompt 조기 캡처 스크립트가 번들보다 먼저 로드됨', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<script src="\/pwa-install-init\.js"><\/script>/);
  // 테마 초기화 스크립트(헤드 뒷부분)보다 앞에 있어야 번들 전에 리스너가 붙는다
  assert.ok(html.indexOf('/pwa-install-init.js') < html.indexOf('/theme-init.js'));

  const init = await readFile(new URL('../public/pwa-install-init.js', import.meta.url), 'utf8');
  assert.match(init, /addEventListener\('beforeinstallprompt'/);
  assert.match(init, /event\.preventDefault\(\)/);
  assert.match(init, /__pwaDeferredPrompt/);
  assert.match(init, /pwa:prompt-available/);
  // 푸시 미지원 브라우저에서도 SW(fetch 핸들러)가 등록되도록 한다
  assert.match(init, /serviceWorker.*register\('\/sw\.js'\)/s);

  // 저장 변수명·커스텀 이벤트명이 훅이 읽는 이름과 정확히 일치해야 한다
  const hook = await readFile(new URL('../src/hooks/usePwaInstall.ts', import.meta.url), 'utf8');
  assert.match(hook, /window\.__pwaDeferredPrompt/);
  assert.match(hook, /addEventListener\('pwa:prompt-available', adoptDeferredPrompt\)/);
  assert.match(hook, /adoptDeferredPrompt\(\);/);
});

test('extractBundleAssetPath: 번들 JS 경로 추출, 없으면 null', () => {
  assert.equal(
    extractBundleAssetPath('<script type="module" crossorigin src="/assets/index-AbC123.js"></script>'),
    '/assets/index-AbC123.js'
  );
  assert.equal(extractBundleAssetPath('<script src="/src/main.tsx"></script>'), null);
  assert.equal(extractBundleAssetPath(''), null);
});

test('nextHeaderVisible: 최상단 표시, 아래 스크롤 숨김, 위 스크롤 표시, 미세 움직임 유지', () => {
  assert.equal(nextHeaderVisible(0, 0, false), true);
  assert.equal(nextHeaderVisible(100, 24, false), true);
  assert.equal(nextHeaderVisible(100, 300, true), false);
  assert.equal(nextHeaderVisible(300, 100, false), true);
  assert.equal(nextHeaderVisible(300, 302, false), false);
  assert.equal(nextHeaderVisible(300, 302, true), true);
});

// ---------- seo.ts ----------

test('applyMeta: 이벤트 페이지 og/twitter 메타 교체 및 not-found noindex/canonical 제거', () => {
  const eventHtml = applyMeta(SHELL, { kind: 'event', event: sampleNotice(1421, '특별 이벤트'), refreshedAt: now.toISOString() });
  assert.match(eventHtml, /<title>5월 24일\(일\) 썬데이 메이플 - 일요일 요정<\/title>/);
  assert.match(eventHtml, /rel="canonical" href="https:\/\/sundaynotification\.yunyun\.page\/events\/1421"/);
  assert.match(eventHtml, /property="og:image" content="https:\/\/cdn\.example\.com\/sunday\.png"/);
  assert.match(eventHtml, /name="twitter:title" content="5월 24일\(일\) 썬데이 메이플 - 일요일 요정"/);

  const notFound = applyMeta(SHELL, { kind: 'not-found' });
  assert.doesNotMatch(notFound, /rel="canonical"/);
  assert.match(notFound, /name="robots" content="noindex,follow"/);
  assert.match(notFound, /<title>썬데이 메이플 - 일요일 요정<\/title>/);
});

test('sundayTitle: 날짜 기준 통일 제목, 날짜 없으면 기본값', () => {
  assert.equal(sundayTitle('2026-12-13 00:00'), '12월 13일(일) 썬데이 메이플 - 일요일 요정');
  assert.equal(sundayTitle('2026-05-24 10:00'), '5월 24일(일) 썬데이 메이플 - 일요일 요정');
  assert.equal(sundayTitle(''), '썬데이 메이플 - 일요일 요정');
  assert.equal(sundayTitle(null), '썬데이 메이플 - 일요일 요정');
  assert.equal(sundayTitle('2026-13-40 10:00'), '썬데이 메이플 - 일요일 요정');
});

test('index.html 정적 기본 제목: og/title 모두 기본값', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /property="og:title" content="썬데이 메이플 - 일요일 요정"/);
  assert.match(html, /<title>썬데이 메이플 - 일요일 요정<\/title>/);
});

test('ogTagsForPage: AI 요약이 있으면 설명에 사용하고 포스터 이미지는 그대로 유지', () => {
  const page = { kind: 'event', event: sampleNotice(1421, '특별 이벤트'), refreshedAt: now.toISOString() } as const;
  const withAi = ogTagsForPage(page, { summary: '코인 100개를 받을 수 있어요.', highlights: ['코인 100개'] });
  assert.equal(withAi?.description, '코인 100개를 받을 수 있어요.');
  assert.equal(withAi?.title, '5월 24일(일) 썬데이 메이플 - 일요일 요정');
  assert.equal(withAi?.image, 'https://cdn.example.com/sunday.png');

  const withoutAi = ogTagsForPage(page, null);
  assert.match(withoutAi?.description || '', /2026-05-24 10:00부터 2026-05-24 23:59까지 진행하는 특별 이벤트/);

  assert.equal(ogTagsForPage({ kind: 'not-found' }), null);
});

test('ogTagsForPage/applyMeta: 공지에 실린 summary가 날짜 템플릿보다 최우선', () => {
  const eventWithSummary = sampleNotice(1421, '특별 이벤트', '공지 요약 문장이에요.');
  const page = { kind: 'event', event: eventWithSummary, refreshedAt: now.toISOString() } as const;
  // 인자로 넘긴 요약보다 공지의 summary가 먼저 쓰인다
  assert.equal(ogTagsForPage(page, { summary: '전달 인자 요약' })?.description, '공지 요약 문장이에요.');
  assert.equal(ogTagsForPage(page, null)?.description, '공지 요약 문장이에요.');

  // HTMLRewriter를 거치지 않는 정규식 주입(applyMeta) 경로에서도 요약이 og:description에 들어간다
  const eventHtml = applyMeta(SHELL, page);
  assert.match(eventHtml, /property="og:description" content="공지 요약 문장이에요\."/);
  assert.doesNotMatch(eventHtml, /2026-05-24 10:00부터/);

  // 홈 페이지도 최신 공지의 요약을 og:description으로 쓴다
  const homeHtml = applyMeta(SHELL, {
    kind: 'home',
    data: {
      status: 'ok',
      notice: eventWithSummary,
      summary: '공지 요약 문장이에요.',
      fetchedAt: now.toISOString(),
    },
  });
  assert.match(homeHtml, /property="og:description" content="공지 요약 문장이에요\."/);
  assert.match(homeHtml, /<title>5월 24일\(일\) 썬데이 메이플 - 일요일 요정<\/title>/);
  assert.match(homeHtml, /property="og:title" content="5월 24일\(일\) 썬데이 메이플 - 일요일 요정"/);
});

test('ogTagsForPage/applyMeta: 지난 썬데이 아카이브 설명은 정적 문구로 통일', () => {
  const page: Extract<InitialPage, { kind: 'archive' }> = {
    kind: 'archive',
    events: [sampleNotice(1421, '지난 이벤트', '아카이브 요약은 설명에 쓰지 않아요.')],
  };

  assert.equal(
    ogTagsForPage(page, { summary: '전달 인자 요약도 쓰지 않아요.' })?.description,
    '지난 썬데이 메이플 공지, 진행 기간과 상세 내용을 모아 확인하세요.'
  );

  const archiveHtml = applyMeta(SHELL, page);
  assert.match(
    archiveHtml,
    /name="description" content="지난 썬데이 메이플 공지, 진행 기간과 상세 내용을 모아 확인하세요\."/
  );
  assert.match(
    archiveHtml,
    /property="og:description" content="지난 썬데이 메이플 공지, 진행 기간과 상세 내용을 모아 확인하세요\."/
  );
  assert.match(
    archiveHtml,
    /name="twitter:description" content="지난 썬데이 메이플 공지, 진행 기간과 상세 내용을 모아 확인하세요\."/
  );
});

test('applyOgTagsViaRewriter: HTMLRewriter 경로로 og:description에 AI 요약 주입', () => {
  const contents = new Map<string, string>();
  class FakeElement {
    readonly selector: string;
    constructor(selector: string) {
      this.selector = selector;
    }
    setAttribute(_name: string, value: string): void {
      contents.set(this.selector, value);
    }
  }
  class FakeRewriter {
    on(
      selector: string,
      handlers: { element(element: FakeElement): void }
    ): FakeRewriter {
      handlers.element(new FakeElement(selector));
      return this;
    }
    transform(response: Response): Response {
      return response;
    }
  }
  const g = globalThis as { HTMLRewriter?: unknown };
  const original = g.HTMLRewriter;
  g.HTMLRewriter = FakeRewriter;
  try {
    const page = {
      kind: 'event',
      event: sampleNotice(1421, '특별 이벤트', '공지 요약 문장이에요.'),
      refreshedAt: now.toISOString(),
    } as const;
    applyOgTagsViaRewriter(new Response(SHELL), ogTagsForPage(page, null));
  } finally {
    g.HTMLRewriter = original;
  }
  assert.equal(contents.get('meta[property="og:description"]'), '공지 요약 문장이에요.');
  assert.equal(contents.get('meta[name="twitter:description"]'), '공지 요약 문장이에요.');
  assert.equal(contents.get('meta[property="og:title"]'), '5월 24일(일) 썬데이 메이플 - 일요일 요정');
  assert.equal(contents.get('meta[name="twitter:title"]'), '5월 24일(일) 썬데이 메이플 - 일요일 요정');
  // 포스터로 바뀐 이미지의 대체 텍스트도 함께 주입된다
  assert.equal(contents.get('meta[property="og:image:alt"]'), '5월 24일(일) 썬데이 메이플 이벤트 포스터');
  assert.equal(contents.get('meta[name="twitter:image:alt"]'), '5월 24일(일) 썬데이 메이플 이벤트 포스터');
});

test('SEO: 아카이브 목록 제목 분리 + 포스터 대체 텍스트(og:image:alt) 주입', () => {
  const archive: Extract<InitialPage, { kind: 'archive' }> = {
    kind: 'archive',
    events: [sampleNotice(1421, '지난 이벤트')],
  };
  assert.equal(pageMetadata(archive).title, '지난 썬데이 아카이브 - 일요일 요정');
  const archiveOg = ogTagsForPage(archive);
  assert.equal(archiveOg?.title, '지난 썬데이 아카이브 - 일요일 요정');
  assert.equal(archiveOg?.imageAlt, '5월 24일(일) 썬데이 메이플 이벤트 포스터');

  // 정규식 주입 경로: 이미지가 공지 포스터로 바뀌면 대체 텍스트도 포스터 설명으로 바뀐다
  const eventHtml = applyMeta(SHELL, { kind: 'event', event: sampleNotice(1421), refreshedAt: now.toISOString() });
  assert.match(eventHtml, /property="og:image" content="https:\/\/cdn\.example\.com\/sunday\.png"/);
  assert.match(eventHtml, /property="og:image:alt" content="5월 24일\(일\) 썬데이 메이플 이벤트 포스터"/);
  assert.match(eventHtml, /name="twitter:image:alt" content="5월 24일\(일\) 썬데이 메이플 이벤트 포스터"/);

  // 대표 이미지가 없으면 기본 정적 태그(로고)가 그대로 남는다
  const eventNoImage = applyMeta(SHELL, {
    kind: 'event',
    event: { ...sampleNotice(1421), imageUrl: '' },
    refreshedAt: now.toISOString(),
  });
  assert.match(eventNoImage, /property="og:image:alt" content="일요일 요정 로고"/);
  assert.equal(ogTagsForPage(archive, null)?.imageAlt, '5월 24일(일) 썬데이 메이플 이벤트 포스터');
});

test('withLeadImageSize: 대표 이미지에 저장된 크기를 width/height 로 싣는다 (본문은 그대로, SSR·클라이언트 동일)', () => {
  const html = '<p>본문</p><img src="https://cdn.example.com/sunday.png" decoding="async"><img src="https://cdn.example.com/other.png">';
  const sized = withLeadImageSize(html, { imageUrl: 'https://cdn.example.com/sunday.png', imageWidth: 876, imageHeight: 2339 });
  assert.equal(sized, '<p>본문</p><img src="https://cdn.example.com/sunday.png" decoding="async" width="876" height="2339"><img src="https://cdn.example.com/other.png">');
  // 크기를 모르거나 첫 이미지가 대표 이미지와 다르면 바꾸지 않는다
  assert.equal(withLeadImageSize(html, { imageUrl: 'https://cdn.example.com/sunday.png' }), html);
  assert.equal(withLeadImageSize(html, { imageUrl: 'https://cdn.example.com/thumb.png', imageWidth: 100, imageHeight: 50 }), html);
  // 이미 크기 속성이 있으면 덮어쓰지 않는다
  const explicit = '<img src="https://cdn.example.com/sunday.png" width="10" height="20">';
  assert.equal(withLeadImageSize(explicit, { imageUrl: 'https://cdn.example.com/sunday.png', imageWidth: 876, imageHeight: 2339 }), explicit);
  // HTML 엔티티로 적힌 src 도 같은 주소로 본다
  const entity = '<img src="https://cdn.example.com/a.png?x=1&amp;y=2">';
  assert.equal(
    withLeadImageSize(entity, { imageUrl: 'https://cdn.example.com/a.png?x=1&y=2', imageWidth: 3, imageHeight: 4 }),
    '<img src="https://cdn.example.com/a.png?x=1&amp;y=2" width="3" height="4">'
  );
  // 자체 닫힘 <img ... /> 에서는 "/" 앞에 width/height 를 넣는다
  const selfClosing = '<img src="https://cdn.example.com/sunday.png" />';
  assert.equal(
    withLeadImageSize(selfClosing, { imageUrl: 'https://cdn.example.com/sunday.png', imageWidth: 876, imageHeight: 2339 }),
    '<img src="https://cdn.example.com/sunday.png" width="876" height="2339" />'
  );
});

test('보안 헤더·외부 리소스: CORP, 포스터 서버 preconnect, Pretendard SRI, og:site_name', async () => {
  const res = await createApp(createMockKv())('/api/health');
  assert.equal(res.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');

  const headers = await readFile(new URL('../public/_headers', import.meta.url), 'utf8');
  assert.match(headers, /Cross-Origin-Resource-Policy:\s*same-origin/);

  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  // 포스터는 crossorigin 없는 <img> 요청이므로 preconnect 에 crossorigin 을 붙이지 않는다
  assert.match(html, /<link rel="preconnect" href="https:\/\/lwi\.nexon\.com" \/>/);
  assert.doesNotMatch(html, /preconnect" href="https:\/\/lwi\.nexon\.com"[^>]*crossorigin/);
  assert.match(html, /property="og:site_name" content="일요일 요정"/);
  assert.match(html, /property="og:image:alt" content="일요일 요정 로고"/);
  // SRI: jsDelivr 가 즉석 생성하는 .min.css 가 아니라 저장소 원본 파일에 건다
  assert.match(
    html,
    /href="https:\/\/cdn\.jsdelivr\.net\/gh\/orioncactus\/pretendard@v1\.3\.9\/dist\/web\/variable\/pretendardvariable-dynamic-subset\.css"\s+integrity="sha384-[A-Za-z0-9+/]{64}"\s+crossorigin="anonymous"/
  );
  assert.doesNotMatch(html, /pretendardvariable-dynamic-subset\.min\.css/);
});

// ---------- share.ts (공유 문구) ----------

test('buildShareText: 제목 + 요약 + 빈 줄 + ?notice={id} URL 3단 형식, 없으면 기간 문장으로 폴백', () => {
  assert.equal(shareUrlForNotice(1421), 'https://sundaynotification.yunyun.page/?notice=1421');

  const withSummary = buildShareText(sampleNotice(1421, '특별 이벤트', '코인 100개를 받을 수 있어요.'));
  assert.equal(
    withSummary,
    '5월 24일(일) 썬데이 메이플 - 일요일 요정\n코인 100개를 받을 수 있어요.\n\nhttps://sundaynotification.yunyun.page/?notice=1421'
  );

  const fallback =
    '5월 24일(일) 썬데이 메이플 - 일요일 요정\n2026-05-24 10:00부터 2026-05-24 23:59까지 진행하는 특별 이벤트 이벤트 내용과 공식 공지를 확인하세요.\n\nhttps://sundaynotification.yunyun.page/?notice=1421';
  assert.equal(buildShareText(sampleNotice(1421, '특별 이벤트')), fallback);
  assert.equal(buildShareText(sampleNotice(1421, '특별 이벤트', '   ')), fallback);

  // 날짜가 없으면 첫 줄은 기본 제목
  const noDate = buildShareText({ ...sampleNotice(1421, '특별 이벤트', '코인 100개를 받을 수 있어요.'), startAt: '' });
  assert.equal(
    noDate,
    '썬데이 메이플 - 일요일 요정\n코인 100개를 받을 수 있어요.\n\nhttps://sundaynotification.yunyun.page/?notice=1421'
  );
});

test('buildShareText: 아카이브 상세는 해당 공지 상세 주소(/events/{id})로 분기, 홈은 ?notice= 유지', async () => {
  assert.equal(shareUrlForNotice(1424, { archived: true }), 'https://sundaynotification.yunyun.page/events/1424');
  assert.equal(shareUrlForNotice(1424), 'https://sundaynotification.yunyun.page/?notice=1424');
  assert.equal(
    buildShareText(sampleNotice(1424, '지난 이벤트', '지난 요약.'), { archived: true }),
    '5월 24일(일) 썬데이 메이플 - 일요일 요정\n지난 요약.\n\nhttps://sundaynotification.yunyun.page/events/1424'
  );
  assert.ok(buildShareText(sampleNotice(1424)).endsWith('/?notice=1424'));

  // 아카이브 상세 페이지의 공유 버튼만 archived 분기를 쓰고, 홈(이번 주)은 기존 형식 그대로다
  const app = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(
    app,
    /<EventCard\s+notice=\{initialPage\.event\}\s+archived\s+referenceTime=\{initialPage\.refreshedAt\}\s+onShare=\{\(notice\) => void shareLink\(notice, \{ archived: true \}\)\}/
  );
  assert.match(
    app,
    /<EventCard\s+notice=\{data\.notice\}\s+(?:\/\/[^\n]*\n\s*)?referenceTime=[^\n]*\n\s*onShare=\{\(notice\) => void shareLink\(notice\)\}/
  );
});

test('getEventBadgeState: 시작 전 예정, 기간 중 진행 중, 종료 후 종료됨, 아카이브는 항상 종료됨', () => {
  const notice = {
    startAt: '2026-12-20 00:00',
    endAt: '2026-12-20 23:59',
    dateEventEnd: '2026-12-20T23:59:00+09:00',
  };
  // KST 2026-12-20 00:00 = 2026-12-19T15:00:00Z
  assert.equal(parseKstDateTime('2026-12-20 00:00'), Date.UTC(2026, 11, 19, 15, 0, 0));
  assert.equal(getEventBadgeState(notice, false, new Date('2026-12-19T14:59:59Z')), 'upcoming');
  assert.equal(getEventBadgeState(notice, false, new Date('2026-12-19T15:00:00Z')), 'ongoing');
  assert.equal(getEventBadgeState(notice, false, new Date('2026-12-20T14:59:00Z')), 'ongoing');
  assert.equal(getEventBadgeState(notice, false, new Date('2026-12-20T14:59:01Z')), 'ended');
  // 지난 썬데이 상세(archived)는 시각과 무관하게 종료됨
  assert.equal(getEventBadgeState(notice, true, new Date('2026-12-19T14:59:59Z')), 'ended');
  // 기준 시각이 없으면(서버 렌더링 첫 렌더) 진행 중으로 둔다
  assert.equal(getEventBadgeState(notice, false, null), 'ongoing');

  // dateEventEnd 가 없거나 깨지면 KST endAt 으로 판정한다
  const withoutEnd = { startAt: notice.startAt, endAt: notice.endAt };
  assert.equal(getEventEndMs(withoutEnd), Date.UTC(2026, 11, 20, 14, 59, 0));
  assert.equal(getEventBadgeState(withoutEnd, false, new Date('2026-12-20T14:59:01Z')), 'ended');
  assert.equal(getEventBadgeState({ ...notice, dateEventEnd: 'not-a-date' }, false, new Date('2026-12-20T14:59:01Z')), 'ended');
  // 시작·종료 시각을 모를 수 없으면 예정·종료로 옮기지 않는다
  assert.equal(getEventBadgeState({ startAt: '', endAt: '', dateEventEnd: undefined }, false, new Date('2026-12-21T00:00:00Z')), 'ongoing');
  assert.equal(parseKstDateTime('2026-13-40 10:00'), null);
});

test('접근성·UI 소항목: 배지 3종 반영, /events h1, 모션 감소 전역 규칙, noscript h2, mobile-web-app-capable', async () => {
  const read = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');

  const eventCard = await read('../src/components/EventCard.tsx');
  assert.match(eventCard, /className=\{`specialist-badge is-\$\{badgeState\}`\}/);
  assert.match(eventCard, /\{EVENT_BADGE_LABEL\[badgeState\]\}/);
  // 첫 렌더는 서버가 넘긴 기준 시각, 마운트 후 실제 시각으로 판정한다 (하이드레이션 불일치 방지)
  assert.match(eventCard, /useState<Date \| null>\(\(\) => toDate\(referenceTime\)\)/);
  const app = await read('../src/App.tsx');
  assert.match(app, /<h1 className="sr-only">지난 썬데이<\/h1>/);
  assert.match(
    app,
    /referenceTime=\{initialPage\?\.kind === 'home' && initialPage\.data === data \? initialPage\.renderedAt : null\}/
  );

  // 홈 SSR 응답에는 렌더 시각이 실려 클라이언트 첫 렌더가 서버와 같은 배지를 그린다
  const kv = createMockKv({
    [KV_CACHE_KEY]: {
      fetchedAt: '2026-05-24T01:00:00.000Z',
      notice: { ...sampleNotice(1421), dateEventEnd: '2099-01-01T23:59:00+09:00' },
    },
  });
  const homeHtml = await (await createApp(kv)('/')).text();
  assert.match(homeHtml, /"kind":"home","data":\{[\s\S]*?"renderedAt":"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"/);

  // 모션 감소: 스크롤은 즉시 이동, 애니메이션·전환은 끈다 (토스트가 안 보이는 0.01ms 단축 방식이 아니다)
  const base = await read('../src/styles/base.css');
  assert.match(base, /@media \(prefers-reduced-motion: reduce\) \{\s*html \{\s*scroll-behavior: auto;/);
  assert.match(base, /animation: none !important;\s*transition: none !important;/);
  assert.doesNotMatch(base, /animation-duration:\s*0\.01ms/);

  const layout = await read('../src/styles/layout.css');
  assert.match(layout, /\.source-note a \{[\s\S]*?display: inline-block;\s*padding: 6px 2px;/);
  assert.match(layout, /\.specialist-badge\.is-upcoming \{/);
  // 명도 대비: 보조 텍스트·링크·CTA 토큰
  const tokens = await read('../src/styles/tokens.css');
  assert.match(tokens, /--color-text-hint: #4d5b6d;/);
  assert.match(tokens, /--color-text-hint: #b4c0cf;/);
  assert.match(tokens, /--brand-gradient: linear-gradient\(135deg, #456b95 0%, #345778 100%\);/);
  assert.match(base, /\.glass-btn-primary \{[\s\S]*?color: var\(--color-text-inverse\);/);

  const html = await read('../index.html');
  assert.match(html, /<meta name="mobile-web-app-capable" content="yes" \/>/);
  // 서버 렌더링 본문에 h1이 이미 있으므로 noscript 보조 안내는 h2부터 시작한다
  assert.doesNotMatch(html, /<noscript>[\s\S]*?<\/noscript>[\s\S]*?<h1/);
  assert.match(html, /<h2>썬데이 메이플 - 일요일 요정<\/h2>/);
  assert.doesNotMatch(html, /<h1>썬데이 메이플 - 일요일 요정<\/h1>/);
});

// ---------- worker 엔드포인트 / SSR 라우팅 ----------

test('GET /api/health: 200 + 보안 헤더(CSP) 포함, 동기화 상태 필드 노출', async () => {
  const fetchApp = createApp(createMockKv());
  const res = await fetchApp('/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Security-Policy'), CSP_POLICY);
  // 캐시가 없으면 lastSyncAt null 이고 정체(stale)로 알린다
  assert.deepEqual(await res.json(), {
    status: 'ok',
    service: 'sundaynotification',
    lastSyncAt: null,
    summaryPending: false,
    summaryPendingSince: null,
    stale: true,
  });

  const pendingKv = createMockKv({
    [KV_CACHE_KEY]: {
      fetchedAt: '2026-05-25T00:00:00.000Z',
      notice: sampleNotice(1421),
      summaryPendingSince: '2026-05-25T00:00:00.000Z',
    },
  });
  const pendingRes = await createApp(pendingKv)('/api/health');
  const pendingBody = (await pendingRes.json()) as {
    lastSyncAt: string | null;
    summaryPending: boolean;
    summaryPendingSince: string | null;
    stale: boolean;
  };
  assert.equal(pendingBody.lastSyncAt, '2026-05-25T00:00:00.000Z');
  assert.equal(pendingBody.summaryPending, true);
  assert.equal(pendingBody.summaryPendingSince, '2026-05-25T00:00:00.000Z');
  assert.equal(pendingBody.stale, true, '공지 종료(5/24) 뒤 30시간이 훨씬 지난 캐시는 정체');
});

test('isSyncStale: 캐시 없음·파싱 불가는 true, 마지막 동기화 30시간 경계, 진행 중 공지는 종료 시각 기준', () => {
  const t = (iso: string) => new Date(iso);
  assert.equal(isSyncStale(null, t('2026-12-19T00:00:00.000Z')), true);
  assert.equal(isSyncStale({ notice: null, fetchedAt: 'not-a-date' }, t('2026-12-19T00:00:00.000Z')), true);

  // 공지를 기다리는 캐시(notice null): 마지막 동기화 시각 기준
  const waiting = { notice: null, fetchedAt: '2026-12-18T00:07:00.000Z' };
  assert.equal(isSyncStale(waiting, t('2026-12-19T06:07:00.000Z')), false, '30시간 째까지는 정상');
  assert.equal(isSyncStale(waiting, t('2026-12-19T06:07:01.000Z')), true, '30시간을 넘으면 정체');

  // 이번 주 공지 진행 중: 금요일에 받아온 뒤 일요일 종료까지 갱신을 멈추므로 종료 시각에서부터 잰다
  const active = {
    notice: { ...sampleNotice(1450), dateEventEnd: '2026-12-20T14:59:00.000Z' },
    fetchedAt: '2026-12-12T01:07:00.000Z',
  };
  assert.equal(isSyncStale(active, t('2026-12-19T01:07:00.000Z')), false, 'fetchedAt 은 7일 전이지만 이벤트 종료 전');
  assert.equal(isSyncStale(active, t('2026-12-21T20:59:00.000Z')), false, '종료(12/20 23:59 KST) 후 30시간 째');
  assert.equal(isSyncStale(active, t('2026-12-21T20:59:01.000Z')), true, '종료 후 30시간이 지나도록 갱신 없음');

  // 종료 뒤 다시 동기화됐으면 마지막 동기화 시각 기준
  const resynced = { ...active, fetchedAt: '2026-12-22T00:07:00.000Z' };
  assert.equal(isSyncStale(resynced, t('2026-12-23T06:07:00.000Z')), false);
  assert.equal(isSyncStale(resynced, t('2026-12-23T06:07:01.000Z')), true);

  // 진행 중 공지라도 AI 요약 보류 중(summaryPendingSince)이면 종료 시각 유예 없이 마지막 동기화 시각 기준
  const pendingActive = {
    ...active,
    fetchedAt: '2026-12-18T00:07:00.000Z',
    summaryPendingSince: '2026-12-18T00:07:00.000Z',
  };
  assert.equal(isSyncStale(pendingActive, t('2026-12-19T06:07:00.000Z')), false);
  assert.equal(isSyncStale(pendingActive, t('2026-12-19T06:07:01.000Z')), true);
});

test('/api/health stale: 최근 동기화·진행 중 공지는 false, 종료 후 방치된 캐시는 true (HTTP 200 유지)', async () => {
  type HealthBody = { status: string; stale: boolean };
  const readHealth = async (cache: Record<string, unknown>): Promise<{ httpStatus: number; body: HealthBody }> => {
    const res = await createApp(createMockKv(cache))('/api/health');
    return { httpStatus: res.status, body: (await res.json()) as HealthBody };
  };

  const fresh = await readHealth({ [KV_CACHE_KEY]: { fetchedAt: new Date().toISOString(), notice: sampleNotice(1421) } });
  assert.equal(fresh.httpStatus, 200);
  assert.equal(fresh.body.stale, false);

  // 금요일에 받아온 뒤 종료까지 갱신을 멈춘 상태: 며칠 전 fetchedAt 이어도 정상
  const active = await readHealth({
    [KV_CACHE_KEY]: {
      fetchedAt: '2020-01-01T00:00:00.000Z',
      notice: { ...sampleNotice(1450), dateEventEnd: '2099-12-20T14:59:00.000Z' },
    },
  });
  assert.equal(active.body.stale, false);

  const idle = await readHealth({
    [KV_CACHE_KEY]: { fetchedAt: '2020-01-01T00:00:00.000Z', notice: sampleNotice(1421) },
  });
  assert.equal(idle.httpStatus, 200, '정체는 상태 코드가 아니라 본문 stale 로 알린다');
  assert.equal(idle.body.stale, true);
});

test('로컬 dev 호스트: DEV CSP 적용 + HSTS 없음, 운영 호스트는 기존 CSP 유지', async () => {
  assert.equal(isLocalDevHost('localhost'), true);
  assert.equal(isLocalDevHost('127.0.0.1'), true);
  assert.equal(isLocalDevHost('sundaynotification.yunyun.page'), false);
  assert.ok(DEV_CSP_POLICY.includes("'unsafe-inline'"));
  assert.ok(!DEV_CSP_POLICY.includes('upgrade-insecure-requests'));

  const handler = createHandler({ renderPage: stubRenderPage });
  const env = createEnv(createMockKv());
  const res = await handler.fetch(new Request('http://127.0.0.1:5173/api/health'), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Security-Policy'), DEV_CSP_POLICY);
  assert.equal(res.headers.get('Strict-Transport-Security'), null);
});

test('플로팅 허브 스크립트 없음: index.html nav.js 제거 + CSP에 yunyun.page 없음', async () => {
  const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!indexHtml.includes('https://yunyun.page/nav.js'));
  assert.ok(!CSP_POLICY.includes('https://yunyun.page'));
  assert.ok(!DEV_CSP_POLICY.includes('https://yunyun.page'));
});

test('헤더 브랜드 락업: 윤윤 허브 링크 + 서비스 로고/명칭 홈 링크 + 투명 배경 허브 로고 참조', async () => {
  const header = await readFile(new URL('../src/components/Header.tsx', import.meta.url), 'utf8');
  assert.match(header, /href="https:\/\/yunyun\.page"[^>]*aria-label="윤윤 서비스 허브로 이동"/);
  assert.match(header, /src="https:\/\/yunyun\.page\/logo-mark\.svg\?v=sky"/);
  assert.ok(!header.includes('https://yunyun.page/favicon.svg'));
  // 서비스 로고와 서비스명은 하나의 홈 링크로 묶고, 구분자는 CSS 수직선으로 둔다
  assert.match(header, /<a className="brand-link" href="\/"/);
  assert.match(header, /<span className="hub-brand-divider" aria-hidden="true" \/>/);
  assert.ok(!header.includes('hub-brand-separator'));
});

test('public/_headers 의 CSP 가 worker CSP_POLICY 와 일치', async () => {
  const headers = await readFile(new URL('../public/_headers', import.meta.url), 'utf8');
  const match = /Content-Security-Policy:\s*(.+)/.exec(headers);
  assert.ok(match, '_headers 에 CSP 가 있어야 함');
  assert.equal(match[1]?.trim(), CSP_POLICY);
  assert.match(headers, /\/sw\.js[\s\S]*?Cache-Control:\s*no-cache/);
});

test('알 수 없는 /api 경로: 404, 잘못된 메서드: 405 + Allow', async () => {
  const fetchApp = createApp(createMockKv());
  assert.equal((await fetchApp('/api/nope')).status, 404);

  const notAllowed = await fetchApp('/api/sunday-event', { method: 'POST' });
  assert.equal(notAllowed.status, 405);
  assert.equal(notAllowed.headers.get('Allow'), 'GET');

  const head = await fetchApp('/api/health', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('GET /api/sunday-event: 캐시가 없으면 동기화 전까지 503 error', async () => {
  const fetchApp = createApp(createMockKv());
  const res = await fetchApp('/api/sunday-event');
  assert.equal(res.status, 503);
  const body = (await res.json()) as { status: string; summary: string | null; error?: string };
  assert.equal(body.status, 'error');
  assert.equal(body.summary, null);
  assert.match(body.error ?? '', /동기화/);
});

test('GET /api/sunday-event: KV AI 요약이 있으면 summary 필드(최상위+notice)에 포함', async () => {
  const notice = { ...sampleNotice(1421, '특별 이벤트'), dateEventEnd: '2099-01-01T23:59:00+09:00' };
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: '2026-05-24T01:00:00.000Z', notice },
    [aiSummaryCacheKey(1421)]: {
      noticeId: 1421,
      imageUrl: notice.imageUrl,
      contentsHash: await noticeHash(notice),
      summary: '코인 100개를 받을 수 있어요.',
      highlights: ['코인 100개'],
      model: 'test-model',
      createdAt: '2026-05-24T01:00:00.000Z',
    },
  });
  const res = await createApp(kv)('/api/sunday-event');
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    summary: string | null;
    notice: { summary?: string } | null;
  };
  assert.equal(body.summary, '코인 100개를 받을 수 있어요.');
  assert.equal(body.notice?.summary, '코인 100개를 받을 수 있어요.');

  // AI 요약 캐시가 없으면 summary는 null로 내려가고 notice에는 붙지 않는다
  const noSummaryKv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: '2026-05-24T01:00:00.000Z', notice },
  });
  const noSummaryRes = await createApp(noSummaryKv)('/api/sunday-event');
  const noSummaryBody = (await noSummaryRes.json()) as {
    summary: string | null;
    notice: { summary?: string } | null;
  };
  assert.equal(noSummaryBody.summary, null);
  assert.equal(noSummaryBody.notice?.summary, undefined);
});

test('GET /api/sunday-event: 오래된 캐시도 재조회 없이 그대로 서빙한다 (Worker KV 읽기 전용)', async () => {
  const notice = { ...sampleNotice(1421, '특별 이벤트'), dateEventEnd: '2099-01-01T23:59:00+09:00' };
  const staleFetchedAt = new Date(Date.now() - 3600_000).toISOString();
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: staleFetchedAt, notice },
  });
  const app = createApp(kv);

  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('Worker는 외부 조회를 하면 안 됨');
  }) as typeof fetch;

  try {
    // 15분 이상 지난 캐시여도 온디맨드 재검증 없이 캐시를 그대로 내려준다.
    const res = await app('/api/sunday-event');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { notice: SundayEventNotice | null; fetchedAt: string };
    assert.equal(body.notice?.title, '특별 이벤트');
    assert.equal(body.fetchedAt, staleFetchedAt);

    const res2 = await app('/');
    assert.equal(res2.status, 200);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /internal/sync: 동기화 라우트 제거됨 (GitHub Actions 직접 KV 기록으로 이관, 어떤 요청도 404)', async () => {
  const kv = createMockKv();
  const app = createApp(kv);

  const postRes = await app('/internal/sync', {
    method: 'POST',
    headers: { 'x-sync-secret': 'anything', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(postRes.status, 404);

  const getRes = await app('/internal/sync');
  assert.equal(getRes.status, 404);
});

test('GET /api/push/vapid-public-key: 키 유무에 따른 200/503', async () => {
  const kv = createMockKv();
  const ok = await createApp(kv, { VAPID_PUBLIC_KEY: 'test-public-key' })('/api/push/vapid-public-key');
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { publicKey: 'test-public-key' });

  const missing = await createApp(kv)('/api/push/vapid-public-key');
  assert.equal(missing.status, 503);
});

test('POST /api/push/subscribe: Origin 없음 403, 잘못된 본문 400, 정상 201', async () => {
  const fetchApp = createApp(createMockKv());
  const validBody = JSON.stringify({
    endpoint: 'https://fcm.googleapis.com/fcm/send/example-token-123456',
    keys: {
      p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
  });

  const noOrigin = await fetchApp('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: validBody,
  });
  assert.equal(noOrigin.status, 403);

  const invalid = await fetchApp('/api/push/subscribe', {
    method: 'POST',
    headers: { ...ORIGIN, 'Content-Type': 'application/json' },
    body: '{"endpoint":"http://x"}',
  });
  assert.equal(invalid.status, 400);

  const ok = await fetchApp('/api/push/subscribe', {
    method: 'POST',
    headers: { ...ORIGIN, 'Content-Type': 'application/json' },
    body: validBody,
  });
  assert.equal(ok.status, 201);
});

// ---------- 구독 엔드포인트 보강 (화이트리스트·사설 주소 차단·구독 수 상한) ----------

const PUSH_KEYS = {
  p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
  auth: 'tBHItJI5svbpez7KI4CCXg',
};
const subscribeBody = (endpoint: string) => JSON.stringify({ endpoint, keys: PUSH_KEYS });
const subFor = (token: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${token}`, keys: PUSH_KEYS });

// 쓰기·삭제·목록 조회 횟수를 세는 목 KV (KV 일일 한도 보호 동작 확인용)
function createCountingKv(initial: Record<string, unknown> = {}) {
  const kv = createMockKv(initial);
  const counts = { put: 0, delete: 0, list: 0 };
  const counted: ArchiveKv = {
    get: kv.get.bind(kv),
    async put(key: string, value: string) {
      counts.put++;
      await kv.put(key, value);
    },
    async delete(key: string) {
      counts.delete++;
      await kv.delete(key);
    },
    async list(options?: { prefix?: string; cursor?: string }) {
      counts.list++;
      return kv.list(options);
    },
  };
  return { kv: counted, counts };
}

test('구독 엔드포인트 화이트리스트: 주요 푸시 서비스 호스트만 허용, 그 외 호스트·접미사 위장·포트·사용자정보는 거부', () => {
  const accepted = [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com/wp/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/QrB4dn9x',
    'https://notify.windows.com/w/?token=abc',
  ];
  for (const endpoint of accepted) {
    assert.ok(validatePushSubscription(JSON.parse(subscribeBody(endpoint))) !== null, endpoint);
  }

  const rejected = [
    'https://evil.example.com/push', // 목록에 없는 호스트
    'https://fcm.googleapis.com.evil.example/push', // 접미사 위장
    'https://evilfcm.googleapis.com/push',
    'https://fcmgoogleapis.com/push',
    'https://fcm.googleapis.com./fcm/send/abc', // 뒤에 점이 붙은 우회
    'https://fcm.googleapis.com:8443/fcm/send/abc', // 기본 포트 외
    'https://user:pw@fcm.googleapis.com/fcm/send/abc', // 사용자정보 포함
    'http://fcm.googleapis.com/fcm/send/abc', // http
  ];
  for (const endpoint of rejected) {
    assert.equal(validatePushSubscription(JSON.parse(subscribeBody(endpoint))), null, endpoint);
  }

  // 환경변수로 추가한 호스트는 기본 목록에 합쳐지고, URL·IP·빈 값은 무시된다.
  const custom = resolveAllowedPushHosts('push.example.com, *.push.opera.com https://bad,, 192.168.0.1');
  assert.deepEqual(custom, [...DEFAULT_PUSH_SERVICE_HOSTS, 'push.example.com', 'push.opera.com']);
  assert.ok(
    validatePushSubscription(JSON.parse(subscribeBody('https://push.example.com/x')), { allowedHosts: custom }) !== null
  );
  assert.deepEqual(resolveAllowedPushHosts(undefined), DEFAULT_PUSH_SERVICE_HOSTS);
  assert.equal(isAllowedPushServiceEndpoint('https://push.example.com/x'), false);
});

test('구독 엔드포인트: IPv6 사설·링크로컬·IPv4 매핑 주소와 사설 IPv4 변형(10진수·8진수·16진수)을 차단', () => {
  const blocked = [
    'https://[::1]/',
    'https://[::]/',
    'https://[fc00::1]/',
    'https://[fd12:3456:789a::1]/',
    'https://[fe80::1]/',
    'https://[febf::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:10.0.0.1]/',
    'https://[::ffff:7f00:1]/',
    'https://[64:ff9b::7f00:1]/', // NAT64
    'https://[64:ff9b::192.168.1.1]/',
    'https://[2002:7f00:1::]/', // 6to4
    'https://[2001:db8::1]/',
    'https://[ff02::1]/',
    'https://[100::1]/',
    'https://0x7f.1/',
    'https://2130706433/',
    'https://0177.0.0.1/',
    'https://127.1/',
    'https://0.0.0.0/',
    'https://10.0.0.1/',
    'https://100.64.0.1/',
    'https://172.16.0.1/',
    'https://172.31.255.255/',
    'https://192.168.0.1/',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/',
    'https://app.localhost/',
    'https://metadata.internal/',
    'https://printer.local/',
  ];
  for (const url of blocked) {
    assert.equal(validatePushSubscription(JSON.parse(subscribeBody(url))), null, url);
  }

  // 사설 대역이 아닌 주소는 형식 검증을 통과한다 (구독 등록은 화이트리스트가 별도로 걸러낸다).
  const publicAddresses = [
    'https://[2606:4700::6810:84e3]/',
    'https://[fec0::1]/',
    'https://172.32.0.1/',
    'https://100.63.255.255/',
    'https://8.8.8.8/',
  ];
  for (const url of publicAddresses) {
    assert.notEqual(isValidPushEndpoint(url), null, url);
    assert.equal(validatePushSubscription(JSON.parse(subscribeBody(url))), null, url);
  }
  assert.equal(isBlockedIpAddress('8.8.8.8'), false);
  assert.equal(isBlockedIpAddress('172.32.0.1'), false);
  assert.equal(isBlockedIpAddress('[2606:4700::6810:84e3]'), false);
  assert.equal(isBlockedIpAddress('[::ffff:8.8.8.8]'), false);
  assert.equal(isBlockedIpAddress('[fe80::1]'), true);
  assert.equal(isBlockedIpAddress('[::ffff:a00:1]'), true);
  assert.equal(isBlockedIpAddress('[64:ff9b::808:808]'), false);
  assert.equal(isBlockedIpAddress('[64:ff9b::a00:1]'), true);
});

test('구독 수 상한: 상한 넘으면 거부, 동일 구독 재등록은 쓰기 생략, 해제 시 카운터 감소, 상단 근처에서 실제 수로 재집계', async () => {
  const created = createCountingKv();
  // 첫 등록: 구독 기록 + 카운터. 카운터가 없을 때만 목록을 1회 조회한다.
  assert.equal((await saveSubscription(created.kv, subFor('a'), now)).outcome, 'created');
  assert.equal((await created.kv.get<{ count: number }>(PUSH_SUB_COUNT_KEY, 'json'))?.count, 1);
  assert.equal(created.counts.put, 2);
  assert.equal(created.counts.list, 1);

  // 같은 구독 정보의 재등록(30일 이내)은 KV 쓰기 없이 끝난다.
  assert.equal((await saveSubscription(created.kv, subFor('a'), new Date(now.getTime() + day))).outcome, 'unchanged');
  assert.equal(created.counts.put, 2);

  // 다른 구독 추가: 카운터 1회 읽고 +1 (목록 조회 없음)
  assert.equal((await saveSubscription(created.kv, subFor('b'), now)).outcome, 'created');
  assert.equal((await created.kv.get<{ count: number }>(PUSH_SUB_COUNT_KEY, 'json'))?.count, 2);
  assert.equal(created.counts.list, 1);

  // 저장되지 않은 구독의 해제는 삭제 요청을 보내지 않는다.
  await deleteSubscription(created.kv, subFor('missing').endpoint);
  assert.equal(created.counts.delete, 0);
  assert.equal((await created.kv.get<{ count: number }>(PUSH_SUB_COUNT_KEY, 'json'))?.count, 2);

  // 해제: 구독 기록 삭제 + 카운터 감소
  await deleteSubscription(created.kv, subFor('b').endpoint);
  assert.equal(created.counts.delete, 1);
  assert.equal((await created.kv.get<{ count: number }>(PUSH_SUB_COUNT_KEY, 'json'))?.count, 1);

  // 상한 도달: 카운터가 상한 이상이고 실제 키 수도 상한이면 구독을 만들지 않는다.
  const stored: StoredPushSubscription = {
    ...subFor('1'),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  const full = createCountingKv({
    [PUSH_SUB_COUNT_KEY]: { count: 2 },
    'push:sub:1': stored,
    'push:sub:2': { ...stored, endpoint: subFor('2').endpoint },
  });
  const limited = await saveSubscription(full.kv, subFor('c'), now, { maxSubscriptions: 2 });
  assert.equal(limited.outcome, 'limit_reached');
  assert.equal(full.counts.put, 0);
  assert.equal(full.counts.list, 1);

  // 카운터 오차(러너가 만료 구독을 카운터 없이 지운 경우): 상한 근처에서 실제 수로 바로잡고 등록을 허용한다.
  const drifted = createCountingKv({ [PUSH_SUB_COUNT_KEY]: { count: 2 }, 'push:sub:1': stored });
  assert.equal((await saveSubscription(drifted.kv, subFor('c'), now, { maxSubscriptions: 2 })).outcome, 'created');
  assert.equal((await drifted.kv.get<{ count: number }>(PUSH_SUB_COUNT_KEY, 'json'))?.count, 2);

  // 카운터 키가 없는 상태에서 이미 상한 도달 시 카운터를 실제 수로 동기화해 반복 list 를 막는다.
  const uncountedFull = createCountingKv({
    'push:sub:1': stored,
    'push:sub:2': { ...stored, endpoint: subFor('2').endpoint },
  });
  assert.equal(
    (await saveSubscription(uncountedFull.kv, subFor('c'), now, { maxSubscriptions: 2 })).outcome,
    'limit_reached'
  );
  assert.equal((await uncountedFull.kv.get<{ count: number }>(PUSH_SUB_COUNT_KEY, 'json'))?.count, 2);

  // 동시 구독으로 단일 키(카운터) 쓰기가 실패(KV 429 등)해도 구독 등록 자체는 성공한다.
  const baseKv = createCountingKv();
  const flakyCounterKv = {
    ...baseKv.kv,
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      if (key === PUSH_SUB_COUNT_KEY) throw new Error('429 too many writes to single key');
      await baseKv.kv.put(key, value, options);
    },
  };
  const savedDespiteCounterError = await saveSubscription(flakyCounterKv, subFor('burst'), now);
  assert.equal(savedDespiteCounterError.outcome, 'created');
  assert.ok(await baseKv.kv.get(savedDespiteCounterError.key, 'json'));

  assert.equal(resolveMaxSubscriptions(undefined), DEFAULT_MAX_PUSH_SUBSCRIPTIONS);
  assert.equal(resolveMaxSubscriptions('120'), 120);
  assert.equal(resolveMaxSubscriptions('abc'), DEFAULT_MAX_PUSH_SUBSCRIPTIONS);
  assert.equal(resolveMaxSubscriptions('0'), DEFAULT_MAX_PUSH_SUBSCRIPTIONS);
});

test('POST /api/push/subscribe: 허용되지 않는 푸시 서비스 호스트는 400, 상한 도달 시 503 + code', async () => {
  const headers = { ...ORIGIN, 'Content-Type': 'application/json' };
  const unknownHost = await createApp(createMockKv())('/api/push/subscribe', {
    method: 'POST',
    headers,
    body: subscribeBody('https://evil.example.com/push'),
  });
  assert.equal(unknownHost.status, 400);

  // 카운터 키는 구독 목록 접두사 밖이므로 발송 대상으로 집계되지 않는다
  assert.equal(PUSH_SUB_COUNT_KEY.startsWith('push:sub:'), false);
  // 저장된 구독이 실제로 상한(500)만큼 찬 상태
  const full: Record<string, unknown> = { [PUSH_SUB_COUNT_KEY]: { count: 500 } };
  for (let i = 0; i < 500; i++) {
    full[`push:sub:${String(i).padStart(4, '0')}`] = {
      ...subFor(String(i)),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
  }
  const limited = await createApp(createMockKv(full), {
    PUSH_MAX_SUBSCRIPTIONS: '500',
  })('/api/push/subscribe', { method: 'POST', headers, body: subscribeBody(subFor('new').endpoint) });
  assert.equal(limited.status, 503);
  const body = (await limited.json()) as { code?: string };
  assert.equal(body.code, 'subscription_limit_reached');

  // 환경변수로 상한을 올리면 등록된다
  const raised = await createApp(createMockKv(full), {
    PUSH_MAX_SUBSCRIPTIONS: '600',
  })('/api/push/subscribe', { method: 'POST', headers, body: subscribeBody(subFor('new').endpoint) });
  assert.equal(raised.status, 201);

  // 카운터만 어긋난 경우(러너가 만료 구독을 정리한 뒤 등)는 실제 수로 바로잡아 등록을 막지 않는다
  const drifted = await createApp(createMockKv({ [PUSH_SUB_COUNT_KEY]: { count: 500 } }), {
    PUSH_MAX_SUBSCRIPTIONS: '500',
  })('/api/push/subscribe', { method: 'POST', headers, body: subscribeBody(subFor('new').endpoint) });
  assert.equal(drifted.status, 201);
});

test('POST /api/push/unsubscribe: Origin 없음 403, 잘못된 엔드포인트 400, 저장된 구독은 삭제 후 200', async () => {
  const endpoint = subFor('gone').endpoint;
  const kv = createMockKv();
  const app = createApp(kv);
  const headers = { ...ORIGIN, 'Content-Type': 'application/json' };
  // 등록해 둔 뒤 해제한다
  assert.equal(
    (
      await app('/api/push/subscribe', {
        method: 'POST',
        headers,
        body: subscribeBody(endpoint),
      })
    ).status,
    201
  );

  const noOrigin = await app('/api/push/unsubscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint }),
  });
  assert.equal(noOrigin.status, 403);

  const invalid = await app('/api/push/unsubscribe', {
    method: 'POST',
    headers,
    body: JSON.stringify({ endpoint: 'http://x' }),
  });
  assert.equal(invalid.status, 400);

  const res = await app('/api/push/unsubscribe', {
    method: 'POST',
    headers,
    body: JSON.stringify({ endpoint }),
  });
  assert.equal(res.status, 200);
  // 구독 기록과 카운터가 함께 정리된다
  assert.deepEqual((await kv.list({ prefix: 'push:sub:' })).keys, []);
  assert.equal((await kv.get<{ count: number }>(PUSH_SUB_COUNT_KEY, 'json'))?.count, 0);
});

test('secretsMatch: 일치·불일치·길이 차이 판정 (상수 시간 비교)', async () => {
  assert.equal(await secretsMatch('abc', 'abc'), true);
  assert.equal(await secretsMatch('abc', 'abd'), false);
  assert.equal(await secretsMatch('', 'abc'), false);
  assert.equal(await secretsMatch('abc', ''), false);
  assert.equal(await secretsMatch('abcd', 'abc'), false);
});

test('unsubscribeEverywhere: 서버 해제 성공 시에만 브라우저 구독을 끈다, 실패 응답이면 구독을 유지하고 false', async () => {
  let browserUnsubscribed = 0;
  const existing = {
    endpoint: subFor('browser').endpoint,
    unsubscribe: async () => {
      browserUnsubscribed++;
      return true;
    },
  };
  const requests: Array<{ url: string; body: unknown }> = [];
  const record = (status: number) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response('{}', { status });
    }) as typeof fetch;

  assert.equal(await unsubscribeEverywhere(existing, record(200)), true);
  assert.equal(browserUnsubscribed, 1);
  assert.deepEqual(requests, [{ url: '/api/push/unsubscribe', body: { endpoint: existing.endpoint } }]);

  assert.equal(await unsubscribeEverywhere(existing, record(500)), false);
  assert.equal(await unsubscribeEverywhere(existing, record(403)), false);
  assert.equal(browserUnsubscribed, 1);

  // 훅은 실패 시 성공 토스트 대신 실패 안내를 보여야 한다
  const hook = await readFile(new URL('../src/hooks/usePushNotification.ts', import.meta.url), 'utf8');
  assert.match(hook, /if \(!\(await unsubscribeEverywhere\(existing\)\)\) \{\s*showToast\('알림을 끄지 못했어요/);
  assert.doesNotMatch(hook, /fetch\('\/api\/push\/unsubscribe'/);
});

test('test-push.mjs: 기본은 드라이런, 실제 발송은 --send + 확인을 거쳐야만 한다', async () => {
  const src = await readFile(new URL('../scripts/test-push.mjs', import.meta.url), 'utf8');
  assert.match(src, /const sendRequested = args\.includes\('--send'\) && !args\.includes\('--dry-run'\)/);
  // 항상 드라이런을 먼저 호출하고, --send 가 없으면 그 결과만 보고 종료한다
  assert.match(src, /const preview = await callTest\(secret, false\)/);
  assert.match(src, /if \(!sendRequested\) \{[\s\S]*?process\.exit\(0\);\s*\}/);
  assert.match(src, /구독자 \$\{preview\.subscribers\}명에게 실제로 발송할까요\?/);
  assert.match(src, /const result = await callTest\(secret, true\)/);
});

test('POST /api/push/test: 시크릿 없으면 403, dry-run은 발송 없이 대상 수만 반환', async () => {
  const kv = createMockKv({
    'push:sub:abc': {
      endpoint: 'https://fcm.googleapis.com/fcm/send/example-token-123456',
      keys: {
        p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  const app = createApp(kv, {
    PUSH_TEST_SECRET: 'test-secret',
    VAPID_PUBLIC_KEY: 'test-public',
    VAPID_PRIVATE_KEY: 'test-private',
    VAPID_SUBJECT: 'mailto:test@example.com',
  });

  const noAuth = await app('/api/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dry_run: true }),
  });
  assert.equal(noAuth.status, 403);

  const wrongAuth = await app('/api/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-push-test-secret': 'wrong' },
    body: JSON.stringify({ dry_run: true }),
  });
  assert.equal(wrongAuth.status, 403);

  const dry = await app('/api/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-push-test-secret': 'test-secret' },
    body: JSON.stringify({ dry_run: true }),
  });
  assert.equal(dry.status, 200);
  assert.deepEqual(await dry.json(), {
    status: 'dry-run',
    dryRun: true,
    subscribers: 1,
    sent: 0,
    failed: 0,
    removed: 0,
  });
});

test('POST /api/push/test: 시크릿이 맞으면 send: true 일 때만 실제로 발송한다 (기본은 드라이런)', async () => {
  const kp = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const pubRaw = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('base64url');
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const kv = createMockKv({
    'push:sub:live': {
      endpoint: 'https://fcm.googleapis.com/fcm/send/example-token-123456',
      keys: {
        p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  const app = createApp(kv, {
    PUSH_TEST_SECRET: 'test-secret',
    VAPID_PUBLIC_KEY: pubRaw,
    VAPID_PRIVATE_KEY: jwk.d ?? '',
    VAPID_SUBJECT: 'mailto:test@example.com',
  });

  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  try {
    // send 를 명시하지 않으면 시크릿이 맞아도 드라이런이다 — 발송 fetch 가 호출되지 않는다.
    const implicitDry = await app('/api/push/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-push-test-secret': 'test-secret' },
      body: JSON.stringify({ message: '테스트 문구' }),
    });
    assert.equal(implicitDry.status, 200);
    assert.deepEqual(await implicitDry.json(), {
      status: 'dry-run',
      dryRun: true,
      subscribers: 1,
      sent: 0,
      failed: 0,
      removed: 0,
    });
    assert.equal(calls, 0);

    const res = await app('/api/push/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-push-test-secret': 'test-secret' },
      body: JSON.stringify({ message: '테스트 문구', send: true }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { sent: number; subscribers: number; dryRun?: boolean };
    assert.equal(data.dryRun, false);
    assert.equal(data.sent, 1);
    assert.equal(data.subscribers, 1);
    assert.equal(calls, 1);

    // 기존 호출 방식의 명시적 실발송(dry_run: false)도 그대로 실제 발송이다.
    const legacySend = await app('/api/push/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-push-test-secret': 'test-secret' },
      body: JSON.stringify({ message: '테스트 문구', dry_run: false }),
    });
    assert.equal(legacySend.status, 200);
    assert.equal(calls, 2);

    // 빈 시크릿·길이가 다른 시크릿은 모두 거부된다
    const emptySecret = await app('/api/push/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-push-test-secret': '' },
      body: JSON.stringify({ dry_run: true }),
    });
    assert.equal(emptySecret.status, 403);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /api/push/test mode=sunday: 캐시 공지+AI 요약으로 실제 페이로드 조립, 캐시 없으면 409', async () => {
  const notice = sampleNotice(1421, '특별 이벤트');
  const sub = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/example-token-123456',
    keys: {
      p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: '2026-05-24T01:00:00.000Z', notice },
    [aiSummaryCacheKey(1421)]: {
      noticeId: 1421,
      imageUrl: notice.imageUrl,
      contentsHash: await noticeHash(notice),
      summary: '코인 100개를 받을 수 있어요.',
      highlights: ['코인 100개'],
      model: 'test-model',
      createdAt: '2026-05-24T01:00:00.000Z',
    },
    'push:sub:live': sub,
  });
  const app = createApp(kv, {
    PUSH_TEST_SECRET: 'test-secret',
    VAPID_PUBLIC_KEY: 'test-public',
    VAPID_PRIVATE_KEY: 'test-private',
    VAPID_SUBJECT: 'mailto:test@example.com',
  });

  const res = await app('/api/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-push-test-secret': 'test-secret' },
    body: JSON.stringify({ mode: 'sunday', dry_run: true }),
  });
  assert.equal(res.status, 200);
  const data = (await res.json()) as { mode?: string; title?: string; body?: string; subscribers?: number; sent?: number };
  assert.equal(data.mode, 'sunday');
  assert.equal(data.title, '5월 24일(일) 썬데이 메이플');
  assert.equal(data.body, '코인 100개를 받을 수 있어요.');
  assert.equal(data.subscribers, 1);
  assert.equal(data.sent, 0);

  const emptyApp = createApp(createMockKv({ 'push:sub:live': sub }), {
    PUSH_TEST_SECRET: 'test-secret',
    VAPID_PUBLIC_KEY: 'test-public',
    VAPID_PRIVATE_KEY: 'test-private',
    VAPID_SUBJECT: 'mailto:test@example.com',
  });
  const noCache = await emptyApp('/api/push/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-push-test-secret': 'test-secret' },
    body: JSON.stringify({ mode: 'sunday', dry_run: true }),
  });
  assert.equal(noCache.status, 409);
});

test('GET /robots.txt 와 /sitemap.xml: 아카이브 이벤트 URL 포함', async () => {
  const kv = createMockKv();
  await saveArchivedNotice(kv, sampleNotice(1421), new Date());
  const fetchApp = createApp(kv);

  const robots = await fetchApp('/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Sitemap: https:\/\/sundaynotification\.yunyun\.page\/sitemap\.xml/);

  const sitemap = await fetchApp('/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(await sitemap.text(), /https:\/\/sundaynotification\.yunyun\.page\/events\/1421/);
});

test('sitemap.xml: 홈·지난 썬데이·개인정보 처리방침 고정 URL 포함', async () => {
  const sitemap = await createApp(createMockKv())('/sitemap.xml');
  const xml = await sitemap.text();
  assert.match(xml, /<url><loc>https:\/\/sundaynotification\.yunyun\.page\/<\/loc>/);
  assert.match(xml, /<url><loc>https:\/\/sundaynotification\.yunyun\.page\/events<\/loc>/);
  assert.match(xml, /<url><loc>https:\/\/sundaynotification\.yunyun\.page\/privacy<\/loc><\/url>/);
});

test('GET /events/없는ID: 404 SSR + noindex + canonical 제거', async () => {
  const fetchApp = createApp(createMockKv());
  const res = await fetchApp('/events/99999');
  assert.equal(res.status, 404);
  const html = await res.text();
  assert.match(html, /data-page-kind="not-found"/);
  assert.match(html, /name="robots" content="noindex,follow"/);
  assert.doesNotMatch(html, /rel="canonical"/);
  assert.match(html, /data-server-rendered="true"/);
});

test('GET /events: 아카이브 목록 SSR 라우팅 + 전용 메타 제목(상세 페이지 제목과 분리)', async () => {
  const kv = createMockKv();
  await saveArchivedNotice(kv, sampleNotice(1421, '아카이브 공지 제목'), new Date());
  const fetchApp = createApp(kv);
  const res = await fetchApp('/events');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /data-page-kind="archive"/);
  assert.match(html, /아카이브 공지 제목/);
  assert.match(html, /<title>지난 썬데이 아카이브 - 일요일 요정<\/title>/);
  assert.match(html, /property="og:title" content="지난 썬데이 아카이브 - 일요일 요정"/);
  assert.match(html, /name="twitter:title" content="지난 썬데이 아카이브 - 일요일 요정"/);

  // 상세 페이지는 공지 날짜 제목을 그대로 쓴다 (목록과 제목이 겹치지 않는다)
  const detail = await (await fetchApp('/events/1421')).text();
  assert.match(detail, /<title>5월 24일\(일\) 썬데이 메이플 - 일요일 요정<\/title>/);
});

test('GET /events: 진행 중 공지는 제외하고 종료된 지난 썬데이만 표시', async () => {
  const kv = createMockKv();
  await saveArchivedNotice(kv, { ...sampleNotice(2001, '현재 진행중 공지 제목'), dateEventEnd: '2099-01-01T23:59:00+09:00' }, new Date());
  await saveArchivedNotice(kv, { ...sampleNotice(2002, '종료된 지난 공지 제목'), dateEventEnd: '2020-01-01T23:59:00+09:00' }, new Date());
  const res = await createApp(kv)('/events');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /종료된 지난 공지 제목/);
  assert.doesNotMatch(html, /현재 진행중 공지 제목/);

  // 종료된 이벤트가 하나도 없으면 빈 목록으로 내려간다 (안내 문구는 앱이 표시)
  const onlyCurrentKv = createMockKv();
  await saveArchivedNotice(onlyCurrentKv, { ...sampleNotice(2003, '현재 진행중 공지 제목'), dateEventEnd: '2099-01-01T23:59:00+09:00' }, new Date());
  const emptyRes = await createApp(onlyCurrentKv)('/events');
  const emptyHtml = await emptyRes.text();
  assert.match(emptyHtml, /"events":\[\]/);
});

test('GET /: 캐시된 공지 SSR + 초기 데이터 JSON 이스케이프', async () => {
  const evil = sampleNotice(9, '악성 </script><script>alert(1)</script> 제목');
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: '2026-05-24T01:00:00.000Z', notice: { ...evil, dateEventEnd: '2027-05-25T23:59:00+09:00' } },
  });
  const fetchApp = createApp(kv);
  const res = await fetchApp('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /data-server-rendered="true"/);
  assert.match(html, /id="initial-page"/);
  assert.doesNotMatch(html, /<\/script><script>alert\(1\)<\/script>/);
});

test('GET /: 동기화 캐시 없음(503) 시 SSR 상태코드 503 전파', async () => {
  const fetchApp = createApp(createMockKv());
  const res = await fetchApp('/');
  assert.equal(res.status, 503);
  assert.match(await res.text(), /data-page-kind="home"/);
});

test('HEAD /events: 본문 없이 200', async () => {
  const fetchApp = createApp(createMockKv());
  const res = await fetchApp('/events', { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '');
});

test('GET /privacy: 200 SSR 라우팅(KV 미사용) + 전용 메타/Canonical, HEAD 200, POST 405', async () => {
  const fetchApp = createApp(createMockKv());
  const res = await fetchApp('/privacy');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Security-Policy'), CSP_POLICY);
  const html = await res.text();
  assert.match(html, /data-page-kind="privacy"/);
  assert.match(html, /<title>개인정보 처리방침 - 일요일 요정<\/title>/);
  assert.match(html, /rel="canonical" href="https:\/\/sundaynotification\.yunyun\.page\/privacy"/);
  assert.match(html, /property="og:url" content="https:\/\/sundaynotification\.yunyun\.page\/privacy"/);
  assert.match(html, /property="og:title" content="개인정보 처리방침 - 일요일 요정"/);
  assert.match(html, /property="og:description" content="[^"]*구독 정보의 수집 목적/);
  // 색인 대상 페이지: noindex 주입 없음
  assert.doesNotMatch(html, /name="robots"/);

  const head = await fetchApp('/privacy', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const post = await fetchApp('/privacy', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('Allow'), 'GET, HEAD');
});

test('개인정보 처리방침: 필수 기재 항목과 진입 링크(푸터·알림 모달·설치 모달) 반영', async () => {
  const meta = pageMetadata({ kind: 'privacy' });
  assert.equal(meta.title, '개인정보 처리방침 - 일요일 요정');
  assert.equal(meta.canonical, 'https://sundaynotification.yunyun.page/privacy');
  assert.equal(ogTagsForPage({ kind: 'privacy' }), null);
  assert.match(renderSeoData({ kind: 'privacy' }, meta.canonical), /"name":"개인정보 처리방침"/);

  const policy = await readFile(new URL('../src/components/PrivacyPolicy.tsx', import.meta.url), 'utf8');
  const policyValues = await readFile(new URL('../src/privacy.ts', import.meta.url), 'utf8');
  for (const required of [
    '수집 목적', // 목적
    '수집 항목',
    'p256dh',
    'auth', // 항목
    '보관 기간',
    '365일', // 보관 기간 (PUSH_SUB_TTL_SECONDS)
    '거부 권리',
    '불이익', // 거부 권리 및 불이익
    'Cloudflare Workers KV',
    '푸시 서비스', // 처리 위탁
  ]) {
    assert.ok(policy.includes(required), `처리방침에 "${required}" 기재 필요`);
  }
  // 문의처는 상수로 분리해 두고 화면과 테스트가 같은 값을 쓴다
  assert.ok(policyValues.includes(PRIVACY_CONTACT_EMAIL));
  assert.match(policy, /\{PRIVACY_CONTACT_EMAIL\}/);
  assert.match(policy, /<h1 id="privacy-title" className="privacy-title">/);

  const app = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /<a className="footer-link" href="\/privacy">개인정보 처리방침<\/a>/);
  const header = await readFile(new URL('../src/components/Header.tsx', import.meta.url), 'utf8');
  assert.match(header, /<PushPrivacyNote \/>/);
  const installModal = await readFile(
    new URL('../src/components/InstallGuideModal.tsx', import.meta.url),
    'utf8'
  );
  assert.match(installModal, /<PushPrivacyNote \/>/);
});

test('Vite dev 내부 경로(/@vite/client 등)는 로컬에서 404 SSR로 가로채지 않고 ASSETS로 위임', async () => {
  const handler = createHandler({ renderPage: stubRenderPage });
  const env = createEnv(createMockKv());
  for (const path of ['/@vite/client', '/@react-refresh']) {
    const res = await handler.fetch(new Request(`http://127.0.0.1:5173${path}`), env);
    const body = await res.text();
    assert.ok(!body.includes('data-page-kind="not-found"'), `${path} should delegate to ASSETS`);
  }
});

test('알 수 없는 페이지 경로: 소프트 404 대신 404 SSR, 없는 자산 경로는 404', async () => {
  const fetchApp = createApp(createMockKv());
  const soft = await fetchApp('/no-such-page');
  assert.equal(soft.status, 404);
  assert.match(await soft.text(), /data-page-kind="not-found"/);

  // ASSETS 스텁은 SPA 폴백 셸(200 text/html)을 반환하므로 워커가 404로 교정해야 함
  const asset = await fetchApp('/missing.js');
  assert.equal(asset.status, 404);
});

test('페이지 경로에 POST: 405', async () => {
  const fetchApp = createApp(createMockKv());
  const res = await fetchApp('/events', { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('Allow'), 'GET, HEAD');
});

test('sync 워크플로: schedule cron이 한국 시각 09~12시(매 시 07분)에만 존재하고 GitHub Actions 직접 KV 기록 계약을 유지', async () => {
  const yaml = await readFile(new URL('../.github/workflows/scheduled-sync.yml', import.meta.url), 'utf-8');
  const cron = /cron:\s*'([^']+)'/.exec(yaml)?.[1];
  assert.ok(cron, 'schedule cron이 따옴표 포함 한 줄로 존재해야 함');
  const [minute, hour] = cron!.split(' ');
  // 정각(00분)은 GitHub Actions 지연이 가장 심한 시간대다 (README 운영 노트 참고).
  assert.equal(minute, '7', '정각을 피한 07분에 시도해야 함');
  assert.equal(hour, '0-3', '한국 시각(KST=UTC+9) 09~12시에만 시도해야 함');
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /node scripts\/scheduled-sync\.mjs/);
  assert.match(yaml, /CLOUDFLARE_API_TOKEN/);
  assert.doesNotMatch(yaml, /internal\/sync|x-sync-secret|SYNC_SECRET/);
  assert.match(yaml, /concurrency:/);
  assert.match(yaml, /timeout-minutes:\s*\d+/, '멈춘 러너 상한이 필요함');
  assert.doesNotMatch(yaml, /stale 재검증/, '온디맨드 재검증은 폐기됨 (Worker KV 읽기 전용)');
});

test('deploy 워크플로·로컬 설정: job별 timeout-minutes, engines node >=24, .dev.vars.example 에 PUSH_TEST_SECRET', async () => {
  const yaml = await readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf-8');
  assert.equal(yaml.match(/timeout-minutes:\s*\d+/g)?.length, 2, 'verify·deploy 두 job 모두 상한 필요');
  assert.match(yaml, /node-version:\s*24/);

  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8')) as {
    engines?: { node?: string };
  };
  assert.equal(pkg.engines?.node, '>=24', '테스트가 Node 네이티브 타입 스트리핑에 의존한다');

  const devVars = await readFile(new URL('../.dev.vars.example', import.meta.url), 'utf-8');
  assert.match(devVars, /^PUSH_TEST_SECRET=$/m);
  assert.match(devVars, /VAPID_PUBLIC_KEY=/);
});
