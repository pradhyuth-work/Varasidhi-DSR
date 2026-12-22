/* Excel-style column filters for admin tables.
   Two ways to attach:
   - TableFilters.auto(table): reads values straight from the rendered <tbody>, re-scanning on
     every mutation. Use this for tables that always render their full dataset at once.
   - TableFilters.attach(table, getters): the caller supplies the full (unpaginated) row objects
     via controller.setData(rows); the controller returns the filtered subset for the caller to
     paginate/render. Use this for tables whose render function slices a page out of a bigger array.
   In both modes a funnel button is injected into each header cell that has a label and whose
   cells don't contain an input/select/button/link (those are treated as action columns and
   never get a filter). Selections persist across re-renders of the same table. */
(function () {
  'use strict';
  var FUNNEL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16l-6.2 7.5v5.4l-3.6 1.8v-7.2z"/></svg>';
  var open = null; // { pop, btn, cancel() }

  function el(tag, cls, html) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function naturalSort(a, b) { return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }); }

  // Buyer/product name cells are rendered as <div class="product-cell"><span>index/initials</span><span>Name</span></div>;
  // take the last span so the filter list shows "Name", not "01Name".
  function cellText(td) {
    var pc = td.querySelector(':scope > .product-cell');
    if (pc) {
      var spans = pc.querySelectorAll(':scope > span');
      if (spans.length) return spans[spans.length - 1].textContent.trim();
    }
    return td.textContent.trim();
  }

  function hasControl(td) { return !!td.querySelector('input,select,textarea,button,a'); }

  function closeOpen(commit) {
    if (!open) return;
    var o = open;
    open = null;
    if (commit) commit();
    o.pop.remove();
    o.btn.setAttribute('aria-expanded', 'false');
  }

  function place(btn, pop) {
    var t = btn.getBoundingClientRect();
    var gap = 6, edge = 8, vw = document.documentElement.clientWidth, vh = window.innerHeight;
    var h = pop.offsetHeight, w = pop.offsetWidth;
    var top = t.bottom + gap;
    if (top + h > vh - edge) top = Math.max(edge, t.top - gap - h);
    pop.style.top = top + 'px';
    pop.style.left = Math.max(edge, Math.min(t.right - w, vw - edge - w)) + 'px';
  }

  function Column(th, index) {
    this.th = th;
    this.index = index;
    this.label = th.textContent.trim();
    this.values = [];
    this.excluded = new Set();
    this.filterable = false;
    this.getter = null; // data mode only
    var wrap = el('div', 'xf-head ' + (index === 0 ? 'xf-left' : 'xf-right'));
    wrap.appendChild(document.createTextNode(this.label));
    this.btn = el('button', 'xf-btn', FUNNEL);
    this.btn.type = 'button';
    this.btn.hidden = true;
    this.btn.setAttribute('aria-haspopup', 'dialog');
    this.btn.setAttribute('aria-expanded', 'false');
    this.btn.setAttribute('aria-label', 'Filter ' + (this.label || 'column'));
    wrap.appendChild(this.btn);
    th.textContent = '';
    th.appendChild(wrap);
  }

  function Controller(table) {
    this.table = table;
    var headRow = table.querySelector('thead tr');
    var ths = headRow ? Array.prototype.slice.call(headRow.children) : [];
    this.cols = ths.map(function (th, i) { return new Column(th, i); });
    this.listeners = [];
    var self = this;
    this.cols.forEach(function (col) {
      col.btn.addEventListener('click', function (e) {
        e.stopPropagation();
        self.openPanel(col);
      });
    });
  }

  Controller.prototype.openPanel = function (col) {
    if (open && open.col === col) return closeOpen(false);
    closeOpen(false);
    var self = this;
    var pending = new Set(col.excluded);
    var pop = el('div', 'xf-pop');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Filter ' + (col.label || 'column'));
    pop.innerHTML =
      '<input type="text" class="xf-search" placeholder="Search" />' +
      '<label class="xf-item xf-all"><input type="checkbox" class="xf-select-all" /><span>(Select all)</span></label>' +
      '<div class="xf-list"></div>' +
      '<div class="xf-actions"><button type="button" class="xf-clear">Clear</button><button type="button" class="xf-ok">OK</button></div>';
    document.body.appendChild(pop);
    var searchEl = pop.querySelector('.xf-search');
    var selAllEl = pop.querySelector('.xf-select-all');
    var listEl = pop.querySelector('.xf-list');

    function visibleValues() {
      var q = searchEl.value.trim().toLowerCase();
      return q ? col.values.filter(function (v) { return v.toLowerCase().indexOf(q) !== -1; }) : col.values;
    }
    function renderItems() {
      var visible = visibleValues();
      listEl.innerHTML = visible.length
        ? visible.map(function (v) {
            return '<label class="xf-item"><input type="checkbox" data-v="' + escapeHtml(v) + '"' + (pending.has(v) ? '' : ' checked') + ' /><span>' + escapeHtml(v) + '</span></label>';
          }).join('')
        : '<p class="xf-empty">No matches</p>';
      var allOn = visible.length > 0 && visible.every(function (v) { return !pending.has(v); });
      var someOn = visible.some(function (v) { return !pending.has(v); });
      selAllEl.checked = allOn;
      selAllEl.indeterminate = !allOn && someOn;
    }
    renderItems();

    searchEl.addEventListener('input', renderItems);
    listEl.addEventListener('change', function (e) {
      var cb = e.target.closest('input[data-v]');
      if (!cb) return;
      var v = cb.getAttribute('data-v');
      if (cb.checked) pending.delete(v); else pending.add(v);
      renderItems();
    });
    selAllEl.addEventListener('change', function () {
      var visible = visibleValues();
      if (selAllEl.checked) visible.forEach(function (v) { pending.delete(v); });
      else visible.forEach(function (v) { pending.add(v); });
      renderItems();
    });
    pop.querySelector('.xf-clear').addEventListener('click', function () { pending.clear(); renderItems(); });
    pop.querySelector('.xf-ok').addEventListener('click', function () { closeOpen(apply); });
    pop.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeOpen(false); self.focusButton(col); }
      else if (e.key === 'Enter' && e.target === searchEl) { e.preventDefault(); closeOpen(apply); self.focusButton(col); }
    });

    function apply() {
      col.excluded = new Set(pending);
      col.btn.classList.toggle('xf-active', col.excluded.size > 0);
      self.onApply();
    }

    col.btn.setAttribute('aria-expanded', 'true');
    open = { pop: pop, btn: col.btn, col: col };
    place(col.btn, pop);
    searchEl.focus();
  };

  Controller.prototype.focusButton = function (col) { col.btn.focus(); };

  Controller.prototype.rowMatchesByText = function (getCell) {
    for (var i = 0; i < this.cols.length; i++) {
      var col = this.cols[i];
      if (!col.filterable || col.excluded.size === 0) continue;
      var v = getCell(i);
      if (col.excluded.has(v)) return false;
    }
    return true;
  };

  Controller.prototype.onApply = function () { /* replaced by auto()/attach() */ };

  // ---- DOM mode: scrape values straight from the rendered rows ----
  function auto(table) {
    if (table.__xf) return table.__xf;
    var controller = new Controller(table);
    var tbody = table.querySelector('tbody');
    var headerCount = controller.cols.length;

    function dataRows() {
      if (!tbody) return [];
      return Array.prototype.filter.call(tbody.children, function (tr) {
        if (tr.classList.contains('pr-day-header')) return false; // a group/total row, not a data row
        return tr.children.length === headerCount && !Array.prototype.some.call(tr.children, function (td) { return td.hasAttribute('colspan'); });
      });
    }

    function refresh() {
      var rows = dataRows();
      controller.cols.forEach(function (col, i) {
        if (!col.label) { col.btn.hidden = true; col.filterable = false; return; }
        var seenControl = false;
        var uniq = new Set();
        rows.forEach(function (tr) {
          var td = tr.children[i];
          if (!td) return;
          if (hasControl(td)) { seenControl = true; return; }
          var v = cellText(td);
          if (v !== '') uniq.add(v);
        });
        col.filterable = !seenControl && uniq.size > 0;
        col.btn.hidden = !col.filterable;
        col.btn.classList.toggle('xf-active', col.filterable && col.excluded.size > 0);
        if (col.filterable) col.values = Array.from(uniq).sort(naturalSort);
      });
      rows.forEach(function (tr) {
        var ok = controller.rowMatchesByText(function (i) { return cellText(tr.children[i]); });
        tr.style.display = ok ? '' : 'none';
      });
    }

    controller.onApply = refresh;
    refresh();
    if (tbody) {
      var scheduled = false;
      var mo = new MutationObserver(function () {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(function () { scheduled = false; refresh(); });
      });
      mo.observe(tbody, { childList: true });
    }
    table.__xf = controller;
    return controller;
  }

  // ---- Data mode: caller supplies rows + per-column getters, gets the filtered array back ----
  function attach(table, getters) {
    var controller = new Controller(table);
    controller.cols.forEach(function (col, i) { col.getter = getters[i] || null; });
    var filtered = [];
    var allRows = [];

    function recompute() {
      controller.cols.forEach(function (col) {
        if (!col.label || !col.getter) { col.btn.hidden = true; col.filterable = false; return; }
        var uniq = new Set();
        allRows.forEach(function (r) {
          var raw = col.getter(r);
          var v = raw == null ? '' : String(raw).trim();
          if (v !== '') uniq.add(v);
        });
        col.filterable = uniq.size > 0;
        col.btn.hidden = !col.filterable;
        col.btn.classList.toggle('xf-active', col.filterable && col.excluded.size > 0);
        if (col.filterable) col.values = Array.from(uniq).sort(naturalSort);
      });
      filtered = allRows.filter(function (r) {
        return controller.rowMatchesByText(function (i) {
          var col = controller.cols[i];
          if (!col.getter) return '';
          var raw = col.getter(r);
          return raw == null ? '' : String(raw).trim();
        });
      });
    }

    controller.setData = function (rows) { allRows = rows || []; recompute(); return filtered; };
    controller.getFiltered = function () { return filtered; };
    controller.onChange = function (cb) { controller.listeners.push(cb); };
    controller.onApply = function () { recompute(); controller.listeners.forEach(function (cb) { cb(); }); };
    return controller;
  }

  document.addEventListener('pointerdown', function (e) {
    if (open && !open.pop.contains(e.target) && !open.btn.contains(e.target)) closeOpen(false);
  });
  window.addEventListener('resize', function () { if (open) place(open.btn, open.pop); });
  window.addEventListener('scroll', function () { if (open) place(open.btn, open.pop); }, true);

  window.TableFilters = { auto: auto, attach: attach };
})();
