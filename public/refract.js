/* FinHOT — 高清晰度 SDF 法线折射引擎（移植自 DocLab refract.js）
 * 边缘光学折弯 + RGB 微色散，中心保持 0 位移确保文字锐利。
 */
(function () {
  'use strict';

  var ua = navigator.userAgent || '';
  var isChromium = /Chrome|Chromium|Edg|OPR|Android.*Chrome/i.test(ua) && !/Firefox/i.test(ua);
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var reduceTrans = window.matchMedia && window.matchMedia('(prefers-reduced-transparency: reduce)').matches;

  if (!isChromium || reduceMotion || reduceTrans) return;

  function buildNormalMap(width, height, bevel, isCircle) {
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext('2d');
    if (!ctx) return '';

    var img = ctx.createImageData(width, height);
    var data = img.data;
    var r = height / 2;
    var innerR = Math.max(1, r - bevel);

    for (var y = 0; y < height; y++) {
      for (var x = 0; x < width; x++) {
        var cx = isCircle ? width / 2 : Math.max(r, Math.min(width - r, x));
        var cy = height / 2;
        var dx = x - cx;
        var dy = y - cy;
        var dist = Math.hypot(dx, dy);

        var nx = 0;
        var ny = 0;

        if (dist > innerR && dist > 0.0001) {
          var t = Math.min(1, (dist - innerR) / bevel);
          var lensSlope = 1 - Math.pow(1 - t, 3.2);
          nx = (dx / dist) * lensSlope;
          ny = (dy / dist) * lensSlope;
        }

        var idx = (y * width + x) * 4;
        data[idx] = Math.round(128 + nx * 127);
        data[idx + 1] = Math.round(128 + ny * 127);
        data[idx + 2] = 128;
        data[idx + 3] = 255;
      }
    }

    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL('image/png');
  }

  function buildChromaticFilter(id, mapUrl, baseScale, chromaSpread, blurStd) {
    var sR = (baseScale + chromaSpread).toFixed(1);
    var sG = baseScale.toFixed(1);
    var sB = Math.max(2, baseScale - chromaSpread).toFixed(1);

    return (
      '<filter id="' + id + '" x="0%" y="0%" width="100%" height="100%" color-interpolation-filters="sRGB">' +
        '<feImage href="' + mapUrl + '" result="normalMap" preserveAspectRatio="none" />' +
        '<feDisplacementMap in="SourceGraphic" in2="normalMap" scale="' + sR + '" xChannelSelector="R" yChannelSelector="G" result="dispR" />' +
        '<feColorMatrix in="dispR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="chanR" />' +
        '<feDisplacementMap in="SourceGraphic" in2="normalMap" scale="' + sG + '" xChannelSelector="R" yChannelSelector="G" result="dispG" />' +
        '<feColorMatrix in="dispG" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="chanG" />' +
        '<feDisplacementMap in="SourceGraphic" in2="normalMap" scale="' + sB + '" xChannelSelector="R" yChannelSelector="G" result="dispB" />' +
        '<feColorMatrix in="dispB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="chanB" />' +
        '<feBlend in="chanR" in2="chanG" mode="screen" result="rg" />' +
        '<feBlend in="rg" in2="chanB" mode="screen" result="rgb" />' +
        '<feGaussianBlur in="rgb" stdDeviation="' + blurStd + '" />' +
      '</filter>'
    );
  }

  function injectFilters() {
    if (document.getElementById('lgRefractSvg')) return;
    var pillMap = buildNormalMap(256, 64, 18, false);
    var circleMap = buildNormalMap(96, 96, 20, true);
    if (!pillMap || !circleMap) return;

    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.id = 'lgRefractSvg';
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:fixed;width:0;height:0;pointer-events:none;z-index:-1;';

    svg.innerHTML =
      '<defs>' +
        buildChromaticFilter('lg-refract-pill', pillMap, 22, 3.4, 0.25) +
        buildChromaticFilter('lg-refract-circle', circleMap, 16, 2.6, 0.2) +
      '</defs>';

    document.body.appendChild(svg);
    document.documentElement.classList.add('lg-refract');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectFilters);
  } else {
    injectFilters();
  }
})();
