(function () {
  'use strict';
  var D = window.TP; if (!D) return;
  var reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var $ = function (id) { return document.getElementById(id); };
  var fmt = function (n) { return n.toFixed(1); };
  var MINUS = '−';
  var esc = function (t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  function seen(el, fn, threshold) {
    if (!('IntersectionObserver' in window)) { fn(true); return; }
    new IntersectionObserver(function (es) { es.forEach(function (e) { fn(e.isIntersecting); }); }, { threshold: threshold || .35 }).observe(el);
  }
  function tween(ms, step, done) {
    var t0 = performance.now();
    (function f(now) { var k = Math.min(1, (now - t0) / ms); step(k); if (k < 1) requestAnimationFrame(f); else if (done) done(); })(t0);
  }

  /* 1. Both surfaces, each at one fixed size, scaled as one picture. */
  [].forEach.call(document.querySelectorAll('.fit'), function (fit) {
    // On a phone a scaled window has unreadable text: show it at its true size, the Mac cut to its right edge, the terminal scrolling sideways.
    var frame = fit.querySelector('.frame'), w = +fit.dataset.w, phone = matchMedia('(max-width: 760px)');
    function scale() { frame.style.transform = phone.matches ? 'translateX(' + (fit.dataset.edge === 'right' ? Math.min(0, fit.clientWidth - w) : 0) + 'px)' : 'scale(' + (fit.clientWidth / w) + ')'; }
    if ('ResizeObserver' in window) new ResizeObserver(scale).observe(fit); else addEventListener('resize', scale);
    scale();
  });

  /* 2. The Mac: the approved menu bar app, live. Click the icon, Clean now, the gear, the ranges. */
  var DISK = 494;
  var SERIES = {
    Today: { pts: [[4, 35.2], [7, 64.0], [16, 63.2], [35, 54.2], [50, 56.7]], marks: [[7, 28.3], [42, 0.6]], ticks: ['3 PM', '3:30', '4 PM'] },
    Week: { pts: [[0, 88], [9, 61], [10, 92], [22, 70], [30, 41], [31, 79], [44, 63], [50, 56.7]], marks: [[10, 31.0], [31, 38.2]], ticks: ['Thu', 'Mon', 'Wed'] },
    Month: { pts: [[0, 120], [12, 74], [13, 110], [30, 52], [31, 96], [44, 60], [50, 56.7]], marks: [[13, 36.0], [31, 44.1]], ticks: ['Nov 2', 'Nov 17', 'Dec 2'] }
  };
  var st = { free: 56.7, today: 28.9, range: 'Today', view: 'main', cleaned: 0, busy: false,
    runs: [['3:42 PM', 'Session start', 0.6], ['3:04 PM', 'Clean now', 28.3]],
    sw: { low: true, hour: true, start: true, login: true, update: true } };
  var panel = $('panel'), mbi = $('mbi'), mbiT = $('mbiT');
  function chart() {
    var S = SERIES[st.range], W = 326, H = 100, pl = 4, pr = 50, pt = 16, pb = 18, max = 130;
    var x = function (m) { return pl + (m / 60) * (W - pl - pr); }, y = function (g) { return pt + (1 - g / max) * (H - pt - pb); };
    var pts = S.pts.map(function (p) { return x(p[0]).toFixed(1) + ',' + y(p[1]).toFixed(1); });
    var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Free space">';
    [[.2, 'low'], [.1, 'critical']].forEach(function (m) {
      var yy = y(DISK * m[0]);
      s += '<g class="' + m[1] + '"><line x1="' + pl + '" x2="' + (W - pr) + '" y1="' + yy + '" y2="' + yy + '" stroke-dasharray="2 3"/><text x="' + (W - pr + 4) + '" y="' + (yy + 3) + '" font-size="12.5">' + m[1] + '</text></g>';
    });
    var last = S.pts[S.pts.length - 1][0];
    s += '<path d="M' + x(S.pts[0][0]) + ',' + y(0) + ' L' + pts.join(' L') + ' L' + x(last) + ',' + y(0) + ' Z" class="area" opacity=".1"/>';
    s += '<polyline points="' + pts.join(' ') + '" class="line" fill="none" stroke-width="1.8" stroke-linejoin="round"/>';
    S.marks.forEach(function (r) {
      var i = S.pts.findIndex(function (q) { return q[0] >= r[0]; }), b = S.pts[i], a = S.pts[Math.max(0, i - 1)];
      var g = b[0] === a[0] ? b[1] : a[1] + (b[1] - a[1]) * (r[0] - a[0]) / (b[0] - a[0]);
      s += '<circle cx="' + x(r[0]) + '" cy="' + y(g) + '" r="3.2" class="dot" stroke-width="1.6"/><text class="cut" x="' + (x(r[0]) + 5) + '" y="' + (y(g) - 6) + '" font-size="12.5" font-weight="600">' + MINUS + r[1] + ' GB</text>';
    });
    S.ticks.forEach(function (t, i) { s += '<text x="' + (x(i * 25) + (i ? -10 : 0)) + '" y="' + (H - 2) + '" class="tick" font-size="12.5">' + t + '</text>'; });
    return s + '</svg>';
  }
  function pct() { return st.free / DISK * 100; }
  function iconText() { var p = pct(); mbiT.textContent = p < 20 ? Math.floor(p) + '%' : ''; }
  function sw(k, label) { return '<div class="r"><span>' + label + '</span><button class="sw' + (st.sw[k] ? ' on' : '') + '" data-sw="' + k + '" aria-pressed="' + st.sw[k] + '" aria-label="' + label + '"></button></div>'; }
  function render() {
    if (st.view === 'settings') {
      panel.innerHTML = '<div class="phead"><button class="back" data-act="back">‹ Back</button><span style="margin-left:auto;font-weight:650">Settings</span></div>' +
        '<div class="blk inset set"><div class="khead">Run</div>' + sw('low', 'When free space is low') + sw('hour', 'Every 15 minutes') + sw('start', 'When a Claude session starts') + '</div>' +
        '<div class="blk inset set"><div class="khead">Marks</div><div class="r"><span>Low below</span><b>20%</b></div><div class="r"><span>Critical below</span><b>10%</b></div></div>' +
        '<div class="blk inset set"><div class="khead">App</div>' + sw('login', 'Open at login') + sw('update', 'Update automatically') + '</div>';
      return;
    }
    var p = pct(), low = p < 20;
    panel.innerHTML =
      '<div class="phead"><div><span class="free">' + fmt(st.free) + ' GB</span> <span class="lbl">free of 494 GB</span><div class="sub">' + fmt(st.today) + ' GB cleared today</div></div>' +
      (low ? '<span class="pill">Low</span>' : '<span class="pill">OK</span>') + '<button class="gear" data-act="gear" aria-label="Settings"><svg><use href="#cog"/></svg></button></div>' +
      '<div class="track"><i style="width:' + ((DISK - st.free) / DISK * 100).toFixed(1) + '%"></i></div>' +
      '<div class="blk inset chart"><div class="khead"><span>Free space</span><span class="tabs2">' + ['Today', 'Week', 'Month'].map(function (r) { return '<span data-range="' + r + '"' + (r === st.range ? ' class="on"' : '') + '>' + r + '</span>'; }).join('') + '</span></div>' + chart() + '</div>' +
      '<div class="blk inset"><div class="run next"><span class="nm">Next run<small>4:42 PM · every 15 min</small></span><span class="gb none">in 12 min</span></div>' +
      st.runs.slice(0, 2).map(function (r, i) { return '<div class="run' + (i === 0 && st.fresh ? ' fresh' : '') + '"><span class="nm">' + r[1] + '<small>' + r[0] + '</small></span><span class="gb' + (r[2] ? '' : ' none') + '">' + (r[2] ? MINUS + fmt(r[2]) + ' GB' : 'nothing to clear') + '</span></div>'; }).join('') + '</div>' +
      '<button class="pbtn" data-act="clean"' + (st.busy ? ' disabled' : '') + '>' + (st.busy ? 'Cleaning…' : 'Clean now') + '</button><div class="pfoot"><span>Up to date</span><span>v0.4.2</span></div>';
    st.fresh = false;
  }
  var notch = $('notch'), nPose = $('nPose'), nWhat = $('nWhat'), nGb = $('nGb'), popT = [];
  function pop(what, gb, end) {
    popT.forEach(clearTimeout); popT = [];
    nWhat.textContent = what; nGb.textContent = gb; nPose.src = 'art/munch.webp';
    notch.classList.add('pop');
    popT.push(setTimeout(function () { nPose.src = 'art/' + (end || 'happy') + '.webp'; }, 1200));
    popT.push(setTimeout(function () { notch.classList.remove('pop'); }, 3400));
  }
  var lastTouch = 0;
  function clean() {
    if (st.busy) return;
    lastTouch = Date.now();
    if (st.cleaned >= 2) { // nothing finished is left: say so, the way the app does
      st.runs.unshift(['now', 'Clean now', 0]); st.fresh = true; render();
      pop('Nothing finished yet', '0 GB', 'look'); return;
    }
    var GB = st.cleaned ? 1.4 : 5.1, WHAT = st.cleaned ? '2 Chrome copies' : '12 dependency folders', from = st.free;
    st.busy = true; render();
    tween(1600, function (k) {
      mbiT.textContent = MINUS + fmt(GB * k) + ' GB';
      st.free = from + GB * k;
      var big = panel.querySelector('.free'); if (big) big.textContent = fmt(st.free) + ' GB';
      var bar = panel.querySelector('.track i'); if (bar) bar.style.width = ((DISK - st.free) / DISK * 100).toFixed(1) + '%';
    }, function () {
      st.busy = false; st.cleaned++; st.today += GB; st.runs.unshift(['now', 'Clean now', GB]); st.fresh = true;
      render(); iconText(); pop(WHAT, MINUS + fmt(GB) + ' GB');
    });
  }
  function setOpen(open) { panel.classList.toggle('shut', !open); mbi.classList.toggle('open', open); mbi.setAttribute('aria-expanded', String(open)); }
  mbi.addEventListener('click', function () { lastTouch = Date.now(); setOpen(panel.classList.contains('shut')); });
  panel.addEventListener('click', function (e) {
    var t = e.target.closest('[data-act],[data-range],[data-sw]'); if (!t) return;
    lastTouch = Date.now();
    if (t.dataset.range) { st.range = t.dataset.range; render(); }
    else if (t.dataset.sw) { st.sw[t.dataset.sw] = !st.sw[t.dataset.sw]; render(); }
    else if (t.dataset.act === 'clean') clean();
    else if (t.dataset.act === 'gear') { st.view = 'settings'; render(); }
    else if (t.dataset.act === 'back') { st.view = 'main'; render(); }
  });
  render(); iconText();
  // A session starts now and then: the notch shows what it cleared, then folds away.
  setTimeout(function () { pop('1 finished worktree', MINUS + '0.6 GB'); }, 1400);
  setInterval(function () { if (Date.now() - lastTouch > 9000 && !document.hidden) pop('1 finished worktree', MINUS + '0.6 GB'); }, 11000);

  /* 3. The agent server: the real watch program, every row, so the window never changes height. */
  // Terminal colour numbers map to classes in style.css (.screen .fg1 and the rest).
  var FG = { 1: 'bad', 9: 'bad', 2: 'ok', 10: 'ok', 3: 'work', 11: 'work', 8: 'gray', 7: 'gray' };
  var tui = $('tui');
  function drawScreen(rows) {
    tui.textContent = '';
    rows.forEach(function (cells) {
      var line = document.createElement('div'); line.className = 'r';
      cells.forEach(function (c) {
        var s = document.createElement(c.b ? 'b' : 'span'); s.textContent = c.t;
        if (FG[c.fg]) s.className = FG[c.fg];
        if (c.d) s.style.opacity = '.6';
        line.appendChild(s);
      });
      tui.appendChild(line);
    });
  }
  // The screens cycle only while the window is in view; with reduced motion it shows one still screen.
  var SEQ = [['critical', 2800], ['running', 2400], ['idle', 5200]], at = 0, T4 = null;
  function step() { drawScreen(D.screens[SEQ[at][0]]); T4 = setTimeout(step, SEQ[at][1]); at = (at + 1) % SEQ.length; }
  if (reduce) drawScreen(D.screens.idle);
  else { drawScreen(D.screens[SEQ[0][0]]); seen(tui, function (on) { clearTimeout(T4); T4 = null; if (on) step(); }); }

  /* 4. The beats reveal as they come into view; the raccoon pops up beside each heading. */
  [].forEach.call(document.querySelectorAll('.beat .head h2, .beat .head p, .sources, .watch, .states, .proof, .pv'), function (el) {
    el.classList.add('rv'); seen(el, function (on) { if (on) el.classList.add('in'); }, .2);
  });
  [].forEach.call(document.querySelectorAll('.rac-pop'), function (r) {
    r.innerHTML = '<img class="a" src="art/hide.webp" alt=""><img class="b" src="art/' + r.dataset.pose + '.webp" alt="">';
    if (reduce) { r.classList.add('up'); return; }
    var t = null;
    seen(r, function (on) { clearTimeout(t); if (on) t = setTimeout(function () { r.classList.add('up'); }, 380); else r.classList.remove('up'); }, .6);
  });
  [].forEach.call(document.querySelectorAll('.shelf li'), function (li) { li.insertAdjacentHTML('afterbegin', '<svg aria-hidden="true"><use href="#i-lock"/></svg>'); });
  [].forEach.call(document.querySelectorAll('.n-freed'), function (e) { e.textContent = fmt(D.freed) + ' GB'; });

  // Beat 2: one bar for the 152 GB, split by kind, labels on the segments.
  var big = D.ledger.map(function (r) {
    var i = document.createElement('i'); i.style.background = r.color; i.title = r.what + ', ' + fmt(r.gb) + ' GB';
    i.innerHTML = '<b>' + fmt(r.gb) + '</b><span>' + esc(r.what) + '</span>';
    if (r.gb / D.freed < .09) i.querySelector('span').style.display = 'none';
    if (r.gb / D.freed < .045) i.querySelector('b').style.display = 'none';
    $('stack').appendChild(i); return { el: i, r: r };
  });
  D.ledger.forEach(function (r) { var li = document.createElement('li'); li.style.setProperty('--c', r.color); li.innerHTML = '<span>' + esc(r.what) + '</span><b>' + fmt(r.gb) + ' GB</b>'; $('legend').appendChild(li); });
  function grow(on) { big.forEach(function (x, k) { x.el.style.transitionDelay = (on ? k * .12 : 0) + 's'; x.el.style.flexBasis = on ? (x.r.gb / D.freed * 100) + '%' : '0%'; }); }
  if (reduce) grow(true); else seen($('stack'), function (on) { if (on) grow(true); });

  // Beat 3: the disk fills and the session stops; then trash-panda clears it, kind by kind.
  var junk3 = $('junk3'), free3 = $('free3'), back3 = $('back3'), pose3 = $('b3pose'), rac3 = pose3.parentNode, ok3 = $('b3ok'), ag3 = $('agents3'), mb3 = $('b3mbi'), mb3T = $('b3mbiT'), cap3 = free3.parentNode.parentNode;
  var segs3 = D.ledger.map(function (r) { var i = document.createElement('i'); i.style.background = r.color; junk3.appendChild(i); return { el: i, r: r, gone: false }; });
  var T3 = [];
  function sizeJunk() { var W = junk3.parentNode.clientWidth; segs3.forEach(function (x) { if (!x.gone) x.el.style.width = (x.r.gb / D.total * W) + 'px'; }); }
  function agents(run) { ag3.classList.toggle('stopped', !run); [].forEach.call(ag3.querySelectorAll('em'), function (e) { e.textContent = run ? 'running' : 'stopped'; }); }
  function face(p) { pose3.src = 'art/' + p + '.webp'; rac3.classList.remove('squash'); void rac3.offsetWidth; rac3.classList.add('squash'); }
  function full3() {
    segs3.forEach(function (x) { x.gone = false; x.el.style.transition = 'none'; });
    sizeJunk();
    free3.textContent = fmt(D.low) + ' GB'; back3.textContent = ''; cap3.classList.remove('ok'); junk3.parentNode.classList.remove('ok');
    ok3.classList.remove('on'); agents(false); face('worry');
    mb3.className = 'mbi crit'; mb3T.textContent = '6%';
  }
  function end3() {
    segs3.forEach(function (x) { x.gone = true; x.el.style.transition = 'none'; x.el.style.width = '0'; });
    free3.textContent = fmt(D.start) + ' GB'; back3.textContent = MINUS + fmt(D.freed) + ' GB of junk'; cap3.classList.add('ok'); junk3.parentNode.classList.add('ok');
    ok3.classList.add('on'); agents(true); face('happy'); mb3.className = 'mbi'; mb3T.textContent = '';
  }
  function play3() {
    T3.forEach(clearTimeout); T3 = [];
    full3();
    var sum = 0;
    T3.push(setTimeout(function () { ok3.classList.add('on'); face('munch'); mb3.className = 'mbi'; }, 1800));
    segs3.forEach(function (x, k) {
      T3.push(setTimeout(function () {
        sum += x.r.gb; x.gone = true;
        x.el.style.transition = 'width .6s cubic-bezier(.2,.8,.2,1)'; x.el.style.width = '0';
        free3.textContent = fmt(D.low + sum) + ' GB'; back3.textContent = MINUS + fmt(sum) + ' GB'; mb3T.textContent = MINUS + fmt(sum) + ' GB';
        if (k % 2) face('munch');
      }, 2300 + k * 620));
    });
    T3.push(setTimeout(end3, 2300 + segs3.length * 620 + 400));
  }
  addEventListener('resize', sizeJunk);
  if (reduce) end3(); else { full3(); seen($('b3'), function (on) { T3.forEach(clearTimeout); if (on) play3(); }, .5); }

  /* 5. The proof: every check must pass, or the item is kept. Reasons are trash-panda's own words. */
  var CHECKS = [
    ['Its session has ended', 'archived, or no agent is running in it', 'its session is still open'],
    ['Nothing is left uncommitted', 'repo copies', 'uncommitted or untracked files'],
    ['No pull request is open', 'repo copies', 'an open pull request'],
    ['The remote has every commit', 'repo copies', 'commits only on this Mac'],
    ['No process has a file open inside', 'every kind', 'a process has a file open inside'],
    ['Still true just before the delete', 'it checks again', 'changed before the delete']
  ];
  var ol = $('checks');
  var lis = CHECKS.map(function (c) {
    var li = document.createElement('li');
    li.innerHTML = '<span class="q"></span><span class="no"><b></b></span>';
    li.querySelector('.q').innerHTML = esc(c[0]) + '<small>' + esc(c[1]) + '</small>';
    li.querySelector('.no b').textContent = 'kept: ' + c[2];
    ol.appendChild(li); return li;
  });
  var T5 = [];
  if (reduce) lis.forEach(function (l) { l.classList.add('lit'); });
  else seen($('safe'), function (on) {
    T5.forEach(clearTimeout); T5 = [];
    lis.forEach(function (l, k) { if (!on) l.classList.remove('lit'); else T5.push(setTimeout(function () { l.classList.add('lit'); }, 300 + k * 380)); });
  }, .3);

  // Preview: what it would clear, and nothing deleted.
  D.ledger.slice(0, 5).forEach(function (r) { var li = document.createElement('li'); li.innerHTML = '<span>' + esc(r.what) + '</span><span>' + fmt(r.gb) + ' GB</span>'; $('ghost').appendChild(li); });

  /* 6. The numbers: Footfall's file when there is one, its floors until then. */
  var REPO = 'oficiallyAkshay/trash-panda';
  function tight() { [].forEach.call(document.querySelectorAll('[data-ff]'), function (e) { e.textContent = e.textContent.replace(/^<\s*/, '< '); }); }
  tight();
  fetch('https://raw.githubusercontent.com/' + REPO + '/footfall/footfall.numbers.json').then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
    if (!j || !j.metrics) return;
    var metric = { clones: 'clonometer.clones_total', forks: 'github.forks', stars: 'github.stars' };
    Object.keys(metric).forEach(function (k) {
      var m = j.metrics[metric[k]]; if (!m || typeof m.display !== 'string') return;
      [].forEach.call(document.querySelectorAll('[data-ff="' + k + '"]'), function (e) { e.textContent = m.display; });
    });
    tight();
  }).catch(function () {});
})();
