# 일요일 요정 (sundaynotification)

메이플스토리 `썬데이` 이벤트의 최신 공지와 수집된 이벤트 아카이브를 제공하는 페이지입니다.
Cloudflare Workers (서버 렌더링 + API + Cron + KV + Web Push) 위에서 동작하는 Vite + React + TypeScript 앱입니다.

## 구조

```text
worker/        Cloudflare Worker (/api/sunday-event, /api/push/*, scheduled) + KV/Web Push
src/           React UI (보더리스 에디토리얼 디자인, DOMPurify 방어, 푸시 알림 토글)
tests/         node:test 단위 테스트
public/        sw.js, manifest.webmanifest, favicon, theme-init.js, _headers
wrangler.jsonc Workers, KV, Cron, VAPID 공개 설정
```

홈과 이벤트 아카이브(`/events`, `/events/:noticeId`)는 Worker가 첫 HTML을 서버 렌더링합니다. 수집된 이벤트 공지는 KV에 보관하고 25일 경과 시 넥슨 API에서 갱신하며, `/sitemap.xml`과 `/robots.txt`에서 검색 색인 경로를 제공합니다. API 데이터가 30일 이내 갱신되지 않으면 아카이브에서 제외됩니다.

## 자동 동기화 & Web Push 알림

- **스케줄**: 매일 **오전 10:00 (KST, UTC 01:00)**에 Worker Cron이 Nexon Open API를 조회해 `SUNDAY_KV`에 저장합니다.
- **재시도**: 공지 목록 또는 상세 이미지 조회 실패 시 **1분 간격으로 최대 3회 재시도**(10:01, 10:02, 10:03 KST)하며, 기존 정상 캐시는 유지됩니다.
- **즉시 푸시 발송**: 썬데이 메이플 공지와 이미지를 가져오는 즉시, 동일한 `(noticeId, imageUrl)` 조합에 대해 최초 1회만 RFC 8291 암호화 + VAPID 서명으로 구독자에게 알림(이벤트 이미지 포함)을 발송합니다. 만료(`404`/`410`)된 구독은 자동 정리됩니다.

## 로컬 실행

```bash
npm install
cp .dev.vars.example .dev.vars   # NEXON_API_KEY 및 VAPID 키 입력 (git에 올라가지 않음)
npm run dev
```

## 시크릿 및 환경 변수 (운영)

API 키와 VAPID 개인키는 코드에 두지 않고 GitHub Repository Secrets로 관리하며, 배포 시 GitHub Actions(`.github/workflows/deploy.yml`)가 Cloudflare Worker에 자동 동기화합니다.

- **GitHub Secrets**: `CLOUDFLARE_API_TOKEN`, `NEXON_API_KEY`, `VAPID_PRIVATE_KEY`
- **GitHub Variables**: `CLOUDFLARE_ACCOUNT_ID`, `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT`

수동으로 Worker 시크릿을 등록해야 할 경우:

```bash
npx wrangler login
npx wrangler secret put NEXON_API_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
```

## 검증 / 배포 (CI/CD)

`main` 브랜치 푸시 또는 `workflow_dispatch` 실행 시 `.github/workflows/deploy.yml`이 타입체크·단위 테스트·프로덕션 빌드를 검증한 뒤 Cloudflare Workers로 자동 배포합니다. Worker Cron 트리거(`wrangler.jsonc`의 `triggers.crons`)도 배포 시 함께 반영됩니다.

로컬 검증 및 수동 배포 명령어:

```bash
npm run cf:types
npm run typecheck
npm test
npm run build
npm run deploy
```
