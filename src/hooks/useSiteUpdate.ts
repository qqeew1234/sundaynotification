import { useEffect, useState } from 'react';
import { extractBundleAssetPath } from '../site-update.ts';

const CHECK_INTERVAL_MS = 60_000;

// 새 배포 감지: 주기적으로(60초) + 화면 복귀 시 서버 HTML을 다시 받아
// 현재 로드된 JS 해시와 비교한다. 다르면 업데이트 배너를 띄운다.
// dev(HMR) 환경에서는 번들 해시가 없어 항상 undefined라 동작하지 않는다.
export function useSiteUpdate(): boolean {
  const [updateAvailable, setUpdateAvailable] = useState(false);

  useEffect(() => {
    const currentSrc =
      document
        .querySelector('script[src*="/assets/index-"]')
        ?.getAttribute('src') ?? null;
    if (!currentSrc) return;

    let cancelled = false;
    const check = async () => {
      try {
        const res = await fetch(window.location.href, {
          cache: 'no-store',
          headers: { accept: 'text/html' },
        });
        if (!res.ok) return;
        const html = await res.text();
        if (!cancelled && extractBundleAssetPath(html) !== currentSrc) {
          setUpdateAvailable(true);
        }
        navigator.serviceWorker
          .getRegistration()
          .then((reg) => reg?.update())
          .catch(() => {});
      } catch {
        // 네트워크 실패 시 다음 주기에 재시도
      }
    };

    const timer = window.setInterval(() => void check(), CHECK_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return updateAvailable;
}
