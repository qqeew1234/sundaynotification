// 브라우저 푸시 구독 해제 로직 (훅과 테스트가 공용한다).
export interface BrowserPushSubscription {
  endpoint: string;
  unsubscribe(): Promise<boolean>;
}

// 서버의 구독 기록을 먼저 삭제한 뒤 브라우저 구독을 끈다.
// 서버 삭제가 실패하면 브라우저 구독까지 끊지 않고 false를 돌려준다 — 사용자는 그대로 다시 시도할 수 있고,
// 처리방침의 "알림을 끄면 즉시 삭제" 약속도 어기지 않는다.
export async function unsubscribeEverywhere(
  existing: BrowserPushSubscription,
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  const res = await fetchImpl('/api/push/unsubscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: existing.endpoint }),
  });
  if (!res.ok) return false;
  await existing.unsubscribe();
  return true;
}
