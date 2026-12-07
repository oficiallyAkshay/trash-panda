// The family blocks, shared by every product site. Load family.css and this script; the blocks draw themselves.
//   <div class="fam-bar" data-self="virama"></div>          top bar: "X is now live" for one random sibling whose site answers
//   <nav class="fam-with" data-self="virama"></nav>          "Works well with": the other products (data-shape="card" for a sidebar)
//   <div class="ffb" data-repo="owner/name" data-name="Virama"></div>   Footfall footer: the repository numbers and a small credit
// The current product is never listed. Colours and type come from the page through --k-* variables (see family.css).
// Script attributes: data-root is where the sibling sites live (default "../", the GitHub Pages layout);
// data-base is where the marks live (default: this script's own folder).
(function () {
  'use strict';
  var CS = document.currentScript || { dataset: {}, src: '' };
  var BASE = CS.dataset.base || CS.src.replace(/[^/]*$/, '');
  var ROOT = CS.dataset.root || '../';
  var FAMILY = [
    { id: 'trash-panda', name: 'trash-panda', line: 'Clears what coding agents leave on your disk.', job: 'mac', mark: 'marks/trash-panda.webp' },
    { id: 'virama', name: 'Virama', line: 'Keeps a busy Mac fast by holding back bulk work.', job: 'mac', mark: 'marks/virama.webp' },
    { id: 'clonometer', name: 'Clonometer', line: 'Keeps a lifetime count of the clones of your repository.', job: 'repo', mark: 'marks/clonometer.svg' },
    { id: 'footfall', name: 'Footfall', line: 'Puts your repository numbers on your own site.', job: 'repo', mark: 'marks/footfall.svg' }
  ];
  function byId(id) { return FAMILY.filter(function (p) { return p.id === id; })[0]; }
  function href(p) { return ROOT + p.id + '/'; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function mark(p, size) { return '<img class="k-mark" src="' + BASE + p.mark + '" alt="" width="' + size + '" height="' + size + '">'; }
  var ARROW = '<svg class="k-arr" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h9.5M8.5 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  // The other products, closest in job first.
  function siblings(self) {
    var me = byId(self) || { job: '' };
    return FAMILY.filter(function (p) { return p.id !== self; }).sort(function (a, b) { return (b.job === me.job) - (a.job === me.job); });
  }

  // Top bar. It claims "live" only for a site that answers now, so there is no list to keep.
  function bar(el) {
    var pool = siblings(el.dataset.self).sort(function () { return Math.random() - 0.5; });
    if (el.dataset.pick) pool = [byId(el.dataset.pick)];
    el.hidden = true;
    (function next(k) {
      if (k >= pool.length) return;
      var p = pool[k];
      fetch(href(p), { method: 'HEAD' }).then(function (r) { if (!r.ok) throw 0; show(p); }).catch(function () { next(k + 1); });
    })(0);
    function show(p) {
      el.innerHTML = '<a href="' + href(p) + '">' + mark(p, 14) + '<span class="k-bar-name">' + esc(p.name) + ' is now live</span><span class="k-bar-line">' + esc(p.line) + '</span><span class="k-go">Visit ' + ARROW + '</span></a>';
      el.hidden = false;
    }
  }

  function withList(el) {
    var card = el.dataset.shape === 'card', h = '<p class="k-label">Works well with</p><ul>';
    siblings(el.dataset.self).forEach(function (p) {
      h += '<li><a href="' + href(p) + '">' + mark(p, card ? 22 : 18) + '<span class="k-n">' + esc(p.name) + '</span><span class="k-l">' + esc(p.line) + '</span>' + ARROW + '</a></li>';
    });
    el.innerHTML = h + '</ul>';
  }

  // Footfall footer. Clones are the all-time count. The values are today's real floors until the
  // repository publishes footfall.numbers.json on its footfall branch; then that file wins.
  var N = { clones: '< 50', views: '< 50', forks: '< 3', stars: '< 50' };
  var STAR = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.9 4 4.4.5-3.3 3 .9 4.4L8 11.2l-3.9 2.2.9-4.4-3.3-3 4.4-.5z" fill="currentColor"/></svg>';
  var GH = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8"/></svg>';
  var WORDMARK = '<svg class="k-wm" viewBox="0 -1661 7536 1703" role="img" aria-label="Footfall"><path fill="currentColor" d="M84 -1619H797V-1295H505V-988H765V-680H505V0H84Z M1879 -671Q1879 -427 1867.5 -325.5Q1856 -224 1795.5 -140.0Q1735 -56 1632.0 -11.0Q1529 34 1392 34Q1262 34 1158.5 -8.5Q1055 -51 992.0 -136.0Q929 -221 917.0 -321.0Q905 -421 905 -671V-948Q905 -1192 916.5 -1293.5Q928 -1395 988.5 -1479.0Q1049 -1563 1152.0 -1608.0Q1255 -1653 1392 -1653Q1522 -1653 1625.5 -1610.5Q1729 -1568 1792.0 -1483.0Q1855 -1398 1867.0 -1298.0Q1879 -1198 1879 -948ZM1458 -1203Q1458 -1316 1445.5 -1347.5Q1433 -1379 1394 -1379Q1361 -1379 1343.5 -1353.5Q1326 -1328 1326 -1203V-447Q1326 -306 1337.5 -273.0Q1349 -240 1391 -240Q1434 -240 1446.0 -278.0Q1458 -316 1458 -459Z M3016 -671Q3016 -427 3004.5 -325.5Q2993 -224 2932.5 -140.0Q2872 -56 2769.0 -11.0Q2666 34 2529 34Q2399 34 2295.5 -8.5Q2192 -51 2129.0 -136.0Q2066 -221 2054.0 -321.0Q2042 -421 2042 -671V-948Q2042 -1192 2053.5 -1293.5Q2065 -1395 2125.5 -1479.0Q2186 -1563 2289.0 -1608.0Q2392 -1653 2529 -1653Q2659 -1653 2762.5 -1610.5Q2866 -1568 2929.0 -1483.0Q2992 -1398 3004.0 -1298.0Q3016 -1198 3016 -948ZM2595 -1203Q2595 -1316 2582.5 -1347.5Q2570 -1379 2531 -1379Q2498 -1379 2480.5 -1353.5Q2463 -1328 2463 -1203V-447Q2463 -306 2474.5 -273.0Q2486 -240 2528 -240Q2571 -240 2583.0 -278.0Q2595 -316 2595 -459Z M4039 -1619V-1295H3789V0H3368V-1295H3119V-1619Z M4153 -1619H4866V-1295H4574V-988H4834V-680H4574V0H4153Z M5713 -1619 5954 0H5523L5502 -291H5351L5326 0H4890L5104 -1619ZM5490 -578Q5458 -853 5426 -1257Q5362 -793 5346 -578Z M6465 -1619V-324H6721V0H6044V-1619Z M7262 -1619V-324H7518V0H6841V-1619Z"/></svg>';
  function ffb(el) {
    var repo = el.dataset.repo, gh = 'https://github.com/' + repo;
    function draw(n) {
      var credit = /\/footfall$/i.test(repo) ? '' : '<a class="k-pow" href="' + href(byId('footfall')) + '">Powered by ' + WORDMARK + '</a>';
      el.innerHTML = '<div class="k-who"><span class="k-n">' + esc(el.dataset.name) + '</span><span class="k-l">Free and open source</span></div>' +
        '<dl class="k-nums"><div><dt>Clones</dt><dd>' + esc(n.clones) + '</dd></div><div><dt>Views</dt><dd>' + esc(n.views) + '</dd></div><div><dt>Forks</dt><dd>' + esc(n.forks) + '</dd></div></dl>' +
        '<div class="k-end"><a class="k-star" href="' + gh + '">' + GH + '<span>Star on GitHub</span><em>' + STAR + esc(n.stars) + '</em></a>' + credit + '</div>';
    }
    draw(N);
    fetch('https://raw.githubusercontent.com/' + repo + '/footfall/footfall.numbers.json').then(function (r) { if (!r.ok) throw 0; return r.json(); })
      .then(function (j) {
        function v(metric, field) { var m = j.metrics && j.metrics[metric]; return m && typeof m.display === 'string' ? m.display : N[field]; }
        draw({ clones: v('clonometer.clones_total', 'clones'), views: v('github.page_views', 'views'), forks: v('github.forks', 'forks'), stars: v('github.stars', 'stars') });
      }).catch(function () {});
  }

  function all(sel, fn) { [].forEach.call(document.querySelectorAll(sel), fn); }
  all('.fam-bar', bar); all('.fam-with', withList); all('.ffb', ffb);
})();
