# 내부 지침

이 문서는 이 저장소에서 작업 시 지켜야 하는 아키텍처 규칙이다. 규칙을 바꾸려면 이 문서와 README를 함께 갱신한다.

## 스케줄링 (중요)

- **주기 실행은 GitHub Actions schedule만 사용한다.** `.github/workflows/scheduled-sync.yml`이 한국 시각 매일 09~12시(매 시 07분, `7 0-3 * * *` UTC)에만 `scripts/scheduled-sync.mjs`를 실행한다. 정각(00분)은 GitHub Actions 지연이 가장 심한 시간대라 피한다. 러너가 데이터 수집·가공(넥슨 조회, Gemini 요약, 푸시 발송)을 마친 뒤 wrangler CLI(`kv key get/list` 읽기, `kv bulk put`/`kv bulk delete` 쓰기)로 Cloudflare KV(`SUNDAY_KV`)에 직접 기록한다. Worker HTTP 엔드포인트를 경유하지 않는다.
  - 넥슨 조회는 공지를 받아올 때까지 1분 간격으로 최대 3회 재시도한다(`DEFAULT_NOTICE_FETCH_RETRY`).
  - 이번 주 공지를 받아오면 일요일(이벤트 종료, `dateEventEnd`)까지 원본 갱신을 멈춘다. AI 요약 보류 중일 때만 예외로 재시도한다.
  - 사진/본문 정보는 AI 요약과 별개로 수신 즉시 KV·아카이브에 기록한다(요약은 병행 실행).
  - 러너는 새 공지를 받아올 때 대표 이미지 크기(`imageWidth`/`imageHeight`)를 조회해 공지 필드로 저장하고, 본문 HTML을 파서 기반 새니타이저(`scripts/sanitize-notice.mjs`, DOMPurify + jsdom)로 한 번 더 정리한 뒤 `htmlSanitized` 표시를 남긴다. 크기가 비어 있는 진행 중 공지는 이미지만 따로 조회해 캐시와 아카이브에 함께 덧붙인다. 이미 저장된 공지의 `contentsHtml`은 변경 감지가 수정으로 오판해 중복 푸시를 보내지 않도록 다시 쓰지 않는다.
  - **Gemini 요약 모델은 무료 티어(Free tier)에서 호출 가능한 모델로만 설정한다.** 기본 폴백 체인은 `gemini-helium` → `gemini-4-hydrogen` → `gemini-3.8-flash` → `gemini-3.6-flash`이며, 유료 전용 모델(`gemini-4-neon`, `gemini-4-carbon` 등)은 넣지 않는다. `GEMINI_MODEL`로 시작 모델을 바꿀 때도 무료 티어 가능 모델만 지정한다.
- **Cloudflare Workers Cron은 사용하지 않는다.**
  - `wrangler.jsonc`에 `triggers.crons`를 넣지 않는다.
  - Worker에 `scheduled` 핸들러를 만들지 않는다.
  - 기존에 Workers 크론으로 구현돼 있던 작업(일일 동기화, 주기 갱신, 아카이브 갱신)은 전부 위 러너 스크립트 경유로 처리한다.
- GitHub Actions의 역할은 두 가지뿐이다.
  - `deploy.yml`: main 푸시 시 검증 + Cloudflare 배포 + Worker 시크릿 동기화
  - `scheduled-sync.yml`: 스케줄로 러너 동기화 스크립트 실행
- 새 주기 작업이 필요하면 Workers 크론이나 Worker 인증 엔드포인트가 아니라 러너 스크립트 + wrangler CLI 직접 기록 패턴을 따른다.
- GitHub Actions cron은 best-effort라 지연/누락이 있을 수 있다. 지연/누락은 `/api/health`의 `stale`과 `lastSyncAt`으로 감지한다. `stale`은 캐시가 없거나, 마지막 동기화 시각과 이번 주 공지 종료 시각 중 늦은 쪽에서 30시간이 지났을 때 `true`다(공지 진행 중에는 러너가 갱신을 멈추므로 종료 시각을 기준에 넣는다. 단, AI 요약 보류 중 `summaryPendingSince`가 있으면 종료 시각 유예 없이 마지막 동기화 시각 기준으로 판정한다). HTTP 상태는 항상 200이다.
- **Worker 런타임은 KV 읽기 전용이다.** `handleSundayEvent`는 방문자 요청 시 넥슨/제미니를 호출하거나 캐시·아카이브를 쓰지 않고, KV에 기록된 공지·요약 캐시만 서빙한다(캐시가 없으면 503). 동기화는 GitHub Actions 스케줄러(`scheduled-sync.yml`)와 수동 실행(`workflow_dispatch`, 로컬 `npm run sync:scheduled`) 경로로만 수행한다.

## 동기화 실행

- Worker에는 동기화 라우트가 없다. 구 `POST /internal/sync` 경로는 404를 반환하며, 전용 시크릿 `SYNC_SECRET`은 폐기·삭제됐다(Cloudflare/GitHub 모두 존재하지 않는다).
- `scripts/scheduled-sync.mjs`는 `worker/sync.ts` 등의 로직을 재사용해 옛 엔드포인트와 같은 순서를 실행한다: `runScheduledSync`(당일 1회 의미론) → `runPeriodicRefresh`(캐시 15분 stale 시 재조회) → `refreshDueArchivedNotices`(25일 경과 아카이브). 이번 주 공지가 이미 진행 중(일요일 종료 전)이면 앞 두 단계는 건너뛰고 아카이브 갱신만 수행한다. KV 쓰기는 버퍼링했다가 마지막에 bulk put/delete로 일괄 반영하며, 실패 경로에서도 동기화 상태 기록은 flush한다.
- 스크립트 실행에 필요한 환경변수: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `NEXON_API_KEY`, `GEMINI_API_KEY`(선택), `VAPID_PRIVATE_KEY`(선택, 푸시 발송 시), `VAPID_PUBLIC_KEY`/`VAPID_SUBJECT`(선택, 없으면 `wrangler.jsonc` vars 폴백). 실제 값은 코드/문서에 기록하지 않는다.

## 배포

- `main` 푸시 시 `deploy.yml`이 타입체크·테스트·빌드 후 Cloudflare Workers로 배포한다. 두 워크플로의 모든 job에는 `timeout-minutes` 상한을 둔다.
- 배포 후 설정(wrangler의 triggers 포함)은 배포본이 기준이다. 로컬 설정만 바꿨다고 운영에 반영된 것으로 보지 않는다.
- 롤백은 Cloudflare 배포 버전 단위로 하며 KV 데이터는 되돌리지 않는다. 절차와 KV 키 계약 주의사항은 README의 롤백 문서를 따른다.

## 비밀값

- 코드에 API 키/시크릿을 쓰지 않는다. 운영 비밀값은 GitHub Secrets가 원본이며, 배포 시 Worker secret으로 동기화한다.
- Worker 시크릿 동기화 대상은 푸시 테스트 라우트에 필요한 `VAPID_PRIVATE_KEY`뿐이다. `PUSH_TEST_SECRET`은 Worker에 수동 등록하는 런타임 전용 시크릿이다. 넥슨/제미니 키는 GitHub Actions 러너(스케줄 동기화)에서만 사용한다.
- 로컬 개발용 값은 `.dev.vars`(gitignore 대상)에만 둔다.
