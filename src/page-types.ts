import type { SundayEventApiResponse, SundayEventNotice } from '../worker/nexon.ts';

export type InitialPage =
  | { kind: 'home'; data: SundayEventApiResponse }
  | { kind: 'archive'; events: SundayEventNotice[] }
  | { kind: 'event'; event: SundayEventNotice; refreshedAt: string }
  | { kind: 'not-found' };

declare global {
  interface Window {
    __INITIAL_PAGE__?: InitialPage;
  }
}
