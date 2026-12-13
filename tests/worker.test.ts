import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createHandler } from '../worker/handler.ts';
import type { WorkerEnv } from '../worker/handler.ts';
import {
  ARCHIVE_PREFIX,
  getArchivedNotice,
  listArchivedNotices,
  refreshDueArchivedNotices,
  saveArchivedNotice,
} from '../worker/archive.ts';
import type { ArchiveKv, ArchivedSundayEvent } from '../worker/archive.ts';
import { CSP_POLICY, DEV_CSP_POLICY, isLocalDevHost } from '../worker/security.ts';
import { applyMeta, applyOgTagsViaRewriter, ogTagsForPage, sundayTitle } from '../worker/seo.ts';
import { KV_CACHE_KEY, KV_SYNC_STATE_KEY, aiSummaryCacheKey, readCachedSundayEvent } from '../worker/sync.ts';
import { buildShareText, shareUrlForNotice } from '../src/share.ts';
import { getKstDateString } from '../worker/nexon.ts';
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
  '<meta name="twitter:card" content="summary" />',
  '<meta name="twitter:title" content="기본 제목" />',
  '<meta name="twitter:description" content="기본 설명" />',
  '<meta name="twitter:image" content="https://sundaynotification.yunyun.page/favicon.png" />',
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

// ---------- worker 엔드포인트 / SSR 라우팅 ----------

