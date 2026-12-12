/* =========================================================
   FinHOT — Apple Liquid Glass 物理动效引擎
   1) 顶栏 Q 弹滑动玻璃胶囊（.nav-pill-bg）
   2) DocLab 同款丝滑黑白玻璃开关（.lg-switch + View Transition）
   3) 顶栏滚动景深态（.is-scrolled）
   4) 光标跟随玻璃镜面描边与表面反光（--mx / --my）
   5) 路由切换卡片错峰弹簧入场（.is-entering）
   ========================================================= */
(function () {
  'use strict';
  var win = window, doc = document;

  // ---------- 1. 顶栏 Q 弹滑动玻璃胶囊 ----------
  function syncNavPill(instant) {
    var nav = doc.getElementById('nav');
    if (!nav) return;
    var pill = nav.querySelector('.nav-pill-bg');
    var active = nav.querySelector('a.active');
    if (!pill || !active) {
      if (pill) pill.style.opacity = '0';
      return;
    }
    var x = active.offsetLeft;
    var w = active.offsetWidth;
    if (instant) {
      var prev = pill.style.transition;
      pill.style.transition = 'none';
      pill.style.width = w + 'px';
      pill.style.transform = 'translate3d(' + x + 'px, 0, 0)';
      pill.style.opacity = '1';
      void pill.offsetWidth;
      pill.style.transition = prev || '';
    } else {
      pill.style.width = w + 'px';
      pill.style.transform = 'translate3d(' + x + 'px, 0, 0)';
      pill.style.opacity = '1';
    }
  }

  function observeNav() {
    var nav = doc.getElementById('nav');
    if (!nav) return;
    var mo = new MutationObserver(function () { syncNavPill(false); });
    mo.observe(nav, { subtree: true, attributes: true, attributeFilter: ['class'] });
    nav.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a') : null;
      if (!a) return;
      var pill = nav.querySelector('.nav-pill-bg');
      if (pill) {
        pill.style.width = a.offsetWidth + 'px';
        pill.style.transform = 'translate3d(' + a.offsetLeft + 'px, 0, 0)';
        pill.style.opacity = '1';
      }
    }, { passive: true });
    win.addEventListener('resize', function () { syncNavPill(true); }, { passive: true });
    win.addEventListener('hashchange', function () {
      win.requestAnimationFrame(function () { syncNavPill(false); });
    });
    setTimeout(function () { syncNavPill(true); }, 60);
    setTimeout(function () { syncNavPill(true); }, 260);
  }

  // ---------- 2. 路由内容错峰 Q 弹入场 ----------
  function observeView() {
    var view = doc.getElementById('view');
    if (!view) return;
    var mo = new MutationObserver(function () {
      if (view.querySelector('.loading')) return;
      view.classList.remove('is-entering');
      void view.offsetWidth;
      view.classList.add('is-entering');
    });
    mo.observe(view, { childList: true });
  }

  // ---------- 3. 黑白切换玻璃开关（丝滑滑动 + View Transition） ----------
  function initThemeSwitch() {
    var sw = doc.getElementById('themeSwitch');
    if (!sw) return;
    var label = sw.querySelector('.lg-sw-label');

    function syncSwitchUI() {
      var dark = doc.documentElement.getAttribute('data-theme') === 'dark';
      sw.classList.toggle('is-dark', dark);
      sw.setAttribute('aria-pressed', dark ? 'true' : 'false');
      if (label) label.textContent = dark ? '深色' : '浅色';
    }
    syncSwitchUI();

    sw.addEventListener('click', function () {
      var cur = doc.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      var next = cur === 'dark' ? 'light' : 'dark';
      var triggerBtnMorph = function () {
        doc.documentElement.classList.remove('lg-btn-morph');
        void doc.documentElement.offsetWidth;
        doc.documentElement.classList.add('lg-btn-morph');
        setTimeout(function () { doc.documentElement.classList.remove('lg-btn-morph'); }, 520);
      };
      var apply = function () {
        doc.documentElement.setAttribute('data-theme', next);
        try { localStorage.setItem('finhot.theme', next); } catch (e) {}
        syncSwitchUI();
        triggerBtnMorph();
      };
      if (doc.startViewTransition && !win.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        doc.documentElement.classList.add('lg-vt-theme');
        var vt = doc.startViewTransition(apply);
        vt.finished.finally(function () {
          doc.documentElement.classList.remove('lg-vt-theme');
        });
      } else {
        doc.documentElement.classList.add('lg-theme-switching');
        apply();
        win.requestAnimationFrame(function () {
          win.requestAnimationFrame(function () {
            doc.documentElement.classList.remove('lg-theme-switching');
          });
        });
      }
    });
  }

  // 所有按钮（含顶栏导航项与品牌）点击时统一赋予与黑白开关一致的 Q 弹回弹动效
  function initButtonSpring() {
    doc.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('button, .btn, .datechips .chip, .nav a, .brand') : null;
      if (!btn || btn.id === 'themeSwitch' || btn.disabled) return;
      btn.classList.remove('is-popping');
      void btn.offsetWidth;
      btn.classList.add('is-popping');
      setTimeout(function () { btn.classList.remove('is-popping'); }, 460);
    }, { passive: true });
  }

  // ---------- 4. 顶栏滚动景深 ----------
  function initScrollDepth() {
    var bar = doc.querySelector('.topbar');
    if (!bar) return;
    var onScroll = function () { bar.classList.toggle('is-scrolled', win.scrollY > 14); };
    win.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  function boot() {
    initThemeSwitch();
    initButtonSpring();
    initScrollDepth();
    observeNav();
    observeView();
  }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot);
  else boot();

  // ---------- 5. 光标跟随玻璃镜面高光 ----------
  if (!win.matchMedia || !win.matchMedia('(pointer: fine)').matches) return;
  if (win.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  var SEL = [
    '.topbar', '.ticker', '.card', '.metric', '.mq', '.btn', 'button',
    '.tabs button', '.datechips .chip', '.searchbox', '.lg-switch', '.nav a', '.brand'
  ].join(',');

  var targets = [], px = 0, py = 0, raf = 0;

  function flush() {
    raf = 0;
    for (var i = 0; i < targets.length; i++) {
      var el = targets[i];
      if (!el.isConnected) continue;
      var r = el.getBoundingClientRect();
      el.style.setProperty('--mx', (px - r.left).toFixed(1) + 'px');
      el.style.setProperty('--my', (py - r.top).toFixed(1) + 'px');
    }
  }

  doc.addEventListener('pointermove', function (e) {
    if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    var el = e.target && e.target.closest ? e.target.closest(SEL) : null;
    if (!el) return;
    targets = [];
    while (el && targets.length < 4) {
      targets.push(el);
      el = el.parentElement ? el.parentElement.closest(SEL) : null;
    }
    px = e.clientX; py = e.clientY;
    if (!raf) raf = win.requestAnimationFrame(flush);
  }, { passive: true });
})();
