# 일요일 요정 (sundaynotification)

메이플스토리 `썬데이` 이벤트의 최신 공지와 수집된 이벤트 아카이브를 제공하는 페이지입니다.
Cloudflare Workers (서버 렌더링 + API + KV + Web Push) 위에서 동작하는 Vite + React + TypeScript 앱입니다. 주기 동기화는 Cloudflare Workers Cron이 아니라 GitHub Actions schedule이 `POST /internal/sync`를 호출해 수행합니다 (내부 지침은 `AGENTS.md` 참고).

운영 사이트: https://sundaynotification.yunyun.page/

## 실제 작동 화면

2026-12-12에 운영 사이트에서 직접 캡처한 화면입니다. 아래 캡처는 뷰포트가 아닌 **페이지 전체를 한 장으로 찍은 뒤 축소해 표시**한 것입니다 (원본 너비 1893px → 표시 너비 720px, 약 38% 축소).

### 홈 (이번 주 썬데이)

<img src="docs/screenshots/home-full.png" alt="홈 화면 - 진행 중인 이번 주 썬데이 메이플 공지 (전체 페이지 캡처, 원본 1893×2129px를 너비 720px로 약 38% 축소 표시)" width="720">

- 진행 중인 공지의 본문 이미지·기간이 그대로 렌더링되고, 상단에서 공식 공지 링크와 공유를 제공합니다.
- 푸시 알림 토글(종 아이콘)과 테마 토글(해 아이콘)이 헤더에 있습니다.

### 지난 썬데이 아카이브 목록 (`/events`)

<img src="docs/screenshots/events-full.png" alt="지난 썬데이 아카이브 목록 (전체 페이지 캡처, 원본 1893×1611px를 너비 720px로 약 38% 축소 표시)" width="720">

- 종료된 공지만 최신 순으로 표시됩니다. 진행 중인 공지(1425)는 목록에서 제외됩니다.

### 이벤트 상세 (`/events/1425`)

<img src="docs/screenshots/event-1425-full.png" alt="이벤트 상세 화면 - 12월 13일 썬데이 메이플 (전체 페이지 캡처, 원본 1893×2229px를 너비 720px로 약 38% 축소 표시)" width="720">

- 개별 공지 페이지도 서버 렌더링되며, 공유 시 OG 미리보기에도 같은 제목/요약이 적용됩니다.

## 구조

```text
worker/        Cloudflare Worker (/api/sunday-event, /api/push/*, /internal/sync) + KV/Web Push
src/           React UI (보더리스 에디토리얼 디자인, DOMPurify 방어, 푸시 알림 토글)
tests/         node:test 단위 테스트
public/        sw.js, manifest.webmanifest, favicon, theme-init.js, _headers
.github/workflows/deploy.yml   main 푸시 시 검증 + Cloudflare 배포 + Worker 시크릿 동기화
.github/workflows/scheduled-sync.yml     15분마다 POST /internal/sync 호출 (GitHub Actions schedule)
wrangler.jsonc Workers, KV, VAPID 공개 설정 (Cron 트리거 없음)
AGENTS.md      내부 지침 (스케줄링 규칙 등)
```

홈과 이벤트 아카이브(`/events`, `/events/:noticeId`)는 Worker가 첫 HTML을 서버 렌더링합니다. 수집된 이벤트 공지는 KV에 보관하고 25일 경과 시 넥슨 API에서 갱신하며, `/sitemap.xml`과 `/robots.txt`에서 검색 색인 경로를 제공합니다. API 데이터가 30일 이내 갱신되지 않으면 아카이브에서 제외됩니다.

## 실제 작동 예시

아래 응답은 2026-12-12에 운영 사이트에서 실제로 캡처한 것입니다. 본문 HTML처럼 긴 필드는 가독성을 위해 축약했고, 비밀값은 플레이스홀더로 표기합니다.

### 헬스 체크

```bash
curl https://sundaynotification.yunyun.page/api/health
```

```json
{"status":"ok","service":"sundaynotification"}
```

### 최신 썬데이 공지 (`GET /api/sunday-event`)

```bash
curl https://sundaynotification.yunyun.page/api/sunday-event
```

