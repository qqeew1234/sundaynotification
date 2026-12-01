(function () {
  try {
    var t = localStorage.getItem('sn_theme');
    if (t !== 'light' && t !== 'dark') {
      t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    document.documentElement.setAttribute('data-theme', t);
    var themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.setAttribute('content', t === 'dark' ? '#141b3d' : '#8fb8e0');
  } catch (e) {}
})();
