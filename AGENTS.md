# 내부 지침

이 문서는 이 저장소에서 작업 시 지켜야 하는 아키텍처 규칙이다. 규칙을 바꾸려면 이 문서와 README를 함께 갱신한다.

## 스케줄링 (중요)

- **주기 실행은 GitHub Actions schedule만 사용한다.** `.github/workflows/scheduled-sync.yml`이 15분마다(`7,22,37,52 * * * *` UTC, 비정각) Worker의 `POST /internal/sync`를 호출한다.
- **Cloudflare Workers Cron은 사용하지 않는다.**
  - `wrangler.jsonc`에 `triggers.crons`를 넣지 않는다.
  - Worker에 `scheduled` 핸들러를 만들지 않는다.
  - 기존에 Workers 크론으로 구현돼 있던 작업(일일 동기화, 주기 갱신, 아카이브 갱신)은 전부 위 엔드포인트 경유로 처리한다.
- GitHub Actions의 역할은 두 가지뿐이다.
  - `deploy.yml`: main 푸시 시 검증 + Cloudflare 배포 + Worker 시크릿 동기화
  - `scheduled-sync.yml`: 스케줄로 `/internal/sync` 호출
- 새 주기 작업이 필요하면 Workers 크론이 아니라 `/internal/sync` 패턴(인증 엔드포인트 + GH schedule)을 따른다.
- GitHub Actions cron은 best-effort라 지연/누락이 있을 수 있다. 그래서 요청 시점 stale 재검증(`handleSundayEvent`, 15분 경과 시 원본 재조회)은 크론이 아니라 온디맨드 경로로 유지한다.

## 동기화 엔드포인트

- `POST /internal/sync`, 헤더 `x-sync-secret: $SYNC_SECRET`. 시크릿 미설정/불일치면 fail-closed 403.
- 엔드포인트는 순서대로 실행한다: `runScheduledSync`(당일 1회 의미론) → `runPeriodicRefresh`(캐시 15분 stale 시 재조회) → `refreshDueArchivedNotices`(25일 경과 아카이브).
- `SYNC_SECRET`은 GitHub Repository Secrets에 등록하고, `deploy.yml`의 시크릿 동기화 단계가 Worker secret으로 반영한다. 실제 값은 코드/문서에 기록하지 않는다.

## 배포

- `main` 푸시 시 `deploy.yml`이 타입체크·테스트·빌드 후 Cloudflare Workers로 배포한다.
- 배포 후 설정(wrangler의 triggers 포함)은 배포본이 기준이다. 로컬 설정만 바꿨다고 운영에 반영된 것으로 보지 않는다.

## 비밀값

- 코드에 API 키/시크릿을 쓰지 않는다. 운영 비밀값은 GitHub Secrets가 원본이며, 배포 시 Worker secret으로 동기화한다.
- 로컬 개발용 값은 `.dev.vars`(gitignore 대상)에만 둔다.