```json
{
  "status": "ok",
  "notice": {
    "noticeId": 1425,
    "title": "썬데이 메이플",
    "url": "https://maplestory.nexon.com/News/Event/1425",
    "imageUrl": "https://lwi.nexon.com/maplestory/2026/1122_sundaymaple/261213_W3SKDJF2KDJFS.png",
    "startAt": "2026-12-13 00:00",
    "endAt": "2026-12-13 23:59",
    "dateEventEnd": "2026-12-13T23:59+09:00",
    "contentsHtml": "<div class=\"gen_container\" …><img src=\"https://lwi.nexon.com/…/261213_W3SKDJF2KDJFS.png\" fetchpriority=\"high\" decoding=\"async\"> …(본문 HTML은 축약)"
  },
  "summary": null,
  "fetchedAt": "2026-12-12T13:36:02.086Z"
}
```

- `fetchedAt`은 마지막으로 넥슨 원본을 조회한 시각(UTC)입니다. 15분이 지나면 다음 요청에서 원본을 다시 조회해 수정본을 반영합니다.
- 공지 기간이 끝난 캐시는 응답 시점에 자동으로 `notice: null`이 됩니다.
- `summary`는 AI 요약(`GEMINI_API_KEY` 설정 시)이 있으면 채워지고, 없으면 `null`입니다.

### 공지 아카이브 목록 (`GET /api/sunday-events`)

최신 종료일 순으로 정렬된 수집 공지 목록입니다 (앞부분만 발췌).

```bash
curl https://sundaynotification.yunyun.page/api/sunday-events
```

```json
{
  "events": [
    { "noticeId": 1425, "title": "썬데이 메이플", "startAt": "2026-12-13 00:00", "endAt": "2026-12-13 23:59", "dateEventEnd": "2026-12-13T23:59+09:00" },
    { "noticeId": 1424, "title": "썬데이 메이플", "startAt": "2026-12-06 00:00", "endAt": "2026-12-06 23:59", "dateEventEnd": "2026-12-06T23:59:00+09:00" }
  ]
}
```

