# 진단 리포트: GitHub Actions 스케줄 미발화 + 동기화 파이프라인 구조 감사 (2026-12-13)

## 1. GitHub Actions schedule 미발화 — 원인 특정 완료

증거:
- `gh api .../actions/runs?event=schedule` → `total_count=0`. `sync.yml`이 main에 추가된 커밋(`37627ae`, 2026-12-12 13:28) 이후 약 13시간 동안 dispatch 3건만 존재.
- 워크플로 상태는 `active`(451140392), 파일은 기본 브랜치(main)에 존재, `cron: '*/15 * * * *'`는 따옴표 포함 유효 문법, Actions 권한 `enabled=true`, `workflow_dispatch`는 정상 동작 → YAML·활성화·인증 문제가 아님.
- 저장소 공개(public), 생성 `2026-05-22`, 첫 커밋 `2026-11-24` — 186일간 무활동.
- GitHub 공식 문서: "In a public repository, scheduled workflows are automatically disabled when no repository activity has occurred in 60 days." 그리고 "For a deactivated scheduled workflow, if a user with write permissions makes a commit that changes the cron schedule, the workflow will be reactivated."

근본 원인: 저장소 장기 무활동(186일) 기간에 GitHub가 스케줄 실행을 비활성화했고, 이후 `sync.yml`을 추가해도 cron을 변경하는 커밋이 없어 재활성화 조건을 만족하지 못했습니다.

근본 해결안 (Workers Cron으로 이전하지 않음 — AGENTS.md 준수):
- cron을 비정각 분(7,22,37,52)으로 변경하는 커밋을 기본 브랜치에 푸시해 재활성화 트리거 (정각 부하 회피도 겸함).
- 워크플로 enable API를 병행 호출하고, 다음 스케줄 슬롯에서 `event=schedule` 실행이 실제로 생성되는지 검증.
- `POST /internal/sync` curl에 `--max-time`과 네트워크 오류 재시도를 추가하고, 실패를 숨기지 않도록 응답 판정을 강화(아래 H2).

## 2. 구조 감사 발견사항 (심각도 순)

### Critical

**C1. 동시 sync 레이스 — 중복 Gemini 호출·중복 푸시 가능**
- `worker/sync.ts:314` (`syncSundayEventToKv`에 락 없음), `worker/handler.ts:163-176` (stale 시 요청마다 동기 재검증), `worker/push.ts:270-280` (중복 확인 후 발송하는 check-then-act), `worker/push.ts:316-331` (발송 후에만 완료 표시).
- 실패 시나리오: 만료 직후 방문자 2명 또는 방문자+스케줄이 동시에 sync → 둘 다 캐시 미스/미발송 상태로 판정 → Gemini 2회 호출, 푸시 2회 발송, 변경 이력 2건.
- 근본 해결안: isolate 내 singleflight(동시 sync 호출을 하나의 Promise로 합침). 서로 다른 isolate 간 동시성은 KV eventually-consistent 특성상 강한 보장이 불가능하므로, isolate 단위 직렬화를 기본으로 하고 중복 푸시는 해시 기반 멱등성 키로 최종 방어.

**C2. 요약 실패 시 반쪽 상태 고정 (새 본문 + 요약 누락 캐시)**
- `worker/sync.ts:356-365` 본문·아카이브를 먼저 KV에 쓰고, `worker/sync.ts:367-371` 요약 생성, 실패 시 `worker/sync.ts:402-404`에서 throw. `fetchedAt`이 갱신되므로 다음 재시도는 15분 stale까지 지연됩니다.
- 실제 발생: 01:58~03:06 동안 홈페이지에는 새 본문이 보이나 `summary=null`, 푸시 보류.
- 근본 해결안: 요약 상태를 본문 신선도와 분리한 `summaryPendingSince`를 캐시에 명시하고, 주기 갱신(periodic refresh)이 본문이 신선해도 요약 보류 상태면 재시도하게 합니다. 본문 갱신과 요약 확보를 하나의 성공/실패로 취급하지 않습니다.

### High

**H1. 웹 우선순위 결정 기준 취약 (수정 시각 무시, 제목 상시 덮어쓰기)**
- `worker/nexon.ts:286-317`: 정규화된 문자열이 다르면 무조건 웹 우선. `worker/nexon.ts:381,428`: 본문이 동일해도 웹 제목으로 덮어씀.
- 실패 시나리오: 넥슨 마크업 변형/부분 추출(짧은 본문)이 섞이면 정상 API 본문을 오염시킴. 제목 추출 오작동 시 공지명 오염.
- 근본 해결안: 웹 페이지의 `data-modifytime`과 API `date`를 버전 기준으로 비교해 웹이 최신일 때만 웹을 우선하고, 제목은 웹이 실제로 승리했을 때만 채택. 웹 본문은 의미 있는 텍스트 길이를 갖출 때만 후보로 인정.

