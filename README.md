# 일요일 요정 (sundaynotification)

메이플스토리 `썬데이` 이벤트의 최신 공지와 수집된 이벤트 아카이브를 제공하는 페이지입니다.
Cloudflare Workers (서버 렌더링 + API + KV + Web Push) 위에서 동작하는 Vite + React + TypeScript 앱입니다. 주기 동기화는 Cloudflare Workers Cron이 아니라 GitHub Actions schedule이 `POST /internal/sync`를 호출해 수행합니다 (내부 지침은 `AGENTS.md` 참고).

## 구조

```text
worker/        Cloudflare Worker (/api/sunday-event, /api/push/*, /internal/sync) + KV/Web Push
src/           React UI (보더리스 에디토리얼 디자인, DOMPurify 방어, 푸시 알림 토글)
tests/         node:test 단위 테스트
public/        sw.js, manifest.webmanifest, favicon, theme-init.js, _headers
wrangler.jsonc Workers, KV, VAPID 공개 설정 (Cron 트리거 없음)
```

홈과 이벤트 아카이브(`/events`, `/events/:noticeId`)는 Worker가 첫 HTML을 서버 렌더링합니다. 수집된 이벤트 공지는 KV에 보관하고 25일 경과 시 넥슨 API에서 갱신하며, `/sitemap.xml`과 `/robots.txt`에서 검색 색인 경로를 제공합니다. API 데이터가 30일 이내 갱신되지 않으면 아카이브에서 제외됩니다.

## 자동 동기화 & Web Push 알림

- **스케줄**: GitHub Actions(`.github/workflows/sync.yml`)가 **15분마다** Worker의 `POST /internal/sync`(헤더 `x-sync-secret`, `SYNC_SECRET` 미설정 시 fail-closed 403)를 호출합니다. 엔드포인트는 당일 1회 동기화(`runScheduledSync`, KST 날짜 기준 첫 성공 후 당일 생략)와 캐시 15분 stale 시 원본 재조회(`runPeriodicRefresh`)를 순서대로 실행하므로, 당일 공지가 수정돼도 수정본으로 갱신됩니다. API/홈 캐시 응답도 마지막 수집 후 15분이 지나면 요청 시점에 재검증합니다. GitHub Actions cron은 best-effort(지연/누락 가능)입니다.
- **재시도**: 공지 목록 또는 상세 조회 실패 시 기존 정상 캐시는 유지되고, 다음 스케줄(15분 뒤)과 주기 갱신에서 재시도됩니다. 본문 수정이 감지됐지만 푸시가 보류된 경우(요약 실패 등) 수정 이력(`sunday:notice-change:v1:`)을 기준으로 다음 갱신 때 발송을 재시도합니다.
- **즉시 푸시 발송**: 썬데이 메이플 공지와 이미지를 가져오는 즉시, 동일한 `(noticeId, imageUrl)` 조합에 대해 최초 1회만 RFC 8291 암호화 + VAPID 서명으로 구독자에게 알림(이벤트 이미지 포함)을 발송합니다. 만료(`404`/`410`)된 구독은 자동 정리됩니다.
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
- **GitHub Variables**: `CLOUDFLARE_ACCOUNT_ID`, `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT` (`GEMINI_MODEL`은 Worker 변수로 직접 설정 시 오버라이드)

수동으로 Worker 시크릿을 등록해야 할 경우:

```bash
npx wrangler login
npx wrangler secret put NEXON_API_KEY
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
```

## 검증 / 배포 (CI/CD)

`main` 브랜치 푸시 또는 `workflow_dispatch` 실행 시 `.github/workflows/deploy.yml`이 타입체크·단위 테스트·프로덕션 빌드를 검증한 뒤 Cloudflare Workers로 자동 배포합니다. Workers Cron은 사용하지 않으며(`wrangler.jsonc`에 `triggers` 없음), 주기 실행은 `.github/workflows/sync.yml`의 GitHub Actions schedule이 담당합니다.

로컬 검증 및 수동 배포 명령어:

```bash
npm run cf:types
npm run typecheck
npm test
npm run build
npm run deploy
```