개별 아카이브는 `/events/:noticeId`(예: https://sundaynotification.yunyun.page/events/1425)로 봅니다. 종료된 공지만 `/events` 목록에 표시됩니다.

### 사이트맵 (`GET /sitemap.xml`)

```bash
curl https://sundaynotification.yunyun.page/sitemap.xml
```

```xml
<?xml version="1.0" encoding="UTF-8"?><urlset …>
  <url><loc>https://sundaynotification.yunyun.page/</loc><lastmod>2026-12-12</lastmod></url>
  <url><loc>https://sundaynotification.yunyun.page/events</loc><lastmod>2026-12-12</lastmod></url>
  <url><loc>https://sundaynotification.yunyun.page/events/1425</loc><lastmod>2026-12-12</lastmod></url>
  <url><loc>https://sundaynotification.yunyun.page/events/1424</loc><lastmod>2026-12-06</lastmod></url>
</urlset>
```

### 내부 동기화 트리거 (`POST /internal/sync`)

GitHub Actions schedule이 15분마다 호출하는 엔드포인트입니다. 비밀 헤더가 없거나 틀리면 **fail-closed 403**입니다.

```bash
# 비밀값 없음 → 403
curl -s -X POST https://sundaynotification.yunyun.page/internal/sync
# {"error":"Forbidden"}   HTTP:403

# 올바른 SYNC_SECRET → 200 (실제 값은 GitHub Secrets에만 존재)
curl -s -X POST -H "x-sync-secret: <SYNC_SECRET>" -H "Content-Type: application/json" -d '{}' \
  https://sundaynotification.yunyun.page/internal/sync
```

```json
{"status":"ok","scheduled":{"action":"skipped_success","attempts":1},"periodic":{"action":"skipped_fresh"}}
```

- `scheduled.action`: 당일 1회 동기화 결과. `synced` / `skipped_success`(오늘 이미 성공) / `waiting_notice`(금요일 공지 대기) / `failed`
- `periodic.action`: `refreshed`(캐시가 15분 이상 오래돼 원본 재조회) / `skipped_fresh` / `failed`

수동 실행 예시:

```bash
gh workflow run scheduled-sync.yml
gh run list --workflow=scheduled-sync.yml --limit 3
# completed  success  Scheduled Sync  workflow_dispatch  …  7s
```

### 푸시 구독 (`POST /api/push/subscribe`)

브라우저의 PushManager 구독 결과를 그대로 보냅니다 (아래 값은 플레이스홀더).

```bash
curl -X POST https://sundaynotification.yunyun.page/api/push/subscribe \
  -H "Origin: https://sundaynotification.yunyun.page" \
  -H "Content-Type: application/json" \
  -d '{"endpoint":"https://fcm.googleapis.com/fcm/send/EXAMPLE_TOKEN","keys":{"p256dh":"<base64url>","auth":"<base64url>"}}'
# 201 {"status":"subscribed"}
```

Origin이 없으면 403, 형식이 잘못되면 400을 반환합니다. 구독 해제는 `POST /api/push/unsubscribe`입니다.

## 자동 동기화 & Web Push 알림

- **스케줄**: GitHub Actions(`.github/workflows/scheduled-sync.yml`)가 **15분마다** Worker의 `POST /internal/sync`(헤더 `x-sync-secret`, `SYNC_SECRET` 미설정 시 fail-closed 403)를 호출합니다. 엔드포인트는 당일 1회 동기화(`runScheduledSync`, KST 날짜 기준 첫 성공 후 당일 생략)와 캐시 15분 stale 시 원본 재조회(`runPeriodicRefresh`)를 순서대로 실행하므로, 당일 공지가 수정돼도 수정본으로 갱신됩니다. API/홈 캐시 응답도 마지막 수집 후 15분이 지나면 요청 시점에 재검증합니다. GitHub Actions cron은 best-effort(지연/누락 가능)입니다.
- **재시도**: 공지 목록 또는 상세 조회 실패 시 기존 정상 캐시는 유지되고, 다음 스케줄(15분 뒤)과 주기 갱신에서 재시도됩니다. 본문 수정이 감지됐지만 푸시가 보류된 경우(요약 실패 등) 수정 이력(`sunday:notice-change:v1:`)을 기준으로 다음 갱신 때 발송을 재시도합니다.
- **즉시 푸시 발송**: 썬데이 메이플 공지와 이미지를 가져오는 즉시, 동일한 `(noticeId, imageUrl)` 조합에 대해 최초 1회만 RFC 8291 암호화 + VAPID 서명으로 구독자에게 알림(이벤트 이미지 포함)을 발송합니다. 본문만 수정된 경우 별도 수정 키(`notice-change` 해시)로 1회만 수정 푸시를 보냅니다. 만료(`404`/`410`)된 구독은 자동 정리됩니다.
- **AI 본문 요약 (선택)**: `GEMINI_API_KEY`가 설정되어 있으면 Gemini 4 Hydrogen(`gemini-4-hydrogen`, `GEMINI_MODEL`로 변경 가능)이 본문 이미지를 읽어 핵심 혜택을 추출하고, 푸시 제목은 `{M}월 {D}일({요일}) 썬데이 메이플`이고, 본문에는 제목·기간 줄 없이 AI 요약만 실립니다. 요약은 KV(`sunday:ai-summary:v1:{noticeId}`, 30일)에 캐시해 재시도 시 재호출하지 않으며, 이미 발송한 공지여도 캐시에 요약이 없으면 OG/공유 미리보기용으로 생성하되 푸시는 중복 차단으로 다시 보내지 않습니다. Gemini가 설정된 경우 요약이 확보될 때까지 푸시를 보류하고(스케줄 동기화는 실패로 처리해 다음 시도에서 재시도), 키가 설정되지 않은 경우에는 `새로운 썬데이 메이플 이벤트가 도착했어요!` 폴백 본문으로 발송합니다. 같은 요약은 `/api/sunday-event` 응답의 `summary` 필드(최상위 + `notice.summary`, 없으면 `null`)로 내려가 공유 문구와 홈/상세 OG 미리보기(`og:description`)에도 기간 템플릿보다 우선해 쓰이며, 지난 썬데이 아카이브의 설명은 meta/OG 모두 정적 문구를 사용합니다. 공유 문구는 `{M}월 {D}일(일) 썬데이 메이플 - 일요일 요정`(날짜 없으면 `썬데이 메이플 - 일요일 요정`) + 요약 + `https://sundaynotification.yunyun.page/?notice={noticeId}`의 3단 형식으로 `navigator.share`의 `text`와 클립보드에 함께 실으며(`url` 분리 전달 없음, 카카오톡 `title - text` 강제 결합 방지를 위해 `title`도 넘기지 않음), `?notice=` 쿼리가 카카오톡 OG 캐시의 주간 갱신 키가 됩니다. 같은 제목 형식이 OG `og:title`과 문서 `<title>`에도 통일 적용됩니다.

## 로컬 실행

```bash
npm install
cp .dev.vars.example .dev.vars   # NEXON_API_KEY, GEMINI_API_KEY(선택) 및 VAPID 키 입력 (git에 올라가지 않음)
npm run dev
```

- **로컬 dev/preview(localhost)는 운영 데이터를 실시간으로 가져옵니다.** 요청 호스트가 `localhost`/`127.0.0.1`이면 워커가 운영 API(`/api/sunday-event`, `/api/sunday-events`, `/sitemap.xml`)를 매 요청 조회해 SSR·API 응답에 사용합니다 (`worker/handler.ts`의 live 분기). 운영 도메인에서는 이 분기가 절대 동작하지 않으며, 실패하면 로컬 KV로 폴백합니다. 로컬 쓰기(구독 등록 등)는 로컬 KV에 남습니다.
- **로컬 화면 확인은 `npm run preview:cloud`를 권장합니다.** 배포 빌드 그대로(CSS `<link>` 렌더 차단) 서빙하므로 페이지 이동 시 dev 특유의 무스타일/검은 화면 플래시가 없습니다. `npm run dev`는 코드 수정·HMR 확인용이며, 프리뷰는 코드 수정 후 `npm run build`를 먼저 해야 최신 빌드가 반영됩니다.
- `npm run kv:pull`(`scripts/pull-cloud-kv.mjs`): 운영 KV를 로컬 KV로 스냅샷 복사하는 보조 도구 (오프라인 작업·스케줄러 로컬 테스트용). `npm run dev:cloud`/`preview:cloud`는 pull 후 서버를 기동합니다.
- 실시간 원격 바인딩(`wrangler.jsonc` KV `remote: true`)은 이 계정에서 workers.dev가 Cloudflare Access 뒤에 있어 비대화형 세션으로는 연결이 막힙니다. Access 서비스 토큰(`CLOUDFLARE_ACCESS_CLIENT_ID`/`SECRET`)을 만들면 켤 수 있지만, 로컬 쓰기가 운영 KV에 그대로 반영되므로 기본값으로는 위 live 방식을 씁니다.

## 시크릿 및 환경 변수 (운영)

API 키와 VAPID 개인키는 코드에 두지 않고 GitHub Repository Secrets로 관리하며, 배포 시 GitHub Actions(`.github/workflows/deploy.yml`)가 Cloudflare Worker에 자동 동기화합니다.

- **GitHub Secrets**: `CLOUDFLARE_API_TOKEN`, `NEXON_API_KEY`, `GEMINI_API_KEY`, `VAPID_PRIVATE_KEY`, `SYNC_SECRET` (`/internal/sync` 인증용, 배포 시 Worker secret으로 동기화)
- **GitHub Variables**: `CLOUDFLARE_ACCOUNT_ID`, `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT` (`GEMINI_MODEL`은 Worker 변수로 변경 가능)

수동으로 Worker 시크릿을 등록해야 할 경우:

```bash
npx wrangler login
npx wrangler secret put NEXON_API_KEY
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put SYNC_SECRET
```

## 검증 / 배포 (CI/CD)

`main` 브랜치 푸시 또는 `workflow_dispatch` 실행 시 `.github/workflows/deploy.yml`이 타입체크·단위 테스트·프로덕션 빌드를 검증한 뒤 Cloudflare Workers로 자동 배포합니다. Workers Cron은 사용하지 않으며(`wrangler.jsonc`에 `triggers` 없음), 주기 실행은 `.github/workflows/scheduled-sync.yml`의 GitHub Actions schedule이 담당합니다.

로컬 검증 및 수동 배포 명령어:

```bash
npm run cf:types
npm run typecheck
npm test
npm run build
npm run deploy
```