**H2. 내부 sync 실패 마스킹**
- `worker/handler.ts:471`: `scheduled !== failed || periodic !== failed`라서 한쪽이 실패해도 HTTP 200 → GitHub Actions가 녹색으로 유지되어 장애가 UI에 드러나지 않습니다.
- 근본 해결안: 둘 중 하나라도 실패하면 502. 스케줄 워크플로의 curl이 실패를 그대로 전파하게 합니다.

**H3. Gemini 일시 오류(503/429) 재시도 없음**
- `worker/gemini.ts:250-254`: 503 즉시 null 반환. 타임아웃 abort도 `worker/gemini.ts:273-282`에서 null.
- 실제 발생: 503 2회, 30초 abort 3회 연속 → 요약·푸시 수 시간 보류.
- 근본 해결안: 빠른 실패(503/429) 응답에 한해 1회 재시도(짧은 백오프). 타임아웃(60초) 케이스는 재시도하지 않고 C2의 보류 상태로 넘겨 다음 주기에 복구합니다.

### Medium

**M1. 아카이브 갱신 중단 내성 부족**
- `worker/archive.ts:113-116`: 실행일 게이트를 루프 전에 선점 기록. 중간에 워커가 종료되면 미처리 공지까지 다음 날로 밀립니다.
- 근본 해결안: 전역 게이트 제거, 공지별 `refreshAttemptDate`(이미 존재)만으로 중복 실행을 방지.

**M2. 변경 분류의 사일런트 케이스**
- `worker/sync.ts:407-425`: `contentsHtml` 변경이 아니면 수정 푸시 키 없음. 제목만 변경되면 `skipped_already_notified`를 발송 완료로 간주해 이력을 완료로 표시(푸시 없음) — 의도인지 코드에서 드러나지 않음.
- `worker/push.ts:186-195,299`: 신규/수정 푸시의 tag·topic이 동일해 기기에서 이전 알림을 교체할 수 있음.
- 근본 해결안(이번 범위): 동작은 유지하되 실패/건너뜀 사유를 로그에 명시하고, 제목·날짜만 변경된 경우 완료 표시 조건을 테스트로 고정. tag 분리 여부는 제품 판단 사항으로 잔여 리스크에 기록.

**M3. 관측성 공백**
- `worker/handler.ts:493-497`: `/api/health`가 정적 응답만 반환해 마지막 동기화 시각·요약 보류 여부를 알 수 없음. 스케줄 13시간 미발화를 앱 쪽에서 감지할 수 없었습니다.
- 근본 해결안: health에 `lastSyncAt`(캐시 fetchedAt)과 `summaryPending`을 추가해 외부 모니터링이 침묵을 장애로 감지할 수 있게 함.

**M4. 온디맨드 경로가 Gemini 60초를 방문자 응답 시간에 포함**
- `worker/handler.ts:163-180`: stale 재검증이 동기 완료될 때까지 홈페이지/API 응답이 대기. 요약이 누락된 공지(신규/수정 시점)에만 발생하지만 최악 ~75초 지연 가능.
- 근본 해결안 후보: ExecutionContext `waitUntil`로 요약·푸시만 분리 — 응답 계약(첫 방문자가 구본을 보는 구간) 변경이 필요해 이번 개편에서는 보류하고 잔여 리스크로 기록. singleflight(C1)와 보류 상태 분리(C2)로 최악 구간이 15분 주기 1회로 제한됨.

**M5. 테스트 공백 — 86/86 통과에도 라이브 장애가 난 이유**
- 목이 API를 항상 최신으로 모델링(`tests/worker.test.ts:661-684`)해 API 구본×웹 수정본 불일치를 재현하지 못했고, `example.com` URL 픽스처는 호스트 게이트로 웹 경로를 우회했습니다.
- Gemini 목은 즉시 성공만 존재 — 503/타임아웃 후 복구, 동시 sync, 워크플로 YAML 자체를 검증하는 테스트가 없었습니다.
- 근본 해결안: 회귀 테스트 추가 (스케줄 YAML 검사, 동시 sync singleflight, 요약 실패→보류→복구 푸시 1회, Gemini 503 재시도, 웹 수정 시각 구버전 시 API 우선, internal sync 502, 아카이브 게이트 중단 복구, health 필드).

