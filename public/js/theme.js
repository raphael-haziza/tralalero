// Loaded as a plain blocking script so the theme and wallpaper are right on the very
// first paint. The app calls window.applyAppearance() again whenever they change.
(function () {
  var dark = matchMedia('(prefers-color-scheme: dark)');
  // The default: an abstract colour wash from Unsplash, served by its CDN in the best format.
  var DEFAULT = (window.DEFAULT_WALLPAPER = 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=2400&q=75&auto=format&fit=crop');

  function read(key, fallback) {
    try {
      var raw = localStorage.getItem('tralalero:' + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (e) {
      return fallback;
    }
  }

  // A wallpaper is 'p:<name>' (a bundled photo) or an image address. Anything else, such as
  // the 'none' an earlier version saved, falls back to the default photo: the board is glass.
  function show(root, wallpaper) {
    if (/^p:[a-z]+$/.test(wallpaper)) {
      root.dataset.bg = 'photo';
      root.style.setProperty('--wallpaper', 'url("' + new URL('wallpapers/' + wallpaper.slice(2) + '.webp', document.baseURI).href + '")');
      return true;
    }
    try {
      var url = new URL(wallpaper);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
      root.dataset.bg = 'photo';
      root.style.setProperty('--wallpaper', 'url("' + url.href.replace(/["\\]/g, encodeURIComponent) + '")');
      return true;
    } catch (e) {
      return false; // e.g. a wallpaper from an older version that no longer exists
    }
  }

  window.applyAppearance = function () {
    var root = document.documentElement;
    var theme = read('theme', 'auto');
    root.dataset.theme = theme === 'auto' ? (dark.matches ? 'dark' : 'light') : theme;
    root.style.removeProperty('--wallpaper');
    if (!show(root, String(read('wallpaper', DEFAULT)))) show(root, DEFAULT);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = root.dataset.theme === 'dark' ? '#191a1d' : '#ffffff';
  };

  dark.addEventListener('change', window.applyAppearance);
  window.applyAppearance();
})();
