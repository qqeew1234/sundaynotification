import type { SundayEventApiResponse, SundayEventNotice } from '../worker/nexon.ts';

export type InitialPage =
  // renderedAt: 서버가 이 페이지를 그린 시각. 클라이언트도 첫 렌더에 같은 값을 써 배지 상태가 어긋나지 않는다.
  | { kind: 'home'; data: SundayEventApiResponse; renderedAt?: string }
  | { kind: 'archive'; events: SundayEventNotice[] }
  | { kind: 'event'; event: SundayEventNotice; refreshedAt: string }
  | { kind: 'privacy' }
  | { kind: 'not-found' };

declare global {
  interface Window {
    __INITIAL_PAGE__?: InitialPage;
  }
}