test('GET /api/health: 200 + 보안 헤더(CSP) 포함, 동기화 상태 필드 노출', async () => {
  const fetchApp = createApp(createMockKv());
  const res = await fetchApp('/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Security-Policy'), CSP_POLICY);
  assert.deepEqual(await res.json(), {
    status: 'ok',
    service: 'sundaynotification',
    lastSyncAt: null,
    summaryPending: false,
  });

  const pendingKv = createMockKv({
    [KV_CACHE_KEY]: {
      fetchedAt: '2026-05-25T00:00:00.000Z',
      notice: sampleNotice(1421),
      summaryPendingSince: '2026-05-25T00:00:00.000Z',
    },
  });
  const pendingRes = await createApp(pendingKv)('/api/health');
  const pendingBody = (await pendingRes.json()) as { lastSyncAt: string | null; summaryPending: boolean };
  assert.equal(pendingBody.lastSyncAt, '2026-05-25T00:00:00.000Z');
  assert.equal(pendingBody.summaryPending, true);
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

test('헤더 브랜드 락업: 윤윤 허브 링크 + 서비스 로고/명칭 홈 링크 + 테마별 로고 파일 참조', async () => {
  const header = await readFile(new URL('../src/components/Header.tsx', import.meta.url), 'utf8');
  assert.match(header, /href="https:\/\/yunyun\.page"[^>]*aria-label="윤윤 서비스 허브로 이동"/);
  assert.match(header, /https:\/\/yunyun\.page\/logo-mark\.svg/);
  assert.match(header, /https:\/\/yunyun\.page\/favicon\.svg/);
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

test('GET /api/sunday-event: 캐시 없음 + API 키 없음 → 503 unconfigured', async () => {
  const fetchApp = createApp(createMockKv());
  const res = await fetchApp('/api/sunday-event');
  assert.equal(res.status, 503);
  const body = (await res.json()) as { status: string; summary: string | null };
  assert.equal(body.status, 'unconfigured');
  assert.equal(body.summary, null);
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

test('GET /api/sunday-event: 오래된 캐시는 넥슨 수정본으로 재검증하고, 신선한 캐시는 재조회하지 않음', async () => {
  const notice = { ...sampleNotice(1421, '특별 이벤트'), dateEventEnd: '2099-01-01T23:59:00+09:00' };
  const staleFetchedAt = new Date(Date.now() - 3600_000).toISOString();
  const kv = createMockKv({
    [KV_CACHE_KEY]: { fetchedAt: staleFetchedAt, notice },
  });
  const app = createApp(kv, { NEXON_API_KEY: 'test-key' });

  let nexonCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      nexonCalls++;
      if (url.includes('/detail')) {
        return Response.json({
          title: '[썬데이 메이플] 수정 제목',
          contents: '<p>수정된 본문</p><img src="https://cdn.example.com/modified.png">',
        });
      }
      return Response.json({
        event_notice: [{
          title: '[썬데이 메이플] 수정 제목',
          url: 'https://maplestory.nexon.com/News/Event/1421',
          thumbnail_url: 'https://cdn.example.com/thumb.png',
          notice_id: 1421,
          date: '2098-12-31T10:00:00+09:00',
          date_event_start: '2098-12-31T10:00:00+09:00',
          date_event_end: '2099-01-01T23:59:00+09:00',
        }],
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const res = await app('/api/sunday-event');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { notice: SundayEventNotice | null };
    assert.equal(body.notice?.title, '[썬데이 메이플] 수정 제목');
    assert.ok(body.notice?.contentsHtml.includes('수정된 본문'));
    assert.ok(nexonCalls > 0);

    const callsAfterRevalidate = nexonCalls;
    const res2 = await app('/api/sunday-event');
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as { notice: SundayEventNotice | null };
    assert.ok(body2.notice?.contentsHtml.includes('수정된 본문'));
    assert.equal(nexonCalls, callsAfterRevalidate);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /internal/sync: SYNC_SECRET 없거나 불일치면 403, GET이면 405 (Workers Cron 미사용, GitHub Actions 전용 트리거)', async () => {
  const kv = createMockKv();
  const noSecretApp = createApp(kv, { NEXON_API_KEY: 'test-key' });
  const noSecret = await noSecretApp('/internal/sync', { method: 'POST', headers: { 'x-sync-secret': 'anything' } });
  assert.equal(noSecret.status, 403);

  const app = createApp(kv, { NEXON_API_KEY: 'test-key', SYNC_SECRET: 'sync-secret-value' });
  const wrong = await app('/internal/sync', { method: 'POST', headers: { 'x-sync-secret': 'wrong' } });
  assert.equal(wrong.status, 403);

  const getRes = await app('/internal/sync', { method: 'GET', headers: { 'x-sync-secret': 'sync-secret-value' } });
  assert.equal(getRes.status, 405);
});

test('POST /internal/sync: 올바른 시크릿이면 동기화를 실행하고 결과를 반환', async () => {
  const kv = createMockKv();
  const app = createApp(kv, { NEXON_API_KEY: 'test-key', SYNC_SECRET: 'sync-secret-value' });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      return Response.json({ event_notice: [] });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const res = await app('/internal/sync', {
      method: 'POST',
      headers: { 'x-sync-secret': 'sync-secret-value', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      status: string;
      scheduled: { action: string };
      periodic: { action: string };
    };
    assert.equal(body.status, 'ok');
    assert.equal(body.scheduled.action, 'synced');
    assert.equal(body.periodic.action, 'skipped_fresh');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /internal/sync: scheduled 실패 시 periodic을 중복 실행하지 않고 502로 노출', async () => {
  const kv = createMockKv();
  const app = createApp(kv, { NEXON_API_KEY: 'test-key', SYNC_SECRET: 'sync-secret-value' });

  let nexonCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      nexonCalls++;
      return new Response('err', { status: 500 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const res = await app('/internal/sync', {
      method: 'POST',
      headers: { 'x-sync-secret': 'sync-secret-value', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 502);
    assert.equal(nexonCalls, 1);
    const body = (await res.json()) as {
      status: string;
      scheduled: { action: string };
      periodic: { action: string };
    };
    assert.equal(body.status, 'error');
    assert.equal(body.scheduled.action, 'failed');
    assert.equal(body.periodic.action, 'skipped_after_scheduled');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('POST /internal/sync: scheduled가 skipped_success여도 periodic이 실패하면 502로 노출', async () => {
  const todayKst = getKstDateString(new Date());
  const kv = createMockKv({
    [KV_SYNC_STATE_KEY]: {
      dateKst: todayKst,
      status: 'success',
      attempts: 1,
      lastAttemptAt: new Date().toISOString(),
      lastSuccessAt: new Date().toISOString(),
      lastError: null,
    },
    [KV_CACHE_KEY]: {
      fetchedAt: new Date(Date.now() - 3600_000).toISOString(),
      notice: sampleNotice(1425, '썬데이 메이플'),
    },
  });
  const app = createApp(kv, { NEXON_API_KEY: 'test-key', SYNC_SECRET: 'sync-secret-value' });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('open.api.nexon.com')) {
      return new Response('err', { status: 500 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  try {
    const res = await app('/internal/sync', {
      method: 'POST',
      headers: { 'x-sync-secret': 'sync-secret-value', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 502);
    const body = (await res.json()) as {
      status: string;
      scheduled: { action: string };
      periodic: { action: string };
    };
    assert.equal(body.status, 'error');
    assert.equal(body.scheduled.action, 'skipped_success');
    assert.equal(body.periodic.action, 'failed');
  } finally {
    globalThis.fetch = originalFetch;
  }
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

test('POST /api/push/test: 시크릿이 맞으면 실제로 발송한다', async () => {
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
    const res = await app('/api/push/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-push-test-secret': 'test-secret' },
      body: JSON.stringify({ message: '테스트 문구' }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { sent: number; subscribers: number };
    assert.equal(data.sent, 1);
    assert.equal(data.subscribers, 1);
    assert.equal(calls, 1);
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

test('GET /events: 아카이브 목록 SSR 라우팅 + 메타 제목', async () => {
  const kv = createMockKv();
  await saveArchivedNotice(kv, sampleNotice(1421, '아카이브 공지 제목'), new Date());
  const fetchApp = createApp(kv);
  const res = await fetchApp('/events');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /data-page-kind="archive"/);
  assert.match(html, /아카이브 공지 제목/);
  assert.match(html, /<title>5월 24일\(일\) 썬데이 메이플 - 일요일 요정<\/title>/);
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

test('GET /: API 키 없음(unconfigured 503) 시 SSR 상태코드 503 전파', async () => {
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

test('sync 워크플로: schedule cron이 비정각에 존재하고 내부 동기화 호출 계약을 유지', async () => {
  const yaml = await readFile(new URL('../.github/workflows/scheduled-sync.yml', import.meta.url), 'utf-8');
  const cron = /cron:\s*'([^']+)'/.exec(yaml)?.[1];
  assert.ok(cron, 'schedule cron이 따옴표 포함 한 줄로 존재해야 함');
  const [minute] = cron!.split(' ');
  assert.equal(minute, '7,22,37,52', '정각 부하 회피를 위해 비정각 분이어야 함 (60일 무활동 비활성화 후 cron 변경으로 재활성화)');
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /POST \/internal\/sync|https:\/\/sundaynotification\.yunyun\.page\/internal\/sync/);
  assert.match(yaml, /x-sync-secret/);
  assert.match(yaml, /--max-time/);
  assert.match(yaml, /concurrency:/);
});
