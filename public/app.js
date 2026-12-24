(() => {
  'use strict';

  const state = {
    profiles: [],
    selectedBuyerId: null,
    session: null,
    items: [],
    payments: [],
    products: [],
    purchases: [],
    adjustments: [],
    adjustmentsPage: 0,
    balanceAdjustments: [],
    balanceAdjustmentsPage: 0,
    role: 'Store Manager',
    view: 'dsr',
    adminTab: 'dashboard',
    loading: true,
    busy: false,
    refreshing: false,
    loadDrafts: {},
    closingDrafts: {},
    closingSaved: false,
    expandedLoadProduct: null,
    loadHistory: {},
    lastDispatch: null,
    dsrTab: 'dispatch',
    reportGroup: 'sales',
    salesView: 'product',
    invView: 'movement',
    reportData: null,
    reportLoading: false,
    inventoryData: null,
    inventoryLoading: false,
    profileStockData: null,
    profileStockLoading: false,
    skuMatrixData: null,
    skuMatrixLoading: false,
    performanceData: null,
    performanceLoading: false,
    settlementData: null,
    settlementLoading: false,
    selectedSettlementIdx: 0,
    settlementPage: 0,
    purchasesPage: 0,
    invBillsPage: 0,
    invProductFilter: '',
    paymentsReportData: null,
    paymentsReportLoading: false,
    paymentsReportPage: 0,
    prView: 'all',
    epView: 'scheme',
    packRates: [],
    emptyPacksReportData: null,
    emptyPacksReportLoading: false,
    schemeMaster: true,
    discounts: [],
    commissionRates: [],
    waiting: [],
    emptyPackSchemeData: null,
    emptyPackSchemeLoading: false,
  };
  window.__dsrState = state;

  const $ = (id) => document.getElementById(id);
  const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  // IST, not the device's own clock/UTC — this business runs on India time
  // regardless of what timezone a phone or browser happens to be set to, and
  // toISOString() is always UTC, which silently dates anything done between
  // midnight and ~5:30am IST to the previous day.
  const IST_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
  const todayIso = () => IST_DATE_FORMAT.format(new Date());
  const firstOfMonth = () => `${todayIso().slice(0, 7)}-01`;
  const thisMonthIso = () => todayIso().slice(0, 7);
  const currency = (value) => `₹${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // Bank-transfer, cheque and voucher payments can hold several items packed
  // into one label ("07-11-26 · #073 (07-11-26) ₹10,000.00; #277 (07-11-26) ₹13,000.00").
  // For reports and printouts, split them into one row per item so each UTR /
  // cheque / voucher number can be ticked off. Anything that doesn't parse
  // cleanly, or whose parts don't add up to the stored amount, is left as-is.
  const expandPaymentRows = (p) => {
    if (!/^(BANK_TRANSFER|CHEQUE|VOUCHERS)/.test(String(p.method || ''))) return [p];
    const segments = String(p.label_info || '').split(' · ');
    const idx = segments.findIndex((s) => s.startsWith('#'));
    if (idx < 1) return [p];
    const matches = segments[idx].split('; ').map((s) => s.match(/^#(.+?)(?: \((\d{2}-\d{2}(?:-\d{2})?)\))? ₹([\d,]+(?:\.\d+)?)$/));
    if (matches.some((m) => !m)) return [p];
    const parts = matches.map((m) => ({ ref: m[1], date: m[2] || '', amount: Number(m[3].replace(/,/g, '')) }));
    const sum = parts.reduce((s, t) => s + t.amount, 0);
    if (Math.abs(sum - Number(p.amount)) > 0.01) return [p];
    const extras = segments.filter((_, i) => i !== 0 && i !== idx);
    return parts.map((t) => ({ ...p, label_info: (/^\d{2}-\d{2}-\d{2}$/.test(t.date)
      ? [t.date, ...extras, `#${t.ref}`]
      : [segments[0], ...extras, `#${t.ref}${t.date ? ` (${t.date})` : ''}`]).join(' · '), amount: t.amount }));
  };
  const integer = (value) => Number(value || 0).toLocaleString('en-IN');
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char]));
  const dateLabel = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
  };
  const timeLabel = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  };
  const initials = (name) => String(name || '—').split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || '—';

  // ---- Excel-style column filters (table-filters.js) ------------------------
  // Tables that always render their whole dataset at once just get auto-attached
  // below. Tables whose render function paginates a bigger array need the data
  // fed in explicitly so filtering (and the unique-value lists) cover every page,
  // not just the one currently on screen — those controllers are created here and
  // used inside their render functions further down.
  const AUTO_FILTER_TABLE_IDS = [
    'products-body', 'profiles-body', 'report-products-body', 'report-buyer-body',
    'perf-profiles-body', 'perf-single-body', 'inv-stock-body', 'pr-balances-body',
    'pr-rates-body', 'eps-types-body', 'eps-old-body', 'eprep-bytype-body',
  ];
  function initAutoTableFilters() {
    if (!window.TableFilters) return;
    AUTO_FILTER_TABLE_IDS.forEach((id) => {
      const body = $(id);
      const table = body && body.closest('table');
      if (table) window.TableFilters.auto(table);
    });
  }

  const purchasesFilter = window.TableFilters && $('purchases-body')
    ? window.TableFilters.attach($('purchases-body').closest('table'), [
        null, (p) => dateLabel(p.created_at), (p) => p.product_name, (p) => `+${integer(p.qty_added)}`,
        (p) => p.supplier_ref || '—', (p) => integer(p.warehouse_stock), null,
      ])
    : null;
  const adjustmentsFilter = window.TableFilters && $('adjustments-body')
    ? window.TableFilters.attach($('adjustments-body').closest('table'), [
        (a) => `${dateLabel(a.created_at)} · ${timeLabel(a.created_at)}`, (a) => a.product_name || `Product ${a.product_id}`,
        (a) => (a.mode === 'set' ? 'Set count' : 'Adjust ±'), (a) => `${integer(a.old_stock)} → ${integer(a.new_stock)}`,
        (a) => { const d = Number(a.delta); return d > 0 ? `+${integer(d)}` : String(integer(d)); }, (a) => a.reason || '—',
      ])
    : null;
  const balanceAdjustmentsFilter = window.TableFilters && $('balance-adjustments-body')
    ? window.TableFilters.attach($('balance-adjustments-body').closest('table'), [
        (a) => `${dateLabel(a.created_at)} · ${timeLabel(a.created_at)}`, (a) => a.profile_name || `Buyer ${a.profile_id}`,
        (a) => (a.mode === 'set' ? 'Set balance' : 'Adjust ±'), (a) => `${currency(a.old_balance)} → ${currency(a.new_balance)}`,
        (a) => { const d = Number(a.delta); return d > 0 ? `+${currency(d)}` : String(currency(d)); }, (a) => a.reason || '—',
      ])
    : null;
  const invBillsFilter = window.TableFilters && $('inv-bills-body')
    ? window.TableFilters.attach($('inv-bills-body').closest('table'), [
        (b) => (b.entry_type === 'purchase' ? 'Purchase' : b.entry_type === 'return' ? 'Return' : 'Load-in'),
        (b) => (b.entry_type === 'purchase' ? (b.ref || `#${b.id}`) : `${b.direction === 'out' ? 'To' : 'From'}: ${b.buyer_name}`),
        (b) => dateLabel(b.created_at), (b) => b.product_name,
        (b) => (b.direction === 'out' ? `−${integer(b.qty)}` : `+${integer(b.qty)}`),
      ])
    : null;
  const paymentsReportFilter = window.TableFilters && $('pr-days-body')
    ? window.TableFilters.attach($('pr-days-body').closest('table'), [
        (p) => dateLabel(p.date), (p) => p.buyer_name, (p) => p.method, (p) => p.label_info || '—', (p) => p.created_by || '—', (p) => currency(p.amount),
      ])
    : null;
  if (purchasesFilter) purchasesFilter.onChange(() => { state.purchasesPage = 0; renderAdmin(); });
  if (adjustmentsFilter) adjustmentsFilter.onChange(() => { state.adjustmentsPage = 0; renderAdmin(); });
  if (balanceAdjustmentsFilter) balanceAdjustmentsFilter.onChange(() => { state.balanceAdjustmentsPage = 0; renderAdmin(); });
  if (invBillsFilter) invBillsFilter.onChange(() => { state.invBillsPage = 0; renderInventoryReport(); });
  if (paymentsReportFilter) paymentsReportFilter.onChange(() => { state.paymentsReportPage = 0; renderPaymentsReport(); });

  // "Saved by X · date" / "Last edited by X · date" for the audit-trail line.
  // Records from before this feature shipped have no created_by/updated_by —
  // show nothing rather than a fabricated "Unknown" timestamp for those.
  const attributionText = (createdBy, createdAt, updatedBy, updatedAt) => {
    const by = updatedBy || createdBy;
    if (!by) return '';
    const ts = updatedBy ? updatedAt : createdAt;
    const when = ts ? ` · ${dateLabel(ts)} ${timeLabel(ts)}` : '';
    return `${updatedBy ? 'Last edited by' : 'Saved by'} ${by}${when}`;
  };
  // Load-in and closing both write to the same dsr_items row (different
  // columns), so the row's own updated_by would show whichever action
  // happened most recently for BOTH tabs. Aggregating across items still
  // works for Closing (it's the normal last step before settlement); Load In
  // uses the dedicated `dispatches` log instead — see state.lastDispatch.
  const itemsAttribution = (items) => {
    let best = null;
    for (const item of items) {
      const ts = item.updated_at || item.created_at;
      if (!ts || (best && new Date(ts) <= new Date(best.ts))) continue;
      best = { ts, createdBy: item.created_by, createdAt: item.created_at, updatedBy: item.updated_by, updatedAt: item.updated_at };
    }
    return best ? attributionText(best.createdBy, best.createdAt, best.updatedBy, best.updatedAt) : '';
  };
  const setHidden = (id, hidden) => { $(id).hidden = hidden; };

  // Every write (anything not a GET) shows a blurred, click-blocking overlay
  // for as long as it's in flight, so the user can see a change is being
  // saved instead of clicking away or re-submitting mid-request. Counted
  // rather than boolean so overlapping writes (e.g. an admin refresh firing
  // alongside a save) don't let one finishing early hide it too soon.
  let pendingWrites = 0;
  function beginWrite() { pendingWrites += 1; if (pendingWrites === 1) setHidden('busy-overlay', false); }
  function endWrite() { pendingWrites = Math.max(0, pendingWrites - 1); if (pendingWrites === 0) setHidden('busy-overlay', true); }

  async function request(path, options = {}) {
    const isWrite = String(options.method || 'GET').toUpperCase() !== 'GET';
    if (isWrite) beginWrite();
    try {
      const response = await fetch(path, {
        credentials: 'include',
        ...options,
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      });
      if (!response.ok) {
        // A 401 means the session is missing/expired — surface the login gate.
        if (response.status === 401) {
          const ls = document.getElementById('login-screen');
          if (ls) ls.hidden = false;
        }
        let message = `Request failed (${response.status})`;
        try { const body = await response.json(); message = body.message || body.error || message; } catch (_) { /* non-json error */ }
        throw new Error(message);
      }
      if (response.status === 204) return null;
      const contentType = response.headers.get('content-type') || '';
      return contentType.includes('application/json') ? response.json() : response;
    } finally {
      if (isWrite) endWrite();
    }
  }

  const adminOptions = (options = {}) => ({
    ...options,
    headers: { 'x-user-role': state.role, ...(options.headers || {}) },
  });

  function toast(message, kind = 'success') {
    const item = document.createElement('div');
    item.className = `toast ${kind === 'error' ? 'error' : ''}`;
    item.innerHTML = `<b>${kind === 'error' ? 'ATTENTION' : 'SAVED'}</b><span>${escapeHtml(message)}</span>`;
    $('toast-region').appendChild(item);
    window.setTimeout(() => item.remove(), 4300);
  }

  function announce(message) {
    $('global-feedback').textContent = message;
    window.clearTimeout(announce.timer);
    announce.timer = window.setTimeout(() => { $('global-feedback').textContent = ''; }, 4800);
  }

  // Full-screen blur/dim "Saved" / error confirmation for the three actions
  // that finalise a route's state (load-in, closing, settlement) — distinct
  // from the small corner toast, which stays in place for lower-stakes saves.
  const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>';
  const CROSS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  function showStatusOverlay(kind, message) {
    const isError = kind === 'error';
    const overlay = $('status-overlay');
    $('status-icon').className = `status-icon ${isError ? 'error' : 'success'}`;
    $('status-icon').innerHTML = isError ? CROSS_ICON : CHECK_ICON;
    $('status-message').textContent = message || (isError ? 'Error saving. Try again.' : 'Saved');
    overlay.hidden = false;
    window.clearTimeout(showStatusOverlay.timer);
    showStatusOverlay.timer = window.setTimeout(() => { overlay.hidden = true; }, isError ? 2600 : 1800);
  }

  function setBusy(isBusy, buttonId) {
    state.busy = isBusy;
    const button = buttonId && $(buttonId);
    if (button) {
      button.disabled = isBusy;
      button.dataset.originalText = button.dataset.originalText || button.textContent.trim();
      button.textContent = isBusy ? 'Saving…' : button.dataset.originalText;
    }
  }

  function selectedProfile() {
    return state.profiles.find((profile) => Number(profile.id) === Number(state.selectedBuyerId));
  }

  function hydratePayload(payload) {
    const data = payload || {};
    if (data.session) state.session = data.session;
    if (Array.isArray(data.items)) state.items = data.items;
    if (Array.isArray(data.payments)) state.payments = data.payments;
    if (Array.isArray(data.discounts)) state.discounts = data.discounts;
    if ('lastDispatch' in data) state.lastDispatch = data.lastDispatch;
    state.items.forEach((item) => {
      if (state.loadDrafts[item.product_id] === undefined) state.loadDrafts[item.product_id] = 0;
      if (state.closingDrafts[item.product_id] === undefined) state.closingDrafts[item.product_id] = item.closing_stock ?? 0;
    });
  }

  async function loadProfiles() {
    state.loading = true;
    render();
    try {
      const payload = await request('/api/profiles');
      state.profiles = Array.isArray(payload?.profiles) ? payload.profiles : [];
      // On a fresh load, never land on a hidden buyer — fall through to the
      // first visible one (and only then to whatever exists at all).
      const remembered = Number(localStorage.getItem('dsr-buyer-id'));
      const visible = state.profiles.filter((profile) => !profile.hidden);
      state.selectedBuyerId = visible.some((profile) => Number(profile.id) === remembered)
        ? remembered
        : visible[0]?.id ?? state.profiles[0]?.id ?? null;
      render();
      if (state.selectedBuyerId !== null) await loadSession(state.selectedBuyerId);
      else { state.loading = false; render(); }
    } catch (error) {
      state.loading = false;
      showError(error.message);
    }
  }

  async function loadAdminData() {
    if (state.role !== 'Admin') return;
    try {
      const [productsPayload, purchasesPayload, adjustmentsPayload, balanceAdjustmentsPayload, profilesPayload] = await Promise.all([
        request('/api/products'),
        request('/api/purchases'),
        request('/api/stock-adjustments'),
        request('/api/balance-adjustments'),
        request('/api/profiles'),
      ]);
      state.products = Array.isArray(productsPayload?.products) ? productsPayload.products : [];
      state.schemeMaster = productsPayload?.schemeMaster !== false;
      if (Array.isArray(profilesPayload?.profiles)) state.profiles = profilesPayload.profiles;
      state.dashUpdated = new Date().toISOString();
      state.purchases = Array.isArray(purchasesPayload?.purchases) ? purchasesPayload.purchases : [];
      state.adjustments = Array.isArray(adjustmentsPayload?.adjustments) ? adjustmentsPayload.adjustments : [];
      state.balanceAdjustments = Array.isArray(balanceAdjustmentsPayload?.adjustments) ? balanceAdjustmentsPayload.adjustments : [];
      state.purchasesPage = 0;
      state.adjustmentsPage = 0;
      state.balanceAdjustmentsPage = 0;
      renderAdmin();
      loadToday();
    } catch (error) {
      adminMessage(error.message, true);
    }
  }

  // The to-do strip is an extra: if it cannot load, it stays hidden and the
  // rest of the dashboard carries on.
  async function loadToday() {
    try { state.today = await request('/api/today'); } catch (_) { state.today = null; }
    renderToday();
  }

  // Manual refresh (topbar button): re-pulls profiles, the active buyer's
  // session, and admin data in place — unlike loadSession/loadProfiles this
  // never resets drafts or jumps back to the Dispatch tab, so it's safe to
  // fire while someone has unsaved input on screen.
  async function refreshAll() {
    if (state.refreshing) return;
    state.refreshing = true;
    const btn = $('refresh-btn');
    btn.disabled = true;
    btn.querySelector('svg').classList.add('spinning');
    try {
      const profilesPayload = await request('/api/profiles');
      state.profiles = Array.isArray(profilesPayload?.profiles) ? profilesPayload.profiles : [];
      if (state.selectedBuyerId !== null) {
        const payload = await request(`/api/dsr/active/${encodeURIComponent(state.selectedBuyerId)}`);
        if (payload && payload.session) {
          hydratePayload(payload);
          $('last-sync').textContent = timeLabel(new Date().toISOString());
          $('sync-label').textContent = 'Warehouse sync is live';
        }
      }
      if (state.role === 'Admin') await loadAdminData();
      render();
      toast('Refreshed.');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      state.refreshing = false;
      btn.disabled = false;
      btn.querySelector('svg').classList.remove('spinning');
    }
  }

  async function loadSession(buyerId) {
    state.selectedBuyerId = Number(buyerId);
    localStorage.setItem('dsr-buyer-id', String(buyerId));
    state.loading = true;
    state.dsrTab = 'dispatch';
    state.session = null; state.items = []; state.payments = []; state.discounts = []; state.loadDrafts = {}; state.closingDrafts = {}; state.closingSaved = false;
    state.expandedLoadProduct = null; state.loadHistory = {};
    render();
    try {
      const payload = await request(`/api/dsr/active/${encodeURIComponent(buyerId)}`);
      if (!payload || !payload.session) {
        state.loading = false;
        render();
        return;
      }
      hydratePayload(payload);
      state.loading = false;
      $('last-sync').textContent = timeLabel(new Date().toISOString());
      $('sync-label').textContent = 'Warehouse sync is live';
      render();
    } catch (error) {
      state.loading = false;
      showError(error.message);
    }
  }

  function showError(message) {
    state.loading = false;
    setHidden('page-loading', true);
    setHidden('dashboard-content', true);
    setHidden('empty-state', true);
    setHidden('page-error', false);
    $('error-copy').textContent = message || 'Check the connection and try again.';
  }

  function render() {
    const profile = selectedProfile();
    const hasSession = Boolean(state.session);
    document.body.classList.toggle('admin-view', state.view === 'admin');
    // Store Manager / User sessions have nothing to navigate to in the rail —
    // the topbar view switcher already covers it — so it carries only the brand.
    const isAdmin = state.role === 'Admin';
    $('app-sidebar').classList.toggle('branding-only', !isAdmin);
    $('sidebar-avatar').textContent = isAdmin ? 'AD' : 'SM';
    $('sidebar-role-label').textContent = isAdmin ? 'Admin' : 'Store Manager';
    $('sidebar-role-sub').textContent = isAdmin ? 'Full access' : 'Operations desk';
    $('view-admin').hidden = state.role !== 'Admin';
    $('view-dsr').classList.toggle('active', state.view === 'dsr');
    $('view-admin').classList.toggle('active', state.view === 'admin');
    $('view-settlement').classList.toggle('active', state.view === 'settlement');
    $('nav-dashboard').classList.toggle('active', state.view === 'dsr');
    $('nav-reports').classList.toggle('active', state.view === 'settlement');
    syncAdminNav();
    $('admin-content').hidden = state.role !== 'Admin' || state.view !== 'admin';
    $('settlement-content').hidden = state.view !== 'settlement';
    $('profile-panel').hidden = state.view !== 'dsr';
    // Hidden buyers drop out of the day-to-day picker. One exception: if the
    // buyer already loaded on screen was just hidden, keep them listed so the
    // view doesn't silently switch to someone else mid-task.
    const pickable = state.profiles.filter(
      (item) => !item.hidden || Number(item.id) === Number(state.selectedBuyerId),
    );
    $('buyer-select').disabled = state.loading || !pickable.length;
    $('buyer-select').innerHTML = pickable.length
      ? pickable.map((item) => `<option value="${escapeHtml(item.id)}" ${Number(item.id) === Number(state.selectedBuyerId) ? 'selected' : ''}>${escapeHtml(item.name)}${item.hidden ? ' (hidden)' : ''}</option>`).join('')
      : '<option>No buyer profiles found</option>';
    $('today-weekday').textContent = new Date().toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'Asia/Kolkata' }).toUpperCase();
    $('today-date').textContent = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).toUpperCase();
    $('profile-title').textContent = profile?.name || 'Select a buyer';
    $('profile-initials').textContent = initials(profile?.name);
    $('profile-meta').textContent = profile ? `Buyer ID ${profile.id} · ${dateLabel(state.session?.date || new Date().toISOString())}` : 'Choose a buyer profile to hydrate today’s session.';
    $('profile-previous-balance').textContent = currency(state.session?.prev_balance ?? profile?.current_balance ?? 0);
    const status = state.session?.status;
    const chip = $('status-chip');
    chip.textContent = status || 'NO ROUTE';
    chip.className = `status-chip ${status === 'SETTLED' ? 'status-settled' : status === 'IN_PROGRESS' ? 'status-progress' : 'status-empty'}`;

    setHidden('page-loading', !state.loading || state.view === 'settlement');
    setHidden('page-error', true);
    setHidden('empty-state', state.view !== 'dsr' || state.loading || hasSession);
    setHidden('dashboard-content', state.loading || !hasSession || state.view !== 'dsr');
    setHidden('live-footer', state.loading || !hasSession || state.view !== 'dsr');
    if (!state.loading && !hasSession) $('sync-label').textContent = profile ? 'No active route' : 'Waiting for a buyer';
    if (hasSession) renderDashboard();
    if (state.role === 'Admin') renderAdmin();
  }

  // Which sidebar admin entry matches what is on screen right now. The admin tabs live inside
  // the Admin Portal; the rail just gives direct links to them.
  function currentAdminNavKey() {
    if (state.view !== 'admin') return null;
    switch (state.adminTab) {
      case 'dashboard': return 'admin-dashboard';
      case 'reports': return 'sales';
      case 'payments-report': return 'payments';
      case 'purchases': return 'inward';
      case 'profiles': return 'buyers';
      case 'masters': return 'products';
      default: return null;
    }
  }

  function syncAdminNav() {
    const isAdmin = state.role === 'Admin';
    // Refresh the waiting count once each time the role changes, then on each visit to Payments.
    if (syncAdminNav.role !== state.role) { syncAdminNav.role = state.role; loadWaiting(); }
    const key = currentAdminNavKey();
    document.querySelectorAll('[data-admin-only]').forEach((el) => { el.hidden = !isAdmin; });
    document.querySelectorAll('[data-nav-key]').forEach((el) => {
      const active = isAdmin && el.dataset.navKey === key;
      el.classList.toggle('active', active);
      if (active) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
    });
  }

  function goToAdminNav(button) {
    if (state.role !== 'Admin') return;
    // Reuse the Admin Portal's own handlers (view switch, tab switch, lazy report loading)
    // instead of duplicating them: open the portal, pick the tab, then the sub-view if any.
    if (state.view !== 'admin') $('view-admin').click();
    const tab = document.querySelector(`[data-admin-tab="${button.dataset.navTab}"]`);
    if (tab && state.adminTab !== button.dataset.navTab) tab.click();
    if (button.dataset.navThen) document.querySelector(button.dataset.navThen)?.click();
    syncAdminNav();
  }

  function adminMessage(message, isError = false) {
    const target = $('admin-feedback');
    target.textContent = message || '';
    target.style.color = isError ? 'var(--red)' : '';
    window.clearTimeout(adminMessage.timer);
    adminMessage.timer = window.setTimeout(() => { target.textContent = ''; }, 4800);
  }

  // ---- Product schemes (a live scheme's price is what dispatch and billing use)
  function schemeCell(product) {
    const has = product.scheme_price != null;
    const on = has && Boolean(product.scheme_enabled);
    const live = on && state.schemeMaster;
    return `<div class="scheme-cell">
      <span class="scheme-price${live ? '' : ' is-off'}">${has ? currency(product.scheme_price) : '—'}</span>
      <label class="scheme-switch${on && !live ? ' is-paused' : ''}"><input type="checkbox" role="switch" class="scheme-toggle" data-product-id="${escapeHtml(product.id)}"${on ? ' checked' : ''}${has ? '' : ' disabled'} aria-label="Scheme for ${escapeHtml(product.name)}" /><span></span></label>
    </div>`;
  }

  function renderSchemeMaster() {
    if (!$('scheme-master')) return;
    $('scheme-master').checked = state.schemeMaster;
    const count = state.products.filter((p) => p.scheme_price != null && p.scheme_enabled).length;
    const plural = count === 1 ? 'product' : 'products';
    $('scheme-master-note').textContent = state.schemeMaster
      ? `${count} ${plural} switched on. Dispatch and billing use the scheme price.`
      : `Paused. ${count} ${plural} will come back on with this switch.`;
  }

  async function saveSchemeMaster(enabled) {
    try {
      const result = await request('/api/schemes/master', adminOptions({ method: 'PATCH', body: JSON.stringify({ enabled }) }));
      state.schemeMaster = result.schemeMaster;
      toast(enabled ? 'Schemes switched on.' : 'All schemes paused.');
    } catch (error) { adminMessage(error.message, true); }
    renderAdmin();
  }

  async function saveScheme(productId, change, message) {
    try {
      const product = await request(`/api/products/${encodeURIComponent(productId)}/scheme`, adminOptions({ method: 'PATCH', body: JSON.stringify(change) }));
      state.products = state.products.map((item) => Number(item.id) === Number(product.id) ? product : item);
      toast(message);
    } catch (error) { adminMessage(error.message, true); }
    renderAdmin(); // also puts a switch back if the save failed
  }

  function saveSchemePrice(productId) {
    const input = document.querySelector(`.scheme-input[data-product-id="${CSS.escape(String(productId))}"]`);
    // A half-typed number reads as blank; don't treat that as "remove".
    if (input.validity.badInput) return adminMessage('Enter a valid scheme price.', true);
    const raw = input.value.trim();
    if (raw !== '' && !(Number(raw) > 0)) return adminMessage('Enter a positive scheme price, or leave it blank to remove it.', true);
    saveScheme(productId, { schemePrice: raw === '' ? null : Number(raw) }, raw === '' ? 'Scheme removed.' : 'Scheme price saved.');
  }

  function renderAdmin() {
    if (!$('products-body')) return;
    syncAdminNav();
    $('products-body').innerHTML = state.products.length
      ? state.products.map((product) => `<tr>
          <td><div class="product-cell"><span class="product-index">${String(product.id).padStart(2, '0')}</span><span>${escapeHtml(product.name)}</span></div></td>
          <td class="stock-quiet"><div class="stock-cell"><span>${integer(product.warehouse_stock)}</span><button class="button button-quiet compact-button stock-adjust" type="button" data-stock-adjust="${escapeHtml(product.id)}">Adjust</button></div></td>
          <td class="price">${currency(product.unit_price)}</td>
          <td><div class="inline-rate"><span>₹</span><input class="admin-number-input rate-input" data-product-id="${escapeHtml(product.id)}" type="number" min="0.01" step="0.01" value="${Number(product.unit_price).toFixed(2)}" aria-label="New rate for ${escapeHtml(product.name)}" /></div></td>
          <td><button class="button button-quiet compact-button rate-save" type="button" data-product-id="${escapeHtml(product.id)}">Save rate</button></td>
          <td>${schemeCell(product)}</td>
          <td><div class="inline-rate"><span>₹</span><input class="admin-number-input scheme-input" data-product-id="${escapeHtml(product.id)}" type="number" min="0.01" step="0.01" value="${product.scheme_price == null ? '' : Number(product.scheme_price).toFixed(2)}" placeholder="none" aria-label="Scheme price for ${escapeHtml(product.name)}" /></div></td>
          <td><button class="button button-quiet compact-button scheme-save" type="button" data-product-id="${escapeHtml(product.id)}">Save scheme</button></td>
          <td><div class="inline-rate" style="gap:6px"><input class="admin-number-input pid-input" data-product-id="${escapeHtml(product.id)}" type="number" min="1" step="1" value="${escapeHtml(product.id)}" aria-label="Change ID for ${escapeHtml(product.name)}" style="width:64px" /><button class="button button-quiet compact-button pid-save" type="button" data-product-id="${escapeHtml(product.id)}">Save</button></div></td>
          <td><button class="delete-profile" type="button" data-delete-product="${escapeHtml(product.id)}">Delete</button></td>
        </tr>`).join('')
      : '<tr><td colspan="10">No products in the master yet.</td></tr>';
    renderSchemeMaster();
    $('profiles-body').innerHTML = state.profiles.length
      ? state.profiles.map((profile) => `<tr${profile.hidden ? ' class="profile-row-hidden"' : ''}>
          <td><div class="product-cell"><span class="profile-mini">${escapeHtml(initials(profile.name))}</span><span>${escapeHtml(profile.name)}${profile.hidden ? '<span class="hidden-badge">HIDDEN</span>' : ''}</span></div></td>
          <td class="stock-quiet">#${escapeHtml(profile.id)}</td>
          <td class="price"><div class="stock-cell" style="justify-content:flex-end"><span>${currency(profile.current_balance)}</span><button class="button button-quiet compact-button stock-adjust" type="button" data-balance-adjust="${escapeHtml(profile.id)}">Correct</button></div></td>
          <td><input class="admin-text-input pname-input" data-profile-id="${escapeHtml(profile.id)}" type="text" maxlength="120" value="${escapeHtml(profile.name)}" aria-label="New name for ${escapeHtml(profile.name)}" /></td>
          <td><button class="button button-quiet compact-button pname-save" type="button" data-profile-id="${escapeHtml(profile.id)}">Save name</button></td>
          <td class="portal-login-cell" data-portal-profile="${escapeHtml(profile.id)}"></td>
          <td><button class="button button-quiet compact-button profile-hide" type="button" data-profile-id="${escapeHtml(profile.id)}" data-hidden="${profile.hidden ? 'true' : 'false'}">${profile.hidden ? 'Unhide' : 'Hide'}</button></td>
          <td><button class="delete-profile" type="button" data-delete-profile="${escapeHtml(profile.id)}">Delete</button></td>
        </tr>`).join('')
      : '<tr><td colspan="8">No buyer profiles found.</td></tr>';
    refreshPurchaseProductOptions();
    $('inventory-total-products').textContent = integer(state.products.length);
    const purchasesFiltered = purchasesFilter ? purchasesFilter.setData(state.purchases) : state.purchases;
    const PURCHASE_PAGE_SIZE = 20;
    const purchasesTotalPages = Math.max(1, Math.ceil(purchasesFiltered.length / PURCHASE_PAGE_SIZE));
    state.purchasesPage = Math.min(state.purchasesPage, purchasesTotalPages - 1);
    const purchaseStart = state.purchasesPage * PURCHASE_PAGE_SIZE;
    const purchasePage = purchasesFiltered.slice(purchaseStart, purchaseStart + PURCHASE_PAGE_SIZE);
    $('purchases-body').innerHTML = purchasePage.length
      ? purchasePage.map((purchase, index) => `<tr>
          <td class="stock-quiet">${purchaseStart + index + 1}</td>
          <td class="stock-quiet">${dateLabel(purchase.created_at)}</td>
          <td><div class="product-cell"><span>${escapeHtml(purchase.product_name)}</span></div></td>
          <td class="route-stock">+${integer(purchase.qty_added)}</td>
          <td class="stock-quiet">${escapeHtml(purchase.supplier_ref || '—')}</td>
          <td class="price">${integer(purchase.warehouse_stock)}</td>
          <td><button class="delete-profile" type="button" data-delete-purchase="${escapeHtml(purchase.id)}">Delete</button></td>
        </tr>`).join('')
      : `<tr><td colspan="7">${state.purchases.length ? 'No purchases match the current filter.' : 'No purchases recorded yet.'}</td></tr>`;
    $('purchases-pagination').innerHTML = purchasesTotalPages > 1
      ? `<div class="pagination-controls">
           <button class="page-btn" data-page-target="purchases" data-page-dir="-1" ${state.purchasesPage === 0 ? 'disabled' : ''}>← Prev</button>
           <span class="page-info">Page ${state.purchasesPage + 1} of ${purchasesTotalPages}</span>
           <button class="page-btn" data-page-target="purchases" data-page-dir="1" ${state.purchasesPage >= purchasesTotalPages - 1 ? 'disabled' : ''}>Next →</button>
         </div>`
      : '';
    if ($('adjustments-body')) {
      const adjustmentsFiltered = adjustmentsFilter ? adjustmentsFilter.setData(state.adjustments) : state.adjustments;
      const ADJ_PAGE_SIZE = 20;
      const adjTotalPages = Math.max(1, Math.ceil(adjustmentsFiltered.length / ADJ_PAGE_SIZE));
      state.adjustmentsPage = Math.min(state.adjustmentsPage, adjTotalPages - 1);
      const adjStart = state.adjustmentsPage * ADJ_PAGE_SIZE;
      const adjPage = adjustmentsFiltered.slice(adjStart, adjStart + ADJ_PAGE_SIZE);
      $('adjustments-body').innerHTML = adjPage.length
        ? adjPage.map((a) => {
            const delta = Number(a.delta);
            const deltaLabel = delta > 0 ? `+${integer(delta)}` : integer(delta);
            const deltaClass = delta > 0 ? 'route-stock' : delta < 0 ? 'sold' : 'stock-quiet';
            const typeLabel = a.mode === 'set' ? 'Set count' : 'Adjust ±';
            return `<tr>
              <td class="stock-quiet">${dateLabel(a.created_at)} · ${timeLabel(a.created_at)}</td>
              <td><div class="product-cell"><span>${escapeHtml(a.product_name || `Product ${a.product_id}`)}</span></div></td>
              <td class="stock-quiet">${typeLabel}</td>
              <td class="stock-quiet">${integer(a.old_stock)} → <b>${integer(a.new_stock)}</b></td>
              <td class="${deltaClass}">${deltaLabel}</td>
              <td class="stock-quiet">${escapeHtml(a.reason || '—')}</td>
            </tr>`;
          }).join('')
        : `<tr><td colspan="6">${state.adjustments.length ? 'No corrections match the current filter.' : 'No stock corrections recorded yet.'}</td></tr>`;
      $('adjustments-pagination').innerHTML = adjTotalPages > 1
        ? `<div class="pagination-controls">
             <button class="page-btn" data-page-target="adjustments" data-page-dir="-1" ${state.adjustmentsPage === 0 ? 'disabled' : ''}>← Prev</button>
             <span class="page-info">Page ${state.adjustmentsPage + 1} of ${adjTotalPages}</span>
             <button class="page-btn" data-page-target="adjustments" data-page-dir="1" ${state.adjustmentsPage >= adjTotalPages - 1 ? 'disabled' : ''}>Next →</button>
           </div>`
        : '';
    }
    if ($('balance-adjustments-body')) {
      const balanceAdjustmentsFiltered = balanceAdjustmentsFilter ? balanceAdjustmentsFilter.setData(state.balanceAdjustments) : state.balanceAdjustments;
      const BAL_PAGE_SIZE = 20;
      const balTotalPages = Math.max(1, Math.ceil(balanceAdjustmentsFiltered.length / BAL_PAGE_SIZE));
      state.balanceAdjustmentsPage = Math.min(state.balanceAdjustmentsPage, balTotalPages - 1);
      const balStart = state.balanceAdjustmentsPage * BAL_PAGE_SIZE;
      const balPage = balanceAdjustmentsFiltered.slice(balStart, balStart + BAL_PAGE_SIZE);
      $('balance-adjustments-body').innerHTML = balPage.length
        ? balPage.map((a) => {
            const delta = Number(a.delta);
            // A rising balance means the buyer owes more, so it reads as a debit
            // (amber) rather than as a gain.
            const deltaLabel = delta > 0 ? `+${currency(delta)}` : currency(delta);
            const deltaClass = delta > 0 ? 'sold' : delta < 0 ? 'route-stock' : 'stock-quiet';
            const typeLabel = a.mode === 'set' ? 'Set balance' : 'Adjust ±';
            return `<tr>
              <td class="stock-quiet">${dateLabel(a.created_at)} · ${timeLabel(a.created_at)}</td>
              <td><div class="product-cell"><span>${escapeHtml(a.profile_name || `Buyer ${a.profile_id}`)}</span></div></td>
              <td class="stock-quiet">${typeLabel}</td>
              <td class="stock-quiet">${currency(a.old_balance)} → <b>${currency(a.new_balance)}</b></td>
              <td class="${deltaClass}">${deltaLabel}</td>
              <td class="stock-quiet">${escapeHtml(a.reason || '—')}</td>
            </tr>`;
          }).join('')
        : `<tr><td colspan="6">${state.balanceAdjustments.length ? 'No corrections match the current filter.' : 'No ledger corrections recorded yet.'}</td></tr>`;
      $('balance-adjustments-pagination').innerHTML = balTotalPages > 1
        ? `<div class="pagination-controls">
             <button class="page-btn" data-page-target="balance-adjustments" data-page-dir="-1" ${state.balanceAdjustmentsPage === 0 ? 'disabled' : ''}>← Prev</button>
             <span class="page-info">Page ${state.balanceAdjustmentsPage + 1} of ${balTotalPages}</span>
             <button class="page-btn" data-page-target="balance-adjustments" data-page-dir="1" ${state.balanceAdjustmentsPage >= balTotalPages - 1 ? 'disabled' : ''}>Next →</button>
           </div>`
        : '';
    }
    document.querySelectorAll('[data-admin-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.adminPanel !== state.adminTab;
    });
    document.querySelectorAll('[data-admin-tab]').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.adminTab === state.adminTab);
    });
    if (state.adminTab === 'reports') {
      document.querySelectorAll('[data-report-group]').forEach((tab) => {
        tab.classList.toggle('active', tab.dataset.reportGroup === state.reportGroup);
      });
      document.querySelectorAll('[data-report-panel]').forEach((panel) => {
        panel.hidden = panel.dataset.reportPanel !== state.reportGroup;
      });
      document.querySelectorAll('[data-sales-view]').forEach((tab) => {
        tab.classList.toggle('active', tab.dataset.salesView === state.salesView);
      });
      document.querySelectorAll('[data-inv-view]').forEach((tab) => {
        tab.classList.toggle('active', tab.dataset.invView === state.invView);
      });
      renderReport(); renderInventoryReport(); renderProfileStock(); renderSkuMatrix();
    }
    if (state.adminTab === 'payments-report') {
      document.querySelectorAll('[data-pr-view]').forEach((tab) => {
        tab.classList.toggle('active', tab.dataset.prView === state.prView);
      });
      document.querySelectorAll('[data-pr-panel]').forEach((panel) => {
        panel.hidden = panel.dataset.prPanel !== state.prView;
      });
      renderPaymentsReport();
      document.querySelectorAll('[data-ep-view]').forEach((tab) => {
        tab.classList.toggle('active', tab.dataset.epView === state.epView);
      });
      document.querySelectorAll('[data-ep-panel]').forEach((panel) => {
        panel.hidden = panel.dataset.epPanel !== state.epView;
      });
      renderEmptyPacksReport();
      renderEmptyPackScheme();
      renderWaiting();
    }
    if (state.adminTab === 'dashboard') { renderAdminDashboard(); }
  }

  // ---- Admin dashboard: stock on hand value + buyer balances ---------------
  // Rendered purely from state.products / state.profiles (both already loaded
  // for the admin view), so it needs no endpoint of its own. All interactivity
  // (search, sort, filters, expand rows, jump-to) is client-side.
  const dash = {
    stockMetric: 'value', stockSort: 'id', stockQuery: '', stockHideZero: false, stockAll: false, stockOpen: null,
    balFilter: 'all', balSort: 'high', balQuery: '', balHidden: true, balAll: false, balOpen: null,
  };
  const DASH_LIMIT = 8;

  function dashSort(rows, mode, key) {
    const out = rows.slice();
    if (mode === 'id') out.sort((a, b) => a.id - b.id);
    else if (mode === 'name') out.sort((a, b) => a.name.localeCompare(b.name));
    else if (mode === 'low') out.sort((a, b) => a[key] - b[key] || a.name.localeCompare(b.name));
    else out.sort((a, b) => b[key] - a[key] || a.name.localeCompare(b.name));
    return out;
  }

  function dashRowHtml({ kind, id, name, main, sub, pct, tone, open, detail }) {
    const key = `${kind}-${id}`;
    return `<li class="dash-row${open ? ' open' : ''}">
      <button type="button" class="dash-row-main" data-dash-action="toggle-row" data-kind="${kind}" data-id="${escapeHtml(id)}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="dash-detail-${escapeHtml(key)}" title="${escapeHtml(name)} — ${escapeHtml(main)}">
        <span class="dash-row-name">${escapeHtml(name)}</span>
        <span class="dash-row-val">${escapeHtml(main)}<small>${escapeHtml(sub)}</small></span>
        <span class="dash-bar" aria-hidden="true"><i class="${tone}" style="width:${pct}%"></i></span>
      </button>
      <div class="dash-detail" id="dash-detail-${escapeHtml(key)}"${open ? '' : ' hidden'}>${detail}</div>
    </li>`;
  }

  function renderAdminDashboard() {
    if (!$('dash-stock-list')) return;

    // ---- Stock ----
    const stockAll = state.products.map((p) => {
      const qty = Number(p.warehouse_stock) || 0;
      const rate = Number(p.unit_price) || 0;
      return { id: p.id, name: p.name || '', qty, rate, value: roundMoney(qty * rate) };
    });
    const totalValue = roundMoney(stockAll.reduce((sum, r) => sum + r.value, 0));
    const totalUnits = stockAll.reduce((sum, r) => sum + r.qty, 0);
    const stockedCount = stockAll.filter((r) => r.qty > 0).length;
    $('dash-kpi-stock-value').textContent = currency(totalValue);
    $('dash-kpi-stock-sub').textContent = `${integer(stockAll.length)} products · valued at current rates`;
    $('dash-kpi-units').textContent = integer(totalUnits);
    $('dash-kpi-units-sub').textContent = `${integer(stockedCount)} of ${integer(stockAll.length)} products in stock`;

    const byUnits = dash.stockMetric === 'units';
    const sq = dash.stockQuery.trim().toLowerCase();
    let stockRows = stockAll.filter((r) => (!sq || r.name.toLowerCase().includes(sq)) && (!dash.stockHideZero || r.qty > 0));
    stockRows = dashSort(stockRows, dash.stockSort, byUnits ? 'qty' : 'value');
    const stockMax = Math.max(0, ...stockRows.map((r) => (byUnits ? r.qty : r.value)));
    const stockShown = dash.stockAll || sq ? stockRows : stockRows.slice(0, DASH_LIMIT);
    $('dash-stock-list').innerHTML = stockShown.length ? stockShown.map((r) => {
      const metric = byUnits ? r.qty : r.value;
      const share = totalValue > 0 ? (r.value / totalValue) * 100 : 0;
      return dashRowHtml({
        kind: 'stock', id: r.id, name: r.name,
        main: byUnits ? `${integer(r.qty)} units` : currency(r.value),
        sub: byUnits ? currency(r.value) : `${integer(r.qty)} units`,
        pct: stockMax > 0 ? Math.max(metric > 0 ? 2 : 0, (metric / stockMax) * 100).toFixed(1) : 0,
        tone: r.qty <= 0 ? 'tone-muted' : 'tone-teal',
        open: dash.stockOpen === r.id,
        detail: `<dl class="dash-dl">
          <div><dt>Units on hand</dt><dd>${integer(r.qty)}</dd></div>
          <div><dt>Rate</dt><dd>${currency(r.rate)}</dd></div>
          <div><dt>Stock value</dt><dd>${currency(r.value)}</dd></div>
          <div><dt>Share of stock value</dt><dd>${share.toFixed(1)}%</dd></div>
        </dl>
        <button type="button" class="button button-quiet compact-button" data-dash-action="goto" data-tab="purchases">Inward / correct stock →</button>`,
      });
    }).join('') : `<li class="dash-empty">${stockAll.length ? 'No products match.' : 'No products yet.'}</li>`;
    $('dash-stock-more').innerHTML = !sq && stockRows.length > DASH_LIMIT
      ? `<button type="button" class="button button-quiet compact-button" data-dash-action="show-all" data-kind="stock">${dash.stockAll ? 'Show top ' + DASH_LIMIT : 'Show all ' + integer(stockRows.length)}</button>`
      : '';

    // ---- Balances ----
    const scope = state.profiles.filter((p) => dash.balHidden || !p.hidden);
    // Dashboard overview uses live_balance (accounts for an open, not-yet-settled
    // route) rather than current_balance, which only moves at settlement —
    // unlike the Buyer Manager table below, which intentionally shows the
    // settled ledger figure that "Correct" edits.
    const balAll = scope.map((p) => ({ id: p.id, name: p.name || '', hidden: !!p.hidden, bal: roundMoney(Number(p.live_balance ?? p.current_balance) || 0) }));
    const owing = roundMoney(balAll.reduce((sum, r) => sum + (r.bal > 0 ? r.bal : 0), 0));
    const credit = roundMoney(balAll.reduce((sum, r) => sum + (r.bal < 0 ? -r.bal : 0), 0));
    const owingCount = balAll.filter((r) => r.bal > 0).length;
    $('dash-kpi-balance').textContent = currency(roundMoney(owing - credit));
    $('dash-kpi-balance-sub').textContent = credit > 0 ? `${currency(owing)} owing · ${currency(credit)} credit` : `across ${integer(balAll.length)} buyers`;
    $('dash-kpi-buyers').textContent = `${integer(owingCount)} / ${integer(balAll.length)}`;
    $('dash-kpi-buyers-sub').textContent = owingCount ? `largest due ${currency(Math.max(...balAll.map((r) => r.bal)))}` : 'no outstanding dues';

    const bq = dash.balQuery.trim().toLowerCase();
    let balRows = balAll.filter((r) => (!bq || r.name.toLowerCase().includes(bq))
      && (dash.balFilter === 'all' || (dash.balFilter === 'owing' ? r.bal > 0 : r.bal < 0)));
    balRows = dashSort(balRows, dash.balSort, 'bal');
    const balMax = Math.max(0, ...balRows.map((r) => Math.abs(r.bal)));
    const balShown = dash.balAll || bq ? balRows : balRows.slice(0, DASH_LIMIT);
    $('dash-bal-list').innerHTML = balShown.length ? balShown.map((r) => {
      const share = r.bal > 0 && owing > 0 ? (r.bal / owing) * 100 : 0;
      return dashRowHtml({
        kind: 'bal', id: r.id, name: r.name + (r.hidden ? ' (hidden)' : ''),
        main: currency(r.bal),
        sub: r.bal > 0 ? 'owing' : r.bal < 0 ? 'credit' : 'settled',
        pct: balMax > 0 ? Math.max(r.bal !== 0 ? 2 : 0, (Math.abs(r.bal) / balMax) * 100).toFixed(1) : 0,
        tone: r.bal > 0 ? 'tone-amber' : r.bal < 0 ? 'tone-red' : 'tone-muted',
        open: dash.balOpen === r.id,
        detail: `<dl class="dash-dl">
          <div><dt>Balance</dt><dd>${currency(r.bal)}</dd></div>
          <div><dt>Status</dt><dd>${r.bal > 0 ? 'Owes money' : r.bal < 0 ? 'In credit' : 'Settled'}</dd></div>
          <div><dt>Share of total owing</dt><dd>${r.bal > 0 ? share.toFixed(1) + '%' : '—'}</dd></div>
          <div><dt>Visibility</dt><dd>${r.hidden ? 'Hidden from buyer picker' : 'Active'}</dd></div>
        </dl>
        <button type="button" class="button button-quiet compact-button" data-dash-action="goto" data-tab="profiles">Manage / correct balance →</button>`,
      });
    }).join('') : `<li class="dash-empty">${balAll.length ? 'No buyers match.' : 'No buyer profiles yet.'}</li>`;
    $('dash-bal-more').innerHTML = !bq && balRows.length > DASH_LIMIT
      ? `<button type="button" class="button button-quiet compact-button" data-dash-action="show-all" data-kind="bal">${dash.balAll ? 'Show top ' + DASH_LIMIT : 'Show all ' + integer(balRows.length)}</button>`
      : '';

    // ---- Control state ----
    document.querySelectorAll('[data-dash-action="stock-metric"]').forEach((b) => {
      const on = b.dataset.value === dash.stockMetric; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on));
    });
    document.querySelectorAll('[data-dash-action="bal-filter"]').forEach((b) => {
      const on = b.dataset.value === dash.balFilter; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on));
    });
    $('dash-updated').textContent = state.dashUpdated ? `Updated ${timeLabel(state.dashUpdated)}` : '';
  }

  const plural = (n, word) => `${integer(n)} ${word}${Number(n) === 1 ? '' : 's'}`;
  function todayTiles(t) {
    const low = t.runningOut, routes = t.openRoutes, unpaid = t.unpaid;
    const left = (r) => (r.stock <= 0 ? 'none left' : r.days === 0 ? 'under a day left' : `${plural(r.days, 'day')} left`);
    return [
      { key: 'low', label: 'Running out', value: integer(low.length), tone: low.length ? 'bad' : '',
        sub: low.length ? `${low[0].name}: ${left(low[0])}` : `all last over ${t.limits.lowCoverDays} days`,
        rows: low.map((r) => [r.name, `${integer(r.stock)} units · ${left(r)}`]),
        tab: 'purchases', go: 'Inward stock' },
      { key: 'unpaid', label: `No payment in ${t.limits.unpaidDays} days`, value: integer(unpaid.length), tone: unpaid.length ? 'bad' : '',
        sub: unpaid.length ? `${currency(unpaid.reduce((n, r) => n + r.balance, 0))} owed` : 'everyone has paid lately',
        rows: unpaid.map((r) => [r.name, `${currency(r.balance)} · ${r.never_paid ? `no payment yet, ${plural(r.days, 'day')}` : `${plural(r.days, 'day')} without paying`}`]),
        tab: 'payments-report', go: 'Payments & balances' },
      { key: 'routes', label: 'Open routes', value: integer(routes.length), tone: '',
        sub: routes.length ? (routes[0].days ? `longest ${plural(routes[0].days, 'day')}` : 'all opened today') : 'all settled',
        rows: routes.map((r) => [r.name, `${integer(r.units)} units · ${r.days ? plural(r.days, 'day') : 'today'}`, r.buyer_id]) },
      ...(!t.discountsWaiting ? [] : [{ key: 'discounts', label: 'Discounts to approve', value: integer(t.discountsWaiting), tone: 'warn',
        sub: 'waiting for you', rows: [], tab: 'payments-report' }]),
    ];
  }
  function renderToday() {
    const box = $('dash-today');
    if (!box) return;
    box.hidden = !state.today;
    if (!state.today) return;
    const tiles = todayTiles(state.today);
    const open = tiles.find((t) => t.key === dash.todayOpen && t.rows.length);
    $('today-tiles').style.setProperty('--tiles', tiles.length);
    $('today-tiles').innerHTML = tiles.map((t) => `<button type="button" class="today-tile${t === open ? ' open' : ''}" data-dash-action="today" data-value="${t.key}"${t.rows.length ? ` aria-expanded="${t === open}" aria-controls="today-list"` : ''}>
        <span class="today-label">${escapeHtml(t.label)}</span><strong>${escapeHtml(t.value)}</strong><small class="${t.tone}">${escapeHtml(t.sub)}</small>
      </button>`).join('');
    $('today-list').hidden = !open;
    $('today-list').innerHTML = !open ? '' : `<ul>${open.rows.map(([name, info, buyer]) => (buyer
      ? `<li><button type="button" data-dash-action="open-route" data-id="${escapeHtml(buyer)}"><span>${escapeHtml(name)}</span><b>${escapeHtml(info)} →</b></button></li>`
      : `<li><span>${escapeHtml(name)}</span><b>${escapeHtml(info)}</b></li>`)).join('')}</ul>${open.tab
      ? `<button type="button" class="button button-quiet compact-button" data-dash-action="goto" data-tab="${open.tab}">${escapeHtml(open.go)} →</button>` : ''}`;
  }

  function bindDashboard() {
    const root = $('dash-root');
    if (!root) return;
    root.addEventListener('click', (event) => {
      const el = event.target.closest('[data-dash-action]');
      if (!el) return;
      const action = el.dataset.dashAction;
      if (action === 'stock-metric') { dash.stockMetric = el.dataset.value; renderAdminDashboard(); }
      else if (action === 'bal-filter') { dash.balFilter = el.dataset.value; renderAdminDashboard(); }
      else if (action === 'show-all') {
        if (el.dataset.kind === 'stock') dash.stockAll = !dash.stockAll; else dash.balAll = !dash.balAll;
        renderAdminDashboard();
      } else if (action === 'toggle-row') {
        const id = Number(el.dataset.id);
        if (el.dataset.kind === 'stock') dash.stockOpen = dash.stockOpen === id ? null : id;
        else dash.balOpen = dash.balOpen === id ? null : id;
        renderAdminDashboard();
      } else if (action === 'focus') {
        const target = $(el.dataset.dashTarget);
        if (!target) return;
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        target.classList.remove('dash-flash'); void target.offsetWidth; target.classList.add('dash-flash');
      } else if (action === 'today') {
        const tile = todayTiles(state.today).find((t) => t.key === el.dataset.value);
        if (tile.rows.length) { dash.todayOpen = dash.todayOpen === tile.key ? null : tile.key; renderToday(); }
        else if (tile.key === 'discounts') document.querySelector(`[data-admin-tab="${tile.tab}"]`)?.click();
      } else if (action === 'open-route') {
        document.querySelector('[data-view="dsr"]')?.click();
        loadSession(Number(el.dataset.id));
        window.scrollTo({ top: 0 });
      } else if (action === 'goto') {
        const tab = document.querySelector(`[data-admin-tab="${el.dataset.tab}"]`);
        if (tab) tab.click();
      } else if (action === 'refresh') {
        el.disabled = true;
        Promise.resolve(loadAdminData()).finally(() => { el.disabled = false; });
      }
    });
    $('dash-stock-search').addEventListener('input', (e) => { dash.stockQuery = e.target.value; renderAdminDashboard(); });
    $('dash-bal-search').addEventListener('input', (e) => { dash.balQuery = e.target.value; renderAdminDashboard(); });
    $('dash-stock-sort').addEventListener('change', (e) => { dash.stockSort = e.target.value; renderAdminDashboard(); });
    $('dash-bal-sort').addEventListener('change', (e) => { dash.balSort = e.target.value; renderAdminDashboard(); });
    $('dash-stock-hide-zero').addEventListener('change', (e) => { dash.stockHideZero = e.target.checked; renderAdminDashboard(); });
    $('dash-bal-hidden').addEventListener('change', (e) => { dash.balHidden = e.target.checked; renderAdminDashboard(); });
  }

  function renderPaymentsReport() {
    if (!$('pr-days-body')) return;
    // Populate profile select
    const prSel = $('pr-profile-select');
    const prPrev = prSel.value;
    prSel.innerHTML = '<option value="">All profiles</option>' +
      state.profiles.map((p) => `<option value="${escapeHtml(p.id)}"${String(p.id) === prPrev ? ' selected' : ''}>${escapeHtml(p.name)}</option>`).join('');

    const loading = state.paymentsReportLoading;
    const data = state.paymentsReportData;
    setHidden('pr-loading', !loading);
    setHidden('pr-empty', loading || !data || (data.days.length > 0));
    setHidden('pr-summary', loading || !data || data.days.length === 0);
    setHidden('pr-days-section', loading || !data || data.days.length === 0);
    setHidden('pr-balances-section', loading || !data);
    if ($('pr-download-csv')) $('pr-download-csv').disabled = !data || data.days.length === 0;
    if (!data || loading) return;

    const { summary, days, balances } = data;

    // Summary strip
    $('pr-total-amount').textContent  = currency(summary.total_payments);
    $('pr-payment-count').textContent = integer(summary.payment_count);
    $('pr-buyer-count').textContent   = integer(summary.buyer_count);

    // Flatten all payment entries newest-first, then paginate 10 per page
    const PR_PAGE_SIZE = 10;
    const allEntries = days.flatMap((day) => day.payments.flatMap(expandPaymentRows).map((p) => ({ ...p, date: day.date, day_total: day.day_total })));
    const prFiltered = paymentsReportFilter ? paymentsReportFilter.setData(allEntries) : allEntries;
    const prTotalPages = Math.max(1, Math.ceil(prFiltered.length / PR_PAGE_SIZE));
    state.paymentsReportPage = Math.min(state.paymentsReportPage, prTotalPages - 1);
    const prStart = state.paymentsReportPage * PR_PAGE_SIZE;
    const prPage  = prFiltered.slice(prStart, prStart + PR_PAGE_SIZE);

    // Render rows, inserting a date-header whenever the date changes
    let lastDate = null;
    const rowsHtml = prPage.length ? prPage.map((p) => {
      let dateRow = '';
      if (p.date !== lastDate) {
        // Compute day total for entries on this date within the full dataset
        const dayTotal = days.find((d) => d.date === p.date)?.day_total ?? 0;
        dateRow = `<tr class="pr-day-header">
          <td colspan="5" class="pr-day-label">${dateLabel(p.date)}</td>
          <td class="price pr-day-total">${currency(dayTotal)}</td>
        </tr>`;
        lastDate = p.date;
      }
      const payRow = `<tr>
        <td class="stock-quiet"></td>
        <td><div class="product-cell"><span class="profile-mini">${escapeHtml(p.buyer_name.slice(0,2).toUpperCase())}</span><span>${escapeHtml(p.buyer_name)}</span></div></td>
        <td class="stock-quiet">${escapeHtml(p.method)}</td>
        <td class="stock-quiet">${escapeHtml(p.label_info || '—')}</td>
        <td class="stock-quiet">${escapeHtml(p.created_by || '—')}</td>
        <td class="price">${currency(p.amount)}</td>
      </tr>`;
      return dateRow + payRow;
    }).join('') : `<tr><td colspan="6">${allEntries.length ? 'No payments match the current filter.' : 'No payments in this period.'}</td></tr>`;
    $('pr-days-body').innerHTML = rowsHtml;

    $('pr-days-pagination').innerHTML = prTotalPages > 1
      ? `<div class="pagination-controls">
           <button class="page-btn" data-page-target="pr-days" data-page-dir="-1" ${state.paymentsReportPage === 0 ? 'disabled' : ''}>← Prev</button>
           <span class="page-info">Page ${state.paymentsReportPage + 1} of ${prTotalPages} &nbsp;·&nbsp; ${prFiltered.length} entries</span>
           <button class="page-btn" data-page-target="pr-days" data-page-dir="1" ${state.paymentsReportPage >= prTotalPages - 1 ? 'disabled' : ''}>Next →</button>
         </div>`
      : '';

    // Balances table
    $('pr-balances-body').innerHTML = balances.length ? balances.map((b) => {
      const balClass = Number(b.current_balance) > 0 ? 'price' : Number(b.current_balance) < 0 ? 'route-stock' : 'stock-quiet';
      return `<tr>
        <td><div class="product-cell"><span class="profile-mini">${escapeHtml(b.name.slice(0,2).toUpperCase())}</span><span>${escapeHtml(b.name)}</span></div></td>
        <td class="${balClass}">${currency(b.current_balance)}</td>
        <td class="stock-quiet">${b.last_settled ? dateLabel(b.last_settled) : '—'}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="3">No buyer profiles found.</td></tr>';
  }

  async function loadPaymentsReport() {
    if (!$('pr-days-body')) return;
    const from = $('pr-from').value || firstOfMonth();
    const to   = $('pr-to').value   || todayIso();
    const profileId = $('pr-profile-select').value;
    const params = new URLSearchParams({ from, to });
    if (profileId) params.set('profileId', profileId);
    state.paymentsReportLoading = true;
    state.paymentsReportData = null;
    state.paymentsReportPage = 0;
    renderPaymentsReport();
    try {
      state.paymentsReportData = await request(`/api/reports/payments?${params}`);
    } catch (error) {
      adminMessage(error.message, true);
      state.paymentsReportData = null;
    } finally {
      state.paymentsReportLoading = false;
      renderPaymentsReport();
    }
  }

  function downloadPaymentsReportCsv() {
    if (!state.paymentsReportData) return;
    const { filters, summary, days, balances } = state.paymentsReportData;
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const rows = [
      [q('Payments Received Report')],
      [q('Period'), q(`${filters.from} to ${filters.to}`)],
      [''],
      [q('SUMMARY')],
      [q('Total Received'), q('Payment Entries'), q('Buyers')].join(','),
      [q(summary.total_payments), q(summary.payment_count), q(summary.buyer_count)].join(','),
      [''],
      [q('DAY-WISE PAYMENTS')],
      [q('Date'), q('Buyer'), q('Method'), q('Reference'), q('Amount'), q('Recorded By'), q('Product'), q('Packets'), q('Rs a packet'), q('Approved By')].join(','),
    ];
    for (const day of days) {
      for (const p of day.payments.flatMap(expandPaymentRows)) {
        rows.push([q(day.date), q(p.buyer_name), q(p.method), q(p.label_info || ''), q(p.amount), q(p.created_by || ''), q(p.product_name), q(p.packets), q(p.rate), q(p.approved_by)].join(','));
      }
    }
    rows.push([''], [q('CURRENT OUTSTANDING BALANCES')]);
    rows.push([q('Buyer'), q('Current Balance'), q('Last Settled')].join(','));
    for (const b of balances) {
      rows.push([q(b.name), q(b.current_balance), q(b.last_settled || '')].join(','));
    }
    downloadCsvBlob(rows.join('\n'), `payments-report-${filters.from}-to-${filters.to}.csv`);
    toast('Payments report downloaded.');
  }

  // ---- Empty packets summary (sub-view of Payments & balances) -----------
  function renderEmptyPacksReport() {
    if (!$('eprep-bytype-body')) return;
    const prSel = $('eprep-profile-select');
    const prevVal = prSel.value;
    prSel.innerHTML = '<option value="">All profiles</option>' +
      state.profiles.map((p) => `<option value="${escapeHtml(p.id)}"${String(p.id) === prevVal ? ' selected' : ''}>${escapeHtml(p.name)}</option>`).join('');

    const loading = state.emptyPacksReportLoading;
    const data = state.emptyPacksReportData;
    const hasResults = Boolean(data) && (data.totals.packets > 0 || data.unitemised > 0);
    setHidden('eprep-loading', !loading);
    setHidden('eprep-empty', loading || hasResults || !data);
    setHidden('eprep-summary', !hasResults);
    setHidden('eprep-bytype-section', !hasResults);
    setHidden('eprep-matrix-section', !hasResults || !data.matrix.length);
    if ($('eprep-download-csv')) $('eprep-download-csv').disabled = !hasResults;
    if (!data || loading) return;

    $('eprep-total-packets').textContent = integer(data.totals.packets);
    $('eprep-total-value').textContent   = currency(data.totals.value);
    $('eprep-type-count').textContent    = integer(data.totals.types);
    $('eprep-buyer-count').textContent   = integer(data.totals.buyers);

    const rateLabel = (row) => row.minRate === row.maxRate ? currency(row.minRate) : `${currency(row.minRate)} – ${currency(row.maxRate)}`;
    const typeRowsHtml = data.byType.length ? data.byType.map((row) => {
      const share = data.totals.packets > 0 ? (row.packets / data.totals.packets) * 100 : 0;
      return `<tr>
        <td><div class="product-cell"><span>${escapeHtml(row.type)}</span></div></td>
        <td>${integer(row.packets)}</td>
        <td class="stock-quiet">${share.toFixed(1)}%</td>
        <td class="stock-quiet">${rateLabel(row)}</td>
        <td class="price">${currency(row.value)}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="5">No itemised packets in this period.</td></tr>';
    const itemisedValue = roundMoney(data.totals.value - data.unitemised);
    const totalRow = `<tr class="pr-day-header"><td><b>Total</b></td><td><b>${integer(data.totals.packets)}</b></td><td></td><td></td><td class="price"><b>${currency(itemisedValue)}</b></td></tr>`;
    const unitemisedRow = data.unitemised > 0
      ? `<tr><td class="stock-quiet">Not itemised (earlier lump-sum entries)</td><td class="stock-quiet">—</td><td class="stock-quiet">—</td><td class="stock-quiet">—</td><td class="price">${currency(data.unitemised)}</td></tr>`
      : '';
    $('eprep-bytype-body').innerHTML = typeRowsHtml + totalRow + unitemisedRow;

    $('eprep-matrix-thead').innerHTML = `<tr><th>BUYER</th>${data.types.map((t) => `<th>${escapeHtml(t.name)}</th>`).join('')}<th>VALUE</th></tr>`;
    $('eprep-matrix-tbody').innerHTML = data.matrix.length ? data.matrix.map((row) => `
      <tr>
        <td><div class="product-cell"><span class="profile-mini">${escapeHtml(initials(row.buyer_name))}</span><span>${escapeHtml(row.buyer_name)}</span></div></td>
        ${row.packets.map((p) => `<td>${integer(p)}</td>`).join('')}
        <td class="price">${currency(row.value)}</td>
      </tr>`).join('') : `<tr><td colspan="${data.types.length + 2}">No buyers in this period.</td></tr>`;
  }

  async function loadEmptyPacksReport() {
    if (!$('eprep-bytype-body')) return;
    const from = $('eprep-from').value || firstOfMonth();
    const to   = $('eprep-to').value   || todayIso();
    const profileId = $('eprep-profile-select').value;
    const params = new URLSearchParams({ from, to });
    if (profileId) params.set('profileId', profileId);
    state.emptyPacksReportLoading = true;
    state.emptyPacksReportData = null;
    renderEmptyPacksReport();
    try {
      state.emptyPacksReportData = await request(`/api/reports/empty-packs?${params}`);
    } catch (error) {
      adminMessage(error.message, true);
      state.emptyPacksReportData = null;
    } finally {
      state.emptyPacksReportLoading = false;
      renderEmptyPacksReport();
    }
  }

  async function downloadEmptyPacksReportCsv() {
    if (!state.emptyPacksReportData) return;
    const { filters } = state.emptyPacksReportData;
    const params = new URLSearchParams({ from: filters.from, to: filters.to });
    if (filters.profileId) params.set('profileId', filters.profileId);
    try {
      const response = await fetch(`/api/reports/empty-packs.csv?${params}`, { credentials: 'include' });
      if (!response.ok) throw new Error(`Download failed (${response.status})`);
      const text = await response.text();
      downloadTextFile(text, `empty-packs-${filters.from}-to-${filters.to}.csv`, 'text/csv');
      toast('Empty packets summary downloaded.');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  // ---- Empty pack scheme (Admin tab) --------------------------------------
  function renderEmptyPackScheme() {
    if (!$('eps-types-body')) return;
    if (!$('eps-valid-from').value) $('eps-valid-from').value = todayIso();
    const data = state.emptyPackSchemeData;
    if (!data) { $('eps-types-body').innerHTML = '<tr><td colspan="6">Loading…</td></tr>'; return; }
    const types = data.types;
    $('eps-types-body').innerHTML = types.map((t) => {
      const history = t.history.map((h) => `${dateLabel(h.valid_from)} → ${currency(h.rate)}`).join(' · ');
      return `<tr>
        <td><div class="product-cell"><span>${escapeHtml(t.name)}</span></div></td>
        <td><label class="scheme-switch"><input type="checkbox" role="switch" class="eps-toggle" data-type-id="${escapeHtml(t.id)}"${t.enabled ? ' checked' : ''} aria-label="Scheme for ${escapeHtml(t.name)}" /><span></span></label></td>
        <td class="price">${t.currentRate !== null ? currency(t.currentRate) : '—'}</td>
        <td><div class="inline-rate"><input class="admin-number-input eps-rate-input" data-type-id="${escapeHtml(t.id)}" type="number" min="0" step="0.01" placeholder="₹" aria-label="New rate for ${escapeHtml(t.name)}" /></div></td>
        <td><button class="button button-quiet compact-button eps-rate-save" type="button" data-type-id="${escapeHtml(t.id)}">Update</button></td>
        <td class="stock-quiet">${history || '—'}</td>
      </tr>`;
    }).join('');
    const oldNames = data.oldNames || [];
    setHidden('eps-old-section', !oldNames.length);
    $('eps-old-body').innerHTML = oldNames.map((o) => `<tr>
      <td>${escapeHtml(o.name)}</td>
      <td class="stock-quiet">${integer(o.packets)}</td>
      <td><select class="eps-move" data-type-id="${escapeHtml(o.id)}" aria-label="Product for ${escapeHtml(o.name)}"><option value="">Keep as ${escapeHtml(o.name)}</option>${data.types.map((t) => `<option value="${escapeHtml(t.id)}"${Number(o.moved_to) === Number(t.id) ? ' selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}</select></td>
    </tr>`).join('');
  }

  async function loadEmptyPackScheme() {
    if (!$('eps-types-body')) return;
    state.emptyPackSchemeLoading = true;
    try {
      state.emptyPackSchemeData = await request('/api/empty-packs/scheme');
    } catch (error) {
      adminMessage(error.message, true);
      state.emptyPackSchemeData = null;
    } finally {
      state.emptyPackSchemeLoading = false;
      renderEmptyPackScheme();
    }
  }

  // Shared by the bulk "Save rates from this date" button and each row's own
  // "Update" button — both just differ in how many {typeId, rate} entries
  // they send to the same endpoint.
  async function applyEmptyPackRates(rates, validFrom, confirmMessage) {
    if (!validFrom) return adminMessage('Pick an effective date.', true);
    if (!rates.length) return adminMessage('Enter at least one new rate (or 0 to stop accepting a product).', true);
    if (rates.some((r) => !Number.isFinite(r.rate) || r.rate < 0)) {
      return adminMessage('Rates must be zero or a positive number.', true);
    }
    if (!window.confirm(confirmMessage)) return;
    try {
      state.emptyPackSchemeData = await request('/api/empty-packs/scheme', adminOptions({ method: 'POST', body: JSON.stringify({ validFrom, rates }) }));
      renderEmptyPackScheme();
      adminMessage('Empty pack rates updated.');
      toast(`Rates updated from ${formatDdMmYy(validFrom)}.`);
    } catch (error) { adminMessage(error.message, true); }
  }

  async function saveEmptyPackScheme() {
    const validFrom = $('eps-valid-from').value;
    const rates = Array.from(document.querySelectorAll('.eps-rate-input'))
      .filter((input) => input.value !== '')
      .map((input) => ({ typeId: Number(input.dataset.typeId), rate: Number(input.value) }));
    await applyEmptyPackRates(rates, validFrom, `Apply ${rates.length} rate change(s) from ${formatDdMmYy(validFrom)}?`);
  }

  async function saveEmptyPackSingleRate(typeId) {
    const validFrom = $('eps-valid-from').value;
    const input = document.querySelector(`.eps-rate-input[data-type-id="${CSS.escape(String(typeId))}"]`);
    const rate = Number(input?.value);
    if (input?.value === '' || !Number.isFinite(rate)) {
      return adminMessage('Enter a new rate for this product first.', true);
    }
    const type = state.emptyPackSchemeData?.types.find((t) => Number(t.id) === Number(typeId));
    const name = type ? type.name : 'this product';
    await applyEmptyPackRates([{ typeId: Number(typeId), rate }], validFrom, `Set ${name}'s rate to ${currency(rate)} from ${formatDdMmYy(validFrom)}?`);
  }

  async function toggleEmptyPackType(typeId, enabled) {
    try {
      state.emptyPackSchemeData = await request(`/api/empty-packs/types/${encodeURIComponent(typeId)}`, adminOptions({ method: 'PATCH', body: JSON.stringify({ enabled }) }));
      const message = enabled ? 'Product switched on.' : 'Product switched off. Past collections are kept.';
      adminMessage(message);
      toast(message);
    } catch (error) { adminMessage(error.message, true); }
    renderEmptyPackScheme(); // also puts the switch back if saving failed
  }

  async function moveEmptyPackOldName(typeId, targetId) {
    try {
      state.emptyPackSchemeData = await request(`/api/empty-packs/types/${encodeURIComponent(typeId)}/move`, adminOptions({ method: 'PATCH', body: JSON.stringify({ typeId: Number(targetId) || null }) }));
      state.emptyPacksReportData = null;
      adminMessage('Old entries updated.');
    } catch (error) { adminMessage(error.message, true); }
    renderEmptyPackScheme();
  }

  async function approveEmptyPackOldNames() {
    if (!window.confirm('Approve these? This list will not be shown again. Old names you have not mapped stay under their old name in reports.')) return;
    try {
      state.emptyPackSchemeData = await request('/api/empty-packs/old-approve', adminOptions({ method: 'POST' }));
      adminMessage('Old entries approved.');
    } catch (error) { adminMessage(error.message, true); }
    renderEmptyPackScheme();
  }

  function renderReport() {
    if (!$('report-products-body')) return;
    // Populate profile select (preserve current selection)
    const profileSelect = $('report-profile-select');
    const prevVal = profileSelect.value;
    profileSelect.innerHTML = '<option value="">All profiles</option>' +
      state.profiles.map((p) => `<option value="${escapeHtml(p.id)}"${String(p.id) === prevVal ? ' selected' : ''}>${escapeHtml(p.name)}</option>`).join('');

    const loading = state.reportLoading;
    const data = state.reportData;

    const hasResults = Boolean(data) && data.summary.session_count > 0;
    setHidden('report-loading', !loading);
    setHidden('report-empty', loading || hasResults || !data);
    const buyerViewBlocked = hasResults && data.filters.profileId !== null;
    setHidden('report-summary', !hasResults);
    setHidden('report-products-section', !hasResults || state.salesView !== 'product');
    setHidden('report-buyer-section', !hasResults || buyerViewBlocked || state.salesView !== 'buyer');
    setHidden('report-buyer-unavailable', !buyerViewBlocked || state.salesView !== 'buyer');
    setHidden('report-matrix-section', state.salesView !== 'matrix');
    $('report-download-csv').disabled = !hasResults;

    if (!hasResults || loading) return;

    // Summary strip
    $('rep-session-count').textContent = integer(data.summary.session_count);
    $('rep-total-sales').textContent = currency(data.summary.total_sales);
    $('rep-total-payments').textContent = currency(data.summary.total_payments);

    // Product-wise table
    const totalRev = data.summary.total_sales || 1;
    $('report-products-body').innerHTML = data.products.length
      ? data.products.map((p, i) => {
          const pct = totalRev > 0 ? ((p.total_revenue / totalRev) * 100).toFixed(1) : '0.0';
          const barW = Math.max(2, Math.round((p.total_revenue / totalRev) * 100));
          return `<tr>
            <td><div class="product-cell"><span class="product-index">${String(i + 1).padStart(2, '0')}</span><span>${escapeHtml(p.product_name)}</span></div></td>
            <td class="price">${currency(p.current_price)}</td>
            <td class="stock-quiet">${integer(p.session_count)}</td>
            <td class="route-stock">${integer(p.total_qty_sold)}</td>
            <td class="price">${currency(p.total_revenue)}</td>
            <td><div class="pct-bar"><div class="pct-fill" style="width:${barW}%"></div><span>${pct}%</span></div></td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="6">No product sales in this period.</td></tr>';

    // Buyer breakdown table (all-profiles view only)
    if (data.byBuyer.length) {
      $('report-buyer-body').innerHTML = data.byBuyer.map((b) => {
        const netDue = roundMoney(b.total_sales - b.total_payments);
        return `<tr>
          <td><div class="product-cell"><span class="profile-mini">${escapeHtml(initials(b.buyer_name))}</span><span>${escapeHtml(b.buyer_name)}</span></div></td>
          <td class="stock-quiet">${integer(b.session_count)}</td>
          <td class="price">${currency(b.total_sales)}</td>
          <td class="price">${currency(b.total_payments)}</td>
          <td class="price${netDue > 0 ? ' report-due-positive' : ''}">${currency(netDue)}</td>
        </tr>`;
      }).join('');
    }
  }

  function renderSkuMatrix() {
    if (!$('matrix-thead')) return;
    const loading = state.skuMatrixLoading;
    const data = state.skuMatrixData;
    const hasResults = Boolean(data) && data.grandTotal > 0;

    setHidden('matrix-loading', !loading);
    setHidden('matrix-empty', loading || hasResults || !data);
    setHidden('matrix-table-shell', loading || !hasResults);
    $('matrix-download-csv').disabled = !hasResults;

    if (!data || loading || !hasResults) return;

    const { products, rows, columnTotals, grandTotal } = data;

    $('matrix-thead').innerHTML = `<tr><th>BUYER</th>${products.map((p) => `<th>${escapeHtml(p.name)}</th>`).join('')}<th>TOTAL</th></tr>`;

    const bodyRows = rows.map((r) => `
      <tr>
        <td><div class="product-cell"><span class="profile-mini">${escapeHtml(initials(r.buyer_name))}</span><span>${escapeHtml(r.buyer_name)}</span></div></td>
        ${r.qty.map((q) => `<td class="route-stock">${q > 0 ? integer(q) : '—'}</td>`).join('')}
        <td class="route-stock"><strong>${integer(r.total_qty)}</strong></td>
      </tr>`).join('');
    const totalsRow = `
      <tr>
        <td><strong>TOTAL</strong></td>
        ${columnTotals.map((c) => `<td class="route-stock"><strong>${integer(c)}</strong></td>`).join('')}
        <td class="route-stock"><strong>${integer(grandTotal)}</strong></td>
      </tr>`;
    $('matrix-tbody').innerHTML = bodyRows + totalsRow;
  }

  async function loadSkuMatrix() {
    if (!$('matrix-thead')) return;
    const from = $('report-from').value || firstOfMonth();
    const to   = $('report-to').value   || todayIso();
    state.skuMatrixLoading = true;
    renderSkuMatrix();
    try {
      state.skuMatrixData = await request(`/api/reports/sku-matrix?${new URLSearchParams({ from, to })}`);
    } catch (error) {
      adminMessage(error.message, true);
      state.skuMatrixData = null;
    } finally {
      state.skuMatrixLoading = false;
      renderSkuMatrix();
    }
  }

  function downloadSkuMatrixCsv() {
    if (!state.skuMatrixData) return;
    const { filters, products, rows, columnTotals, grandTotal } = state.skuMatrixData;
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const csv = [
      q('SKU-wise Sales Matrix — All Profiles'),
      `${q('Period')},${q(`${filters.from} to ${filters.to}`)}`,
      '',
      [q('Buyer'), ...products.map((p) => q(p.name)), q('Total')].join(','),
      ...rows.map((r) => [q(r.buyer_name), ...r.qty.map((v) => q(v)), q(r.total_qty)].join(',')),
      [q('TOTAL'), ...columnTotals.map((v) => q(v)), q(grandTotal)].join(','),
    ];
    downloadCsvBlob(csv.join('\n'), `sku-matrix-${filters.from}-to-${filters.to}.csv`);
    toast('SKU matrix downloaded.');
  }

  function downloadReportCsv() {
    if (!state.reportData) return;
    const { filters, summary, products, byBuyer } = state.reportData;
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const profileLabel = filters.profileId
      ? (state.profiles.find((p) => Number(p.id) === Number(filters.profileId))?.name || `Profile ${filters.profileId}`)
      : 'All Profiles';
    const totalRev = summary.total_sales || 1;
    let csv = [
      `${q('Sales Report')}`,
      `${q('Period')},${q(`${filters.from} to ${filters.to}`)}`,
      `${q('Buyer')},${q(profileLabel)}`,
      '',
      `${q('SUMMARY')}`,
      `${q('Settled Sessions')},${q('Total Sales')},${q('Total Payments')}`,
      `${q(summary.session_count)},${q(summary.total_sales)},${q(summary.total_payments)}`,
      '',
      `${q('PRODUCT-WISE SALES')}`,
      [q('Product'), q('Unit Price'), q('Sessions'), q('Qty Sold'), q('Revenue'), q('% of Total')].join(','),
      ...products.map((p) => {
        const pct = `${((p.total_revenue / totalRev) * 100).toFixed(1)}%`;
        return [q(p.product_name), q(p.current_price), q(p.session_count), q(p.total_qty_sold), q(p.total_revenue), q(pct)].join(',');
      }),
    ];
    if (byBuyer.length) {
      csv = csv.concat([
        '',
        `${q('BUYER BREAKDOWN')}`,
        [q('Buyer'), q('Sessions'), q('Total Sales'), q('Payments Received'), q('Net Due')].join(','),
        ...byBuyer.map((b) => {
          const netDue = roundMoney(b.total_sales - b.total_payments);
          return [q(b.buyer_name), q(b.session_count), q(b.total_sales), q(b.total_payments), q(netDue)].join(',');
        }),
      ]);
    }
    const blob = new Blob([csv.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `sales-report-${filters.from}-to-${filters.to}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    toast('Report downloaded as CSV.');
  }

  function downloadCsvBlob(csv, filename) {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = filename; link.click();
    URL.revokeObjectURL(url);
  }

  // Renders a DOM node to a PNG so reports can be shared as an image (e.g. on
  // WhatsApp) instead of opened as a spreadsheet.
  // html2canvas lays its off-screen copy out at SNAPSHOT_WIDTH or wider, so a
  // phone produces the same full-width image as a desktop: every column shown
  // and the balances in one row. The live page itself is not resized.
  const SNAPSHOT_WIDTH = 1280;
  async function downloadElementSnapshot(el, filename) {
    if (!el) return;
    if (typeof html2canvas !== 'function') {
      toast('Snapshot tool failed to load. Check your connection and try again.', 'error');
      return;
    }
    try {
      const canvas = await html2canvas(el, {
        backgroundColor: '#ffffff',
        scale: 2,
        windowWidth: Math.max(window.innerWidth, SNAPSHOT_WIDTH),
      });
      const link = document.createElement('a');
      link.href = canvas.toDataURL('image/png');
      link.download = filename;
      link.click();
    } catch {
      toast('Could not capture the snapshot. Please try again.', 'error');
    }
  }

  // Full database backup. The server returns the whole dump as one JSON body;
  // we keep the text so the row counts can be shown back to the operator as
  // confirmation of what actually landed in the file.
  async function downloadBackup() {
    const button = $('download-backup');
    const originalHtml = button.innerHTML;
    button.disabled = true;
    button.textContent = 'Preparing backup…';
    try {
      const response = await fetch('/api/backup', { credentials: 'include' });
      if (!response.ok) {
        let message = `Backup failed (${response.status})`;
        try { const body = await response.json(); message = body.error || message; } catch (_) { /* non-json error */ }
        throw new Error(message);
      }
      const text = await response.text();
      const match = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') || '');
      downloadTextFile(text, match ? match[1] : `dsr-backup-${todayIso()}.json`, 'application/json');

      let counts = null;
      try { counts = JSON.parse(text).row_counts; } catch (_) { /* still downloaded fine */ }
      const target = $('backup-counts');
      if (target && counts) {
        const total = Object.values(counts).reduce((sum, n) => sum + Number(n || 0), 0);
        target.innerHTML = Object.entries(counts)
          .map(([table, n]) => `<span><b>${escapeHtml(String(n))}</b> ${escapeHtml(table.replace(/_/g, ' '))}</span>`)
          .join('') + `<span class="backup-total"><b>${total}</b> rows total</span>`;
        target.hidden = false;
      }
      toast('Backup downloaded.');
    } catch (error) {
      adminMessage(error.message, true);
    } finally {
      button.disabled = false;
      button.innerHTML = originalHtml;
    }
  }

  function downloadTextFile(text, filename, mime) {
    const blob = new Blob([text], { type: `${mime};charset=utf-8;` });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = filename; link.click();
    URL.revokeObjectURL(url);
  }

  function renderInventoryReport() {
    if (!$('inv-bills-body')) return;
    const loading = state.inventoryLoading;
    const data = state.inventoryData;

    setHidden('inv-loading', !loading);
    const hasBills = Boolean(data) && data.bills.length > 0;
    setHidden('inv-bills-section', loading || !hasBills || state.invView !== 'movement');
    setHidden('inv-stock-section', loading || !data || state.invView !== 'stock');
    $('inv-bills-download-csv').disabled = !hasBills;

    // Populate product filter dropdown (preserve selection)
    const productSel = $('inv-product-filter');
    const productCurVal = productSel.value;
    if (data?.inventory?.length) {
      productSel.innerHTML = '<option value="">All products</option>' +
        data.inventory.map((p) => `<option value="${escapeHtml(p.name)}"${p.name === productCurVal ? ' selected' : ''}>${escapeHtml(p.name)}</option>`).join('');
      if (productSel.value !== productCurVal) state.invProductFilter = productSel.value;
    }

    if (!data || loading) return;

    // Movement log table — paginated 5 per page, filtered to the selected product and any column filters
    const productFilteredBills = state.invProductFilter
      ? data.bills.filter((b) => b.product_name === state.invProductFilter)
      : data.bills;
    const filteredBills = invBillsFilter ? invBillsFilter.setData(productFilteredBills) : productFilteredBills;
    const hasFilteredBills = filteredBills.length > 0;
    const INV_PAGE_SIZE = 5;
    const invTotalPages = hasFilteredBills ? Math.max(1, Math.ceil(filteredBills.length / INV_PAGE_SIZE)) : 1;
    state.invBillsPage = Math.min(state.invBillsPage, invTotalPages - 1);
    const invStart = state.invBillsPage * INV_PAGE_SIZE;
    const invPage  = hasFilteredBills ? filteredBills.slice(invStart, invStart + INV_PAGE_SIZE) : [];
    $('inv-bills-body').innerHTML = invPage.length
      ? invPage.map((b) => {
          const typeBadge = b.entry_type === 'purchase'
            ? '<span class="inv-entry-badge purchase">PURCHASE</span>'
            : b.entry_type === 'return'
            ? '<span class="inv-entry-badge return">RETURN</span>'
            : '<span class="inv-entry-badge dispatch">LOAD-IN</span>';
          const ref = b.entry_type === 'purchase'
            ? escapeHtml(b.ref || `#${b.id}`)
            : `<span class="stock-quiet">${b.direction === 'out' ? 'To' : 'From'}: ${escapeHtml(b.buyer_name)}</span>`;
          const qty = b.direction === 'out'
            ? `<span class="inv-dispatch-qty">−${integer(b.qty)}</span>`
            : b.entry_type === 'purchase'
            ? `<span class="route-stock">+${integer(b.qty)}</span>`
            : `<span class="inv-return-qty">+${integer(b.qty)}</span>`;
          return `<tr>
            <td>${typeBadge}</td>
            <td class="stock-quiet">${ref}</td>
            <td class="stock-quiet">${dateLabel(b.created_at)}</td>
            <td><div class="product-cell"><span>${escapeHtml(b.product_name)}</span></div></td>
            <td>${qty}</td>
          </tr>`;
        }).join('')
      : `<tr><td colspan="5">No inventory movements ${state.invProductFilter ? 'match this product filter.' : 'in this date range.'}</td></tr>`;
    $('inv-bills-pagination').innerHTML = invTotalPages > 1
      ? `<div class="pagination-controls">
           <button class="page-btn" data-page-target="inv-bills" data-page-dir="-1" ${state.invBillsPage === 0 ? 'disabled' : ''}>← Prev</button>
           <span class="page-info">Page ${state.invBillsPage + 1} of ${invTotalPages}</span>
           <button class="page-btn" data-page-target="inv-bills" data-page-dir="1" ${state.invBillsPage >= invTotalPages - 1 ? 'disabled' : ''}>Next →</button>
         </div>`
      : '';

    // Live inventory table
    $('inv-stock-body').innerHTML = data.inventory.length
      ? data.inventory.map((p, i) => {
          const stock = p.warehouse_stock;
          const [badgeClass, badgeLabel] = stock === 0 ? ['empty', 'Out of stock'] : stock < 10 ? ['low', 'Low stock'] : ['ok', 'In stock'];
          return `<tr>
            <td><div class="product-cell"><span class="product-index">${String(i + 1).padStart(2, '0')}</span><span>${escapeHtml(p.name)}</span></div></td>
            <td class="route-stock">${integer(stock)}</td>
            <td class="price">${currency(p.unit_price)}</td>
            <td><span class="inv-stock-badge ${badgeClass}">${badgeLabel}</span></td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="4">No products in catalogue.</td></tr>';
  }

  async function loadInventoryReport() {
    if (!$('inv-bills-body')) return;
    const from = $('inv-report-from').value || firstOfMonth();
    const to   = $('inv-report-to').value   || todayIso();
    const params = new URLSearchParams({ from, to });
    state.inventoryLoading = true;
    state.invBillsPage = 0;
    renderInventoryReport();
    try {
      state.inventoryData = await request(`/api/reports/inventory?${params}`);
    } catch (error) {
      adminMessage(error.message, true);
      state.inventoryData = null;
    } finally {
      state.inventoryLoading = false;
      renderInventoryReport();
    }
  }

  function downloadBillsCsv() {
    if (!state.inventoryData?.bills?.length) return;
    const { filters } = state.inventoryData;
    const bills = state.invProductFilter
      ? state.inventoryData.bills.filter((b) => b.product_name === state.invProductFilter)
      : state.inventoryData.bills;
    if (!bills.length) return;
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const csv = [
      `${q('Inventory Movement Log')}`,
      `${q('Period')},${q(`${filters.from} to ${filters.to}`)}`,
      '',
      [q('Type'), q('Direction'), q('Reference / Buyer'), q('Date'), q('Product'), q('Quantity')].join(','),
      ...bills.map((b) => {
        const isPurchase = b.entry_type === 'purchase';
        const label = isPurchase ? 'Purchase' : b.entry_type === 'return' ? 'Return' : 'Load-in';
        return [
          q(label),
          q(b.direction === 'out' ? 'Outward' : 'Inward'),
          q(isPurchase ? (b.ref || `#${b.id}`) : b.buyer_name),
          q(dateLabel(b.created_at)),
          q(b.product_name),
          q(b.direction === 'out' ? -b.qty : b.qty),
        ].join(',');
      }),
    ].join('\n');
    downloadCsvBlob(csv, `inventory-log-${filters.from}-to-${filters.to}.csv`);
    toast('Inventory log downloaded.');
  }

  function downloadInventoryCsv() {
    if (!state.inventoryData?.inventory) return;
    const { inventory } = state.inventoryData;
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const csv = [
      `${q('Live Inventory Report')}`,
      `${q('As of')},${q(todayIso())}`,
      '',
      [q('Product'), q('Current Stock'), q('Unit Price'), q('Status')].join(','),
      ...inventory.map((p) => {
        const status = p.warehouse_stock === 0 ? 'Out of stock' : p.warehouse_stock < 10 ? 'Low stock' : 'In stock';
        return [q(p.name), q(p.warehouse_stock), q(p.unit_price), q(status)].join(',');
      }),
    ].join('\n');
    downloadCsvBlob(csv, `live-inventory-${todayIso()}.csv`);
    toast('Live inventory report downloaded.');
  }

  function renderProfileStock() {
    if (!$('profile-stock-body')) return;
    const loading = state.profileStockLoading;
    const data = state.profileStockData;
    setHidden('profile-stock-section', loading || !data || state.invView !== 'profile');
    if (!data || loading) return;

    const { profiles } = data;
    if (!profiles.length) {
      $('profile-stock-body').innerHTML = '<p class="report-status-msg">No buyer profiles found.</p>';
      return;
    }

    // Populate dropdown (preserve current selection)
    const filterEl = $('profile-stock-filter');
    const currentVal = filterEl.value;
    filterEl.innerHTML = '<option value="">All profiles</option>' +
      profiles.map((p) => `<option value="${p.profile_id}"${String(p.profile_id) === currentVal ? ' selected' : ''}>${escapeHtml(p.buyer_name)}</option>`).join('');

    // Filter to selected profile (or show all)
    const selectedId = filterEl.value;
    const visible = selectedId ? profiles.filter((p) => String(p.profile_id) === selectedId) : profiles;

    $('profile-stock-body').innerHTML = visible.map((profile) => {
      const statusBadge = profile.status === 'IN_PROGRESS'
        ? '<span class="workflow-badge in-progress">IN PROGRESS</span>'
        : profile.status === 'SETTLED'
          ? '<span class="workflow-badge settled">SETTLED</span>'
          : '<span class="workflow-badge">NO SESSION</span>';

      const sessionInfo = profile.session_date
        ? `Last route: ${dateLabel(profile.session_date)} ${statusBadge}`
        : 'No route sessions yet';

      const totalOnHand = profile.products.reduce((sum, p) => sum + p.closing_stock, 0);

      const productRows = profile.products.length
        ? profile.products.map((p) => `
            <tr>
              <td><span class="product-cell"><span>${escapeHtml(p.product_name)}</span></span></td>
              <td class="stock-quiet">${integer(p.opening_stock)}</td>
              <td class="stock-quiet">${integer(p.loaded_stock)}</td>
              <td class="sold">${integer(p.qty_sold)}</td>
              <td class="route-stock">${integer(p.closing_stock)}</td>
            </tr>`).join('')
        : '<tr><td colspan="5">No products on this route.</td></tr>';

      return `
        <div class="profile-stock-card">
          <div class="profile-stock-card-header">
            <div class="profile-stock-card-title">
              <span class="buyer-avatar">${escapeHtml(profile.buyer_name.slice(0, 2).toUpperCase())}</span>
              <div>
                <strong>${escapeHtml(profile.buyer_name)}</strong>
                <span class="profile-stock-meta">${sessionInfo}</span>
              </div>
            </div>
            <div class="profile-stock-total">
              <span class="stock-quiet">Total on hand</span>
              <strong class="route-stock">${integer(totalOnHand)} units</strong>
            </div>
          </div>
          <div class="table-shell">
            <table class="route-table admin-table">
              <thead><tr><th>PRODUCT</th><th>OPENING</th><th>LOADED</th><th>SOLD</th><th>ON HAND</th></tr></thead>
              <tbody>${productRows}</tbody>
            </table>
          </div>
        </div>`;
    }).join('');
  }

  async function loadProfileStock() {
    if (!$('profile-stock-body')) return;
    state.profileStockLoading = true;
    renderProfileStock();
    try {
      state.profileStockData = await request('/api/reports/profile-stock');
    } catch (error) {
      adminMessage(error.message, true);
      state.profileStockData = null;
    } finally {
      state.profileStockLoading = false;
      renderProfileStock();
    }
  }

  function downloadProfileStockCsv() {
    if (!state.profileStockData?.profiles) return;
    const { profiles } = state.profileStockData;
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const rows = [
      [q('Profile-wise Stock on Hand Report')],
      [q('As of'), q(todayIso())],
      [''],
      [q('Buyer'), q('Last Session Date'), q('Status'), q('Product'), q('Opening'), q('Loaded'), q('Sold'), q('On Hand')].join(','),
    ];
    for (const profile of profiles) {
      for (const p of profile.products) {
        rows.push([
          q(profile.buyer_name),
          q(profile.session_date || '—'),
          q(profile.status || 'NO SESSION'),
          q(p.product_name),
          q(p.opening_stock),
          q(p.loaded_stock),
          q(p.qty_sold),
          q(p.closing_stock),
        ].join(','));
      }
      if (!profile.products.length) {
        rows.push([q(profile.buyer_name), q(profile.session_date || '—'), q(profile.status || 'NO SESSION'), q('—'), q(0), q(0), q(0), q(0)].join(','));
      }
    }
    downloadCsvBlob(rows.join('\n'), `profile-stock-on-hand-${todayIso()}.csv`);
    toast('Profile stock report downloaded.');
  }

  // ── Settlement Report ──────────────────────────────────────────────────
  function renderSettlement() {
    const loading = state.settlementLoading;
    const data    = state.settlementData;

    // Populate profile select
    const profileSelect = $('settle-profile-select');
    const currentVal = profileSelect.value;
    profileSelect.innerHTML = '<option value="">All profiles</option>' +
      state.profiles.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
    if (currentVal) profileSelect.value = currentVal;

    setHidden('settle-loading', !loading);
    if (!data || loading) {
      setHidden('settle-empty', true);
      setHidden('settle-main', true);
      $('settle-download-csv').disabled = true;
      $('settle-download-snapshot').disabled = true;
      return;
    }
    const { sessions } = data;
    if (!sessions.length) {
      setHidden('settle-empty', false);
      setHidden('settle-main', true);
      $('settle-download-csv').disabled = true;
      $('settle-download-snapshot').disabled = true;
      return;
    }
    setHidden('settle-empty', true);
    setHidden('settle-main', false);
    $('settle-download-csv').disabled = false;
    $('settle-download-snapshot').disabled = false;

    const PAGE_SIZE = 5;
    const totalPages = Math.max(1, Math.ceil(sessions.length / PAGE_SIZE));
    state.settlementPage = Math.min(state.settlementPage, totalPages - 1);
    const pageStart = state.settlementPage * PAGE_SIZE;
    const pageSessions = sessions.slice(pageStart, pageStart + PAGE_SIZE);

    const globalIdx = Math.min(state.selectedSettlementIdx, sessions.length - 1);
    state.selectedSettlementIdx = globalIdx;

    const pageCards = pageSessions.map((s, i) => {
      const globalI = pageStart + i;
      return `<button class="settle-session-card ${globalI === globalIdx ? 'active' : ''}" type="button" data-settle-idx="${globalI}">
        <div class="settle-session-card-body">
          <span class="settle-session-buyer">${escapeHtml(s.buyer_name)}</span>
          <span class="settle-session-date">${dateLabel(s.date)}</span>
        </div>
        <span class="settle-session-sales">${currency(s.total_sales)}</span>
      </button>`;
    }).join('');

    const pagination = totalPages > 1 ? `
      <div class="pagination-controls">
        <button class="page-btn" data-page-target="settlement" data-page-dir="-1" ${state.settlementPage === 0 ? 'disabled' : ''}>← Prev</button>
        <span class="page-info">${state.settlementPage + 1} / ${totalPages}</span>
        <button class="page-btn" data-page-target="settlement" data-page-dir="1" ${state.settlementPage >= totalPages - 1 ? 'disabled' : ''}>Next →</button>
      </div>` : '';

    $('settle-session-list').innerHTML = pageCards + pagination;

    renderSettlementDetail(sessions[globalIdx]);
  }

  function renderSettlementDetail(session) {
    const products = session.items;
    $('settle-detail-title').textContent = `${session.buyer_name} · ${dateLabel(session.date)}`;
    $('settle-detail-attribution').textContent = attributionText(
      session.created_by, session.created_at, session.updated_by, session.updated_at,
    );
    const reopenBtn = $('settle-reopen-btn');
    reopenBtn.hidden = state.role !== 'Admin';
    reopenBtn.dataset.dsrId = session.id;
    if (!products.length) {
      $('settle-pivot-head').innerHTML = '';
      $('settle-pivot-body').innerHTML = '<tr><td>No product data found.</td></tr>';
      $('settle-payments-list').innerHTML = '';
      $('settle-balance-strip').innerHTML = '';
      return;
    }

    // Pivot table header: PRODUCT | Total Dispatch | Closing Stock | Qty Sold | Unit Price | Total (₹)
    $('settle-pivot-head').innerHTML = `<tr>
      <th class="pivot-label-col">PRODUCT</th>
      <th>TOTAL DISPATCH</th>
      <th>CLOSING STOCK</th>
      <th>QTY SOLD</th>
      <th>UNIT PRICE</th>
      <th class="pivot-total-col">TOTAL (₹)</th>
    </tr>`;

    const totalDispatch = products.reduce((s, p) => s + Number(p.dispatch), 0);
    const totalClosing  = products.reduce((s, p) => s + Number(p.closing_stock), 0);
    const totalSold     = products.reduce((s, p) => s + Number(p.qty_sold), 0);
    const totalRevenue  = products.reduce((s, p) => s + Number(p.line_total), 0);

    const productRows = products.map((p) => `
      <tr ${Number(p.qty_sold) === 0 ? 'data-zero-qty="true"' : ''}>
        <td class="pivot-label-col">${escapeHtml(p.product_name)}</td>
        <td class="route-stock">${integer(p.dispatch)}</td>
        <td class="route-stock">${integer(p.closing_stock)}</td>
        <td class="route-stock">${integer(p.qty_sold)}</td>
        <td class="price">${currency(p.unit_price)}</td>
        <td class="pivot-total price">${currency(p.line_total)}</td>
      </tr>`).join('');

    const totalRow = `
      <tr class="pivot-highlight">
        <td class="pivot-label-col">TOTAL</td>
        <td class="route-stock">${integer(totalDispatch)}</td>
        <td class="route-stock">${integer(totalClosing)}</td>
        <td class="route-stock">${integer(totalSold)}</td>
        <td class="price">—</td>
        <td class="pivot-total price">${currency(totalRevenue)}</td>
      </tr>`;

    $('settle-pivot-body').innerHTML = productRows + totalRow;

    // Payments
    const payments = session.payments;
    $('settle-payments-list').innerHTML = payments.length
      ? `<div class="table-shell"><table class="route-table admin-table">
           <thead><tr><th>METHOD</th><th>REFERENCE</th><th>AMOUNT</th></tr></thead>
           <tbody>${payments.flatMap(expandPaymentRows).map((p) => `
             <tr>
               <td>${escapeHtml(p.method)}</td>
               <td class="stock-quiet">${escapeHtml(p.label_info || '—')}</td>
               <td class="price">${currency(p.amount)}</td>
             </tr>`).join('')}
           </tbody>
         </table></div>`
      : '<p class="report-status-msg" style="padding:12px 0">No payments recorded for this session.</p>';

    $('settle-balance-strip').innerHTML = `
      <div class="settle-balance-row">
        <div class="settle-bal-stat"><span>Previous Balance</span><strong>${currency(session.prev_balance)}</strong></div>
        <div class="settle-bal-stat"><span>Total Sales</span><strong>${currency(session.total_sales)}</strong></div>
        <div class="settle-bal-stat"><span>Payments Received</span><strong>${currency(session.total_payments)}</strong></div>
        <div class="settle-bal-stat settle-bal-highlight"><span>Updated Balance</span><strong>${currency(session.updated_balance)}</strong></div>
      </div>`;
  }

  async function loadSettlement() {
    const profileId = $('settle-profile-select').value || '';
    const from = $('settle-from').value || firstOfMonth();
    const to   = $('settle-to').value   || todayIso();
    const params = new URLSearchParams({ from, to });
    if (profileId) params.set('profileId', profileId);
    state.settlementLoading = true;
    state.settlementPage = 0;
    state.selectedSettlementIdx = 0;
    renderSettlement();
    try {
      state.settlementData = await request(`/api/reports/settlement?${params}`);
      state.selectedSettlementIdx = 0;
    } catch {
      state.settlementData = null;
    } finally {
      state.settlementLoading = false;
      renderSettlement();
    }
  }

  function downloadSettlementCsv() {
    if (!state.settlementData?.sessions?.length) return;
    const session  = state.settlementData.sessions[state.selectedSettlementIdx];
    if (!session) return;
    const products = session.items;
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const rows = [];
    rows.push([q('Settlement Report'), q(session.buyer_name), q(session.date)].join(','));
    rows.push('');
    rows.push([q('METRIC'), ...products.map((p) => q(p.product_name)), q('TOTAL')].join(','));
    const totalDispatch = products.reduce((s, p) => s + Number(p.dispatch), 0);
    const totalClosing  = products.reduce((s, p) => s + Number(p.closing_stock), 0);
    const totalSold     = products.reduce((s, p) => s + Number(p.qty_sold), 0);
    const totalRevenue  = roundMoney(products.reduce((s, p) => s + Number(p.line_total), 0));
    [
      ['Total Dispatch', products.map((p) => p.dispatch),      totalDispatch],
      ['Closing Stock',  products.map((p) => p.closing_stock), totalClosing],
      ['Qty Sold',       products.map((p) => p.qty_sold),      totalSold],
      ['Unit Price',     products.map((p) => Number(p.unit_price).toFixed(2)), '—'],
      ['Total (₹)',      products.map((p) => Number(p.line_total).toFixed(2)), totalRevenue.toFixed(2)],
    ].forEach(([label, vals, total]) => rows.push([q(label), ...vals.map(q), q(total)].join(',')));
    rows.push('');
    rows.push(q('Payments'));
    rows.push([q('Method'), q('Reference'), q('Amount')].join(','));
    session.payments.flatMap(expandPaymentRows).forEach((p) => rows.push([q(p.method), q(p.label_info || ''), q(Number(p.amount).toFixed(2))].join(',')));
    rows.push('');
    rows.push([q('Previous Balance'),  q(Number(session.prev_balance).toFixed(2))].join(','));
    rows.push([q('Total Sales'),       q(Number(session.total_sales).toFixed(2))].join(','));
    rows.push([q('Payments Received'), q(Number(session.total_payments).toFixed(2))].join(','));
    rows.push([q('Updated Balance'),   q(Number(session.updated_balance).toFixed(2))].join(','));
    downloadCsvBlob(rows.join('\n'), `settlement-${session.buyer_name.replace(/\s+/g, '-')}-${session.date}.csv`);
    toast('Settlement report downloaded.');
  }

  async function downloadSettlementSnapshot() {
    if (!state.settlementData?.sessions?.length) return;
    const session = state.settlementData.sessions[state.selectedSettlementIdx];
    if (!session) return;
    const panel = $('settle-detail-panel');
    panel.classList.add('snapshot-capture');
    try {
      await downloadElementSnapshot(
        panel,
        `settlement-${session.buyer_name.replace(/\s+/g, '-')}-${session.date}.png`,
      );
    } finally {
      panel.classList.remove('snapshot-capture');
    }
    toast('Settlement snapshot downloaded.');
  }

  async function reopenSettlement() {
    const dsrId = Number($('settle-reopen-btn').dataset.dsrId);
    if (!dsrId) return;
    if (!window.confirm('Reopen this route for editing? It will go back to IN_PROGRESS so you can fix closing stock and re-settle it.')) return;
    setBusy(true, 'settle-reopen-btn');
    try {
      await request('/api/dsr/reopen', { method: 'POST', body: JSON.stringify({ dsrId }) });
      toast('Route reopened. Go to that buyer’s route to edit closing stock and settle again.');
      state.settlementData = null;
      await loadSettlement();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setBusy(false, 'settle-reopen-btn');
    }
  }
  // ── End Settlement Report ──────────────────────────────────────────────

  function renderPerformance() {
    if (!$('perf-loading')) return;
    const loading  = state.performanceLoading;
    const data     = state.performanceData;
    const hasData  = Boolean(data) && data.summary.session_count > 0;

    setHidden('perf-loading', !loading);
    setHidden('perf-empty',   loading || hasData || !data);
    setHidden('perf-summary', loading || !hasData);
    setHidden('perf-table-section', loading || !hasData);
    $('perf-download-csv').disabled = !hasData;
    $('perf-download-snapshot').disabled = !hasData;

    // Populate profile dropdown (preserve selection)
    const sel = $('perf-profile-select');
    const curVal = sel.value;
    if (state.profiles?.length) {
      sel.innerHTML = '<option value="">All profiles</option>' +
        state.profiles.map((p) => `<option value="${p.id}"${String(p.id) === curVal ? ' selected' : ''}>${escapeHtml(p.name)}</option>`).join('');
    }

    if (!data || loading) return;

    const { summary, rows, filters } = data;
    const isSingle = filters.profileId !== null;

    $('perf-stat-qty').textContent      = integer(summary.total_qty);
    $('perf-stat-revenue').textContent  = currency(summary.total_revenue);
    $('perf-table-title').textContent   = isSingle
      ? (state.profiles?.find((p) => String(p.id) === String(filters.profileId))?.name ?? 'Profile') + ' — product breakdown'
      : 'Profile performance comparison';

    setHidden('perf-profiles-view', isSingle);
    setHidden('perf-single-view',  !isSingle);

    if (isSingle) {
      // Product rows for one profile
      const maxQty = Math.max(1, ...rows.map((r) => r.total_qty));
      $('perf-single-body').innerHTML = rows.length
        ? rows.map((r, i) => {
            const pct = summary.total_qty > 0 ? Math.round((r.total_qty / summary.total_qty) * 100) : 0;
            const rank = r.total_qty > 0 ? `<span class="perf-rank">${String(i + 1).padStart(2, '0')}</span>` : '<span class="perf-rank perf-rank-zero">—</span>';
            return `<tr>
              <td><div class="product-cell">${rank}<span>${escapeHtml(r.product_name)}</span></div></td>
              <td class="route-stock">${integer(r.total_qty)}</td>
              <td class="price">${currency(r.total_revenue)}</td>
              <td><div class="perf-bar-cell"><div class="pct-bar"><div class="pct-fill" style="width:${Math.round((r.total_qty / maxQty) * 100)}%"></div></div><span class="pct-label">${pct}%</span></div></td>
            </tr>`;
          }).join('')
        : '<tr><td colspan="4">No sales data for this profile.</td></tr>';
    } else {
      // All-profile comparison table
      const maxQty = Math.max(1, ...rows.map((r) => r.total_qty));
      const grandQty = summary.total_qty || 1;
      $('perf-profiles-body').innerHTML = rows.length
        ? rows.map((r, i) => {
            const pct = Math.round((r.total_qty / grandQty) * 100);
            const rank = r.total_qty > 0 ? `<span class="perf-rank">${String(i + 1).padStart(2, '0')}</span>` : '<span class="perf-rank perf-rank-zero">—</span>';
            return `<tr>
              <td><div class="product-cell">${rank}<span>${escapeHtml(r.buyer_name)}</span></div></td>
              <td class="route-stock">${integer(r.total_qty)}</td>
              <td class="price">${currency(r.total_revenue)}</td>
              <td><div class="perf-bar-cell"><div class="pct-bar"><div class="pct-fill" style="width:${Math.round((r.total_qty / maxQty) * 100)}%"></div></div><span class="pct-label">${pct}%</span></div></td>
            </tr>`;
          }).join('')
        : '<tr><td colspan="4">No sales data for this period.</td></tr>';

      // Product breakdown cards for each profile below the main table
      $('perf-profiles-products').innerHTML = rows
        .filter((r) => r.products?.length > 0 && r.total_qty > 0)
        .map((r) => `
          <div class="perf-profile-products-card">
            <div class="perf-profile-products-title">
              <span class="buyer-avatar">${escapeHtml(r.buyer_name.slice(0, 2).toUpperCase())}</span>
              <span><strong>${escapeHtml(r.buyer_name)}</strong> — top products</span>
            </div>
            <div class="table-shell">
              <table class="route-table admin-table">
                <thead><tr><th>PRODUCT</th><th>QTY SOLD</th><th>REVENUE</th></tr></thead>
                <tbody>${r.products.slice(0, 5).map((p) => `
                  <tr>
                    <td>${escapeHtml(p.product_name)}</td>
                    <td class="route-stock">${integer(p.total_qty)}</td>
                    <td class="price">${currency(p.total_revenue)}</td>
                  </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>`).join('');
    }
  }

  async function loadPerformance() {
    if (!$('perf-loading')) return;
    const from      = $('perf-from').value || firstOfMonth();
    const to        = $('perf-to').value   || todayIso();
    const profileId = $('perf-profile-select').value;
    const params    = new URLSearchParams({ from, to });
    if (profileId) params.set('profileId', profileId);
    state.performanceLoading = true;
    renderPerformance();
    try {
      state.performanceData = await request(`/api/reports/performance?${params}`);
    } catch (error) {
      adminMessage(error.message, true);
      state.performanceData = null;
    } finally {
      state.performanceLoading = false;
      renderPerformance();
    }
  }

  function downloadPerformanceCsv() {
    if (!state.performanceData) return;
    const { filters, rows, summary } = state.performanceData;
    const isSingle = filters.profileId !== null;
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
    const profileName = isSingle
      ? state.profiles?.find((p) => String(p.id) === String(filters.profileId))?.name ?? `Profile ${filters.profileId}`
      : 'All profiles';
    const csvRows = [
      [q('Performance Report')],
      [q('Profile'), q(profileName)],
      [q('Period'),  q(`${filters.from} to ${filters.to}`)],
      [q('Total Qty Sold'), q(summary.total_qty), q('Total Revenue'), q(summary.total_revenue)],
      [''],
    ];
    if (isSingle) {
      csvRows.push([q('Product'), q('Qty Sold'), q('Revenue')].join(','));
      for (const r of rows) csvRows.push([q(r.product_name), q(r.total_qty), q(r.total_revenue)].join(','));
    } else {
      csvRows.push([q('Buyer'), q('Total Qty Sold'), q('Revenue'), q('Top Product'), q('Top Product Qty')].join(','));
      for (const r of rows) {
        const top = r.products?.[0];
        csvRows.push([q(r.buyer_name), q(r.total_qty), q(r.total_revenue), q(top?.product_name ?? '—'), q(top?.total_qty ?? 0)].join(','));
      }
    }
    downloadCsvBlob(csvRows.join('\n'), `performance-${filters.from}-to-${filters.to}.csv`);
    toast('Performance report downloaded.');
  }

  async function downloadPerformanceSnapshot() {
    if (!state.performanceData || state.performanceData.summary.session_count === 0) return;
    const { filters } = state.performanceData;
    const profileName = filters.profileId !== null
      ? (state.profiles?.find((p) => String(p.id) === String(filters.profileId))?.name ?? `profile-${filters.profileId}`)
      : 'all-profiles';
    const area = $('perf-snapshot-area');
    area.classList.add('snapshot-capture');
    try {
      await downloadElementSnapshot(
        area,
        `performance-${profileName.replace(/\s+/g, '-')}-${filters.from}-to-${filters.to}.png`,
      );
    } finally {
      area.classList.remove('snapshot-capture');
    }
    toast('Performance snapshot downloaded.');
  }

  async function loadReport() {
    if (!$('report-products-body')) return;
    const from = $('report-from').value || firstOfMonth();
    const to   = $('report-to').value   || todayIso();
    const profileId = $('report-profile-select').value;
    const params = new URLSearchParams({ from, to });
    if (profileId) params.set('profileId', profileId);
    state.reportLoading = true;
    renderReport();
    try {
      state.reportData = await request(`/api/reports/product-sales?${params}`);
    } catch (error) {
      adminMessage(error.message, true);
      state.reportData = null;
    } finally {
      state.reportLoading = false;
      renderReport();
    }
  }

  function renderDashboard() {
    const session = state.session;
    const settled = session.status === 'SETTLED';
    $('previous-balance').textContent = currency(session.prev_balance);
    $('workflow-caption').textContent = session.status || 'IN_PROGRESS';
    $('close-step').classList.toggle('active', settled);
    $('save-closing').disabled = settled;
    $('settle-route').disabled = settled;
    // Settle & finalise stays hidden until closing stock has been saved for this
    // session — applies the same way whether the logged-in role is Admin or
    // Store Manager; there's nothing to settle against until closing is in.
    setHidden('settle-route', !settled && !state.closingSaved);
    $('save-load').disabled = settled;
    $('add-payment').disabled = settled;
    // Return-stock bar: visible only when settled and at least one product has closing stock > 0
    const hasStockToReturn = settled && state.items.some((i) => Number(i.closing_stock) > 0);
    setHidden('return-stock-bar', !hasStockToReturn);
    // DSR tab active state + section visibility
    document.querySelectorAll('[data-dsr-tab]').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.dsrTab === state.dsrTab);
      tab.setAttribute('aria-selected', String(tab.dataset.dsrTab === state.dsrTab));
    });
    $('dispatch-section').hidden    = state.dsrTab !== 'dispatch';
    $('closing-section').hidden     = state.dsrTab !== 'closing';
    $('payments-section').hidden    = state.dsrTab === 'performance';
    $('performance-section').hidden = state.dsrTab !== 'performance';
    $('payment-buyer-name').textContent = selectedProfile()?.name || 'this route';
    const itemById = new Map(state.items.map((item) => [Number(item.product_id), item]));
    $('load-body').innerHTML = state.items.length ? state.items.map((item, index) => {
      const draft = Number(state.loadDrafts[item.product_id] || 0);
      const dispatchedTotal = Number(item.opening_stock || 0) + Number(item.loaded_stock || 0);
      const routeStock = dispatchedTotal + draft;
      // Admin can correct the "total dispatched" figure directly (e.g. fixing a data-entry
      // mistake) without it re-triggering the warehouse debit that the normal load-in flow does.
      // Editing the total (not loaded stock alone) lets a correction go below the carried-over
      // opening stock, which a loaded-stock-only edit can't express since it has a floor of 0.
      const dispatchedCell = (state.role === 'Admin' && !settled)
        ? `<div class="stock-cell"><span data-route-stock-for="${escapeHtml(item.product_id)}">${integer(routeStock)}</span><button class="button button-quiet compact-button loaded-adjust" type="button" data-loaded-adjust="${escapeHtml(item.product_id)}">Edit</button></div>`
        : `<span data-route-stock-for="${escapeHtml(item.product_id)}">${integer(routeStock)}</span>`;
      const isExpanded = String(state.expandedLoadProduct) === String(item.product_id);
      const previouslyLoadedCell = `<button class="load-history-toggle" type="button" data-toggle-history="${escapeHtml(item.product_id)}" aria-expanded="${isExpanded}"><span>${integer(item.loaded_stock)}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>`;
      const row = `<tr data-row-product="${escapeHtml(item.product_id)}"><td><div class="product-cell"><span class="product-index">${String(item.product_id).padStart(2, '0')}</span><span>${escapeHtml(item.product_name || `Product ${item.product_id}`)}</span></div></td><td class="stock-quiet">${integer(item.warehouse_stock)}</td><td>${integer(item.opening_stock)}</td><td class="stock-quiet">${previouslyLoadedCell}</td><td><input class="number-input load-input" data-product-id="${escapeHtml(item.product_id)}" type="number" min="0" step="1" value="${draft}" ${settled ? 'disabled' : ''} aria-label="Additional load for ${escapeHtml(item.product_name)}" data-testid="input-load-${escapeHtml(item.product_id)}" /></td><td class="route-stock">${dispatchedCell}</td><td class="price">${currency(item.unit_price)}</td></tr>`;
      return row + (isExpanded ? renderLoadHistoryRow(item.product_id) : '');
    }).join('') : '<tr><td colspan="7">No products are attached to this route.</td></tr>';
    $('closing-body').innerHTML = state.items.length ? state.items.map((item, index) => {
      const routeStock = Number(item.opening_stock || 0) + Number(item.loaded_stock || 0) + Number(state.loadDrafts[item.product_id] || 0);
      const closing = state.closingDrafts[item.product_id] ?? item.closing_stock ?? 0;
      const sold = Math.max(0, routeStock - Number(closing || 0));
      const lineTotal = roundMoney(sold * Number(item.unit_price || 0));
      return `<tr><td><div class="product-cell"><span class="product-index">${String(item.product_id).padStart(2, '0')}</span><span>${escapeHtml(item.product_name || `Product ${item.product_id}`)}</span></div></td><td class="route-stock">${integer(routeStock)}</td><td><input class="number-input closing-input" data-product-id="${escapeHtml(item.product_id)}" type="number" min="0" max="${routeStock}" step="1" value="${closing}" ${settled ? 'disabled' : ''} aria-label="Closing stock for ${escapeHtml(item.product_name)}" data-testid="input-closing-${escapeHtml(item.product_id)}" /></td><td class="sold" data-sold-for="${escapeHtml(item.product_id)}">${integer(sold)}</td><td class="price">${currency(item.unit_price)}</td><td class="price" data-total-for="${escapeHtml(item.product_id)}">${currency(lineTotal)}</td></tr>`;
    }).join('') : '<tr><td colspan="6">No products are attached to this route.</td></tr>';
    renderPayments();
    updateTotals(itemById);
    const lastDispatch = state.lastDispatch;
    $('load-attribution').textContent = lastDispatch
      ? attributionText(lastDispatch.created_by, lastDispatch.created_at, null, null)
      : '';
    $('closing-attribution').textContent = itemsAttribution(state.items);
    $('settlement-attribution').textContent = attributionText(
      session.created_by, session.created_at, session.updated_by, session.updated_at,
    );
  }

  // "Previously loaded" is a single running total; this renders the individual,
  // timestamped load-in entries (from `dispatches`) that add up to it, for
  // whichever one product is currently expanded.
  function renderLoadHistoryRow(productId) {
    const entries = state.loadHistory[productId];
    let body;
    if (!entries) {
      body = '<p class="report-status-msg">Loading history…</p>';
    } else if (entries.error) {
      body = `<p class="report-status-msg">${escapeHtml(entries.error)}</p>`;
    } else if (!entries.length) {
      body = '<p class="report-status-msg">No load-in history yet.</p>';
    } else {
      body = `<table>
        <thead><tr><th>DATE</th><th>TIME</th><th>QTY LOADED</th><th>BY</th></tr></thead>
        <tbody>${entries.map((entry) => `
          <tr>
            <td>${dateLabel(entry.created_at)}</td>
            <td>${timeLabel(entry.created_at)}</td>
            <td class="route-stock">${integer(entry.qty)}</td>
            <td>${escapeHtml(entry.created_by || '—')}</td>
          </tr>`).join('')}
        </tbody>
      </table>`;
    }
    return `<tr class="load-history-row" data-history-for="${escapeHtml(productId)}"><td colspan="7"><div class="load-history-panel">${body}</div></td></tr>`;
  }

  async function toggleLoadHistory(productId) {
    const key = String(productId);
    state.expandedLoadProduct = state.expandedLoadProduct === key ? null : key;
    renderDashboard();
    if (state.expandedLoadProduct !== key || state.loadHistory[key]) return;
    try {
      const data = await request(`/api/dsr/${state.session.id}/dispatches/${productId}`);
      state.loadHistory[key] = data.rows;
    } catch (error) {
      state.loadHistory[key] = { error: error.message };
    }
    if (state.expandedLoadProduct === key) renderDashboard();
  }

  function updateTotals(itemById = new Map(state.items.map((item) => [Number(item.product_id), item]))) {
    let sales = 0;
    // Load-in table footer: number of product rows with an additional load entered (not units).
    const loadCountCell = $('load-total-count');
    if (loadCountCell) loadCountCell.textContent = integer(state.items.filter((item) => Number(state.loadDrafts[item.product_id] || 0) > 0).length);
    state.items.forEach((item) => {
      const routeStock = Number(item.opening_stock || 0) + Number(item.loaded_stock || 0) + Number(state.loadDrafts[item.product_id] || 0);
      const closing = Number(state.closingDrafts[item.product_id] ?? item.closing_stock ?? 0);
      const sold = Math.max(0, routeStock - closing);
      // Round each line total before accumulating — mirrors server's roundMoney(qty * price) per item.
      const lineTotal = roundMoney(sold * Number(item.unit_price || 0));
      sales += lineTotal;
      const row = document.querySelector(`[data-row-product="${CSS.escape(String(item.product_id))}"]`);
      const dispatchSpan = row?.querySelector('[data-route-stock-for]');
      if (dispatchSpan) dispatchSpan.textContent = integer(routeStock);
      const soldCell = document.querySelector(`[data-sold-for="${CSS.escape(String(item.product_id))}"]`);
      const totalCell = document.querySelector(`[data-total-for="${CSS.escape(String(item.product_id))}"]`);
      if (soldCell) soldCell.textContent = integer(sold);
      if (totalCell) totalCell.textContent = currency(lineTotal);
    });
    // Round accumulated total — mirrors server's final roundMoney(totalSales).
    sales = roundMoney(sales);

    const settled = state.session?.status === 'SETTLED';
    // For SETTLED routes use the server-locked values written to the DB; they are authoritative.
    // For IN_PROGRESS, compute live from items/payments so the display updates instantly on input.
    // Note: after saveClosing() drafts are cleared, so `closing` falls back to item.closing_stock
    // (server value), giving the same result as session.total_sales without the "> 0" proxy bug.
    const liveSales    = settled ? roundMoney(Number(state.session.total_sales))    : sales;
    const livePayments = settled
      ? roundMoney(Number(state.session.total_payments))
      : roundMoney(state.payments.reduce((sum, p) => sum + Number(p.amount || 0), 0));
    const prevBalance  = roundMoney(Number(state.session?.prev_balance || 0));
    const liveBalance  = settled
      ? roundMoney(Number(state.session.updated_balance))
      : roundMoney(prevBalance + liveSales - livePayments);

    $('gross-sales').textContent = currency(liveSales);
    $('payments-received').textContent = currency(livePayments);
    $('payment-count').textContent = integer(state.payments.length);
    $('updated-balance').textContent = currency(liveBalance);
    $('settlement-total').textContent = currency(liveSales);
    $('footer-sales').textContent = currency(liveSales);
    $('footer-previous-balance').textContent = currency(prevBalance);
    $('footer-payments').textContent = currency(livePayments);
    $('footer-balance').textContent = currency(liveBalance);

    // Settle-bar summary (present only in DSR view)
    const sss = $('settle-summary-sales');    if (sss) sss.textContent = currency(liveSales);
    const ssp = $('settle-summary-payments'); if (ssp) ssp.textContent = currency(livePayments);
    const ssb = $('settle-summary-balance');  if (ssb) ssb.textContent = currency(liveBalance);
  }

  function renderPayments() {
    setHidden('discounts-list', !state.discounts.length);
    $('discounts-list').innerHTML = state.discounts.map((d) => `<div class="discount-row"><span>${d.status === 'WAITING' ? 'Waiting for approval' : 'Rejected'} · Discount · ${escapeHtml(d.product_name)} · ${integer(d.packets)} packets × ${currency(d.rate)}</span><b>${currency(d.amount)}</b></div>`).join('');
    const hasPayments = state.payments.length > 0;
    setHidden('payments-list', !hasPayments);
    setHidden('payments-empty', hasPayments);
    if (!hasPayments) return;
    $('payments-list').innerHTML = state.payments.map((payment) => `<div class="payment-row" data-payment-row="${escapeHtml(payment.id)}"><div class="payment-method">${escapeHtml(payment.method || 'Payment')}<small>${escapeHtml(payment.label_info || 'No reference')}</small></div><div class="payment-label">${escapeHtml(payment.label_info || '—')}</div><div class="payment-date"><span class="payment-when">${dateLabel(payment.created_at)} · ${timeLabel(payment.created_at)}</span>${payment.created_by ? `<small class="attribution-line">Added by ${escapeHtml(payment.created_by)}</small>` : ''}</div><div class="payment-amount">${currency(payment.amount)}</div><button class="delete-payment" type="button" data-delete-payment="${escapeHtml(payment.id)}" title="${state.role === 'Admin' ? 'Delete payment' : 'Admin access required'}" aria-label="Delete payment ${escapeHtml(payment.id)}" ${state.role !== 'Admin' ? 'disabled' : ''} data-testid="button-delete-payment-${escapeHtml(payment.id)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14m-9 4v6m4-6v6M9 7V4h6v3m-8 0 1 13h8l1-13"/></svg></button></div>`).join('');
  }

  async function saveLoad() {
    if (!state.session || state.session.status === 'SETTLED') return;
    const items = state.items.map((item) => ({ productId: Number(item.product_id), additionalLoad: Math.max(0, Number(state.loadDrafts[item.product_id] || 0)) }));
    if (items.some((entry) => !Number.isInteger(entry.additionalLoad))) return toast('Load quantities must be whole numbers.', 'error');
    setBusy(true, 'save-load');
    try {
      const payload = await request('/api/dsr/load-in', { method: 'POST', body: JSON.stringify({ buyerId: Number(state.selectedBuyerId), items }) });
      state.loadDrafts = {};
      state.closingDrafts = {};
      state.closingSaved = false;
      state.loadHistory = {};
      hydratePayload(payload);
      showStatusOverlay('success', 'Saved');
      announce('Dispatch recorded for this route.');
      render();
    } catch (error) { showStatusOverlay('error', error.message); } finally { setBusy(false, 'save-load'); }
  }

  async function saveClosing() {
    if (!state.session || state.session.status === 'SETTLED') return;
    if (Object.values(state.loadDrafts).some((value) => Number(value) > 0)) {
      return toast('Save the load-in before recording closing stock.', 'error');
    }
    const items = state.items.map((item) => ({
      productId: Number(item.product_id),
      closingStock: Math.max(0, Number(state.closingDrafts[item.product_id] ?? item.closing_stock ?? 0)),
    }));
    const invalid = items.some((entry) => {
      const item = state.items.find((i) => Number(i.product_id) === entry.productId);
      const dispatched = Number(item.opening_stock || 0) + Number(item.loaded_stock || 0);
      return entry.closingStock > dispatched;
    });
    if (invalid) return toast('Closing stock cannot exceed route stock.', 'error');
    setBusy(true, 'save-closing');
    try {
      const payload = await request('/api/dsr/close', { method: 'POST', body: JSON.stringify({ dsrId: Number(state.session.id), items }) });
      hydratePayload(payload);
      state.closingDrafts = {};
      state.closingSaved = true;
      showStatusOverlay('success', 'Saved');
      announce('Closing stock recorded.');
      render();
    } catch (error) { showStatusOverlay('error', error.message); } finally { setBusy(false, 'save-closing'); }
  }

  function openReturnStockModal() {
    if (!state.session || state.session.status !== 'SETTLED') return;
    const stockItems = state.items.filter((i) => Number(i.closing_stock) > 0);
    if (!stockItems.length) return toast('No stock to return for this route.', 'error');
    $('return-stock-buyer-name').textContent = selectedProfile()?.name || 'this route';
    $('return-stock-list').innerHTML = `
      <table class="route-table" style="margin:12px 0">
        <thead><tr><th>PRODUCT</th><th>QTY TO RETURN</th></tr></thead>
        <tbody>${stockItems.map((i) => `
          <tr>
            <td>${escapeHtml(i.product_name)}</td>
            <td class="route-stock">${integer(i.closing_stock)}</td>
          </tr>`).join('')}
        </tbody>
      </table>`;
    setHidden('return-stock-modal', false);
  }

  async function confirmReturnStock() {
    if (!state.session) return;
    setBusy(true, 'confirm-return-stock');
    try {
      const result = await request('/api/dsr/return-stock', {
        method: 'POST',
        body: JSON.stringify({ dsrId: Number(state.session.id) }),
      });
      setHidden('return-stock-modal', true);
      // Reload session so closing stocks update to 0
      const payload = await request(`/api/dsr/active/${encodeURIComponent(state.selectedBuyerId)}`);
      hydratePayload(payload);
      render();
      toast(result.message || 'Stock returned to warehouse.');
      // Also refresh profile stock report if it was loaded
      state.profileStockData = null;
      if (state.adminTab === 'reports') loadProfileStock();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setBusy(false, 'confirm-return-stock');
    }
  }

  async function settleRoute() {
    if (!state.session || state.session.status === 'SETTLED') return;
    if (!window.confirm('Settle this route? This will finalise the ledger balance and cannot be undone.')) return;
    setBusy(true, 'settle-route');
    try {
      const payload = await request('/api/dsr/settle', { method: 'POST', body: JSON.stringify({ dsrId: Number(state.session.id) }) });
      hydratePayload(payload);
      showStatusOverlay('success', 'Saved');
      announce('Settlement complete.');
      render();
    } catch (error) { showStatusOverlay('error', error.message); } finally { setBusy(false, 'settle-route'); }
  }

  const formatDdMmYy = (iso) => {
    if (!iso) return '';
    const [y, m, d] = iso.split('-');
    return `${d}-${m}-${y.slice(2)}`;
  };

  const formatMmYy = (iso) => {
    if (!iso) return '';
    const [y, m] = iso.split('-');
    return `${m}-${y.slice(2)}`;
  };

  async function submitPayment(event) {
    event.preventDefault();
    if (!state.session || state.session.status === 'SETTLED') return;
    const method = $('payment-method').value;
    const isCheque = method === 'CHEQUE';
    const isVoucher = method === 'VOUCHERS';
    const isBankTransfer = method === 'BANK_TRANSFER' || method === 'BANK_TRANSFER_HDFC' || method === 'BANK_TRANSFER_UNION';
    const isEmptyPackets = method === 'EMPTY_PACKETS';
    const isUpi = method === 'UPI';
    if (isCommissionMethod(method)) return submitCommission(method);
    let amount = Number($('payment-amount').value);
    let chequeDetails = '';
    let voucherDetails = '';
    let transferDetails = '';
    let emptyPacksPayload = null;
    let upiAccountName = '';
    if (isUpi) {
      upiAccountName = $('payment-upi-name').value.trim();
      if (!upiAccountName) return toast('Enter the account holder name for UPI payments.', 'error');
    }
    if (isCheque) {
      const rows = Array.from(document.querySelectorAll('#payment-cheques-list .cheque-row'));
      const cheques = rows.map((row) => ({
        serial: row.querySelector('.cheque-serial').value.trim(),
        date: row.querySelector('.cheque-date').value,
        amount: Number(row.querySelector('.cheque-amount').value || 0),
      })).filter((c) => c.serial || c.date || c.amount > 0);
      if (!cheques.length) return toast('Add at least one cheque.', 'error');
      if (cheques.some((c) => !c.serial)) return toast('Enter a serial number for every cheque.', 'error');
      if (cheques.some((c) => !(c.amount > 0))) return toast('Enter an amount for every cheque.', 'error');
      amount = roundMoney(cheques.reduce((sum, c) => sum + c.amount, 0));
      chequeDetails = cheques.map((c) => `#${c.serial}${c.date ? ` (${formatDdMmYy(c.date)})` : ''} ${currency(c.amount)}`).join('; ');
    } else if (isVoucher) {
      const rows = Array.from(document.querySelectorAll('#payment-vouchers-list .voucher-row'));
      const vouchers = rows.map((row) => ({
        serial: row.querySelector('.voucher-serial').value.trim(),
        date: row.querySelector('.voucher-date').value,
        amount: Number(row.querySelector('.voucher-amount').value || 0),
      })).filter((v) => v.serial || v.date || v.amount > 0);
      if (!vouchers.length) return toast('Add at least one voucher.', 'error');
      if (vouchers.some((v) => !v.serial)) return toast('Enter a serial number for every voucher.', 'error');
      if (vouchers.some((v) => !(v.amount > 0))) return toast('Enter an amount for every voucher.', 'error');
      amount = roundMoney(vouchers.reduce((sum, v) => sum + v.amount, 0));
      voucherDetails = vouchers.map((v) => `#${v.serial}${v.date ? ` (${formatMmYy(v.date)})` : ''} ${currency(v.amount)}`).join('; ');
    } else if (isBankTransfer) {
      const rows = Array.from(document.querySelectorAll('#payment-transfers-list .transfer-row'));
      const transfers = rows.map((row) => ({
        reference: row.querySelector('.transfer-reference').value.trim(),
        date: row.querySelector('.transfer-date').value,
        amount: Number(row.querySelector('.transfer-amount').value || 0),
      })).filter((t) => t.reference || t.date || t.amount > 0);
      if (!transfers.length) return toast('Add at least one transfer.', 'error');
      if (transfers.some((t) => !t.reference)) return toast('Enter a reference/UTR number for every transfer.', 'error');
      if (transfers.some((t) => !(t.amount > 0))) return toast('Enter an amount for every transfer.', 'error');
      amount = roundMoney(transfers.reduce((sum, t) => sum + t.amount, 0));
      transferDetails = transfers.map((t) => `#${t.reference}${t.date ? ` (${formatDdMmYy(t.date)})` : ''} ${currency(t.amount)}`).join('; ');
    } else if (isEmptyPackets) {
      const lines = commissionLines().filter((l) => l.rateId || l.packets);
      if (!lines.length || lines.some((l) => !l.rateId || !Number.isInteger(l.packets) || l.packets < 1)) {
        return toast('Choose a product and packets on every line.', 'error');
      }
      emptyPacksPayload = lines.map((l) => ({ typeId: l.rateId, qty: l.packets }));
      amount = roundMoney(lines.reduce((sum, l) => sum + roundMoney(l.packets * l.rate), 0));
    }
    if (!Number.isFinite(amount) || amount <= 0) return toast('Enter a payment amount greater than zero.', 'error');
    const dateIso = $('payment-date').value || todayIso();
    const refText = $('payment-label').value.trim();
    const labelParts = [formatDdMmYy(dateIso)];
    if (refText) labelParts.push(refText);
    if (chequeDetails) labelParts.push(chequeDetails);
    if (voucherDetails) labelParts.push(voucherDetails);
    if (transferDetails) labelParts.push(transferDetails);
    if (upiAccountName) labelParts.push(`A/C: ${upiAccountName}`);
    setBusy(true);
    try {
      const body = { dsrId: Number(state.session.id), method, labelInfo: labelParts.join(' · '), amount };
      if (emptyPacksPayload) body.emptyPacks = emptyPacksPayload;
      const payment = await request('/api/payments', { method: 'POST', body: JSON.stringify(body) });
      state.payments.unshift(payment); // newest first to match DESC query order
      closePayment();
      toast('Payment added to this route.');
      renderPayments();
      updateTotals();
    } catch (error) { toast(error.message, 'error'); } finally { setBusy(false); }
  }

  async function deletePayment(paymentId) {
    if (state.role !== 'Admin') return;
    if (!window.confirm('Delete this payment from the route?')) return;
    try {
      await request(`/api/payments/${encodeURIComponent(paymentId)}`, { method: 'DELETE', headers: { 'x-user-role': state.role } });
      state.payments = state.payments.filter((p) => String(p.id) !== String(paymentId));
      toast('Payment removed.');
      renderPayments();
      updateTotals();
    } catch (error) { toast(error.message, 'error'); }
  }

  async function submitProduct(event) {
    event.preventDefault();
    const name = $('product-name').value.trim();
    const initialStock = Number($('product-stock').value);
    const unitPrice = Number($('product-price').value);
    if (!name || !Number.isInteger(initialStock) || initialStock < 0 || !Number.isFinite(unitPrice) || unitPrice <= 0) {
      return adminMessage('Enter a product name, whole-number stock, and positive unit price.', true);
    }
    const customIdRaw = $('product-custom-id').value.trim();
    const customId = customIdRaw ? Number(customIdRaw) : null;
    if (customId !== null && (!Number.isInteger(customId) || customId < 1)) {
      return adminMessage('Product ID must be a positive whole number, or leave it blank for auto-assign.', true);
    }
    // Inserting onto an occupied ID renumbers that product and everything after
    // it, rewriting IDs across dispatch and purchase history — confirm first.
    if (customId !== null) {
      const occupant = state.products.find((p) => Number(p.id) === customId);
      if (occupant) {
        const moving = state.products.filter((p) => Number(p.id) >= customId).length;
        if (!confirm(`Insert "${name}" at ID ${customId}?\n\n"${occupant.name}" and ${moving - 1} product(s) after it will move up by one (${customId} → ${customId + 1}, and so on).\n\nHistorical dispatch, purchase and stock records follow their products, so figures are unaffected — but the ID printed against them changes.`)) {
          return;
        }
      }
    }
    setBusy(true, 'add-product');
    try {
      const product = await request('/api/products', adminOptions({ method: 'POST', body: JSON.stringify({ name, initialStock, unitPrice, ...(customId !== null && { customId }) }) }));
      $('product-form').reset();
      // An insert-at-position renumbers other products, so pull the whole list
      // back from the server rather than appending to the local copy.
      await loadAdminData();
      adminMessage(product.shifted
        ? `Product inserted at ID ${product.id}. ${product.shifted} product(s) moved up by one.`
        : 'Product added to the master.');
      toast('Product master updated.');
      // Refresh the active DSR session so the new product appears in
      // load-in and closing tables without the user switching buyers.
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
    } catch (error) { adminMessage(error.message, true); } finally { setBusy(false, 'add-product'); }
  }

  async function changeProductId(oldId) {
    const input = document.querySelector(`.pid-input[data-product-id="${CSS.escape(String(oldId))}"]`);
    const newId = Number(input?.value);
    if (!Number.isInteger(newId) || newId < 1) return adminMessage('Enter a valid positive whole number for the product ID.', true);
    if (newId === Number(oldId)) return adminMessage('The new ID is the same as the current ID.', true);
    if (!confirm(`Change product ID from ${oldId} → ${newId}?\n\nThis will update all historical records (dispatch, purchases, closing stock). This cannot be undone.`)) return;
    try {
      const product = await request(`/api/products/${encodeURIComponent(oldId)}/product-id`, adminOptions({ method: 'PATCH', body: JSON.stringify({ newId }) }));
      state.products = state.products.map((p) => Number(p.id) === Number(oldId) ? product : p);
      // Also update dsr items in the active session if loaded
      if (state.items) state.items = state.items.map((i) => Number(i.product_id) === Number(oldId) ? { ...i, product_id: product.id } : i);
      renderAdmin();
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
      adminMessage(`Product ID changed to ${newId}.`);
      toast(`Product ID updated to ${newId}.`);
    } catch (error) { adminMessage(error.message, true); }
  }

  async function saveRate(productId) {
    const input = document.querySelector(`.rate-input[data-product-id="${CSS.escape(String(productId))}"]`);
    const unitPrice = Number(input?.value);
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) return adminMessage('Enter a positive unit price.', true);
    try {
      const product = await request(`/api/products/${encodeURIComponent(productId)}/rate`, adminOptions({ method: 'PATCH', body: JSON.stringify({ unitPrice }) }));
      state.products = state.products.map((item) => Number(item.id) === Number(product.id) ? product : item);
      renderAdmin();
      // The backend applies the new rate to every route that hasn't settled
      // yet, so pull the active session back too — otherwise it keeps
      // showing the old price until the buyer picker is switched or the
      // page is reloaded.
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
      adminMessage('Rate updated on the master and every open route.');
      toast('Rate master updated.');
    } catch (error) { adminMessage(error.message, true); }
  }

  // Renaming only changes the label — every join is on profiles.id, so past
  // reports keep their figures and simply show the new name.
  async function saveProfileName(profileId) {
    const input = document.querySelector(`.pname-input[data-profile-id="${CSS.escape(String(profileId))}"]`);
    const name = String(input?.value || '').trim();
    if (!name) return adminMessage('Enter a buyer name.', true);
    if (name.length > 120) return adminMessage('Buyer name is too long (120 characters max).', true);
    try {
      const profile = await request(`/api/profiles/${encodeURIComponent(profileId)}/name`, adminOptions({ method: 'PATCH', body: JSON.stringify({ name }) }));
      state.profiles = state.profiles.map((item) => Number(item.id) === Number(profile.id) ? profile : item);
      renderAdmin();
      render();
      adminMessage('Buyer renamed. Past reports now show the new name.');
      toast('Buyer renamed.');
    } catch (error) { adminMessage(error.message, true); }
  }

  async function setProfileHidden(profileId, hidden) {
    try {
      const profile = await request(`/api/profiles/${encodeURIComponent(profileId)}/hidden`, adminOptions({ method: 'PATCH', body: JSON.stringify({ hidden }) }));
      state.profiles = state.profiles.map((item) => Number(item.id) === Number(profile.id) ? profile : item);
      renderAdmin();
      render();
      adminMessage(hidden
        ? 'Buyer hidden. They stay in all reports and keep their ledger balance.'
        : 'Buyer is visible in the buyer list again.');
      toast(hidden ? 'Buyer hidden.' : 'Buyer unhidden.');
    } catch (error) { adminMessage(error.message, true); }
  }

  async function submitProfile(event) {
    event.preventDefault();
    const name = $('profile-name').value.trim();
    const currentBalance = Number($('profile-balance').value);
    if (!name || !Number.isFinite(currentBalance) || currentBalance < 0) {
      return adminMessage('Enter a buyer name and a non-negative opening balance.', true);
    }
    setBusy(true, 'add-profile');
    try {
      const profile = await request('/api/profiles', adminOptions({ method: 'POST', body: JSON.stringify({ name, currentBalance }) }));
      state.profiles.push(profile);
      $('profile-form').reset();
      $('profile-balance').value = '1250';
      renderAdmin();
      adminMessage('Buyer profile added.');
      toast('Buyer profile created.');
    } catch (error) { adminMessage(error.message, true); } finally { setBusy(false, 'add-profile'); }
  }

  async function deleteProduct(productId) {
    if (!window.confirm('Delete this product?')) return;
    const url = (force) => `/api/products/${encodeURIComponent(productId)}${force ? '?force=true' : ''}`;
    try {
      try {
        await request(url(false), adminOptions({ method: 'DELETE' }));
      } catch (error) {
        if (!/history|dispatch/i.test(error.message)) throw error;
        if (!window.confirm('This product has dispatch history.\n\nFORCE DELETE will permanently remove it AND its purchase, return, and line-item records. This cannot be undone.\n\nContinue?')) {
          adminMessage('Delete cancelled.');
          return;
        }
        await request(url(true), adminOptions({ method: 'DELETE' }));
      }
      state.products = state.products.filter((p) => Number(p.id) !== Number(productId));
      renderAdmin();
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
      adminMessage('Product deleted.');
      toast('Product removed from master.');
    } catch (error) { adminMessage(error.message, true); }
  }

  async function deletePurchase(purchaseId) {
    if (!window.confirm('Delete this purchase record? The quantity will be reversed from warehouse stock.')) return;
    try {
      await request(`/api/purchases/${encodeURIComponent(purchaseId)}`, adminOptions({ method: 'DELETE' }));
      state.purchases = state.purchases.filter((p) => Number(p.id) !== Number(purchaseId));
      await loadAdminData();
      renderAdmin();
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
      adminMessage('Purchase record deleted and warehouse stock reversed.');
      toast('Purchase deleted.');
    } catch (error) { adminMessage(error.message, true); }
  }

  async function deleteProfile(profileId) {
    if (!window.confirm('Delete this buyer profile?')) return;
    const url = (force) => `/api/profiles/${encodeURIComponent(profileId)}${force ? '?force=true' : ''}`;
    try {
      try {
        await request(url(false), adminOptions({ method: 'DELETE' }));
      } catch (error) {
        if (!/history/i.test(error.message)) throw error;
        // History-protected: offer a hard force delete with a clear warning.
        if (!window.confirm('This buyer has route history.\n\nFORCE DELETE will permanently remove this buyer AND all of their sessions, payments, and sales history. This cannot be undone.\n\nContinue?')) {
          adminMessage('Delete cancelled.');
          return;
        }
        await request(url(true), adminOptions({ method: 'DELETE' }));
      }
      state.profiles = state.profiles.filter((profile) => Number(profile.id) !== Number(profileId));
      if (Number(state.selectedBuyerId) === Number(profileId)) {
        state.selectedBuyerId = state.profiles[0]?.id ?? null;
        state.session = null;
      }
      renderAdmin();
      render();
      adminMessage('Buyer profile deleted.');
    } catch (error) { adminMessage(error.message, true); }
  }

  // ---- Multi-product inwarding --------------------------------------------
  // Lines are managed as live DOM nodes rather than re-rendered from state, so
  // adding or removing one never discards what has been typed into the others.
  const MAX_PURCHASE_LINES = 50;

  function purchaseProductOptions() {
    return state.products.length
      ? state.products.map((product) => `<option value="${escapeHtml(product.id)}">${escapeHtml(product.name)} · ${integer(product.warehouse_stock)} in stock</option>`).join('')
      : '<option value="">Add a product first</option>';
  }

  function updatePurchaseLineControls() {
    const rows = document.querySelectorAll('#purchase-lines .purchase-line');
    // The first line is the bill itself — never removable.
    rows.forEach((row) => { row.querySelector('.purchase-line-remove').hidden = rows.length <= 1; });
    if ($('add-purchase-line')) $('add-purchase-line').disabled = rows.length >= MAX_PURCHASE_LINES;
  }

  function addPurchaseLine(focusIt = false) {
    const container = $('purchase-lines');
    if (!container || container.children.length >= MAX_PURCHASE_LINES) return;
    const row = document.createElement('div');
    row.className = 'purchase-line';
    row.innerHTML = `<select class="purchase-line-product" required aria-label="Product">${purchaseProductOptions()}</select>`
      + `<input class="purchase-line-qty number-input" type="number" min="1" step="1" required placeholder="Qty" aria-label="Quantity added" />`
      + `<button class="delete-payment purchase-line-remove" type="button" aria-label="Remove this line">×</button>`;
    container.appendChild(row);
    enhanceSelectAsCombobox(row.querySelector('.purchase-line-product'), { placeholder: 'Search products…', emptyText: 'No products found' });
    updatePurchaseLineControls();
    if (focusIt) row.querySelector('.purchase-line-qty').focus();
  }

  // Refresh the option lists in place (stock counts change as bills post),
  // preserving whatever each line already has selected.
  function refreshPurchaseProductOptions() {
    const container = $('purchase-lines');
    if (!container) return;
    if (!container.children.length) addPurchaseLine();
    const options = purchaseProductOptions();
    container.querySelectorAll('.purchase-line-product').forEach((select) => {
      const chosen = select.value;
      select.innerHTML = options;
      if (chosen && select.querySelector(`option[value="${CSS.escape(chosen)}"]`)) select.value = chosen;
    });
    updatePurchaseLineControls();
  }

  function resetPurchaseLines() {
    const container = $('purchase-lines');
    if (!container) return;
    container.innerHTML = '';
    addPurchaseLine();
  }

  function readPurchaseLines() {
    return [...document.querySelectorAll('#purchase-lines .purchase-line')].map((row) => ({
      productId: Number(row.querySelector('.purchase-line-product').value),
      qtyAdded: Number(row.querySelector('.purchase-line-qty').value),
    }));
  }

  async function submitPurchase(event) {
    event.preventDefault();
    const lines = readPurchaseLines();
    const supplierRef = $('purchase-reference').value.trim();
    if (!lines.length) return adminMessage('Add at least one product to the bill.', true);
    for (const [index, line] of lines.entries()) {
      if (!Number.isInteger(line.productId) || line.productId < 1 || !Number.isInteger(line.qtyAdded) || line.qtyAdded < 1) {
        return adminMessage(lines.length === 1
          ? 'Choose a product and enter a positive whole-number quantity.'
          : `Line ${index + 1}: choose a product and enter a positive whole-number quantity.`, true);
      }
    }
    setBusy(true, 'add-purchase');
    try {
      const result = await request('/api/inventory/purchase', adminOptions({ method: 'POST', body: JSON.stringify({ lines, supplierRef }) }));
      $('purchase-reference').value = '';
      resetPurchaseLines();
      // Several products' stock moved, so pull the whole admin view back fresh.
      await loadAdminData();
      // ...and the active session's load-in screen, which shows warehouse stock too.
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
      adminMessage(result.lineCount === 1
        ? `Purchase posted. ${escapeHtml(result.purchases[0].product_name)} stock is now ${integer(result.purchases[0].warehouse_stock)}.`
        : `Bill posted — ${result.lineCount} products, ${integer(result.totalQty)} units inwarded.`);
      toast('Inventory inwarded.');
    } catch (error) { adminMessage(error.message, true); } finally { setBusy(false, 'add-purchase'); }
  }

  // ---- CSV bulk inwarding --------------------------------------------------
  // Reuses the exact same /api/inventory/purchase endpoint (and its 50-line
  // cap, one-transaction-or-none posting) as the manual multi-line form above
  // — this feature only builds that same { lines, supplierRef } payload from
  // an uploaded file instead of the on-screen rows, so every server-side
  // guarantee that already protects manual entry applies here unchanged.

  function csvField(value) { return `"${String(value ?? '').replaceAll('"', '""')}"`; }

  function downloadInwardTemplateCsv() {
    if (!state.products.length) return toast('Load the product list first.', 'error');
    const csv = [
      `${csvField('Bill Reference')},${csvField('')}`,
      `${csvField('Date')},${csvField(todayIso())}`,
      '',
      [csvField('Product ID'), csvField('Product Name'), csvField('Quantity'), csvField('Price')].join(','),
      ...state.products.map((p) => [csvField(p.id), csvField(p.name), csvField(''), csvField('')].join(',')),
    ].join('\n');
    downloadCsvBlob(csv, `inventory-inward-template-${todayIso()}.csv`);
    toast('Template downloaded — fill in quantities and upload it back here.');
  }

  // Minimal RFC4180-ish CSV reader: handles quoted fields, "" escaped quotes,
  // commas/newlines inside quotes, CRLF or LF line endings, a leading UTF-8
  // BOM (Excel adds one), and drops fully-blank rows (Excel often trails a
  // sheet with empty ones).
  function parseCsv(text) {
    let src = String(text ?? '');
    if (src.charCodeAt(0) === 0xFEFF) src = src.slice(1); // strip a leading UTF-8 BOM (Excel adds one)
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
        } else field += ch;
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field); field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(field); field = '';
        rows.push(row); row = [];
      } else {
        field += ch;
      }
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
  }

  // Validates an uploaded template against the CURRENT product list (not
  // whatever was true when the file was downloaded) and returns exactly the
  // shape /api/inventory/purchase expects, plus any non-blocking warnings to
  // show before the admin confirms. Throws with a specific, row-numbered
  // message for anything that would otherwise post the wrong thing.
  function parseInwardCsv(text) {
    const rows = parseCsv(text);
    let billRef = '';
    let billDate = '';
    let idx = 0;
    while (idx < rows.length) {
      const label = (rows[idx][0] || '').trim().toLowerCase();
      if (label === 'bill reference') { billRef = (rows[idx][1] || '').trim(); idx++; continue; }
      if (label === 'date') { billDate = (rows[idx][1] || '').trim(); idx++; continue; }
      break;
    }
    const header = (rows[idx] || []).map((c) => c.trim().toLowerCase());
    if (header[0] !== 'product id' || header[1] !== 'product name' || header[2] !== 'quantity') {
      throw new Error('This doesn’t look like the inventory template — expected a "Product ID, Product Name, Quantity" header row. Download a fresh template and fill that in.');
    }
    // The Price column is optional so an older downloaded template (from
    // before this column existed) still uploads fine — those files simply
    // never carry a price change.
    const hasPriceColumn = header[3] === 'price';
    const dataRows = rows.slice(idx + 1);
    if (!dataRows.length) throw new Error('No product rows found in this file.');

    const byId = new Map(state.products.map((p) => [Number(p.id), p]));
    const lines = [];
    const warnings = [];
    const seenCount = new Map();
    for (const [rowIdx, r] of dataRows.entries()) {
      const rawId = (r[0] || '').trim();
      const rawName = (r[1] || '').trim();
      const rawQty = (r[2] || '').trim();
      const rawPrice = hasPriceColumn ? (r[3] || '').trim() : '';
      if (!rawId && !rawQty && !rawPrice) continue;
      const productId = Number(rawId);
      if (!Number.isInteger(productId) || productId < 1) {
        throw new Error(`Row ${rowIdx + 1}: "${rawId}" is not a valid Product ID.`);
      }
      if (rawQty === '') {
        // Prices only update alongside a quantity on this bulk-purchase
        // upload (Rate & product master's "Save rate" is the place for a
        // price-only change) — flag it rather than silently dropping it.
        if (rawPrice !== '') {
          warnings.push(`Row ${rowIdx + 1} (Product ${productId}): a price was entered but Quantity is blank, so this line was skipped entirely — prices only update together with a quantity in this upload. Use Rate & product master to change a price with no stock movement.`);
        }
        continue; // nothing on this bill for this product
      }
      const qty = Number(rawQty);
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new Error(`Row ${rowIdx + 1} (Product ${productId}): Quantity must be a positive whole number — got "${rawQty}".`);
      }
      const product = byId.get(productId);
      if (!product) {
        throw new Error(`Row ${rowIdx + 1}: Product ID ${productId} was not found in the current product list. It may have been deleted or renumbered since this file was downloaded — download a fresh template and re-enter this line.`);
      }
      if (rawName && product.name.trim().toLowerCase() !== rawName.toLowerCase()) {
        warnings.push(`Row ${rowIdx + 1}: Product ID ${productId} is now "${product.name}", but the file says "${rawName}" — it may have been renamed or renumbered since download. Double-check this is the right product.`);
      }
      let unitPrice = null;
      if (rawPrice !== '') {
        const price = Number(rawPrice);
        if (!Number.isFinite(price) || price <= 0) {
          throw new Error(`Row ${rowIdx + 1} (Product ${productId}): Price must be a positive amount — got "${rawPrice}".`);
        }
        unitPrice = roundMoney(price);
      }
      lines.push({ productId, qtyAdded: qty, productName: product.name, unitPrice });
      seenCount.set(productId, (seenCount.get(productId) || 0) + 1);
    }
    if (!lines.length) throw new Error('No quantities were entered — fill in the Quantity column for at least one product.');
    if (lines.length > MAX_PURCHASE_LINES) {
      throw new Error(`A bill can hold at most ${MAX_PURCHASE_LINES} lines — this file has ${lines.length}. Split it across more than one bill.`);
    }
    for (const [pid, count] of seenCount) {
      if (count > 1) warnings.push(`Product ID ${pid} appears on ${count} separate rows — each will post as its own line item, same as listing a product twice on a paper bill.`);
    }
    return { lines, billRef, billDate, warnings };
  }

  let csvInwardParsed = null;

  function resetCsvInwardModal() {
    csvInwardParsed = null;
    if ($('csv-upload-input')) $('csv-upload-input').value = '';
    setHidden('csv-parse-error', true);
    setHidden('csv-preview', true);
    $('csv-preview-body').innerHTML = '';
    $('csv-preview-warnings').innerHTML = '';
    $('confirm-csv-inward').disabled = true;
  }

  function openCsvInwardModal() {
    resetCsvInwardModal();
    setHidden('csv-inward-modal', false);
  }

  function closeCsvInwardModal() {
    setHidden('csv-inward-modal', true);
    resetCsvInwardModal();
  }

  // Parse failures replace the preview (the file wasn't usable as-is); submit
  // failures leave it in place so a transient error can just be retried.
  function showCsvParseError(message) {
    $('csv-parse-error').textContent = message;
    setHidden('csv-parse-error', false);
    setHidden('csv-preview', true);
    $('confirm-csv-inward').disabled = true;
    csvInwardParsed = null;
  }

  function showCsvSubmitError(message) {
    $('csv-parse-error').textContent = message;
    setHidden('csv-parse-error', false);
  }

  function renderCsvPreview(parsed) {
    const totalUnits = parsed.lines.reduce((sum, line) => sum + line.qtyAdded, 0);
    const priceChanges = parsed.lines.filter((line) => line.unitPrice !== null).length;
    $('csv-preview-summary').textContent = `${parsed.lines.length} product line(s), ${integer(totalUnits)} unit(s) total`
      + (priceChanges ? `, ${integer(priceChanges)} price change(s)` : '')
      + (parsed.supplierRef ? ` · ${parsed.supplierRef}` : '') + '.';
    $('csv-preview-body').innerHTML = parsed.lines.map((line, index) =>
      `<tr><td>${index + 1}</td><td>${escapeHtml(line.productName)}</td><td>${integer(line.qtyAdded)}</td><td>${line.unitPrice !== null ? currency(line.unitPrice) : '—'}</td></tr>`,
    ).join('');
    const warnBox = $('csv-preview-warnings');
    warnBox.innerHTML = parsed.warnings.length
      ? `<div class="csv-warning-box"><b>Check before posting:</b><ul>${parsed.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>`
      : '';
    setHidden('csv-preview', false);
    setHidden('csv-parse-error', true);
    $('confirm-csv-inward').disabled = false;
  }

  function handleCsvFileSelected(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = parseInwardCsv(String(reader.result || ''));
        const supplierRef = [parsed.billRef, parsed.billDate].filter(Boolean).join(' · ');
        if (supplierRef.length > 120) {
          throw new Error('Bill Reference and Date together are too long (120 characters max) — shorten one of them in the file and re-upload.');
        }
        csvInwardParsed = { lines: parsed.lines, supplierRef, warnings: parsed.warnings };
        renderCsvPreview(csvInwardParsed);
      } catch (error) {
        showCsvParseError(error.message);
      }
    };
    reader.onerror = () => showCsvParseError('Could not read this file. Re-save it as CSV and try again.');
    reader.readAsText(file);
  }

  // ---- Bill upload (PDF / photo) --------------------------------------------
  // The bill is read on this device (OCR / PDF text) — nothing is uploaded and no API key is needed.
  // Matched lines land in the same preview the CSV import uses, so the admin reviews and posts as before.
  async function handleBillFileSelected(event) {
    const picked = event.target.files?.[0];
    event.target.value = '';
    if (!picked) return;
    const text = $('bill-scan-text');
    const label = text.textContent;
    const say = (t) => { text.textContent = t; };
    $('bill-scan-label').setAttribute('aria-busy', 'true');
    say('Getting ready…');
    try {
      const [{ readBillText }, { parseBill }] = await Promise.all([import('/bill-scan.js'), import('/bill-parse.js')]);
      const { text: raw, confidence } = await readBillText(picked, (status, p) =>
        say(status === 'recognizing text' ? `Reading the bill… ${Math.round(p * 100)}%`
          : status === 'orienting' ? "Checking the photo's direction…"
          : 'Loading the reader… the first time takes a moment.'));
      const result = parseBill(raw, state.products.map((p) => p.name));
      if (confidence !== null && confidence < 70) {
        result.warnings.unshift('This photo is hard to read (small, blurry or too dense), so quantities may be wrong or missing. A PDF of the bill, or a closer straight-on photo, reads much better.');
      }
      const byName = new Map(state.products.map((p) => [p.name.trim().toLowerCase(), p]));
      const warnings = [...result.warnings];
      const lines = [];
      for (const l of result.lines) {
        const product = l.productName ? byName.get(l.productName.trim().toLowerCase()) : null;
        if (!product) {
          warnings.push(`"${l.billText}" (qty ${l.quantity}) didn't match any product, so it is NOT in the list below. Add the product first, or post this line by hand.`);
          continue;
        }
        if (l.note) warnings.push(`${product.name}: ${l.note}`);
        lines.push({ productId: Number(product.id), qtyAdded: l.quantity, productName: product.name, unitPrice: null });
      }
      if (!lines.length) {
        showCsvParseError(['No usable product lines were found on this bill.', ...warnings].join(' '));
        return;
      }
      if (lines.length > MAX_PURCHASE_LINES) {
        showCsvParseError(`A bill can hold at most ${MAX_PURCHASE_LINES} lines — this one has ${lines.length}. Split it across more than one bill.`);
        return;
      }
      if (result.invoiceNumber) {
        const inv = result.invoiceNumber.toLowerCase();
        const dup = state.purchases.find((p) => String(p.supplier_ref || '').toLowerCase().includes(inv));
        if (dup) warnings.unshift(`This bill number looks already inwarded: ${dup.supplier_ref}. Check before posting it again.`);
      }
      warnings.push('Scanned text can have mistakes — compare every product and quantity with the bill.');
      const supplierRef = [result.invoiceNumber, result.invoiceDate].filter(Boolean).join(' · ');
      csvInwardParsed = { lines, supplierRef, warnings };
      renderCsvPreview(csvInwardParsed);
    } catch (error) {
      showCsvParseError(error.message || 'Could not read this bill.');
    } finally {
      say(label);
      $('bill-scan-label').removeAttribute('aria-busy');
    }
  }

  async function confirmCsvInward() {
    if (!csvInwardParsed || !csvInwardParsed.lines.length) return;
    const btn = $('confirm-csv-inward');
    btn.disabled = true;
    try {
      const payload = {
        lines: csvInwardParsed.lines.map(({ productId, qtyAdded, unitPrice }) => ({ productId, qtyAdded, unitPrice })),
        supplierRef: csvInwardParsed.supplierRef,
      };
      const result = await request('/api/inventory/purchase', adminOptions({ method: 'POST', body: JSON.stringify(payload) }));
      closeCsvInwardModal();
      await loadAdminData();
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
      const priceChanges = csvInwardParsed.lines.filter((line) => line.unitPrice !== null).length;
      adminMessage(result.lineCount === 1
        ? `Purchase posted. ${escapeHtml(result.purchases[0].product_name)} stock is now ${integer(result.purchases[0].warehouse_stock)}.`
        : `Bill posted — ${result.lineCount} products, ${integer(result.totalQty)} units inwarded${priceChanges ? `, ${integer(priceChanges)} price(s) updated` : ''}.`);
      toast('Inventory inwarded from CSV.');
    } catch (error) {
      showCsvSubmitError(error.message);
      btn.disabled = false;
    }
  }

  // ---- CSV bulk rate update -------------------------------------------------
  // Narrow format: one row per product with its current rate for reference and
  // a New Rate column the admin fills in only for products that changed. Posts
  // to /api/products/bulk-rate, which never touches warehouse_stock.
  const MAX_RATE_LINES = 50;

  function downloadRateTemplateCsv() {
    if (!state.products.length) return toast('Load the product list first.', 'error');
    const csv = [
      [csvField('Product ID'), csvField('Product Name'), csvField('Current Rate'), csvField('New Rate')].join(','),
      ...state.products.map((p) => [csvField(p.id), csvField(p.name), csvField(p.unit_price), csvField('')].join(',')),
    ].join('\n');
    downloadCsvBlob(csv, `rate-update-template-${todayIso()}.csv`);
    toast('Template downloaded — fill in new rates and upload it back here.');
  }

  // Validates an uploaded template against the CURRENT product list. Rows left
  // blank in New Rate, or whose New Rate already matches the current rate, are
  // skipped (not applied, not an error) — only rows that actually change
  // something come back in `lines`.
  function parseRateCsv(text) {
    const rows = parseCsv(text);
    if (!rows.length) throw new Error('No rows found in this file.');
    const header = (rows[0] || []).map((c) => c.trim().toLowerCase());
    if (header[0] !== 'product id' || header[1] !== 'product name' || header[2] !== 'current rate' || header[3] !== 'new rate') {
      throw new Error('This doesn’t look like the rate template — expected a "Product ID, Product Name, Current Rate, New Rate" header row. Download a fresh template and fill that in.');
    }
    const dataRows = rows.slice(1);
    if (!dataRows.length) throw new Error('No product rows found in this file.');

    const byId = new Map(state.products.map((p) => [Number(p.id), p]));
    const lines = [];
    const warnings = [];
    const seenCount = new Map();
    let skippedUnchanged = 0;
    for (const [rowIdx, r] of dataRows.entries()) {
      const rawId = (r[0] || '').trim();
      const rawName = (r[1] || '').trim();
      const rawNewRate = (r[3] || '').trim();
      if (!rawId && !rawNewRate) continue;
      const productId = Number(rawId);
      if (!Number.isInteger(productId) || productId < 1) {
        throw new Error(`Row ${rowIdx + 1}: "${rawId}" is not a valid Product ID.`);
      }
      if (rawNewRate === '') continue; // nothing to change on this row
      const product = byId.get(productId);
      if (!product) {
        throw new Error(`Row ${rowIdx + 1}: Product ID ${productId} was not found in the current product list. It may have been deleted or renumbered since this file was downloaded — download a fresh template and re-enter this line.`);
      }
      if (rawName && product.name.trim().toLowerCase() !== rawName.toLowerCase()) {
        warnings.push(`Row ${rowIdx + 1}: Product ID ${productId} is now "${product.name}", but the file says "${rawName}" — it may have been renamed or renumbered since download. Double-check this is the right product.`);
      }
      const newRate = Number(rawNewRate);
      if (!Number.isFinite(newRate) || newRate <= 0) {
        throw new Error(`Row ${rowIdx + 1} (Product ${productId}): New Rate must be a positive amount — got "${rawNewRate}".`);
      }
      const rounded = roundMoney(newRate);
      if (rounded === roundMoney(product.unit_price)) {
        skippedUnchanged++;
        continue;
      }
      lines.push({ productId, productName: product.name, oldPrice: Number(product.unit_price), newPrice: rounded });
      seenCount.set(productId, (seenCount.get(productId) || 0) + 1);
    }
    if (!lines.length) {
      throw new Error(skippedUnchanged
        ? 'No rate changes to apply — every filled-in row already matches the current rate.'
        : 'No new rates were entered — fill in the New Rate column for at least one product.');
    }
    if (lines.length > MAX_RATE_LINES) {
      throw new Error(`A rate update can hold at most ${MAX_RATE_LINES} lines — this file has ${lines.length}. Split it across more than one upload.`);
    }
    for (const [pid, count] of seenCount) {
      if (count > 1) warnings.push(`Product ID ${pid} appears on more than one row — the last one in the file wins.`);
    }
    if (skippedUnchanged) {
      warnings.push(`${skippedUnchanged} row(s) already matched the current rate and were left unchanged.`);
    }
    return { lines, warnings };
  }

  let csvRateParsed = null;

  function resetCsvRateModal() {
    csvRateParsed = null;
    if ($('csv-rate-upload-input')) $('csv-rate-upload-input').value = '';
    setHidden('csv-rate-parse-error', true);
    setHidden('csv-rate-preview', true);
    $('csv-rate-preview-body').innerHTML = '';
    $('csv-rate-preview-warnings').innerHTML = '';
    $('confirm-csv-rate').disabled = true;
  }

  function openCsvRateModal() {
    resetCsvRateModal();
    setHidden('csv-rate-modal', false);
  }

  function closeCsvRateModal() {
    setHidden('csv-rate-modal', true);
    resetCsvRateModal();
  }

  function showCsvRateParseError(message) {
    $('csv-rate-parse-error').textContent = message;
    setHidden('csv-rate-parse-error', false);
    setHidden('csv-rate-preview', true);
    $('confirm-csv-rate').disabled = true;
    csvRateParsed = null;
  }

  function showCsvRateSubmitError(message) {
    $('csv-rate-parse-error').textContent = message;
    setHidden('csv-rate-parse-error', false);
  }

  function renderCsvRatePreview(parsed) {
    $('csv-rate-preview-summary').textContent = `${parsed.lines.length} rate change(s).`;
    $('csv-rate-preview-body').innerHTML = parsed.lines.map((line) =>
      `<tr><td>${escapeHtml(line.productName)}</td><td>${currency(line.oldPrice)}</td><td>${currency(line.newPrice)}</td></tr>`,
    ).join('');
    const warnBox = $('csv-rate-preview-warnings');
    warnBox.innerHTML = parsed.warnings.length
      ? `<div class="csv-warning-box"><b>Check before applying:</b><ul>${parsed.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>`
      : '';
    setHidden('csv-rate-preview', false);
    setHidden('csv-rate-parse-error', true);
    $('confirm-csv-rate').disabled = false;
  }

  function handleCsvRateFileSelected(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        csvRateParsed = parseRateCsv(String(reader.result || ''));
        renderCsvRatePreview(csvRateParsed);
      } catch (error) {
        showCsvRateParseError(error.message);
      }
    };
    reader.onerror = () => showCsvRateParseError('Could not read this file. Re-save it as CSV and try again.');
    reader.readAsText(file);
  }

  async function confirmCsvRate() {
    if (!csvRateParsed || !csvRateParsed.lines.length) return;
    const btn = $('confirm-csv-rate');
    btn.disabled = true;
    try {
      const payload = { lines: csvRateParsed.lines.map(({ productId, newPrice }) => ({ productId, unitPrice: newPrice })) };
      const result = await request('/api/products/bulk-rate', adminOptions({ method: 'POST', body: JSON.stringify(payload) }));
      closeCsvRateModal();
      await loadAdminData();
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
      adminMessage(`${integer(result.updatedCount)} product rate(s) updated.`);
      toast('Rates updated from CSV.');
    } catch (error) {
      showCsvRateSubmitError(error.message);
      btn.disabled = false;
    }
  }

  // ---- CSV bulk warehouse-stock correction ----------------------------------
  // Same narrow-template pattern as the rate CSV above: one row per product
  // with its current stock for reference and a New Stock column the admin
  // fills in only for products that need correcting. Every row is applied as
  // an absolute count (never a ± delta), so posts to /api/products/bulk-stock
  // can't produce a surprising cumulative result from stacked rows.
  const MAX_STOCK_LINES = 50;

  function downloadStockTemplateCsv() {
    if (!state.products.length) return toast('Load the product list first.', 'error');
    const csv = [
      [csvField('Product ID'), csvField('Product Name'), csvField('Current Stock'), csvField('New Stock'), csvField('Reason')].join(','),
      ...state.products.map((p) => [csvField(p.id), csvField(p.name), csvField(p.warehouse_stock), csvField(''), csvField('')].join(',')),
    ].join('\n');
    downloadCsvBlob(csv, `stock-update-template-${todayIso()}.csv`);
    toast('Template downloaded — fill in new stock counts and upload it back here.');
  }

  // Validates an uploaded template against the CURRENT product list. Rows left
  // blank in New Stock, or whose New Stock already matches the current count,
  // are skipped (not applied, not an error) — only rows that actually change
  // something come back in `lines`.
  function parseStockCsv(text) {
    const rows = parseCsv(text);
    if (!rows.length) throw new Error('No rows found in this file.');
    const header = (rows[0] || []).map((c) => c.trim().toLowerCase());
    if (header[0] !== 'product id' || header[1] !== 'product name' || header[2] !== 'current stock' || header[3] !== 'new stock') {
      throw new Error('This doesn’t look like the stock template — expected a "Product ID, Product Name, Current Stock, New Stock" header row. Download a fresh template and fill that in.');
    }
    const dataRows = rows.slice(1);
    if (!dataRows.length) throw new Error('No product rows found in this file.');

    const byId = new Map(state.products.map((p) => [Number(p.id), p]));
    const lines = [];
    const warnings = [];
    const seenCount = new Map();
    let skippedUnchanged = 0;
    for (const [rowIdx, r] of dataRows.entries()) {
      const rawId = (r[0] || '').trim();
      const rawName = (r[1] || '').trim();
      const rawNewStock = (r[3] || '').trim();
      const rawReason = (r[4] || '').trim();
      if (!rawId && !rawNewStock) continue;
      const productId = Number(rawId);
      if (!Number.isInteger(productId) || productId < 1) {
        throw new Error(`Row ${rowIdx + 1}: "${rawId}" is not a valid Product ID.`);
      }
      if (rawNewStock === '') continue; // nothing to change on this row
      const product = byId.get(productId);
      if (!product) {
        throw new Error(`Row ${rowIdx + 1}: Product ID ${productId} was not found in the current product list. It may have been deleted or renumbered since this file was downloaded — download a fresh template and re-enter this line.`);
      }
      if (rawName && product.name.trim().toLowerCase() !== rawName.toLowerCase()) {
        warnings.push(`Row ${rowIdx + 1}: Product ID ${productId} is now "${product.name}", but the file says "${rawName}" — it may have been renamed or renumbered since download. Double-check this is the right product.`);
      }
      const newStock = Number(rawNewStock);
      if (!Number.isInteger(newStock) || newStock < 0) {
        throw new Error(`Row ${rowIdx + 1} (Product ${productId}): New Stock must be a non-negative whole number — got "${rawNewStock}".`);
      }
      if (newStock === Number(product.warehouse_stock)) {
        skippedUnchanged++;
        continue;
      }
      lines.push({ productId, productName: product.name, oldStock: Number(product.warehouse_stock), newStock, reason: rawReason });
      seenCount.set(productId, (seenCount.get(productId) || 0) + 1);
    }
    if (!lines.length) {
      throw new Error(skippedUnchanged
        ? 'No stock changes to apply — every filled-in row already matches the current count.'
        : 'No new stock counts were entered — fill in the New Stock column for at least one product.');
    }
    if (lines.length > MAX_STOCK_LINES) {
      throw new Error(`A stock update can hold at most ${MAX_STOCK_LINES} lines — this file has ${lines.length}. Split it across more than one upload.`);
    }
    for (const [pid, count] of seenCount) {
      if (count > 1) warnings.push(`Product ID ${pid} appears on more than one row — the last one in the file wins.`);
    }
    if (skippedUnchanged) {
      warnings.push(`${skippedUnchanged} row(s) already matched the current stock count and were left unchanged.`);
    }
    return { lines, warnings };
  }

  let csvStockParsed = null;

  function resetCsvStockModal() {
    csvStockParsed = null;
    if ($('csv-stock-upload-input')) $('csv-stock-upload-input').value = '';
    setHidden('csv-stock-parse-error', true);
    setHidden('csv-stock-preview', true);
    $('csv-stock-preview-body').innerHTML = '';
    $('csv-stock-preview-warnings').innerHTML = '';
    $('confirm-csv-stock').disabled = true;
  }

  function openCsvStockModal() {
    resetCsvStockModal();
    setHidden('csv-stock-modal', false);
  }

  function closeCsvStockModal() {
    setHidden('csv-stock-modal', true);
    resetCsvStockModal();
  }

  function showCsvStockParseError(message) {
    $('csv-stock-parse-error').textContent = message;
    setHidden('csv-stock-parse-error', false);
    setHidden('csv-stock-preview', true);
    $('confirm-csv-stock').disabled = true;
    csvStockParsed = null;
  }

  function showCsvStockSubmitError(message) {
    $('csv-stock-parse-error').textContent = message;
    setHidden('csv-stock-parse-error', false);
  }

  function renderCsvStockPreview(parsed) {
    $('csv-stock-preview-summary').textContent = `${parsed.lines.length} stock change(s).`;
    $('csv-stock-preview-body').innerHTML = parsed.lines.map((line) =>
      `<tr><td>${escapeHtml(line.productName)}</td><td>${integer(line.oldStock)}</td><td>${integer(line.newStock)}</td><td>${escapeHtml(line.reason || '—')}</td></tr>`,
    ).join('');
    const warnBox = $('csv-stock-preview-warnings');
    warnBox.innerHTML = parsed.warnings.length
      ? `<div class="csv-warning-box"><b>Check before applying:</b><ul>${parsed.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>`
      : '';
    setHidden('csv-stock-preview', false);
    setHidden('csv-stock-parse-error', true);
    $('confirm-csv-stock').disabled = false;
  }

  function handleCsvStockFileSelected(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        csvStockParsed = parseStockCsv(String(reader.result || ''));
        renderCsvStockPreview(csvStockParsed);
      } catch (error) {
        showCsvStockParseError(error.message);
      }
    };
    reader.onerror = () => showCsvStockParseError('Could not read this file. Re-save it as CSV and try again.');
    reader.readAsText(file);
  }

  async function confirmCsvStock() {
    if (!csvStockParsed || !csvStockParsed.lines.length) return;
    const btn = $('confirm-csv-stock');
    btn.disabled = true;
    try {
      const payload = { lines: csvStockParsed.lines.map(({ productId, newStock, reason }) => ({ productId, value: newStock, reason })) };
      const result = await request('/api/products/bulk-stock', adminOptions({ method: 'POST', body: JSON.stringify(payload) }));
      closeCsvStockModal();
      await loadAdminData();
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
      adminMessage(`${integer(result.updatedCount)} product stock count(s) updated.`);
      toast('Warehouse stock updated from CSV.');
    } catch (error) {
      showCsvStockSubmitError(error.message);
      btn.disabled = false;
    }
  }

  // ---- CSV bulk buyer onboarding -------------------------------------------
  // Wide format: one row per buyer, one column per product (opening balance
  // and product quantities become that buyer's day-zero stock on hand). Posts
  // to /api/profiles/bulk, which models "stock on hand" as a SETTLED session
  // dated today — see the server-side comment for why that's the right shape.

  const MAX_BULK_PROFILES = 100;

  function downloadBulkProfileTemplateCsv() {
    if (!state.products.length) return toast('Load the product list first.', 'error');
    const header = ['Buyer Name', 'Previous Balance', ...state.products.map((p) => `${p.id}: ${p.name}`)];
    downloadCsvBlob(header.map(csvField).join(','), `buyer-bulk-upload-template-${todayIso()}.csv`);
    toast('Template downloaded — fill in buyers and upload it back here.');
  }

  // Validates an uploaded template against the CURRENT product list (columns
  // are matched by the numeric id before the colon in each header, so a
  // product rename since download still works). Throws with a specific,
  // row-numbered message for anything that would otherwise post the wrong
  // thing; non-fatal issues (a renamed/deleted product column, a name that
  // collides with an existing buyer, duplicate rows) come back as warnings.
  function parseBulkProfileCsv(text) {
    const rows = parseCsv(text);
    if (!rows.length) throw new Error('This file is empty.');
    const header = rows[0].map((c) => c.trim());
    if (header[0]?.toLowerCase() !== 'buyer name' || header[1]?.toLowerCase() !== 'previous balance') {
      throw new Error('This doesn’t look like the buyer template — expected "Buyer Name, Previous Balance, …" as the header row. Download a fresh template and fill that in.');
    }

    const byId = new Map(state.products.map((p) => [Number(p.id), p]));
    const warnings = [];
    const columnProducts = [];
    for (let col = 2; col < header.length; col++) {
      const raw = header[col].trim();
      const match = raw.match(/^(\d+)\s*:/);
      const product = match ? byId.get(Number(match[1])) : null;
      if (!product) {
        if (raw) warnings.push(`Column "${raw}" doesn't match a current product — it was ignored. Download a fresh template if products changed since this file was made.`);
        columnProducts.push(null);
        continue;
      }
      columnProducts.push({ productId: product.id, product });
    }

    const dataRows = rows.slice(1);
    if (!dataRows.length) throw new Error('No buyer rows found in this file.');
    if (dataRows.length > MAX_BULK_PROFILES) {
      throw new Error(`A bulk upload can hold at most ${MAX_BULK_PROFILES} buyers — this file has ${dataRows.length}. Split it across more than one upload.`);
    }

    const existingNames = new Set(state.profiles.map((p) => p.name.trim().toLowerCase()));
    const seenNames = new Map();
    const buyers = [];
    for (const [rowIdx, r] of dataRows.entries()) {
      const fileRow = rowIdx + 2; // +1 for the header, +1 for 1-based display
      const name = (r[0] || '').trim();
      const rawBalance = (r[1] || '').trim();
      if (!name) throw new Error(`Row ${fileRow}: a buyer name is required.`);
      if (name.length > 120) throw new Error(`Row ${fileRow}: buyer name is too long (120 characters max).`);
      const currentBalance = rawBalance === '' ? 0 : Number(rawBalance);
      if (!Number.isFinite(currentBalance) || currentBalance < 0) {
        throw new Error(`Row ${fileRow} (${name}): Previous Balance must be zero or greater — got "${rawBalance}".`);
      }
      const stock = [];
      let totalUnits = 0;
      columnProducts.forEach((entry, i) => {
        if (!entry) return;
        const raw = (r[i + 2] || '').trim();
        if (raw === '') return;
        const qty = Number(raw);
        if (!Number.isInteger(qty) || qty < 0) {
          throw new Error(`Row ${fileRow} (${name}), ${entry.product.name}: quantity must be a whole number zero or greater — got "${raw}".`);
        }
        if (qty === 0) return;
        stock.push({ productId: entry.productId, qty });
        totalUnits += qty;
      });
      const nameKey = name.toLowerCase();
      const seen = seenNames.get(nameKey);
      seenNames.set(nameKey, { name, count: (seen?.count || 0) + 1 });
      if (existingNames.has(nameKey)) {
        warnings.push(`Row ${fileRow}: "${name}" matches an existing buyer profile — this will create a separate, duplicate profile.`);
      }
      buyers.push({ name, currentBalance, stock, totalUnits });
    }
    for (const { name, count } of seenNames.values()) {
      if (count > 1) warnings.push(`"${name}" appears on ${count} separate rows — each will create its own buyer profile.`);
    }
    return { buyers, warnings };
  }

  let bulkProfileParsed = null;

  function resetBulkProfileModal() {
    bulkProfileParsed = null;
    if ($('bulk-profile-upload-input')) $('bulk-profile-upload-input').value = '';
    setHidden('bulk-profile-parse-error', true);
    setHidden('bulk-profile-preview', true);
    $('bulk-profile-preview-body').innerHTML = '';
    $('bulk-profile-preview-warnings').innerHTML = '';
    $('confirm-bulk-profile').disabled = true;
  }

  function openBulkProfileModal() {
    resetBulkProfileModal();
    setHidden('bulk-profile-modal', false);
  }

  function closeBulkProfileModal() {
    setHidden('bulk-profile-modal', true);
    resetBulkProfileModal();
  }

  function showBulkProfileParseError(message) {
    $('bulk-profile-parse-error').textContent = message;
    setHidden('bulk-profile-parse-error', false);
    setHidden('bulk-profile-preview', true);
    $('confirm-bulk-profile').disabled = true;
    bulkProfileParsed = null;
  }

  function showBulkProfileSubmitError(message) {
    $('bulk-profile-parse-error').textContent = message;
    setHidden('bulk-profile-parse-error', false);
  }

  function renderBulkProfilePreview(parsed) {
    const totalUnits = parsed.buyers.reduce((sum, b) => sum + b.totalUnits, 0);
    $('bulk-profile-preview-summary').textContent =
      `${parsed.buyers.length} buyer(s), ${integer(totalUnits)} unit(s) of stock on hand total.`;
    $('bulk-profile-preview-body').innerHTML = parsed.buyers.map((b) =>
      `<tr><td>${escapeHtml(b.name)}</td><td>${currency(b.currentBalance)}</td><td>${b.stock.length ? `${integer(b.stock.length)} product(s)` : '—'}</td><td>${integer(b.totalUnits)}</td></tr>`,
    ).join('');
    const warnBox = $('bulk-profile-preview-warnings');
    warnBox.innerHTML = parsed.warnings.length
      ? `<div class="csv-warning-box"><b>Check before posting:</b><ul>${parsed.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>`
      : '';
    setHidden('bulk-profile-preview', false);
    setHidden('bulk-profile-parse-error', true);
    $('confirm-bulk-profile').disabled = false;
  }

  function handleBulkProfileFileSelected(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = parseBulkProfileCsv(String(reader.result || ''));
        bulkProfileParsed = parsed;
        renderBulkProfilePreview(parsed);
      } catch (error) {
        showBulkProfileParseError(error.message);
      }
    };
    reader.onerror = () => showBulkProfileParseError('Could not read this file. Re-save it as CSV and try again.');
    reader.readAsText(file);
  }

  async function confirmBulkProfile() {
    if (!bulkProfileParsed || !bulkProfileParsed.buyers.length) return;
    const btn = $('confirm-bulk-profile');
    btn.disabled = true;
    try {
      const payload = {
        profiles: bulkProfileParsed.buyers.map(({ name, currentBalance, stock }) => ({
          name, currentBalance,
          stock: stock.map(({ productId, qty }) => ({ productId, qty })),
        })),
      };
      const result = await request('/api/profiles/bulk', adminOptions({ method: 'POST', body: JSON.stringify(payload) }));
      closeBulkProfileModal();
      await loadProfiles();
      adminMessage(`${result.count} buyer profile${result.count === 1 ? '' : 's'} added.`);
      toast('Buyers added from CSV.');
    } catch (error) {
      showBulkProfileSubmitError(error.message);
      btn.disabled = false;
    }
  }

  function openAdminAuth() {
    $('admin-auth-form').reset();
    setHidden('admin-auth-error', true);
    setHidden('admin-auth-modal', false);
    window.setTimeout(() => $('admin-password-input').focus(), 40);
  }
  function closeAdminAuth() {
    setHidden('admin-auth-modal', true);
    // Ensure dropdown stays on current (non-Admin) role
    $('role-select').value = state.role;
  }
  async function submitAdminAuth(event) {
    event.preventDefault();
    const password = $('admin-password-input').value;
    const btn = $('submit-admin-auth');
    btn.disabled = true;
    btn.textContent = 'Verifying…';
    setHidden('admin-auth-error', true);
    try {
      // Re-authenticate against the real login endpoint so the signed session
      // cookie's role actually becomes admin — the backend gates admin-only
      // writes on that cookie, not on anything the client can set itself.
      const res = await request('/api/login', { method: 'POST', body: JSON.stringify({ password }) });
      if (res.role !== 'admin') throw new Error('Not an admin password.');
      applyRole(res.role);
      setHidden('admin-auth-modal', true);
      renderPayments();
      render();
      loadAdminData();
      toast('Admin access granted.');
    } catch (_) {
      setHidden('admin-auth-error', false);
      $('admin-password-input').value = '';
      $('admin-password-input').focus();
    } finally {
      btn.disabled = false;
      btn.textContent = 'Unlock admin';
    }
  }

  function openPayment() {
    if (!state.session || state.session.status === 'SETTLED') return;
    $('payment-form').reset();
    $('payment-date').value = todayIso();
    $('payment-cheques-list').innerHTML = '';
    $('payment-vouchers-list').innerHTML = '';
    $('payment-transfers-list').innerHTML = '';
    $('payment-commission-list').innerHTML = '';
    state.commissionRates = [];
    // Refetch rates fresh each time the modal opens, rather than carrying a
    // stale cache (or a stale failure) across separate payment entries.
    state.packRates = [];
    $('payment-method-claims').hidden = state.role !== 'Admin';
    togglePaymentMethodFields();
    setHidden('payment-modal', false);
    window.setTimeout(() => $('payment-amount').focus(), 40);
  }
  function closePayment() { setHidden('payment-modal', true); }

  // ---- Set commission and discount ----------------------------------------
  const isCommissionMethod = (method) => method === 'COMMISSION' || method === 'DISCOUNT';
  // These three are entered as product + packets rows.
  const isRowMethod = (method) => isCommissionMethod(method) || method === 'EMPTY_PACKETS';

  async function showCommissionRows(method) {
    const discount = method === 'DISCOUNT';
    const packs = method === 'EMPTY_PACKETS';
    $('payment-commission-title').textContent = packs ? 'Empty packets collected' : (discount ? 'Discount' : 'Set commission');
    $('payment-commission-hint').textContent = discount && state.role !== 'Admin'
      ? 'The payment is reduced only after Admin approves. Do not repeat a discount already given by a scheme price.'
      : '';
    $('payment-commission-list').innerHTML = '';
    updateCommissionTotal();
    try {
      if (packs && !state.packRates.length) state.packRates = (await request('/api/empty-packs/rates')).types;
      if (!packs && !state.commissionRates.length) state.commissionRates = await request('/api/commissions/rates');
    } catch (error) { return toast(error.message, 'error'); }
    // The method may have been changed while the rates were loading.
    if ($('payment-method').value !== method || $('payment-commission-list').children.length) return;
    if (packs && !state.packRates.length) {
      $('payment-commission-hint').textContent = 'No product has the empty packet scheme switched on. Admin can switch it on under Empty pack scheme.';
      return;
    }
    addCommissionRow();
  }

  function addCommissionRow() {
    const method = $('payment-method').value;
    const discount = method === 'DISCOUNT';
    const rates = method === 'EMPTY_PACKETS'
      ? state.packRates
      : state.commissionRates.filter((r) => discount || Number(r.rate) > 0);
    if (!rates.length) return;
    const row = document.createElement('div');
    row.className = 'transfer-row commission-row';
    row.innerHTML = `
      <label class="transfer-field"><span>Product</span><select class="commission-product"><option value="">Choose…</option>${rates.map((r) => `<option value="${escapeHtml(r.id)}" data-rate="${Number(r.rate || 0)}">${escapeHtml(r.name)}</option>`).join('')}</select></label>
      <label class="transfer-field"><span>Packets</span><input type="number" class="commission-packets" min="1" step="1" inputmode="numeric" /></label>
      <label class="transfer-field"><span>${discount ? '₹ less a packet' : '₹ a packet'}</span><input type="number" class="commission-rate" min="0.01" step="0.01" ${discount ? '' : 'readonly tabindex="-1"'} /></label>
      <button type="button" class="transfer-row-delete" aria-label="Remove product"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14m-9 4v6m4-6v6M9 7V4h6v3m-8 0 1 13h8l1-13"/></svg></button>`;
    $('payment-commission-list').appendChild(row);
    updateCommissionTotal();
  }

  function commissionLines() {
    return Array.from(document.querySelectorAll('#payment-commission-list .commission-row')).map((row) => ({
      rateId: Number(row.querySelector('.commission-product').value),
      packets: Number(row.querySelector('.commission-packets').value),
      rate: Number(row.querySelector('.commission-rate').value),
    }));
  }

  function updateCommissionTotal() {
    const total = roundMoney(commissionLines().reduce((sum, l) => sum + roundMoney((l.packets || 0) * (l.rate || 0)), 0));
    $('payment-commission-total').textContent = currency(total);
    if (isRowMethod($('payment-method').value)) $('payment-amount').value = total > 0 ? total.toFixed(2) : '';
  }

  async function submitCommission(method) {
    const lines = commissionLines().filter((l) => l.rateId || l.packets);
    if (!lines.length || lines.some((l) => !l.rateId || !Number.isInteger(l.packets) || l.packets < 1 || !(l.rate > 0))) {
      return toast(method === 'DISCOUNT' ? 'Choose a product, packets and ₹ less on every line.' : 'Choose a product and packets on every line.', 'error');
    }
    setBusy(true);
    try {
      const result = await request('/api/commissions', { method: 'POST', body: JSON.stringify({ dsrId: Number(state.session.id), kind: method, note: $('payment-label').value.trim(), lines }) });
      closePayment();
      toast(result.waiting ? 'Sent to Admin for approval.' : 'Payment added to this route.');
      hydratePayload(await request(`/api/dsr/active/${encodeURIComponent(state.selectedBuyerId)}`));
      render();
    } catch (error) { toast(error.message, 'error'); } finally { setBusy(false); }
  }

  // ---- Admin: discounts waiting for approval, and the rate list -----------
  function renderWaiting() {
    const count = state.role === 'Admin' ? state.waiting.length : 0;
    if ($('nav-waiting-count')) { $('nav-waiting-count').textContent = count; $('nav-waiting-count').hidden = !count; }
    if (!$('pr-waiting-body')) return;
    setHidden('pr-waiting-empty', state.waiting.length > 0);
    setHidden('pr-waiting-table', !state.waiting.length);
    $('pr-waiting-body').innerHTML = state.waiting.map((w) => `<tr>
      <td class="stock-quiet">${dateLabel(w.created_at)} · ${timeLabel(w.created_at)}<br>${escapeHtml(w.created_by)}</td>
      <td>${escapeHtml(w.buyer_name)}</td>
      <td>${escapeHtml(w.product_name)}</td>
      <td class="stock-quiet">${integer(w.packets)}</td>
      <td class="stock-quiet">${currency(w.rate)}</td>
      <td class="price">${currency(w.amount)}</td>
      <td class="stock-quiet">${escapeHtml(w.note || '—')}</td>
      <td><div class="commission-actions">
        <button class="button button-primary compact-button" type="button" data-decide="approve" data-entry="${escapeHtml(w.id)}">Approve</button>
        <button class="button button-quiet compact-button" type="button" data-decide="reject" data-entry="${escapeHtml(w.id)}">Reject</button>
      </div></td>
    </tr>`).join('');
  }

  async function loadWaiting() {
    if (state.role !== 'Admin') { state.waiting = []; return renderWaiting(); }
    try { state.waiting = await request('/api/commissions/waiting'); renderWaiting(); }
    catch (error) { adminMessage(error.message, true); }
  }

  async function decideDiscount(button) {
    const entry = state.waiting.find((w) => String(w.id) === button.dataset.entry);
    if (!entry) return;
    const approve = button.dataset.decide === 'approve';
    if (!window.confirm(`${approve ? 'Approve' : 'Reject'} ${currency(entry.amount)} discount for ${entry.buyer_name}?`)) return;
    button.disabled = true;
    try {
      await request(`/api/commissions/${encodeURIComponent(entry.id)}/${approve ? 'approve' : 'reject'}`, { method: 'POST' });
      adminMessage(approve ? 'Discount approved. Payment reduced.' : 'Discount rejected.');
      if (state.selectedBuyerId) hydratePayload(await request(`/api/dsr/active/${encodeURIComponent(state.selectedBuyerId)}`));
      // An approval can change a settled route and the balances after it.
      if (approve) {
        state.settlementData = null;
        const { profiles } = await request('/api/profiles');
        if (Array.isArray(profiles)) state.profiles = profiles;
        loadPaymentsReport();
      }
      render();
    } catch (error) { adminMessage(error.message, true); }
    loadWaiting();
  }

  async function loadCommissionRates() {
    if (!$('pr-rates-body')) return;
    try {
      const rates = await request('/api/commissions/rates');
      $('pr-rates-body').innerHTML = rates.map((r) => `<tr>
        <td>${escapeHtml(r.name)}</td>
        <td><div class="inline-rate"><span>₹</span><input class="admin-number-input" type="number" min="0" step="0.01" value="${r.rate === null ? '' : Number(r.rate)}" data-rate-input="${escapeHtml(r.id)}" aria-label="Commission for ${escapeHtml(r.name)}" /></div></td>
        <td><button class="button button-quiet compact-button" type="button" data-save-rate="${escapeHtml(r.id)}">Save</button></td>
      </tr>`).join('');
    } catch (error) { adminMessage(error.message, true); }
  }

  async function saveCommissionRate(id) {
    const raw = document.querySelector(`[data-rate-input="${CSS.escape(id)}"]`).value;
    if (raw !== '' && !(Number(raw) >= 0)) return adminMessage('Enter a rate of zero or more, or leave it blank.', true);
    try {
      await request(`/api/commissions/rates/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ rate: raw === '' ? '' : Number(raw) }) });
      adminMessage('Commission rate saved.');
    } catch (error) { adminMessage(error.message, true); }
  }

  function addChequeRow() {
    const row = document.createElement('div');
    row.className = 'cheque-row';
    row.innerHTML = `
      <label class="cheque-field"><span>Serial no.</span><input type="text" class="cheque-serial" maxlength="40" placeholder="e.g. 004512" /></label>
      <label class="cheque-field"><span>Date</span><input type="date" class="cheque-date" /></label>
      <label class="cheque-field"><span>Amount</span><input type="number" class="cheque-amount" min="0.01" step="0.01" placeholder="0.00" /></label>
      <button type="button" class="cheque-row-delete" aria-label="Remove cheque"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14m-9 4v6m4-6v6M9 7V4h6v3m-8 0 1 13h8l1-13"/></svg></button>`;
    row.querySelector('.cheque-date').value = todayIso();
    $('payment-cheques-list').appendChild(row);
    updateChequeTotal();
  }

  function removeChequeRow(row) {
    row.remove();
    if (!$('payment-cheques-list').children.length) addChequeRow();
    updateChequeTotal();
  }

  function updateChequeTotal() {
    const amounts = Array.from(document.querySelectorAll('#payment-cheques-list .cheque-amount')).map((input) => Number(input.value || 0));
    const total = roundMoney(amounts.reduce((sum, value) => sum + value, 0));
    $('payment-cheques-total').textContent = currency(total);
    if ($('payment-method').value === 'CHEQUE') $('payment-amount').value = total > 0 ? total.toFixed(2) : '';
  }

  function addVoucherRow() {
    const row = document.createElement('div');
    row.className = 'voucher-row';
    row.innerHTML = `
      <label class="voucher-field"><span>Serial no.</span><input type="text" class="voucher-serial" maxlength="40" placeholder="e.g. 004512" /></label>
      <label class="voucher-field"><span>Month</span><input type="month" class="voucher-date" /></label>
      <label class="voucher-field"><span>Amount</span><input type="number" class="voucher-amount" min="0.01" step="0.01" placeholder="0.00" /></label>
      <button type="button" class="voucher-row-delete" aria-label="Remove voucher"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14m-9 4v6m4-6v6M9 7V4h6v3m-8 0 1 13h8l1-13"/></svg></button>`;
    row.querySelector('.voucher-date').value = thisMonthIso();
    $('payment-vouchers-list').appendChild(row);
    updateVoucherTotal();
  }

  function removeVoucherRow(row) {
    row.remove();
    if (!$('payment-vouchers-list').children.length) addVoucherRow();
    updateVoucherTotal();
  }

  function updateVoucherTotal() {
    const amounts = Array.from(document.querySelectorAll('#payment-vouchers-list .voucher-amount')).map((input) => Number(input.value || 0));
    const total = roundMoney(amounts.reduce((sum, value) => sum + value, 0));
    $('payment-vouchers-total').textContent = currency(total);
    if ($('payment-method').value === 'VOUCHERS') $('payment-amount').value = total > 0 ? total.toFixed(2) : '';
  }

  function addTransferRow() {
    const row = document.createElement('div');
    row.className = 'transfer-row';
    row.innerHTML = `
      <label class="transfer-field"><span>Reference / UTR no.</span><input type="text" class="transfer-reference" maxlength="40" placeholder="e.g. UTR123456" /></label>
      <label class="transfer-field"><span>Date</span><input type="date" class="transfer-date" /></label>
      <label class="transfer-field"><span>Amount</span><input type="number" class="transfer-amount" min="0.01" step="0.01" placeholder="0.00" /></label>
      <button type="button" class="transfer-row-delete" aria-label="Remove transfer"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14m-9 4v6m4-6v6M9 7V4h6v3m-8 0 1 13h8l1-13"/></svg></button>`;
    row.querySelector('.transfer-date').value = todayIso();
    $('payment-transfers-list').appendChild(row);
    updateTransferTotal();
  }

  function removeTransferRow(row) {
    row.remove();
    if (!$('payment-transfers-list').children.length) addTransferRow();
    updateTransferTotal();
  }

  function updateTransferTotal() {
    const amounts = Array.from(document.querySelectorAll('#payment-transfers-list .transfer-amount')).map((input) => Number(input.value || 0));
    const total = roundMoney(amounts.reduce((sum, value) => sum + value, 0));
    $('payment-transfers-total').textContent = currency(total);
    const method = $('payment-method').value;
    if (method === 'BANK_TRANSFER' || method === 'BANK_TRANSFER_HDFC' || method === 'BANK_TRANSFER_UNION') {
      $('payment-amount').value = total > 0 ? total.toFixed(2) : '';
    }
  }

  // Cheque and empty-packets payments both collect their amount from rows
  // below rather than a single typed figure, so the Amount field becomes a
  // read-only running total for either one.
  async function togglePaymentMethodFields() {
    const method = $('payment-method').value;
    const isCheque = method === 'CHEQUE';
    const isVoucher = method === 'VOUCHERS';
    const isBankTransfer = method === 'BANK_TRANSFER' || method === 'BANK_TRANSFER_HDFC' || method === 'BANK_TRANSFER_UNION';
    const isUpi = method === 'UPI';
    const wasCheque = !$('payment-cheques-field').hidden;
    const wasVoucher = !$('payment-vouchers-field').hidden;
    const wasBankTransfer = !$('payment-transfers-field').hidden;
    const isCommission = isRowMethod(method);
    const wasCommission = !$('payment-commission-field').hidden;
    setHidden('payment-commission-field', !isCommission);
    // These are dated when saved (or approved), so there is no date to pick.
    $('payment-date').closest('.form-field').hidden = isCommissionMethod(method);
    $('submit-payment').textContent = method === 'DISCOUNT' && state.role !== 'Admin' ? 'Send for approval' : 'Save payment';
    setHidden('payment-upi-name-field', !isUpi);
    if (!isUpi) $('payment-upi-name').value = '';
    setHidden('payment-cheques-field', !isCheque);
    setHidden('payment-vouchers-field', !isVoucher);
    setHidden('payment-transfers-field', !isBankTransfer);
    if (isCommission) {
      $('payment-amount').readOnly = true;
      $('payment-modal').querySelector('.modal').classList.toggle('modal-wide', true);
      await showCommissionRows(method);
      return;
    }
    if (wasCommission) $('payment-amount').value = '';
    if (isCheque) {
      $('payment-amount').readOnly = true;
      $('payment-modal').querySelector('.modal').classList.toggle('modal-wide', true);
      if (!$('payment-cheques-list').children.length) addChequeRow();
      updateChequeTotal();
      return;
    }
    if (isVoucher) {
      $('payment-amount').readOnly = true;
      $('payment-modal').querySelector('.modal').classList.toggle('modal-wide', true);
      if (!$('payment-vouchers-list').children.length) addVoucherRow();
      updateVoucherTotal();
      return;
    }
    if (isBankTransfer) {
      $('payment-amount').readOnly = true;
      $('payment-modal').querySelector('.modal').classList.toggle('modal-wide', true);
      if (!$('payment-transfers-list').children.length) addTransferRow();
      updateTransferTotal();
      return;
    }
    $('payment-amount').readOnly = false;
    $('payment-modal').querySelector('.modal').classList.toggle('modal-wide', false);
    if (wasCheque || wasVoucher || wasBankTransfer) $('payment-amount').value = ''; // clear the derived total, not a user-typed figure
  }

  // ---- Auth / login gate --------------------------------------------------
  function applyRole(role) {
    state.role = role === 'admin' ? 'Admin' : 'Store Manager';
    const chip = $('whoami-role');
    if (chip) chip.textContent = role === 'admin' ? 'Admin' : 'User';
    const sel = $('role-select');
    if (sel) sel.value = state.role;
  }
  function showLogin() {
    setHidden('login-screen', false);
    const pw = $('login-password');
    if (pw) { pw.value = ''; window.setTimeout(() => pw.focus(), 40); }
  }
  async function initAuth() {
    try {
      const me = await request('/api/me');
      applyRole(me.role);
      setHidden('login-screen', true);
      loadProfiles();
    } catch (_) {
      showLogin();
    }
  }
  async function submitLogin(event) {
    event.preventDefault();
    const password = $('login-password').value;
    const btn = $('login-submit');
    btn.disabled = true; const lb = btn.querySelector('.lb-text'); if (lb) lb.textContent = 'Signing in…';
    setHidden('login-error', true);
    try {
      const res = await request('/api/login', { method: 'POST', body: JSON.stringify({ password }) });
      applyRole(res.role);
      setHidden('login-screen', true);
      loadProfiles();
    } catch (error) {
      // Only the "too many tries" and set-up messages differ from a wrong password.
      $('login-error').textContent = /^Incorrect/.test(error.message) ? 'Incorrect password. Please try again.' : error.message;
      setHidden('login-error', false);
      $('login-password').value = '';
      $('login-password').focus();
    } finally {
      btn.disabled = false; if (lb) lb.textContent = 'Sign in';
    }
  }
  async function doLogout() {
    try { await request('/api/logout', { method: 'POST' }); } catch (_) { /* ignore */ }
    window.location.reload();
  }

  // ---- Warehouse stock correction ----------------------------------------
  let stockAdjustProductId = null;
  function currentStockMode() {
    const el = document.querySelector('input[name="stock-mode"]:checked');
    return el ? el.value : 'set';
  }
  function updateStockModeUI() {
    const mode = currentStockMode();
    const input = $('stock-adjust-value');
    const product = state.products.find((p) => Number(p.id) === Number(stockAdjustProductId));
    if (mode === 'set') {
      $('stock-value-label').textContent = 'New counted quantity';
      input.min = '0';
      input.placeholder = '';
      if (product) input.value = product.warehouse_stock;
    } else {
      $('stock-value-label').textContent = 'Adjust by (use − to reduce)';
      input.removeAttribute('min');
      input.placeholder = 'e.g. -3';
      input.value = '';
    }
  }
  function openStockAdjust(productId) {
    const product = state.products.find((p) => Number(p.id) === Number(productId));
    if (!product) return;
    stockAdjustProductId = product.id;
    $('stock-adjust-product').textContent = product.name;
    $('stock-adjust-current').textContent = integer(product.warehouse_stock);
    $('stock-adjust-form').reset();
    document.querySelector('input[name="stock-mode"][value="set"]').checked = true;
    $('stock-adjust-reason').value = '';
    updateStockModeUI();
    setHidden('stock-adjust-error', true);
    setHidden('stock-adjust-modal', false);
    window.setTimeout(() => $('stock-adjust-value').focus(), 40);
  }
  function closeStockAdjust() { setHidden('stock-adjust-modal', true); stockAdjustProductId = null; }
  function showStockError(msg) {
    const e = $('stock-adjust-error');
    e.textContent = msg; setHidden('stock-adjust-error', false);
  }
  async function submitStockAdjust(event) {
    event.preventDefault();
    if (stockAdjustProductId == null) return;
    const mode = currentStockMode();
    const value = Number($('stock-adjust-value').value);
    const reason = $('stock-adjust-reason').value.trim();
    if (!Number.isInteger(value)) return showStockError('Enter a whole number.');
    if (mode === 'set' && value < 0) return showStockError('Count cannot be negative.');
    if (mode === 'adjust' && value === 0) return showStockError('Enter a non-zero adjustment.');
    const btn = $('submit-stock-adjust');
    btn.disabled = true; btn.textContent = 'Saving…';
    setHidden('stock-adjust-error', true);
    try {
      const updated = await request(`/api/products/${encodeURIComponent(stockAdjustProductId)}/stock`, adminOptions({
        method: 'PATCH',
        body: JSON.stringify({ mode, value, reason }),
      }));
      closeStockAdjust();
      // Reload so both the product stock and the adjustment history refresh.
      await loadAdminData();
      // Warehouse stock shows up on the active session's load-in screen too.
      if (state.selectedBuyerId) await loadSession(state.selectedBuyerId);
      adminMessage(`Warehouse stock updated to ${integer(updated.warehouse_stock)}.`);
      toast('Warehouse stock corrected.');
    } catch (error) {
      showStockError(error.message);
    } finally {
      btn.disabled = false; btn.textContent = 'Save';
    }
  }

  // ---- Total-dispatched correction (admin only, load-in page) ------------
  // Lets Admin fix a route's "total dispatched" figure (opening + loaded
  // stock) directly — e.g. after a data-entry mistake — without it touching
  // warehouse_stock, unlike the normal load-in flow which debits the
  // warehouse for every additional load. Editing the total rather than
  // loaded stock alone lets a correction go below the carried-over opening
  // stock, which loaded stock alone can't express since it can't go negative
  // on its own — the server absorbs that into loaded_stock internally.
  let loadedAdjustProductId = null;
  function openLoadedAdjust(productId) {
    const item = state.items.find((i) => Number(i.product_id) === Number(productId));
    if (!item) return;
    const dispatchedTotal = Number(item.opening_stock || 0) + Number(item.loaded_stock || 0);
    loadedAdjustProductId = item.product_id;
    $('loaded-adjust-product').textContent = item.product_name || `Product ${item.product_id}`;
    $('loaded-adjust-current').textContent = integer(dispatchedTotal);
    $('loaded-adjust-form').reset();
    $('loaded-adjust-value').value = dispatchedTotal;
    setHidden('loaded-adjust-error', true);
    setHidden('loaded-adjust-modal', false);
    window.setTimeout(() => $('loaded-adjust-value').focus(), 40);
  }
  function closeLoadedAdjust() { setHidden('loaded-adjust-modal', true); loadedAdjustProductId = null; }
  function showLoadedAdjustError(msg) {
    const e = $('loaded-adjust-error');
    e.textContent = msg; setHidden('loaded-adjust-error', false);
  }
  async function submitLoadedAdjust(event) {
    event.preventDefault();
    if (loadedAdjustProductId == null || !state.selectedBuyerId) return;
    const value = Number($('loaded-adjust-value').value);
    if (!Number.isInteger(value) || value < 0) return showLoadedAdjustError('Enter a whole number, 0 or more.');
    const btn = $('submit-loaded-adjust');
    btn.disabled = true; btn.textContent = 'Saving…';
    setHidden('loaded-adjust-error', true);
    try {
      const payload = await request('/api/dsr/load-in/correct', adminOptions({
        method: 'POST',
        body: JSON.stringify({
          buyerId: Number(state.selectedBuyerId),
          productId: Number(loadedAdjustProductId),
          totalDispatched: value,
        }),
      }));
      closeLoadedAdjust();
      hydratePayload(payload);
      render();
      toast('Total dispatched corrected. Warehouse counts were not changed.');
    } catch (error) {
      showLoadedAdjustError(error.message);
    } finally {
      btn.disabled = false; btn.textContent = 'Save';
    }
  }

  // ---- Ledger balance correction ------------------------------------------
  let balanceAdjustProfileId = null;
  function currentBalanceMode() {
    const el = document.querySelector('input[name="balance-mode"]:checked');
    return el ? el.value : 'set';
  }
  function adjustingProfile() {
    return state.profiles.find((p) => Number(p.id) === Number(balanceAdjustProfileId));
  }
  function updateBalanceModeUI() {
    const mode = currentBalanceMode();
    const input = $('balance-adjust-value');
    const profile = adjustingProfile();
    if (mode === 'set') {
      $('balance-value-label').textContent = 'New ledger balance';
      input.placeholder = '';
      if (profile) input.value = Number(profile.current_balance).toFixed(2);
    } else {
      $('balance-value-label').textContent = 'Adjust by (use − to reduce what they owe)';
      input.placeholder = 'e.g. -500.00';
      input.value = '';
    }
    updateBalancePreview();
  }
  // Show the resulting balance before saving — a mistyped sign on a ledger is
  // expensive, so the admin sees the outcome rather than inferring it.
  function updateBalancePreview() {
    const profile = adjustingProfile();
    const target = $('balance-adjust-preview');
    const raw = Number($('balance-adjust-value').value);
    if (!profile || !Number.isFinite(raw) || $('balance-adjust-value').value === '') {
      setHidden('balance-adjust-preview', true);
      return;
    }
    const oldBalance = Number(profile.current_balance);
    const next = currentBalanceMode() === 'set' ? raw : oldBalance + raw;
    target.innerHTML = `${currency(oldBalance)} → <b>${currency(next)}</b>`;
    setHidden('balance-adjust-preview', false);
  }
  function openBalanceAdjust(profileId) {
    const profile = state.profiles.find((p) => Number(p.id) === Number(profileId));
    if (!profile) return;
    balanceAdjustProfileId = profile.id;
    $('balance-adjust-buyer').textContent = profile.name;
    $('balance-adjust-current').textContent = currency(profile.current_balance);
    $('balance-adjust-form').reset();
    document.querySelector('input[name="balance-mode"][value="set"]').checked = true;
    $('balance-adjust-reason').value = '';
    updateBalanceModeUI();
    setHidden('balance-adjust-error', true);
    setHidden('balance-adjust-modal', false);
    window.setTimeout(() => $('balance-adjust-value').focus(), 40);
  }
  function closeBalanceAdjust() { setHidden('balance-adjust-modal', true); balanceAdjustProfileId = null; }
  function showBalanceError(msg) {
    const e = $('balance-adjust-error');
    e.textContent = msg; setHidden('balance-adjust-error', false);
  }
  async function submitBalanceAdjust(event) {
    event.preventDefault();
    if (balanceAdjustProfileId == null) return;
    const mode = currentBalanceMode();
    const value = Number($('balance-adjust-value').value);
    const reason = $('balance-adjust-reason').value.trim();
    if (!Number.isFinite(value)) return showBalanceError('Enter a valid amount.');
    if (mode === 'adjust' && value === 0) return showBalanceError('Enter a non-zero adjustment.');
    if (!reason) return showBalanceError('A reason is required for a ledger correction.');
    const btn = $('submit-balance-adjust');
    btn.disabled = true; btn.textContent = 'Saving…';
    setHidden('balance-adjust-error', true);
    try {
      const updated = await request(`/api/profiles/${encodeURIComponent(balanceAdjustProfileId)}/balance`, adminOptions({
        method: 'PATCH',
        body: JSON.stringify({ mode, value, reason }),
      }));
      state.profiles = state.profiles.map((p) => Number(p.id) === Number(updated.id) ? updated : p);
      closeBalanceAdjust();
      // Reload so the profile row and the correction history both refresh.
      await loadAdminData();
      render();
      adminMessage(`Ledger balance updated to ${currency(updated.current_balance)}.`);
      toast('Ledger balance corrected.');
    } catch (error) {
      showBalanceError(error.message);
    } finally {
      btn.disabled = false; btn.textContent = 'Save correction';
    }
  }

  function initSidebarToggle() {
    const sidebar = document.querySelector('.sidebar');
    const toggle = $('sidebar-toggle');
    if (!sidebar || !toggle) return;
    let expanded = localStorage.getItem('dsr-sidebar-expanded') === 'true';
    const apply = () => {
      sidebar.classList.toggle('expanded', expanded);
      toggle.setAttribute('aria-expanded', String(expanded));
    };
    apply();
    toggle.addEventListener('click', () => {
      expanded = !expanded;
      localStorage.setItem('dsr-sidebar-expanded', String(expanded));
      apply();
    });
  }

  // ---- Searchable combobox: progressive enhancement over a native <select> --
  // The <select> stays the source of truth (value, options, disabled state,
  // and every existing 'change' listener wired in bindEvents) — this only
  // layers a type-to-filter UI on top. Whatever already populates or updates
  // the select keeps working untouched; a MutationObserver here just mirrors
  // it into the visible input.
  function enhanceSelectAsCombobox(select, opts = {}) {
    if (!select || select.dataset.comboboxReady) return;
    select.dataset.comboboxReady = '1';
    const emptyText = opts.emptyText || 'No matches';
    const MAX_PANEL_HEIGHT = 272;

    const wrap = document.createElement('div');
    wrap.className = 'combobox-wrap';
    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);
    select.classList.add('combobox-native');

    const input = document.createElement('input');
    input.type = 'text';
    // Deliberately not inheriting select.className: several selects are found
    // elsewhere via class-based querySelector (e.g. '.purchase-line-product')
    // expecting exactly one match per row, and copying that class onto the
    // input would make it match too. Context-specific look is instead handled
    // by widening the relevant CSS rule to also target .combobox-input.
    input.className = ['combobox-input', opts.extraClass].filter(Boolean).join(' ');
    input.autocomplete = 'off';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-haspopup', 'listbox');
    if (select.getAttribute('aria-label')) input.setAttribute('aria-label', select.getAttribute('aria-label'));
    wrap.insertBefore(input, select);

    const panel = document.createElement('div');
    panel.className = 'combobox-panel';
    panel.hidden = true;
    document.body.appendChild(panel);

    let query = '';
    let highlight = 0;
    let open = false;
    let optionCache = [];

    const readOptions = () => [...select.options].map((o) => ({ value: o.value, label: o.text, disabled: o.disabled }));
    const filtered = () => {
      const q = query.trim().toLowerCase();
      return q ? optionCache.filter((o) => o.label.toLowerCase().includes(q)) : optionCache;
    };

    function syncLabel() {
      const selected = select.options[select.selectedIndex];
      input.value = selected ? selected.text : '';
      input.disabled = select.disabled;
      if (opts.placeholder) input.placeholder = opts.placeholder;
    }

    function position() {
      const r = wrap.getBoundingClientRect();
      const spaceBelow = window.innerHeight - r.bottom;
      const openUpward = spaceBelow < MAX_PANEL_HEIGHT && r.top > spaceBelow;
      panel.style.left = `${r.left}px`;
      panel.style.width = `${r.width}px`;
      if (openUpward) { panel.style.top = ''; panel.style.bottom = `${window.innerHeight - r.top + 4}px`; }
      else { panel.style.bottom = ''; panel.style.top = `${r.bottom + 4}px`; }
    }

    function renderPanel() {
      const items = filtered();
      panel.innerHTML = items.length
        ? items.map((o, i) => `<button type="button" class="combobox-option${i === highlight ? ' active' : ''}${o.disabled ? ' disabled' : ''}" data-value="${escapeHtml(o.value)}" ${o.disabled ? 'disabled' : ''}><span>${escapeHtml(o.label)}</span>${o.value === select.value ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>' : ''}</button>`).join('')
        : `<p class="combobox-empty">${escapeHtml(emptyText)}</p>`;
    }

    function openPanel() {
      if (select.disabled || !select.options.length) return;
      optionCache = readOptions();
      query = '';
      const current = filtered().findIndex((o) => o.value === select.value);
      highlight = Math.max(0, current);
      open = true;
      input.setAttribute('aria-expanded', 'true');
      position();
      renderPanel();
      panel.hidden = false;
    }

    function closePanel() {
      open = false;
      input.setAttribute('aria-expanded', 'false');
      panel.hidden = true;
      query = '';
      syncLabel();
    }

    function pick(value) {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      closePanel();
    }

    input.addEventListener('focus', () => { openPanel(); input.select(); });
    input.addEventListener('click', () => { if (!open) openPanel(); });
    input.addEventListener('input', () => {
      query = input.value;
      if (!open) openPanel();
      highlight = 0;
      renderPanel();
    });
    input.addEventListener('keydown', (event) => {
      if (!open) {
        if (event.key === 'ArrowDown' || event.key === 'Enter') { event.preventDefault(); openPanel(); }
        return;
      }
      const items = filtered();
      if (event.key === 'ArrowDown') { event.preventDefault(); highlight = Math.min(highlight + 1, items.length - 1); renderPanel(); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); highlight = Math.max(highlight - 1, 0); renderPanel(); }
      else if (event.key === 'Enter') { event.preventDefault(); const o = items[highlight]; if (o && !o.disabled) pick(o.value); }
      else if (event.key === 'Escape') { closePanel(); input.blur(); }
      else if (event.key === 'Tab') { closePanel(); }
    });
    panel.addEventListener('mousedown', (event) => {
      const btn = event.target.closest('.combobox-option');
      if (!btn || btn.disabled) return;
      event.preventDefault();
      pick(btn.dataset.value);
    });
    document.addEventListener('mousedown', (event) => {
      if (!open || wrap.contains(event.target) || panel.contains(event.target)) return;
      closePanel();
    });
    window.addEventListener('scroll', () => { if (open) position(); }, true);
    window.addEventListener('resize', () => { if (open) position(); });

    // The <select>'s options/value/disabled state are still driven entirely by
    // whatever already populates it elsewhere (render(), refresh functions) —
    // just mirror that into the visible input instead of duplicating it.
    new MutationObserver(() => { if (!open) syncLabel(); }).observe(select, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'],
    });

    syncLabel();
  }

  // Replays a short fade on a panel each time it's switched to, since toggling
  // [hidden] alone doesn't retrigger a CSS animation.
  function fadeIn(el) {
    if (!el) return;
    el.classList.remove('tab-fade-in');
    void el.offsetWidth;
    el.classList.add('tab-fade-in');
  }

  function bindEvents() {
    initSidebarToggle();
    $('status-overlay').addEventListener('click', () => {
      window.clearTimeout(showStatusOverlay.timer);
      $('status-overlay').hidden = true;
    });
    $('login-form').addEventListener('submit', submitLogin);
    $('close-balance-adjust').addEventListener('click', closeBalanceAdjust);
    $('cancel-balance-adjust').addEventListener('click', closeBalanceAdjust);
    $('balance-adjust-modal').addEventListener('click', (event) => { if (event.target === $('balance-adjust-modal')) closeBalanceAdjust(); });
    $('balance-adjust-form').addEventListener('submit', submitBalanceAdjust);
    $('balance-adjust-value').addEventListener('input', updateBalancePreview);
    document.querySelectorAll('input[name="balance-mode"]').forEach((r) => r.addEventListener('change', updateBalanceModeUI));
    $('logout-btn').addEventListener('click', doLogout);
    $('refresh-btn').addEventListener('click', refreshAll);
    $('close-stock-adjust').addEventListener('click', closeStockAdjust);
    $('cancel-stock-adjust').addEventListener('click', closeStockAdjust);
    $('stock-adjust-modal').addEventListener('click', (event) => { if (event.target === $('stock-adjust-modal')) closeStockAdjust(); });
    $('stock-adjust-form').addEventListener('submit', submitStockAdjust);
    document.querySelectorAll('input[name="stock-mode"]').forEach((r) => r.addEventListener('change', updateStockModeUI));
    $('close-loaded-adjust').addEventListener('click', closeLoadedAdjust);
    $('cancel-loaded-adjust').addEventListener('click', closeLoadedAdjust);
    $('loaded-adjust-modal').addEventListener('click', (event) => { if (event.target === $('loaded-adjust-modal')) closeLoadedAdjust(); });
    $('loaded-adjust-form').addEventListener('submit', submitLoadedAdjust);
    $('buyer-select').addEventListener('change', (event) => loadSession(event.target.value));
    enhanceSelectAsCombobox($('buyer-select'), { placeholder: 'Search buyers…', emptyText: 'No buyer profiles found' });
    enhanceSelectAsCombobox($('report-profile-select'), { placeholder: 'All profiles', emptyText: 'No buyer profiles found' });
    enhanceSelectAsCombobox($('perf-profile-select'), { placeholder: 'All profiles', emptyText: 'No buyer profiles found' });
    enhanceSelectAsCombobox($('pr-profile-select'), { placeholder: 'All profiles', emptyText: 'No buyer profiles found' });
    enhanceSelectAsCombobox($('eprep-profile-select'), { placeholder: 'All profiles', emptyText: 'No buyer profiles found' });
    enhanceSelectAsCombobox($('settle-profile-select'), { placeholder: 'All profiles', emptyText: 'No buyer profiles found' });
    enhanceSelectAsCombobox($('profile-stock-filter'), { placeholder: 'All profiles', emptyText: 'No buyer profiles found', extraClass: 'filter-select' });
    enhanceSelectAsCombobox($('inv-product-filter'), { placeholder: 'All products', emptyText: 'No products found' });
    $('role-select').addEventListener('change', (event) => {
      const chosen = event.target.value;
      if (chosen === 'Admin') {
        // Revert the select immediately; grant access only after password check
        event.target.value = state.role;
        openAdminAuth();
      } else {
        state.role = chosen;
        state.view = 'dsr';
        renderPayments();
        render();
        toast('Switched to Store Manager.');
      }
    });
    const goToDsrView = () => { state.view = 'dsr'; render(); fadeIn($('dashboard-content')); };
    const goToSettlementView = () => {
      state.view = 'settlement';
      render();
      fadeIn($('settlement-content'));
      if (!$('settle-from').value) $('settle-from').value = firstOfMonth();
      if (!$('settle-to').value)   $('settle-to').value   = todayIso();
      if (!state.settlementData && !state.settlementLoading) loadSettlement();
    };
    $('view-dsr').addEventListener('click', goToDsrView);
    $('view-settlement').addEventListener('click', goToSettlementView);
    $('nav-dashboard').addEventListener('click', goToDsrView);
    $('nav-reports').addEventListener('click', goToSettlementView);
    document.querySelectorAll('[data-nav-tab]').forEach((button) => button.addEventListener('click', () => goToAdminNav(button)));
    $('view-admin').addEventListener('click', () => {
      if (state.role !== 'Admin') return;
      state.view = 'admin';
      render();
      fadeIn($('admin-content'));
      loadAdminData();
    });
    bindDashboard();
    document.querySelectorAll('[data-admin-tab]').forEach((tab) => tab.addEventListener('click', () => {
      state.adminTab = tab.dataset.adminTab;
      renderAdmin();
      fadeIn($('admin-content'));
      if (tab.dataset.adminTab === 'dashboard') loadAdminData();
      if (tab.dataset.adminTab === 'reports') {
        if (!$('report-from').value)     $('report-from').value     = firstOfMonth();
        if (!$('report-to').value)       $('report-to').value       = todayIso();
        if (!$('inv-report-from').value) $('inv-report-from').value = firstOfMonth();
        if (!$('inv-report-to').value)   $('inv-report-to').value   = todayIso();
        if (!state.reportData && !state.reportLoading) loadReport();
        if (!state.inventoryData && !state.inventoryLoading) loadInventoryReport();
        if (!state.profileStockData && !state.profileStockLoading) loadProfileStock();
        if (!state.skuMatrixData && !state.skuMatrixLoading) loadSkuMatrix();
      }
      if (tab.dataset.adminTab === 'payments-report') {
        if (!$('pr-from').value) $('pr-from').value = firstOfMonth();
        if (!$('pr-to').value)   $('pr-to').value   = todayIso();
        if (!state.paymentsReportData && !state.paymentsReportLoading) loadPaymentsReport();
        loadWaiting();
        loadCommissionRates();
        if (!$('eprep-from').value) $('eprep-from').value = firstOfMonth();
        if (!$('eprep-to').value)   $('eprep-to').value   = todayIso();
        if (!state.emptyPacksReportData && !state.emptyPacksReportLoading) loadEmptyPacksReport();
        if (!state.emptyPackSchemeData && !state.emptyPackSchemeLoading) loadEmptyPackScheme();
      }
    }));
    document.querySelectorAll('[data-report-group]').forEach((tab) => tab.addEventListener('click', () => {
      state.reportGroup = tab.dataset.reportGroup;
      renderAdmin();
      fadeIn($('admin-content'));
    }));
    document.querySelectorAll('[data-sales-view]').forEach((tab) => tab.addEventListener('click', () => {
      state.salesView = tab.dataset.salesView;
      renderAdmin();
      fadeIn($('admin-content'));
    }));
    document.querySelectorAll('[data-inv-view]').forEach((tab) => tab.addEventListener('click', () => {
      state.invView = tab.dataset.invView;
      renderAdmin();
      fadeIn($('admin-content'));
    }));
    document.querySelectorAll('[data-pr-view]').forEach((tab) => tab.addEventListener('click', () => {
      state.prView = tab.dataset.prView;
      renderAdmin();
      fadeIn($('admin-content'));
    }));
    document.querySelectorAll('[data-ep-view]').forEach((tab) => tab.addEventListener('click', () => {
      state.epView = tab.dataset.epView;
      renderAdmin();
      if (state.epView === 'summary' && !state.emptyPacksReportData && !state.emptyPacksReportLoading) loadEmptyPacksReport();
      fadeIn($('admin-content'));
    }));
    $('eps-old-approve').addEventListener('click', approveEmptyPackOldNames);
    $('add-commission-row').addEventListener('click', addCommissionRow);
    $('payment-commission-list').addEventListener('input', updateCommissionTotal);
    $('payment-commission-list').addEventListener('change', (event) => {
      if (!event.target.matches('.commission-product')) return;
      // Only a discount's rupees-less is typed; the others come from the list.
      if ($('payment-method').value !== 'DISCOUNT') {
        event.target.closest('.commission-row').querySelector('.commission-rate').value = event.target.selectedOptions[0]?.dataset.rate || '';
      }
      updateCommissionTotal();
    });
    $('payment-commission-list').addEventListener('click', (event) => {
      const remove = event.target.closest('.transfer-row-delete');
      if (!remove) return;
      remove.closest('.commission-row').remove();
      if (!$('payment-commission-list').children.length) addCommissionRow();
      updateCommissionTotal();
    });
    $('pr-waiting-body').addEventListener('click', (event) => {
      const button = event.target.closest('[data-decide]');
      if (button) decideDiscount(button);
    });
    $('pr-rates-body').addEventListener('click', (event) => {
      const button = event.target.closest('[data-save-rate]');
      if (button) saveCommissionRate(button.dataset.saveRate);
    });
    $('product-form').addEventListener('submit', submitProduct);
    $('profile-form').addEventListener('submit', submitProfile);
    $('purchase-form').addEventListener('submit', submitPurchase);
    $('add-purchase-line').addEventListener('click', () => addPurchaseLine(true));
    $('purchase-lines').addEventListener('click', (event) => {
      const remove = event.target.closest('.purchase-line-remove');
      if (!remove) return;
      remove.closest('.purchase-line').remove();
      updatePurchaseLineControls();
    });
    $('open-csv-inward').addEventListener('click', openCsvInwardModal);
    $('close-csv-inward').addEventListener('click', closeCsvInwardModal);
    $('cancel-csv-inward').addEventListener('click', closeCsvInwardModal);
    $('csv-inward-modal').addEventListener('click', (event) => { if (event.target === $('csv-inward-modal')) closeCsvInwardModal(); });
    $('csv-download-template').addEventListener('click', downloadInwardTemplateCsv);
    $('csv-upload-input').addEventListener('change', handleCsvFileSelected);
    $('confirm-csv-inward').addEventListener('click', confirmCsvInward);
    $('bill-scan-input').addEventListener('change', handleBillFileSelected);
    // Same upload, straight from the Inventory inwarding page: open the import window, then read the bill into it.
    $('bill-scan-page-input').addEventListener('change', (event) => {
      if (!event.target.files?.[0]) return;
      openCsvInwardModal();
      handleBillFileSelected(event);
    });
    $('open-csv-rate').addEventListener('click', openCsvRateModal);
    $('close-csv-rate').addEventListener('click', closeCsvRateModal);
    $('cancel-csv-rate').addEventListener('click', closeCsvRateModal);
    $('csv-rate-modal').addEventListener('click', (event) => { if (event.target === $('csv-rate-modal')) closeCsvRateModal(); });
    $('csv-rate-download-template').addEventListener('click', downloadRateTemplateCsv);
    $('csv-rate-upload-input').addEventListener('change', handleCsvRateFileSelected);
    $('confirm-csv-rate').addEventListener('click', confirmCsvRate);
    $('open-csv-stock').addEventListener('click', openCsvStockModal);
    $('close-csv-stock').addEventListener('click', closeCsvStockModal);
    $('cancel-csv-stock').addEventListener('click', closeCsvStockModal);
    $('csv-stock-modal').addEventListener('click', (event) => { if (event.target === $('csv-stock-modal')) closeCsvStockModal(); });
    $('csv-stock-download-template').addEventListener('click', downloadStockTemplateCsv);
    $('csv-stock-upload-input').addEventListener('change', handleCsvStockFileSelected);
    $('confirm-csv-stock').addEventListener('click', confirmCsvStock);
    $('open-bulk-profile').addEventListener('click', openBulkProfileModal);
    $('close-bulk-profile').addEventListener('click', closeBulkProfileModal);
    $('cancel-bulk-profile').addEventListener('click', closeBulkProfileModal);
    $('bulk-profile-modal').addEventListener('click', (event) => { if (event.target === $('bulk-profile-modal')) closeBulkProfileModal(); });
    $('bulk-profile-download-template').addEventListener('click', downloadBulkProfileTemplateCsv);
    $('bulk-profile-upload-input').addEventListener('change', handleBulkProfileFileSelected);
    $('confirm-bulk-profile').addEventListener('click', confirmBulkProfile);
    $('apply-report-filters').addEventListener('click', () => { loadReport(); state.skuMatrixData = null; loadSkuMatrix(); });
    $('report-download-csv').addEventListener('click', downloadReportCsv);
    $('matrix-download-csv').addEventListener('click', downloadSkuMatrixCsv);
    $('apply-inv-filters').addEventListener('click', loadInventoryReport);
    $('inv-product-filter').addEventListener('change', (event) => {
      state.invProductFilter = event.target.value;
      state.invBillsPage = 0;
      renderInventoryReport();
    });
    $('inv-bills-download-csv').addEventListener('click', downloadBillsCsv);
    $('inv-stock-download-csv').addEventListener('click', downloadInventoryCsv);
    $('profile-stock-download-csv').addEventListener('click', downloadProfileStockCsv);
    $('profile-stock-filter').addEventListener('change', renderProfileStock);
    $('perf-profile-select').addEventListener('change', () => { state.performanceData = null; loadPerformance(); });
    $('apply-perf-filters').addEventListener('click', () => { state.performanceData = null; loadPerformance(); });
    $('perf-download-csv').addEventListener('click', downloadPerformanceCsv);
    $('perf-download-snapshot').addEventListener('click', downloadPerformanceSnapshot);
    $('settle-profile-select').addEventListener('change', () => { state.settlementData = null; state.selectedSettlementIdx = 0; loadSettlement(); });
    $('apply-settle-filters').addEventListener('click', () => { state.settlementData = null; state.selectedSettlementIdx = 0; loadSettlement(); });
    $('apply-pr-filters').addEventListener('click', loadPaymentsReport);
    $('pr-download-csv').addEventListener('click', downloadPaymentsReportCsv);
    $('apply-eprep-filters').addEventListener('click', loadEmptyPacksReport);
    $('eprep-download-csv').addEventListener('click', downloadEmptyPacksReportCsv);
    $('eps-save-rates').addEventListener('click', saveEmptyPackScheme);
    $('scheme-master').addEventListener('change', (event) => saveSchemeMaster(event.target.checked));
    $('products-body').addEventListener('change', (event) => {
      if (!event.target.matches('.scheme-toggle')) return;
      const on = event.target.checked;
      saveScheme(event.target.dataset.productId, { enabled: on }, on ? 'Scheme switched on.' : 'Scheme switched off.');
    });
    $('eps-types-body').addEventListener('change', (event) => {
      if (event.target.matches('.eps-toggle')) toggleEmptyPackType(event.target.dataset.typeId, event.target.checked);
    });
    $('eps-old-body').addEventListener('change', (event) => {
      if (event.target.matches('.eps-move')) moveEmptyPackOldName(event.target.dataset.typeId, event.target.value);
    });
    $('download-backup').addEventListener('click', downloadBackup);
    $('settle-download-csv').addEventListener('click', downloadSettlementCsv);
    $('settle-download-snapshot').addEventListener('click', downloadSettlementSnapshot);
    $('settle-reopen-btn').addEventListener('click', reopenSettlement);
    $('return-stock-btn').addEventListener('click', openReturnStockModal);
    $('close-return-stock').addEventListener('click', () => setHidden('return-stock-modal', true));
    $('cancel-return-stock').addEventListener('click', () => setHidden('return-stock-modal', true));
    $('confirm-return-stock').addEventListener('click', confirmReturnStock);
    document.querySelectorAll('[data-dsr-tab]').forEach((tab) => tab.addEventListener('click', () => {
      state.dsrTab = tab.dataset.dsrTab;
      renderDashboard();
      fadeIn($('dispatch-section').hidden ? ($('closing-section').hidden ? $('performance-section') : $('closing-section')) : $('dispatch-section'));
      if (tab.dataset.dsrTab === 'performance') {
        if (!$('perf-from').value) $('perf-from').value = firstOfMonth();
        if (!$('perf-to').value)   $('perf-to').value   = todayIso();
        if (!state.performanceData && !state.performanceLoading) loadPerformance();
      }
    }));
    $('retry-load').addEventListener('click', () => loadSession(state.selectedBuyerId || state.profiles[0]?.id));
    $('save-load').addEventListener('click', saveLoad);
    $('save-closing').addEventListener('click', saveClosing);
    $('settle-route').addEventListener('click', settleRoute);
    $('add-payment').addEventListener('click', openPayment);
    $('close-payment').addEventListener('click', closePayment);
    $('cancel-payment').addEventListener('click', closePayment);
    $('payment-modal').addEventListener('click', (event) => { if (event.target === $('payment-modal')) closePayment(); });
    $('payment-form').addEventListener('submit', submitPayment);
    $('payment-method').addEventListener('change', togglePaymentMethodFields);
    $('add-cheque-row').addEventListener('click', addChequeRow);
    $('add-voucher-row').addEventListener('click', addVoucherRow);
    $('add-transfer-row').addEventListener('click', addTransferRow);
    $('close-admin-auth').addEventListener('click', closeAdminAuth);
    $('cancel-admin-auth').addEventListener('click', closeAdminAuth);
    $('admin-auth-modal').addEventListener('click', (event) => { if (event.target === $('admin-auth-modal')) closeAdminAuth(); });
    $('admin-auth-form').addEventListener('submit', submitAdminAuth);
    document.addEventListener('input', (event) => {
      if (event.target.matches('.load-input')) {
        state.loadDrafts[event.target.dataset.productId] = Math.max(0, Number(event.target.value || 0));
        updateTotals();
      }
      if (event.target.matches('.closing-input')) {
        state.closingDrafts[event.target.dataset.productId] = Math.max(0, Number(event.target.value || 0));
        updateTotals();
      }
      if (event.target.matches('.cheque-amount')) updateChequeTotal();
      if (event.target.matches('.voucher-amount')) updateVoucherTotal();
      if (event.target.matches('.transfer-amount')) updateTransferTotal();
    });
    // Number inputs change value on mouse-wheel scroll while focused; blur on scroll so
    // scrolling the page over these fields doesn't silently edit load-in/closing quantities.
    document.addEventListener('wheel', (event) => {
      if (document.activeElement === event.target && event.target.matches('.load-input, .closing-input, .eps-rate-input')) {
        event.target.blur();
      }
    }, { passive: true });
    document.addEventListener('click', (event) => {
      const deleteButton = event.target.closest('[data-delete-payment]');
      if (deleteButton) deletePayment(deleteButton.dataset.deletePayment);
      const chequeDeleteButton = event.target.closest('.cheque-row-delete');
      if (chequeDeleteButton) removeChequeRow(chequeDeleteButton.closest('.cheque-row'));
      const voucherDeleteButton = event.target.closest('.voucher-row-delete');
      if (voucherDeleteButton) removeVoucherRow(voucherDeleteButton.closest('.voucher-row'));
      const transferDeleteButton = event.target.closest('.transfer-row-delete');
      if (transferDeleteButton) removeTransferRow(transferDeleteButton.closest('.transfer-row'));
      const schemeButton = event.target.closest('[data-product-id].scheme-save');
      if (schemeButton) saveSchemePrice(schemeButton.dataset.productId);
      const rateButton = event.target.closest('[data-product-id].rate-save');
      if (rateButton) saveRate(rateButton.dataset.productId);
      const stockButton = event.target.closest('[data-stock-adjust]');
      if (stockButton) openStockAdjust(stockButton.dataset.stockAdjust);
      const loadedAdjustButton = event.target.closest('[data-loaded-adjust]');
      if (loadedAdjustButton) openLoadedAdjust(loadedAdjustButton.dataset.loadedAdjust);
      const historyToggle = event.target.closest('[data-toggle-history]');
      if (historyToggle) toggleLoadHistory(historyToggle.dataset.toggleHistory);
      const pidButton = event.target.closest('[data-product-id].pid-save');
      if (pidButton) changeProductId(pidButton.dataset.productId);
      const balanceButton = event.target.closest('[data-balance-adjust]');
      if (balanceButton) openBalanceAdjust(balanceButton.dataset.balanceAdjust);
      const nameButton = event.target.closest('[data-profile-id].pname-save');
      if (nameButton) saveProfileName(nameButton.dataset.profileId);
      const hideButton = event.target.closest('[data-profile-id].profile-hide');
      if (hideButton) setProfileHidden(hideButton.dataset.profileId, hideButton.dataset.hidden !== 'true');
      const profileDeleteButton = event.target.closest('[data-delete-profile]');
      if (profileDeleteButton) deleteProfile(profileDeleteButton.dataset.deleteProfile);
      const productDeleteButton = event.target.closest('[data-delete-product]');
      if (productDeleteButton) deleteProduct(productDeleteButton.dataset.deleteProduct);
      const purchaseDeleteButton = event.target.closest('[data-delete-purchase]');
      if (purchaseDeleteButton) deletePurchase(purchaseDeleteButton.dataset.deletePurchase);
      const epsRateSaveButton = event.target.closest('[data-type-id].eps-rate-save');
      if (epsRateSaveButton) saveEmptyPackSingleRate(epsRateSaveButton.dataset.typeId);
      const settleCard = event.target.closest('[data-settle-idx]');
      if (settleCard) { state.selectedSettlementIdx = Number(settleCard.dataset.settleIdx); renderSettlement(); }
      const pageBtn = event.target.closest('[data-page-target]');
      if (pageBtn && !pageBtn.disabled) {
        const dir = Number(pageBtn.dataset.pageDir);
        const target = pageBtn.dataset.pageTarget;
        if (target === 'settlement') { state.settlementPage = Math.max(0, state.settlementPage + dir); renderSettlement(); }
        if (target === 'purchases')  { state.purchasesPage  = Math.max(0, state.purchasesPage  + dir); renderAdmin(); }
        if (target === 'adjustments'){ state.adjustmentsPage = Math.max(0, state.adjustmentsPage + dir); renderAdmin(); }
        if (target === 'balance-adjustments'){ state.balanceAdjustmentsPage = Math.max(0, state.balanceAdjustmentsPage + dir); renderAdmin(); }
        if (target === 'inv-bills')  { state.invBillsPage   = Math.max(0, state.invBillsPage   + dir); renderInventoryReport(); }
        if (target === 'pr-days')    { state.paymentsReportPage = Math.max(0, state.paymentsReportPage + dir); renderPaymentsReport(); }
      }
    });
  }

  $('role-select').value = state.role;
  bindEvents();
  initAuth();
  initAutoTableFilters();
})();