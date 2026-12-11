// 업데이트된 서비스 워커가 바로 활성화되도록 (캐시 없이 푸시만 처리하므로 안전)
self.addEventListener('install', () => {
  self.skipWaiting?.();
});

// 설치 가능성 판정용 fetch 핸들러: 캐시는 하지 않고 실제 요청을 그대로 통과시킨다.
self.addEventListener('fetch', () => {});

self.addEventListener('push', (event) => {
  let payload = {
    title: '썬데이 메이플',
    body: '새로운 썬데이 메이플 이벤트가 도착했어요!',
    image: '',
    url: '/',
    noticeUrl: '',
    tag: 'sunday-maple',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = { ...payload, ...parsed };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  const options = {
    body: payload.body,
    tag: payload.tag || 'sunday-maple',
    renotify: true,
    data: {
      url: payload.url || '/',
      noticeUrl: payload.noticeUrl || '',
    },
  };

  // 유효한 https 이미지 썸네일이 있을 때만 image를 설정한다.
  if (payload.image && /^https:\/\//i.test(payload.image)) {
    options.image = payload.image;
  }

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification.data?.url || '/';
  let targetUrl = self.location.origin + '/';
  try {
    const resolved = new URL(rawUrl, self.location.origin);
    if (resolved.origin === self.location.origin || resolved.protocol === 'https:') {
      targetUrl = resolved.toString();
    }
  } catch {
    // fallback to origin root
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
