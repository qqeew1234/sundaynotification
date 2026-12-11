// beforeinstallprompt 조기 캡처 (index.html <head>에서 React 번들보다 먼저 실행).
// 모바일은 JS 로딩/하이드레이션이 느려, 서비스워커가 이미 있는 재방문 시 이벤트가
// 훅의 리스너 연결 전에 지나가 버릴 수 있다. 여기서 먼저 받아 보관하고,
// usePwaInstall 훅은 마운트 때 이 값을 읽는다.
(function () {
  window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault();
    window.__pwaDeferredPrompt = event;
    window.dispatchEvent(new CustomEvent('pwa:prompt-available'));
  });
  window.addEventListener('appinstalled', function () {
    window.__pwaDeferredPrompt = null;
    window.dispatchEvent(new CustomEvent('pwa:app-installed'));
  });
  // 서비스 워커 등록: 푸시 미지원 브라우저(삼성 인터넷 등)에서도 fetch 핸들러가
  // 설치 가능성 판정에 잡히도록 여기서도 등록한다 (푸시 훅 등록과 중복돼도 무해).
  if ('serviceWorker' in navigator) {
    var registerSw = function () {
      navigator.serviceWorker.register('/sw.js').catch(function () {});
    };
    if (document.readyState === 'complete') registerSw();
    else window.addEventListener('load', registerSw);
  }
})();
