/* One calendar in place of each From / To pair of date inputs.
   The two inputs stay in the page (hidden) and still hold the yyyy-mm-dd values, so the report
   code keeps reading and writing them as before. First tap picks the start, second the end
   (either order; the same day twice is one day). Nothing changes until both are picked. */
(function () {
  'use strict';
  var PAIRS = ['settle', 'perf', 'report', 'inv-report', 'pr', 'eprep', 'ts'];
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16v14H4zM4 10h16M8 3v5M16 3v5"/></svg>';
  var native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  var open = null; // the picker whose calendar is showing

  // Days are "yyyy-mm-dd" strings stepped in UTC, so no time zone can shift them.
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function iso(d) { return d.toISOString().slice(0, 10); }
  function utc(day) { return new Date(day + 'T00:00:00Z'); }
  function addDays(day, n) { var d = utc(day); d.setUTCDate(d.getUTCDate() + n); return iso(d); }
  function addMonths(day, n) { // 31 Jan + 1 month → 28 Feb
    var y = +day.slice(0, 4), m = +day.slice(5, 7) - 1 + n, d = +day.slice(8);
    var last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return iso(new Date(Date.UTC(y, m, Math.min(d, last))));
  }
  function show(day) { return day.split('-').reverse().join('-'); }
  function today() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

  function el(tag, cls, html) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }

  function label(from, to) {
    if (from && to) return from === to ? show(from) : show(from) + ' – ' + show(to);
    return from ? 'From ' + show(from) : to ? 'Up to ' + show(to) : 'Select dates';
  }

  function close(refocus) {
    if (!open) return;
    var p = open;
    open = null;
    p.pop.remove();
    p.button.setAttribute('aria-expanded', 'false');
    if (refocus) p.button.focus();
  }

  function place() {
    if (!open) return;
    if (!open.button.offsetParent) return close(false); // its tab or screen was hidden
    var t = open.button.getBoundingClientRect(), pop = open.pop;
    var gap = 6, edge = 8, vw = document.documentElement.clientWidth, vh = window.innerHeight, h = pop.offsetHeight;
    var top = t.bottom + gap;
    if (top + h > vh - edge) top = t.top - gap - h >= edge ? t.top - gap - h : Math.max(edge, vh - edge - h);
    pop.style.top = top + 'px';
    pop.style.left = Math.max(edge, Math.min(t.left, vw - edge - pop.offsetWidth)) + 'px';
  }

  // Builds the calendar for the month holding the cursor day.
  function draw(p) {
    var view = p.cursor, year = +view.slice(0, 4), month = +view.slice(5, 7);
    var first = view.slice(0, 7) + '-01';
    var lead = (utc(first).getUTCDay() + 6) % 7;
    var count = new Date(Date.UTC(year, month, 0)).getUTCDate();
    var now = +today().slice(0, 4), options = '', years = '', i;
    for (i = 0; i < 12; i++) options += '<option value="' + (i + 1) + '"' + (i + 1 === month ? ' selected' : '') + '>' + MONTHS[i] + '</option>';
    for (i = Math.min(year, now - 8); i <= Math.max(year, now + 2); i++) years += '<option' + (i === year ? ' selected' : '') + '>' + i + '</option>';
    var cells = '';
    for (i = 0; i < lead; i++) cells += '<span></span>';
    for (i = 0; i < count; i++) {
      var day = addDays(first, i);
      cells += '<button type="button" data-day="' + day + '" aria-label="' + show(day) + '" tabindex="' + (day === view ? 0 : -1) + '"' +
        (day === today() ? ' class="today"' : '') + '>' + (i + 1) + '</button>';
    }
    for (i = lead + count; i < 42; i++) cells += '<span></span>'; // always six weeks tall
    p.pop.innerHTML =
      '<div class="rp-head"><button type="button" data-step="-1" aria-label="Previous month">‹</button>' +
      '<select data-month aria-label="Month">' + options + '</select><select data-year aria-label="Year">' + years + '</select>' +
      '<button type="button" data-step="1" aria-label="Next month">›</button></div>' +
      '<div class="rp-week"><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span><span>Su</span></div>' +
      '<div class="rp-days">' + cells + '</div>' +
      '<p class="rp-hint" aria-live="polite">' + (p.start ? 'From ' + show(p.start) + ' — now pick the end date' : 'Pick the start date') + '</p>';
    shade(p);
    place();
  }

  // Marks the range being picked (previewed up to the hovered day), else the current one.
  function shade(p) {
    var lo = p.start || p.from.value, hi = p.start ? (p.hover || p.start) : p.to.value;
    if (p.start && hi < lo) { var swap = lo; lo = hi; hi = swap; }
    Array.prototype.forEach.call(p.pop.querySelectorAll('[data-day]'), function (b) {
      var d = b.getAttribute('data-day'), end = d === lo || d === hi, inside = !!lo && !!hi && d > lo && d < hi;
      b.classList.toggle('end', end);
      b.classList.toggle('inside', inside);
      b.setAttribute('aria-pressed', String(end || inside));
    });
  }

  function focusDay(p) {
    var b = p.pop.querySelector('[data-day="' + p.cursor + '"]');
    if (b) b.focus({ preventScroll: true });
  }

  function pick(p, day) {
    if (!p.start) {
      p.start = p.cursor = day;
      p.hover = null;
      draw(p);
      focusDay(p);
      return;
    }
    var a = day < p.start ? day : p.start, b = day < p.start ? p.start : day;
    var changed = a !== p.from.value || b !== p.to.value;
    close(true);
    p.from.value = a;
    p.to.value = b;
    // One event for the pair (the team page reloads on it); both values are already in place.
    if (changed) p.to.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function show_(p) {
    close(false);
    p.start = p.hover = null;
    p.cursor = p.to.value || p.from.value || today();
    p.pop = el('div', 'rp-pop');
    p.pop.setAttribute('role', 'dialog');
    p.pop.setAttribute('aria-label', 'Choose date range');
    open = p;
    document.body.appendChild(p.pop);
    p.button.setAttribute('aria-expanded', 'true');

    p.pop.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      if (b.hasAttribute('data-day')) return pick(p, b.getAttribute('data-day'));
      var step = b.getAttribute('data-step');
      p.cursor = addMonths(p.cursor, +step);
      draw(p);
      p.pop.querySelector('[data-step="' + step + '"]').focus();
    });
    p.pop.addEventListener('change', function (e) {
      e.stopPropagation();
      var month = p.pop.querySelector('[data-month]'), year = p.pop.querySelector('[data-year]');
      p.cursor = addMonths(p.cursor, (+year.value - +p.cursor.slice(0, 4)) * 12 + (+month.value - +p.cursor.slice(5, 7)));
      var which = e.target.hasAttribute('data-month') ? '[data-month]' : '[data-year]';
      draw(p);
      p.pop.querySelector(which).focus();
    });
    p.pop.addEventListener('pointerover', function (e) {
      var d = e.target.getAttribute && e.target.getAttribute('data-day');
      if (d && p.start) { p.hover = d; shade(p); }
    });
    p.pop.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return close(true); }
      if (!e.target.hasAttribute('data-day')) return;
      var days = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
      var next = days ? addDays(p.cursor, days) : e.key === 'PageUp' ? addMonths(p.cursor, -1) : e.key === 'PageDown' ? addMonths(p.cursor, 1) : null;
      if (!next) return;
      e.preventDefault();
      p.cursor = p.hover = next;
      draw(p);
      focusDay(p);
    });

    draw(p);
    focusDay(p);
  }

  PAIRS.forEach(function (key) {
    var from = document.getElementById(key + '-from'), to = document.getElementById(key + '-to');
    if (!from || !to) return;
    var team = key === 'ts';
    var fromBox = team ? from : from.closest('label'), toBox = team ? to : to.closest('label');
    var field = el('div', team ? 'rp-field' : 'report-filter-field rp-field');
    if (!team) field.appendChild(el('span', '', 'Date range'));
    var button = el('button', 'rp-trigger', ICON + '<b></b>');
    button.type = 'button';
    button.id = key + '-range';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    field.appendChild(button);

    var p = { from: from, to: to, button: button };
    function refresh() {
      var text = label(from.value, to.value);
      button.querySelector('b').textContent = text;
      button.setAttribute('aria-label', 'Date range: ' + text);
    }

    fromBox.parentNode.insertBefore(field, fromBox);
    if (team) {
      Array.prototype.forEach.call(field.parentNode.querySelectorAll('label'), function (l) { l.style.display = 'none'; });
    }
    fromBox.hidden = toBox.hidden = true;
    // .report-filter-field sets display:flex, which would beat the hidden attribute.
    fromBox.style.display = toBox.style.display = 'none';

    // The page fills these inputs from code, which fires no event: watch the property itself.
    [from, to].forEach(function (input) {
      Object.defineProperty(input, 'value', {
        configurable: true,
        get: function () { return native.get.call(this); },
        set: function (v) { native.set.call(this, v); refresh(); }
      });
    });

    button.addEventListener('click', function () { if (open === p) close(false); else show_(p); });
    refresh();
  });

  document.addEventListener('pointerdown', function (e) {
    if (open && !open.pop.contains(e.target) && !open.button.contains(e.target)) close(false);
  });
  // Moving to another tab by keyboard or code leaves no outside tap; place() closes it then.
  document.addEventListener('click', function () { if (open) place(); });
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
})();