## 3. 이번 개편으로 적용하는 구조 변경

1. 스케줄 재활성화: cron `7,22,37,52 * * * *` 변경 커밋 + enable API + curl `--max-time 240`/네트워크 재시도.
2. singleflight: `syncSundayEventToKv` 동시 호출을 하나의 실행으로 합침.
3. 요약 보류 상태 분리: `CachedSundayEvent.summaryPendingSince` 도입, periodic refresh가 보류 중이면 본문이 신선해도 재시도.
4. 웹/API 결정 기준: `data-modifytime` vs API `date` 버전 비교 + 의미 있는 본문 길이 가드 + 제목은 웹 승리 시에만 채택.
5. Gemini: 503/429에 한해 1회 재시도.
6. internal sync: scheduled/periodic 중 하나라도 실패하면 502.
7. 아카이브: 전역 실행일 게이트 제거(공지별 시도 표시만 유지).
8. 관측성: `/api/health`에 `lastSyncAt`, `summaryPending` 추가.

잔여 리스크(의도적 보류): 온디맨드 응답 지연(M4), isolate 간 동시성(M2의 tag 정책 포함), GitHub 스케줄의 best-effort 지연 자체는 구조상 제거 불가 — health의 lastSyncAt으로 침묵을 감지하는 것이 완화책입니다.

## 4. 후속 점검 및 원인 정정 (2026-12-13 13:20~13:50 KST)

### 스케줄 미발화 원인 정정
- 1절의 "공개 저장소 186일 무활동으로 인한 60일 자동 비활성화" 가설은 교차 검증 결과 오진으로 확인됐습니다.
- 같은 계정(`qqeew1234`)의 다른 저장소들(비공개·신규 공개 저장소 포함)의 `event=schedule` 실제 실행 이력:
  - `maple-patch-core` (private, `0 * * * *` 매시간): 최근 10회 실제 간격 **10시간 38분 ~ 17시간 03분**
  - `value-rate-ai` (신규 public, `0 0 * * *` 매일 00:00 UTC): 3일 연속 **+13h 47m ~ +14h 18m 지연**
  - `yunyun-page` (private, `0 15 * * *` 매일 15:00 UTC): 4일 연속 **+10h ~ +16h 25m 지연**
- 즉, `sync.yml`(12-12 13:28 UTC 등록)이 첫 발화(~14시간 대기) 직전인 03:15 UTC에 cron 수정, 03:58 UTC에 `scheduled-sync.yml` 재등록으로 대기열이 초기화된 것이며, GitHub Actions `schedule` 자체의 10~17시간 지연이 실제 원인입니다.
- 초저지연이 필수 조건은 아니므로 `AGENTS.md`의 GitHub Actions + 온디맨드 재검증 구조를 유지합니다.

### 추가 수정한 동기화 파이프라인 버그 4건
1. **`POST /internal/sync` 중복 sync 호출 차단 (`worker/handler.ts`)**: `runScheduledSync`가 이번 요청에서 이미 동기화를 시도(`synced`/`waiting_notice`/`failed`)했으면 `runPeriodicRefresh`를 중복 실행하지 않도록 변경(실패 시 502 노출은 유지).
2. **웹 수정 시각 추출 오염 차단 (`worker/nexon.ts`)**: `extractWebNoticeModifyTime`의 `block?.[1] ?? html` 폴백을 제거해 `qs_title` 미매칭 시 하단 다른 이벤트 목록의 과거 `data-modifytime`으로 오염되지 않도록 수정.
3. **본문만 수정(이미지 동일) 시 요약 누락 푸시 방지 (`worker/sync.ts`, `worker/push.ts`)**: `resolvePushSummaryText`가 `updateKey`가 있을 때는 `isAlreadyNotified` 대신 `isUpdateAlreadyNotified`를 확인해, Gemini 요약 실패 시 요약 없는 폴백 문구로 수정 푸시가 발송되지 않도록 수정.
4. **이미지 없는 공지 `summaryPendingSince` 고착 방지 (`worker/sync.ts`)**: 이미지가 없는 공지는 Gemini 요약 대상에서 제외해 `summaryPendingSince`가 영구 유지되지 않도록 수정. singleflight 맵도 `WeakMap<KvStore, ...>`로 격리.
