/**
 * Artwork Admin Console - Client Logic (admin.js)
 * Phase 3 Refactor: Many-to-Many Playlists and Centralized Library.
 * Enhanced with automatic background polling for live updates.
 */

const API_BASE = (window.location.origin === 'null' || window.location.protocol === 'file:') 
    ? 'http://localhost:8000' 
    : window.location.origin;

let currentPlaylistId = null;
let currentPlaylists = [];
let fullLibrary = [];
let discoveryQueue = [];
let currentView = 'playlists';
let pollInterval = null;
let sortableInstance = null;
let currentSessionId = null;
let isDemoMode = false;   // set by initDemoMode() below — module scope so refreshData()'s 5s poll can read it

// Serialization Queue for API Actions
let actionQueue = [];
let isProcessingQueue = false;

function enqueueAction(actionFn) {
    actionQueue.push(actionFn);
    processQueue();
}

async function processQueue() {
    if (isProcessingQueue || actionQueue.length === 0) return;
    isProcessingQueue = true;
    while (actionQueue.length > 0) {
        const action = actionQueue.shift();
        try {
            await action();
        } catch (e) {
            console.error("[Admin] Queue action failed:", e);
        }
    }
    isProcessingQueue = false;
    await refreshData();
}

async function init() {
    setupUploadZone();
    setupPlaylistInput(); // Add key listener
    initServerAddress();  // show the address to point displays/Pi/e-ink/Frame at
    const isDemo = await initDemoMode(); // hides mutating nav/controls on the public demo — see below
    if (!isDemo) {
        initDevicesCapability(); // un-hide the Devices tab only on an all-in-one appliance
        initPublisherCapability(); // un-hide the Publisher tab only once an identity exists
    }
    if (!isDemo) {
        // Every one of these reads a /api/settings/*, /api/subscriptions, or /api/studio/* route —
        // all denied by the demo gate (core/demo.py), and their panels are hidden anyway (Settings/
        // Publisher/My Photos nav is gone). Skip them entirely in demo rather than firing 403s.
        loadSubscriptions();  // federated collections panel (Settings management list)
        await loadPremiumSettings();
        await handleOAuthCallback();   // catch an OpenRouter OAuth redirect (?code=…)
        await loadAiSettings();
        loadFrameSettings();   // non-blocking: populate the Frame TV panel
        loadCatalogSource();   // non-blocking: populate the Catalog Source panel
        loadDefaultPlaylist(); // non-blocking: populate the Default Playlist panel
        loadNightSchedule();   // non-blocking: populate the Night & Quiet Hours panel
        loadPhotosCount();     // non-blocking: show the My Photos count
    }
    loadCatalogCount();    // non-blocking: show the Museum Art count without opening the view — /api/packs
                            // is on the demo allowlist, so this one's fine to keep in demo mode.

    // Restore the view the user was last on (survives a browser refresh).
    let savedView = (() => { try { return localStorage.getItem('sd_admin_view'); } catch (e) { return null; } })();
    // Migrate the old split Discover/Browse-Catalog views to the merged Museum Art view.
    if (savedView === 'catalog' || savedView === 'discover') savedView = 'museum';
    const validViews = ['playlists', 'library', 'review', 'museum', 'devices', 'publisher', 'settings'];
    if (savedView && validViews.includes(savedView)) {
        switchView(savedView);
    }
    // Deep-link: /admin?view=publisher (from the /publisher redirect or the Help link) opens that view
    // even before its capability-gated nav button is visible. Strip the param after applying.
    try {
        const qp = new URLSearchParams(window.location.search).get('view');
        if (qp && validViews.includes(qp)) {
            switchView(qp);
            const u = new URL(window.location); u.searchParams.delete('view'); history.replaceState({}, '', u);
        }
    } catch (e) {}

    // Restore the collection that was open, so refresh returns to it (not the first one).
    // fetchPlaylists() (inside refreshData) reads currentPlaylistId to re-select it.
    const savedPlaylist = (() => { try { return localStorage.getItem('sd_admin_playlist'); } catch (e) { return null; } })();
    if (savedPlaylist && !isNaN(parseInt(savedPlaylist, 10))) {
        currentPlaylistId = parseInt(savedPlaylist, 10);
    }

    await refreshData();

    // Start background polling every 5 seconds for live updates
    startPolling();
}

/**
 * Handles Enter key on playlist input.
 */
function setupPlaylistInput() {
    const input = document.getElementById('new-playlist-name');
    input.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            createPlaylist();
        }
    });
}

/**
 * Creates a new playlist via the API.
 */
async function createPlaylist() {
    const input = document.getElementById('new-playlist-name');
    const name = input.value.trim();
    if (!name) return;

    try {
        const fd = new FormData();
        fd.append('name', name);
        const res = await fetch(`${API_BASE}/playlists`, { method: 'POST', body: fd });
        if (res.ok) {
            input.value = '';
            await refreshData();
        } else {
            const err = await res.json();
            showToast(`Error: ${err.detail}`, 'error');
        }
    } catch (error) {
        console.error('[Admin] Playlist creation failed:', error);
    }
}

/**
 * Periodically refreshes data to reflect background AI processing or uploads.
 */
function startPolling() {
    if (pollInterval) clearInterval(pollInterval);
    pollInterval = setInterval(async () => {
        // Only refresh if no modal is open to avoid disrupting user interaction
        const isModalOpen = document.getElementById('library-modal').style.display === 'flex' ||
                           document.getElementById('edit-overlay').classList.contains('open');

        if (!isModalOpen) {
            await refreshData();
            if (currentView === 'devices') refreshHostHealth();
        }
    }, 5000);
}

async function refreshData() {
    // We fetch in parallel for efficiency. Review/discovery are /artworks/pending + /api/discover/queue
    // — both denied by the demo gate (core/demo.py) and their view is hidden — so skip them in demo
    // rather than firing a 403 on every 5s poll tick forever.
    const jobs = [fetchPlaylists(), fetchLibrary()];
    if (!isDemoMode) jobs.push(fetchReviewQueue(), fetchDiscoveryQueue());
    await Promise.all(jobs);
}

function switchView(view) {
    if (gridSelectMode) exitSelectMode();   // leaving a grid cancels any multi-selection
    currentView = view;
    // Remember the active view so a browser refresh returns here instead of
    // snapping back to the default Collections screen.
    try { localStorage.setItem('sd_admin_view', view); } catch (e) {}
    document.getElementById('nav-playlists').classList.toggle('active', view === 'playlists');
    document.getElementById('nav-library').classList.toggle('active', view === 'library');
    document.getElementById('nav-review').classList.toggle('active', view === 'review');
    document.getElementById('nav-museum').classList.toggle('active', view === 'museum');
    document.getElementById('nav-devices').classList.toggle('active', view === 'devices');
    document.getElementById('nav-publisher').classList.toggle('active', view === 'publisher');
    document.getElementById('nav-settings').classList.toggle('active', view === 'settings');

    document.getElementById('view-playlists').classList.toggle('hidden', view !== 'playlists');
    document.getElementById('view-library').classList.toggle('hidden', view !== 'library');
    document.getElementById('view-review').classList.toggle('hidden', view !== 'review');
    document.getElementById('view-museum').classList.toggle('hidden', view !== 'museum');
    document.getElementById('view-devices').classList.toggle('hidden', view !== 'devices');
    document.getElementById('view-publisher').classList.toggle('hidden', view !== 'publisher');
    document.getElementById('view-settings').classList.toggle('hidden', view !== 'settings');

    // Opening the Review Queue is when a stale-or-fresh enrichment failure matters — re-read health
    // so the banner reflects now, not whenever the page was last loaded.
    if (view === 'review') refreshAiHealth();

    document.getElementById('sidebar-playlists').classList.toggle('hidden', view !== 'playlists');

    // On mobile, picking a view closes the slide-in drawer.
    document.body.classList.remove('sidebar-open');

    if (view === 'museum') enterMuseum();
    if (view === 'devices') enterDevices();
    if (view === 'publisher') enterPublisher();
    if (view === 'settings') { refreshRestoreStatus(); refreshCredits(); refreshApiTokens(); initTrmnlCard(); }
}

// Mobile-only: toggle the slide-in sidebar drawer (no-op visual on desktop).
function toggleSidebar() {
    document.body.classList.toggle('sidebar-open');
}
window.toggleSidebar = toggleSidebar;

// Transient, themed feedback. type: '' | 'success' | 'error'. Replaces native alert().
function showToast(message, type = '') {
    let c = document.getElementById('toast-container');
    if (!c) { c = document.createElement('div'); c.id = 'toast-container'; document.body.appendChild(c); }
    const t = document.createElement('div');
    t.className = 'toast' + (type ? ' ' + type : '');
    t.textContent = message;
    c.appendChild(t);
    requestAnimationFrame(() => t.classList.add('show'));
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 2600);
}
window.showToast = showToast;

// Themed modal replacing native confirm()/prompt(). confirmModal -> Promise<bool>;
// promptModal -> Promise<string|null> (null = cancelled). Both are async/awaitable.
function _buildModal({ message, input, placeholder = '', confirmText = 'OK', cancelText = 'Cancel', danger = false }) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.id = 'modal-overlay';
        const box = document.createElement('div');
        box.className = 'modal-box';
        const msg = document.createElement('p');
        msg.className = 'modal-msg';
        msg.textContent = message;
        box.appendChild(msg);
        let field = null;
        if (input) {
            field = document.createElement('input');
            field.placeholder = placeholder;
            box.appendChild(field);
        }
        const actions = document.createElement('div');
        actions.className = 'modal-actions';
        const cancel = document.createElement('button');
        cancel.textContent = cancelText;
        const ok = document.createElement('button');
        ok.className = 'btn-confirm' + (danger ? ' danger' : '');
        ok.textContent = confirmText;
        actions.append(cancel, ok);
        box.appendChild(actions);
        overlay.appendChild(box);
        document.body.appendChild(overlay);
        (field || ok).focus();
        const close = (val) => { overlay.remove(); resolve(val); };
        cancel.onclick = () => close(input ? null : false);
        ok.onclick = () => close(input ? (field ? field.value : '') : true);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(input ? null : false); });
        document.addEventListener('keydown', function esc(e) {
            if (e.key === 'Escape') { document.removeEventListener('keydown', esc); close(input ? null : false); }
        });
        if (field) field.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok.click(); });
    });
}
function confirmModal(message, opts = {}) { return _buildModal({ message, input: false, ...opts }); }
function promptModal(message, opts = {}) { return _buildModal({ message, input: true, ...opts }); }
window.confirmModal = confirmModal;
window.promptModal = promptModal;

// Trim a raw ISO timestamp (e.g. 2017-12-08T00:00:00Z) to a readable date for the editable field.
function _fmtDate(v) {
    if (!v) return '';
    return String(v).replace(/T\d{2}:\d{2}:\d{2}\S*$/, '');
}

// Surface the address other devices should use to reach this server. We echo the
// origin the admin was actually reached on (so LAN-IP / <host>.local just work), and
// warn when it's localhost (which other devices can't reach). This avoids reporting a
// bogus container IP — Docker bridging makes a server-side LAN-IP lookup unreliable.
function initServerAddress() {
    const el = document.getElementById('server-address');
    if (!el) return;
    el.textContent = window.location.origin;
    const host = window.location.hostname;
    if (host === 'localhost' || host === '127.0.0.1') {
        const note = document.getElementById('server-address-note');
        if (note) {
            note.style.display = 'block';
            note.innerHTML = "You're viewing this on the server itself, so this shows <code>localhost</code> — " +
                "other devices can't reach that. Point them at this machine's LAN address instead: find it with " +
                "<code>hostname -I</code>, or open this admin from another device via " +
                "<code>http://&lt;this-hostname&gt;.local:8000/admin</code> and this address will update to match.";
        }
    }
}

function copyServerAddress() {
    const txt = document.getElementById('server-address').textContent;
    if (navigator.clipboard) navigator.clipboard.writeText(txt);
    const c = document.getElementById('server-address-copied');
    if (c) { c.style.display = 'inline'; setTimeout(() => { c.style.display = 'none'; }, 1500); }
}
window.copyServerAddress = copyServerAddress;

// --- TRMNL card (Alias plugin) -----------------------------------------------
// Presets come from GET /api/settings/eink-devices (epaper.DEVICE_PRESETS is the single source).
// The Preview image is the only thing that fetches the pull URL, with a cache-buster that is NOT in the
// copied URL; each fetch advances that display's rotation.
let _trmnlWired = false;
// Same rule as core/appliance_settings.validate_display_id_runtime (letters, digits, space, '._-', 1-64),
// plus no bare '.'/'..' (HTTP clients collapse those out of the path).
function _trmnlIdError(id) {
    if (!id || id.length > 64 || id === '.' || id === '..') return 'Use 1–64 letters, digits, spaces, dots, dashes or underscores.';
    return /^[\p{L}\p{N} ._-]+$/u.test(id) ? '' : 'Use only letters, digits, spaces, dots, dashes or underscores.';
}
function _trmnlUrl() {
    const addr = document.getElementById('trmnl-address').value.trim().replace(/\/+$/, '');
    const id = document.getElementById('trmnl-display-id').value.trim() || 'trmnl';
    const model = document.getElementById('trmnl-model').value;
    const pl = document.getElementById('trmnl-playlist').value;
    if (!model || _trmnlIdError(id)) return '';
    let url = `${addr}/display/${encodeURIComponent(id)}/current.png?device=${encodeURIComponent(model)}`;
    if (pl) url += `&playlist=${encodeURIComponent(pl)}`;
    const rot = document.getElementById('trmnl-rotate').value;
    if (rot) url += `&rotate=${encodeURIComponent(rot)}`;
    return url;
}
function _trmnlFlash(text, ok) {
    const c = document.getElementById('trmnl-copied');
    c.textContent = text;
    c.style.color = ok ? 'var(--success-color)' : '#fbbf24';
    c.style.display = 'inline';
    clearTimeout(_trmnlFlash._t);
    _trmnlFlash._t = setTimeout(() => { c.style.display = 'none'; }, ok ? 1500 : 4000);
}
function updateTrmnlCard() {
    const addr = document.getElementById('trmnl-address').value.trim();
    let host = '';
    try { host = new URL(addr).hostname; } catch (e) { host = ''; }
    const isIPv4 = /^(\d{1,3}\.){3}\d{1,3}$/.test(host);
    document.getElementById('trmnl-address-note').style.display = isIPv4 ? 'none' : 'block';
    const id = document.getElementById('trmnl-display-id').value.trim() || 'trmnl';
    const idErr = _trmnlIdError(id);
    const idNote = document.getElementById('trmnl-id-note');
    idNote.textContent = idErr;
    idNote.style.display = idErr ? 'block' : 'none';
    document.getElementById('trmnl-rotate-note').style.display = document.getElementById('trmnl-rotate').value ? 'block' : 'none';
    const url = _trmnlUrl();
    document.getElementById('trmnl-url').textContent = url ||
        (document.getElementById('trmnl-model').value ? 'Fix the display ID above.' : 'Couldn’t load the TRMNL models — reload the page.');
    document.getElementById('trmnl-copy').disabled = !url;
    document.getElementById('trmnl-preview-btn').disabled = !url;
}
async function _trmnlCopy() {
    const url = _trmnlUrl();
    if (!url) return;
    // navigator.clipboard only exists on https/localhost; the admin is usually plain http on a LAN IP.
    try {
        if (!navigator.clipboard) throw new Error('no clipboard API');
        await navigator.clipboard.writeText(url);
        _trmnlFlash('Copied ✓', true);
        return;
    } catch (e) { /* fall through to the legacy path */ }
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (ok) { _trmnlFlash('Copied ✓', true); return; }
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('trmnl-url'));
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    _trmnlFlash('Selected — press Ctrl+C (⌘C) to copy', false);
}
async function initTrmnlCard() {
    const modelSel = document.getElementById('trmnl-model');
    if (!modelSel) return;
    if (!_trmnlWired) {
        _trmnlWired = true;
        document.getElementById('trmnl-address').value = window.location.origin;
        ['trmnl-model', 'trmnl-rotate', 'trmnl-playlist'].forEach(i => document.getElementById(i).addEventListener('change', updateTrmnlCard));
        ['trmnl-display-id', 'trmnl-address'].forEach(i => document.getElementById(i).addEventListener('input', updateTrmnlCard));
        document.getElementById('trmnl-copy').addEventListener('click', _trmnlCopy);
        const img = document.getElementById('trmnl-preview');
        const err = document.getElementById('trmnl-preview-error');
        img.addEventListener('load', () => { err.style.display = 'none'; img.style.display = 'block'; });
        img.addEventListener('error', () => { img.style.display = 'none'; err.style.display = 'block'; });
        document.getElementById('trmnl-preview-btn').addEventListener('click', () => {
            const url = _trmnlUrl();
            if (url) img.src = `${url}&_=${Date.now()}`;
        });
    }
    const getJson = u => fetch(u).then(r => { if (!r.ok) throw new Error(`${u}: ${r.status}`); return r.json(); });
    const prevModel = modelSel.value, plSel = document.getElementById('trmnl-playlist'), prevPl = plSel.value;
    try {
        const dev = await getJson(`${API_BASE}/api/settings/eink-devices`);
        modelSel.innerHTML = dev.map(d => `<option value="${_esc(d.id)}">${_esc(d.label)}</option>`).join('');
        if (prevModel) modelSel.value = prevModel;
    } catch (e) { modelSel.innerHTML = ''; }
    try {
        const pls = await getJson(`${API_BASE}/playlists`);
        plSel.innerHTML = '<option value="">(default collection)</option>' +
            pls.map(p => `<option value="${_esc(p.name)}">${_esc(p.name)}</option>`).join('');
        if (prevPl) plSel.value = prevPl;
    } catch (e) {
        if (!plSel.options.length) plSel.innerHTML = '<option value="">(default collection)</option>';
    }
    updateTrmnlCard();
}

// --- API & Integrations (public API v1 tokens, ADR-147) ----------------------
// GET/POST /api/settings/api-tokens, DELETE /api/settings/api-tokens/{id}. The plaintext token is in
// the POST response ONLY — it is shown once in a modal and never kept anywhere in the page afterwards.
function _apiTokenRowHTML(t) {
    const revoked = !!t.revoked_at;
    const scopes = (t.scopes || []).map(s => `<span class="badge">${_esc(s)}</span>`).join(' ');
    const created = t.created_at ? new Date(t.created_at).toLocaleDateString() : '—';
    const used = t.last_used_at ? new Date(t.last_used_at).toLocaleString() : 'never';
    const action = revoked
        ? `<span style="font-size:0.75rem; color:#94a3b8;">Revoked</span>`
        : `<button class="secondary" data-revoke="${_esc(t.id)}" data-name="${_esc(t.name)}" style="padding:6px 12px; border-color:#ef4444; color:#ef4444;">Revoke</button>`;
    return `<div style="display:flex; gap:12px; align-items:center; justify-content:space-between; flex-wrap:wrap; padding:10px 12px; border:1px solid var(--border-color); border-radius:8px;${revoked ? ' opacity:0.5;' : ''}">
        <div style="min-width:0;">
            <div style="font-size:0.88rem; font-weight:600; overflow-wrap:anywhere;">${_esc(t.name)} ${scopes}</div>
            <div style="font-size:0.74rem; color:#94a3b8;">Created ${_esc(created)} · last used ${_esc(used)}</div>
        </div>${action}</div>`;
}

async function refreshApiTokens() {
    const box = document.getElementById('api-token-list');
    if (!box) return;
    try {
        const res = await fetch(`${API_BASE}/api/settings/api-tokens`);
        if (!res.ok) {
            const b = await res.json().catch(() => ({}));
            showToast(typeof b.detail === 'string' ? b.detail : 'Could not load tokens', 'error');
            throw new Error(res.status);
        }
        const rows = await res.json();
        box.innerHTML = rows.length
            ? rows.map(_apiTokenRowHTML).join('')
            : '<span style="font-size:0.8rem; color:#94a3b8;">No tokens yet.</span>';
        box.querySelectorAll('[data-revoke]').forEach(b => {
            b.onclick = () => revokeApiToken(b.dataset.revoke, b.dataset.name);
        });
    } catch (e) {
        box.innerHTML = '<span style="font-size:0.8rem; color:#ef4444;">Could not load tokens.</span>';
    }
}

// Show a freshly minted token exactly once. Built with createElement/textContent (never innerHTML).
function showNewTokenModal(name, token) {
    const overlay = document.createElement('div');
    overlay.id = 'modal-overlay';
    const box = document.createElement('div');
    box.className = 'modal-box';
    const msg = document.createElement('p');
    msg.className = 'modal-msg';
    msg.textContent = `Token "${name}" created. Copy it now — you won't see it again. If you lose it, revoke it and make a new one.`;
    const code = document.createElement('code');
    code.id = 'api-token-plain';
    code.textContent = token;
    code.style.cssText = 'display:block; background:#0f172a; border:1px solid var(--border-color); padding:10px 12px; border-radius:8px; font-size:0.82rem; word-break:break-all; user-select:all; margin-bottom:18px; color:var(--success-color);';
    const actions = document.createElement('div');
    actions.className = 'modal-actions';
    const copy = document.createElement('button');
    copy.textContent = 'Copy';
    const done = document.createElement('button');
    done.className = 'btn-confirm';
    done.textContent = "Done, I've saved it";
    actions.append(copy, done);
    box.append(msg, code, actions);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    done.focus();
    copy.onclick = async () => {
        try { await navigator.clipboard.writeText(token); showToast('Token copied', 'success'); }
        catch (e) {
            const r = document.createRange(); r.selectNodeContents(code);
            const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
            showToast('Press Ctrl+C to copy the selected token');
        }
    };
    done.onclick = () => { code.textContent = ''; overlay.remove(); };   // not Esc / click-outside: easy to dismiss by accident
}

async function createApiToken() {
    const nameEl = document.getElementById('api-token-name');
    const name = nameEl.value.trim();
    const scopes = ['read', 'control'].filter(s => document.getElementById('api-scope-' + s).checked);
    if (!name) { showToast('Give the token a name', 'error'); nameEl.focus(); return; }
    if (!scopes.length) { showToast('Pick at least one scope', 'error'); return; }
    const btn = document.getElementById('api-token-create-btn');
    btn.disabled = true;
    try {
        const res = await fetch(`${API_BASE}/api/settings/api-tokens`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, scopes }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) { showToast(typeof body.detail === 'string' ? body.detail : 'Could not create the token', 'error'); return; }
        nameEl.value = '';
        showNewTokenModal(body.name, body.token);
        refreshApiTokens();
    } catch (e) {
        showToast('Could not create the token', 'error');
    } finally { btn.disabled = false; }
}

async function revokeApiToken(id, name) {
    const ok = await confirmModal(`Revoke "${name}"? Anything using it stops working immediately. This can't be undone.`,
                                  { confirmText: 'Revoke', danger: true });
    if (!ok) return;
    try {
        const res = await fetch(`${API_BASE}/api/settings/api-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (!res.ok) {
            const b = await res.json().catch(() => ({}));
            showToast(typeof b.detail === 'string' ? b.detail : 'Could not revoke the token', 'error');
        } else showToast('Token revoked', 'success');
    } catch (e) { showToast('Could not revoke the token', 'error'); }
    refreshApiTokens();
}
window.createApiToken = createApiToken;

// --- Public demo mode (SD_DEMO_MODE=1, core/demo.py) -------------------------
// GET /api/demo tells us whether this box is the public demo. When it is: add body.demo (CSS hook +
// the few JS hides below), banner at the top, and hide the nav tabs / sidebar controls that only lead
// to mutations the server-side gate already 403s (this is UX polish — the real backstop is the gate).
let isAppliance = null;   // null = unknown (probe /api/health/host); false = generic server, never probe
async function initDemoMode() {
    let demo;
    try {
        demo = await fetch(`${API_BASE}/api/demo`).then(r => r.json());
    } catch (e) { return false; }
    if (demo && typeof demo.appliance === 'boolean') isAppliance = demo.appliance;
    if (!demo || !demo.demo) return false;
    isDemoMode = true;

    // body.demo is the CSS hook for every individual mutation control (see app.css's
    // `body.demo [data-mutates]` rule) — those are marked at creation time, in admin.html for static
    // markup and in the grid-template functions below for dynamically rendered cards.
    document.body.classList.add('demo');

    // Whole nav tabs that are nothing but mutation surfaces (not just individual controls within an
    // otherwise-browsable view) — hidden directly since there's no single element to attribute-mark.
    const hideIds = ['nav-review', 'nav-settings', 'nav-devices', 'nav-publisher'];
    hideIds.forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });
    document.querySelectorAll('a[href="/studio"]').forEach(el => { el.style.display = 'none'; });

    // Top banner — built with createElement/textContent (never innerHTML) since repo_url/releases_url,
    // though server-controlled constants here, still shouldn't set an unsanitized href via innerHTML.
    const banner = document.createElement('div');
    banner.id = 'demo-banner';  // styled in app.css — fixed, because the admin <body> is a flex row
    const label = document.createElement('span');
    label.textContent = "You're browsing the Pieria demo (read-only). Put it on your own wall →";
    const repoLink = document.createElement('a');
    repoLink.href = demo.repo_url; repoLink.target = '_blank'; repoLink.rel = 'noopener';
    repoLink.textContent = 'GitHub';
    const dlLink = document.createElement('a');
    dlLink.href = demo.releases_url; dlLink.target = '_blank'; dlLink.rel = 'noopener';
    dlLink.textContent = 'Download';
    banner.append(label, repoLink, dlLink);
    document.body.insertBefore(banner, document.body.firstChild);

    return true;
}

// --- Devices (all-in-one appliance only) ------------------------------------
// GET /api/health/host is 404 unless SD_APPLIANCE_MODE=all-in-one, so a successful
// fetch is exactly the signal that this box is a manageable appliance. On a generic
// server or a thin client the tab stays hidden.
async function initDevicesCapability() {
    const btn = document.getElementById('nav-devices');
    if (!btn || isAppliance === false) return;
    try {
        const res = await fetch(`${API_BASE}/api/health/host`);
        if (res.ok) btn.style.display = '';
    } catch (e) { /* not an appliance — leave hidden */ }
}

function enterDevices() {
    refreshHostHealth();
    refreshUpdateCheck(false);
}

// ADR-071: surface "is there a newer release?" in the Maintenance panel. Notify-only — the user
// decides when to apply. `force` triggers a live GitHub check (rate-limited server-side); the default
// reads the daily-refreshed cache so opening the tab is cheap.
let _updateTarget = null;       // the server's default release tag, remembered so the button + confirm name it
let _updateRunning = null;      // the running version's tag (v<current>); target !== this means an update
async function refreshUpdateCheck(force) {
    const line = document.getElementById('update-check-line');
    const notes = document.getElementById('update-notes');
    if (!line) return;
    if (force) line.textContent = 'Checking…';
    let d;
    try {
        const res = await fetch(`${API_BASE}/api/appliance/update/check${force ? '?refresh=true' : ''}`);
        if (!res.ok) { line.textContent = 'Update check unavailable.'; return; }
        d = await res.json();
    } catch (e) { line.textContent = 'Couldn’t reach the update service.'; return; }

    _updateTarget = d.target || null;
    _updateRunning = d.current ? `v${d.current}` : null;
    const newer = d.target ? d.target !== _updateRunning : !!d.update_available;
    notes.style.display = 'none';
    if (newer) {
        line.innerHTML = `⬆ <b style="color:#fbbf24;">Update available:</b> ` +
            `${_esc(d.latest_name || d.latest)} ` +
            `<span style="color:#64748b;">(you have v${_esc(d.current)})</span>`;
        if (d.notes) {
            notes.style.display = 'block';
            notes.textContent = d.notes;
        }
    } else if (d.no_releases) {
        line.innerHTML = `You’re on v${_esc(d.current)}. <span style="color:#64748b;">No published releases yet.</span>`;
    } else if (d.error && !d.latest) {
        line.textContent = `On v${d.current}. Couldn’t check for updates just now.`;
    } else {
        line.innerHTML = `✓ <span style="color:var(--success-color);">Up to date</span> ` +
            `<span style="color:#64748b;">(v${_esc(d.current)})</span>`;
    }
    // The button always names the release it installs; with nothing newer it's a reinstall.
    const b = document.getElementById('maint-update-app');
    if (b && _updateTarget) b.textContent = newer ? `⬆ Update to ${_updateTarget}` : `↻ Reinstall ${_updateTarget}`;
}
window.refreshUpdateCheck = refreshUpdateCheck;

function _fmtUptime(s) {
    if (s == null) return '—';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
}

function _metricTile(label, value, warn) {
    const color = warn ? '#fbbf24' : 'var(--success-color)';
    return `<div style="background:#0f172a; border:1px solid var(--border-color); border-radius:8px; padding:12px 14px;">
        <div style="font-size:0.68rem; color:#94a3b8; text-transform:uppercase; letter-spacing:0.05rem;">${label}</div>
        <div style="font-size:1.05rem; color:${color}; margin-top:4px;">${value}</div>
    </div>`;
}

function _renderHostHealth(host) {
    const grid = document.getElementById('host-health-grid');
    if (!grid) return;
    const load = host.loadavg ? host.loadavg.map(n => n.toFixed(2)).join(' ') : '—';
    const temp = host.temp_c != null ? `${host.temp_c} °C` : '—';
    const mem = host.memory ? `${host.memory.used_pct}% of ${host.memory.total_mb} MB` : '—';
    const disk = host.disk ? `${host.disk.free_gb} GB free (${host.disk.used_pct}% used)` : '—';
    const uptime = _fmtUptime(host.uptime_s);

    let throttle, throttleWarn = false;
    if (host.throttled === 'unavailable' || host.throttled == null) {
        throttle = 'unavailable';
    } else {
        const t = host.throttled;
        if (t.active && t.active.length) { throttle = '⚠ ' + t.active.join(', '); throttleWarn = true; }
        else if (t.occurred && t.occurred.length) { throttle = 'OK (since boot: ' + t.occurred.join(', ') + ')'; throttleWarn = true; }
        else { throttle = 'OK'; }
    }

    // Self-heal (watchdog): show mode + health + any action. Warn if it's actually acting (enforce +
    // a real action) or currently seeing the box as unhealthy.
    let selfheal = null, selfhealWarn = false;
    const wd = host.watchdog;
    if (wd) {
        const acting = wd.action && wd.action !== 'none';
        const unhealthy = wd.server_ok === 0 || wd.kiosk_ok === 0;
        selfheal = `${wd.mode}${acting ? ' · ' + wd.action : (unhealthy ? ' · watching' : ' · healthy')}`;
        selfhealWarn = unhealthy || (acting && !String(wd.action).startsWith('observe'));
    }

    grid.innerHTML =
        _metricTile('CPU Load', load) +
        _metricTile('Temperature', temp, host.temp_c != null && host.temp_c >= 75) +
        _metricTile('Memory', mem, host.memory && host.memory.used_pct >= 90) +
        _metricTile('Disk', disk, host.disk && host.disk.used_pct >= 90) +
        _metricTile('Uptime', uptime) +
        _metricTile('Power / Throttle', throttle, throttleWarn) +
        (selfheal ? _metricTile('Self-heal', selfheal, selfhealWarn) : '');
}

// Watchdog "gave up" warning (1.1). Shown only for watchdog_state.state === 'gave_up'; "ok" and
// "unknown" hide it, so it clears on the first poll after the watchdog recovers.
function _renderWatchdogAlert(host) {
    const el = document.getElementById('watchdog-alert');
    if (!el) return;
    const ws = host.watchdog_state;
    if (!ws || ws.state !== 'gave_up') { el.hidden = true; el.innerHTML = ''; return; }
    const what = String(ws.surface || 'display');
    const eink = what === 'eink';
    const failed = eink ? 'The e-ink display client has stopped'
        : (what.includes('eink') ? 'The screen and the e-ink display client have stopped' : 'The screen has stopped updating');
    const since = ws.since ? ` since ${_esc(new Date(ws.since).toLocaleString())}` : '';
    const tried = ws.last_action
        ? `Last automatic fix tried: <code>${_esc(ws.last_action)}</code>${ws.last_action_at ? ' at ' + _esc(new Date(ws.last_action_at).toLocaleTimeString()) : ''}.`
        : 'No automatic fix has succeeded.';
    // One recovery action: restarting the picture fixes a wedged browser; an e-ink-only fault needs a reboot.
    const btn = eink
        ? `<button class="danger" onclick="applianceAction('reboot')">⏻ Reboot</button>`
        : `<button class="secondary" onclick="applianceAction('relaunch-kiosk')">🖵 Restart display</button>`;
    el.innerHTML = `<h3>⚠ Self-heal gave up</h3>
        <p>${failed}${since}, and the automatic recovery ladder is exhausted (${ws.attempts != null ? _esc(ws.attempts) + ' failed checks' : 'repeated failures'}). It will not try again by itself.</p>
        <p class="alert-meta">${tried}</p>
        <p class="alert-meta">${_esc(ws.reason || '')}</p>
        <div class="alert-actions">${btn}</div>
        <p class="alert-meta">${eink ? '' : 'If restarting the display does not bring the picture back, use Reboot below.'}</p>`;
    el.hidden = false;
}

function _renderActiveDisplays(displays) {
    const el = document.getElementById('active-displays-list');
    if (!el) return;
    if (!displays || !displays.length) {
        el.innerHTML = '<span style="color:#94a3b8;">No displays connected in the last 15s.</span>';
        return;
    }
    el.innerHTML = displays.map(d => {
        const art = d.artwork;
        const thumb = art
            ? `<img src="${_esc(art.thumb_url)}" alt="" style="width:44px;height:44px;border-radius:6px;object-fit:cover;background:#1e293b;flex:0 0 auto;">`
            : `<span style="width:44px;height:44px;border-radius:6px;background:#1e293b;flex:0 0 auto;"></span>`;
        // Museum/user data — escape title, artist, and collection name.
        const artist = (art && !art.is_personal && art.agent_name) ? ' — ' + _esc(art.agent_name) : '';
        const nowShowing = art
            ? `<div style="color:var(--text-color);font-size:0.9rem;">▶ ${_esc(art.title || 'Untitled')}${artist}</div>`
            : `<div style="color:#94a3b8;font-size:0.9rem;">Idle — nothing showing yet</div>`;
        const coll = d.playlist ? `<div style="color:#94a3b8;font-size:0.75rem;">in “${_esc(d.playlist)}” collection</div>` : '';
        return `<div style="display:flex; align-items:center; gap:10px; padding:8px 0; border-bottom:1px solid var(--border-color);">
            ${thumb}
            <div style="min-width:0;">
                <div style="display:flex; align-items:center; gap:6px;">
                    <span style="color:var(--success-color);">●</span>
                    <code style="color:var(--text-color);">${_esc(d.display_id)}</code>
                </div>
                ${nowShowing}${coll}
            </div>
        </div>`;
    }).join('');
}

async function refreshHostHealth() {
    try {
        const res = await fetch(`${API_BASE}/api/health/host`);
        if (!res.ok) return;
        const data = await res.json();
        _renderHostHealth(data.host || {});
        _renderWatchdogAlert(data.host || {});
        _renderActiveDisplays(data.displays || []);
        _renderDeviceSettings(data.host || {});
        renderOsUpdates(data.host || {});
        _renderOsSchedule(data.host || {});
        _renderLastUpdateLog(data.host || {});
        const stamp = document.getElementById('device-health-updated');
        if (stamp) stamp.textContent = '· updated ' + new Date().toLocaleTimeString();
    } catch (e) { /* transient — next poll retries */ }
}

// --- Appliance maintenance: GUI-triggered host updates ----------------------
let _maintPoll = null;
function _updateAppPrompt(ref, explicit) {
    // Name the target so the confirm is honest about what's being installed.
    const tail = 'rebuilds — the display drops briefly while the container restarts.';
    if (ref === 'main')
        return `Install unreleased development code from origin/main? This is not a release and may be unfinished. It ${tail}`;
    if (!ref)
        return `Install the newest release this box knows about, or reinstall the current one? It ${tail} Your art and settings are kept.`;
    if (explicit)
        return `Install ${ref}? This installs that release and ${tail} Your art and settings are kept.`;
    if (ref !== _updateRunning)
        return `Update to ${ref} now? This installs that release and ${tail}`;
    return `Reinstall ${ref}? This puts the released version back and rebuilds. Your art and settings are kept. The display drops briefly while the container restarts.`;
}
// Every confirm says what actually happens on the device. These actions are irreversible from a
// browser — the box has no shell (ADR-064) — so a vague prompt is a trap, not a courtesy.
const _MAINT_PROMPTS = {
    'update-scripts': 'Re-run the appliance installer to refresh the kiosk scripts and services?',
    'update-system': 'Install the available Raspberry Pi OS updates now?\n\nThe screen goes dark for several minutes. If the kernel, firmware or container runtime is among them, the box reboots on its own when it\u2019s done. Best done at a time nobody is looking at the art.',
    'check-os-updates': null,
    'reboot': 'Reboot this device now?',
    'relaunch-kiosk': 'Restart the picture on the screen? It goes dark for a few seconds. Nothing else is affected.',
    'restart-app': 'Restart the Pieria app? The screen goes dark for up to a minute and the phone remote is briefly unavailable.',
    'poweroff': 'Shut this box down?\n\nThere is no remote power-on — someone has to unplug it and plug it back in to turn it on again.',
    'support-bundle': 'Collect this box\u2019s logs and versions into a downloadable file? Wi-Fi passwords and API keys are removed before it is written.',
    'reopen-setup': 'Move this display to a new Wi-Fi network?\n\nThe box reboots into its own “Pieria-Setup” Wi-Fi hotspot and waits for you to join it from a phone. This admin page is gone until you finish setup. Your art, collections and settings are kept.',
};
const _MAINT_DANGER = new Set(['reboot', 'update-app', 'reopen-setup', 'poweroff']);

function _maintButtons(disabled) {
    document.querySelectorAll('[data-maint]').forEach(b => { b.disabled = disabled; });
}

/**
 * Queue a whitelisted host action through the sd-update bridge.
 *   extra  — the action's declared fields (the endpoint drops anything it didn't ask for).
 *   opts   — { prompt: string|null (null skips the confirm), confirmText, danger }.
 */
async function applianceAction(action, extra = {}, opts = {}) {
    // `in`, not `||`: a null entry in the table means "this one needs no confirmation" and must not
    // fall through to the generic prompt.
    // update-app: resolve ONE ref up front; the prompt and the request body both use exactly this value.
    let ref = action === 'update-app' ? extra.ref : undefined;
    if (action === 'update-app' && !ref) {
        if (!_updateTarget) await refreshUpdateCheck(false);
        ref = _updateTarget || undefined;
    }
    const prompt = opts.prompt !== undefined ? opts.prompt
        : (action === 'update-app' ? _updateAppPrompt(ref, !!extra.ref)
            : (action in _MAINT_PROMPTS ? _MAINT_PROMPTS[action] : `Run ${action}?`));
    if (prompt !== null) {
        const ok = await confirmModal(prompt, {
            confirmText: opts.confirmText || (action === 'reboot' ? 'Reboot' : 'Proceed'),
            danger: opts.danger !== undefined ? opts.danger : _MAINT_DANGER.has(action),
        });
        if (!ok) return false;
    }
    const statusEl = document.getElementById('maint-status');
    statusEl.style.display = 'block';
    statusEl.textContent = '⏳ Queued…';
    _maintButtons(true);
    try {
        // update-app sends the ref the prompt named (ADR-071); 'main' = deliberate origin/main install.
        const body = { action, ...extra };
        if (action === 'update-app' && ref) body.ref = ref;
        const res = await fetch(`${API_BASE}/api/appliance/update`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            const e = await res.json().catch(() => ({}));
            statusEl.textContent = '✗ ' + (e.detail || 'request failed');
            _maintButtons(false);
            return false;
        }
        _pollMaint();
        return true;
    } catch (e) {
        statusEl.textContent = '✗ ' + e.message;
        _maintButtons(false);
        return false;
    }
}
window.applianceAction = applianceAction;

function _pollMaint() {
    if (_maintPoll) clearInterval(_maintPoll);
    _maintPoll = setInterval(async () => {
        let data;
        try {
            const res = await fetch(`${API_BASE}/api/appliance/update/status`);
            if (!res.ok) return;   // mid-update the container may be restarting — keep polling
            data = await res.json();
        } catch (e) { return; }    // transient (rebuild/reboot drops the server) — keep polling
        const statusEl = document.getElementById('maint-status');
        const logEl = document.getElementById('maint-log');
        const icon = { queued: '⏳', running: '⏳', done: '✓', error: '✗' }[data.state] || '';
        statusEl.textContent = `${icon} ${data.state}${data.message ? ' — ' + data.message : ''}`;
        if (data.log_tail && data.log_tail.length) {
            logEl.style.display = 'block';
            logEl.textContent = data.log_tail.join('\n');
        }
        if (['done', 'error', 'idle'].includes(data.state)) {
            clearInterval(_maintPoll); _maintPoll = null;
            const msg = String(data.message || '');
            if (/^rebooting/.test(msg)) {
                // The server is going away under us. Don't re-enable the buttons into a dead box —
                // wait for it to answer again, then reload so the whole page reflects the new state.
                statusEl.textContent = '⏳ Rebooting — this page reloads when the device is back…';
                _waitForDeviceBack();
                return;
            }
            if (/^powering off/.test(msg)) {
                statusEl.textContent = '⏼ Powered off. To turn it back on, unplug the power and plug it in again.';
                return;   // buttons stay disabled: there is nothing left to talk to
            }
            if (data.action === 'set-hostname' && data.state === 'done' && data.new_hostname) {
                _goToNewAddress(data.new_hostname, data.ips);
                return;   // this page is about to be at the wrong address — leave the buttons off
            }
            if (_hostnameRedirectTimer) { clearTimeout(_hostnameRedirectTimer); _hostnameRedirectTimer = null; }
            _maintButtons(false);
            refreshHostHealth();      // pick up the new conf / bundle / update state
        }
    }, 2500);
}

// --- OS updates (appliance only, ADR-119) ------------------------------------
// The APP (a Pieria release) and the SYSTEM (Raspberry Pi OS packages) are different things on
// different cadences. This renders the system half from the nightly sd-os-check report.
let _osScheduleLoaded = false;

function _ago(iso) {
    if (!iso) return 'never';
    const secs = (Date.now() - new Date(iso).getTime()) / 1000;
    if (!isFinite(secs) || secs < 0) return 'just now';
    if (secs < 3600) return `${Math.max(1, Math.round(secs / 60))} min ago`;
    if (secs < 86400) return `${Math.round(secs / 3600)} h ago`;
    return `${Math.round(secs / 86400)} d ago`;
}

function renderOsUpdates(host) {
    const line = document.getElementById('os-updates-line');
    if (!line) return;
    const btn = document.getElementById('maint-update-system');
    const os = host.os_updates;

    if (!os) {
        line.innerHTML = 'No check has run yet. ' + _osCheckLink();
        if (btn) btn.disabled = true;
        return;
    }
    if (os.error) {
        // Almost always "no network". Say what it was, not "exit 100".
        line.innerHTML = `<span style="color:#fbbf24;">⚠ Couldn\u2019t check for system updates:</span> ` +
            `${_esc(os.error)} <span style="color:#64748b;">(${_esc(_ago(os.checked_at))})</span> ` + _osCheckLink();
        if (btn) btn.disabled = true;
        return;
    }
    if (!os.count) {
        line.innerHTML = `✓ <span style="color:var(--success-color);">System is up to date</span> ` +
            `<span style="color:#64748b;">(checked ${_esc(_ago(os.checked_at))})</span> ` + _osCheckLink();
        if (btn) btn.disabled = true;
        return;
    }

    // Name the packages people recognise rather than a bare count — "69 packages" tells nobody
    // whether the thing that froze their TV is among them.
    const notable = (os.packages || [])
        .filter(p => /^(chromium|cage|linux-image|raspberrypi-kernel|rpi-eeprom|docker|containerd)/.test(p.name))
        .slice(0, 3)
        .map(p => `${_esc(p.name)} ${_esc(p.to)}`);
    const reboot = os.reboot_likely
        ? ` · <span style="color:#fbbf24;">reboot likely (${_esc((os.reboot_reasons || []).slice(0, 3).join(', '))})</span>`
        : ' · no reboot expected';
    const removals = (os.removals && os.removals.length)
        ? ` · ${os.removals.length} to be removed` : '';
    line.innerHTML = `<b style="color:#fbbf24;">${os.count} update${os.count === 1 ? '' : 's'} available</b>` +
        (notable.length ? ` <span style="color:#cbd5e1;">incl. ${notable.join(', ')}</span>` : '') +
        reboot + removals +
        ` <span style="color:#64748b;">· checked ${_esc(_ago(os.checked_at))}</span> ` + _osCheckLink();
    if (btn) btn.disabled = false;
}

function _osCheckLink() {
    return `<a href="#" onclick="applianceAction('check-os-updates'); return false;" ` +
        `style="margin-left:6px; color:var(--accent-color, #6366f1); font-size:0.78rem;">check now</a>`;
}

function _osScheduleChanged() {
    const weekly = document.getElementById('os-schedule').value === 'weekly';
    document.getElementById('os-schedule-time').style.display = weekly ? '' : 'none';
}

function _renderOsSchedule(host) {
    if (_osScheduleLoaded) return;      // don't clobber a half-made choice on the 5s poll
    const conf = (host.conf && host.conf.values) || {};
    const sel = document.getElementById('os-schedule');
    const time = document.getElementById('os-schedule-time');
    if (!sel || !time) return;
    sel.value = conf.OS_UPDATE_SCHEDULE === 'weekly' ? 'weekly' : 'off';
    if (conf.OS_UPDATE_TIME) time.value = conf.OS_UPDATE_TIME;
    _osScheduleChanged();
    _osScheduleLoaded = true;
}

async function saveOsSchedule() {
    const schedule = document.getElementById('os-schedule').value;
    const time = document.getElementById('os-schedule-time').value || '03:00';
    const prompt = schedule === 'weekly'
        ? `Install system updates automatically every Sunday at ${time}?\n\nThis runs unattended: it installs whatever Raspberry Pi OS offers and reboots the box if the kernel, firmware or container runtime changed. A week the box is switched off is skipped, not caught up later.`
        : 'Turn automatic system updates off? You can still update on demand from this page.';
    await applianceAction('set-os-schedule', { schedule, time }, { prompt, danger: schedule === 'weekly' });
    _osScheduleLoaded = false;
    _dsLoaded = false;
}

// The last run's log, collapsed. status.json is overwritten by the next action, so after a reboot
// this is the only record of what the previous one actually did.
function _renderLastUpdateLog(host) {
    const details = document.getElementById('last-update-details');
    const pre = document.getElementById('last-update-log');
    if (!details || !pre) return;
    const lines = host.last_update_log;
    const busy = document.getElementById('maint-log');
    if (!lines || !lines.length || (busy && busy.style.display !== 'none')) {
        details.style.display = 'none';
        return;
    }
    details.style.display = '';
    pre.textContent = lines.join('\n');
}

window.renderOsUpdates = renderOsUpdates;
window.saveOsSchedule = saveOsSchedule;
window._osScheduleChanged = _osScheduleChanged;

// --- Device settings (appliance only, ADR-119) -------------------------------
// The boot conf, editable from here because a shipped box has no other management surface: sshd is
// off and every password is locked (ADR-064). Values come from data/appliance/conf.json, which the
// host exports after every edit — the app itself cannot read /boot/firmware.
let _dsLoaded = false;          // don't clobber a field the user is mid-edit on every 5s poll
let _previewTimer = null;

function _dsFillTimezones() {
    const list = document.getElementById('ds-timezone-list');
    if (!list || list.childElementCount) return;
    // Intl.supportedValuesOf is ES2022 — guarded, because the datalist is a convenience and the
    // field stays free text (and server-validated) without it.
    let zones = [];
    try { zones = Intl.supportedValuesOf('timeZone') || []; } catch (e) { zones = []; }
    list.innerHTML = zones.map(z => `<option value="${_esc(z)}">`).join('');
}

function _renderDeviceSettings(host) {
    const card = document.getElementById('device-settings-card');
    if (!card) return;
    const conf = (host.conf && host.conf.values) || {};
    _dsFillTimezones();

    if (!_dsLoaded) {
        const name = document.getElementById('ds-display-name');
        if (name) name.value = conf.DISPLAY_ID || '';
        const hn = document.getElementById('ds-hostname');
        if (hn) hn.value = conf.HOSTNAME || '';
        const hnHint = document.getElementById('ds-hostname-hint');
        if (hnHint && conf.HOSTNAME) hnHint.innerHTML =
            `Currently <b>${_esc(conf.HOSTNAME)}.local</b> — the address of this admin page. ` +
            'Lowercase letters, numbers and hyphens. Changing it moves the address.';
        const orient = document.getElementById('ds-orientation');
        if (orient) orient.value = conf.ROTATE || 'landscape';
        const wd = document.getElementById('ds-watchdog');
        if (wd) wd.value = conf.WATCHDOG || 'observe';
        const tz = document.getElementById('ds-timezone');
        if (tz) {
            // A Pi OS image boots set to Europe/London, so a blank TIMEZONE= is wrong for most homes
            // and only shows up when the schedule fires hours off (ADR-118). Offer this browser's
            // zone as the starting point rather than making the user know the IANA name.
            let guess = '';
            try { guess = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
            tz.value = conf.TIMEZONE || guess;
        }
        _dsLoaded = true;
    }

    const link = document.getElementById('ds-bundle-link');
    const bline = document.getElementById('ds-bundle-line');
    const bundle = host.support_bundle;
    if (link && bundle && bundle.exists) {
        link.style.display = '';
        const kb = Math.max(1, Math.round((bundle.size_bytes || 0) / 1024));
        if (bline) bline.textContent =
            `Last bundle: ${new Date(bundle.created_at).toLocaleString()} · ${kb} KB. ` +
            'Wi-Fi passwords and API keys are removed before it is written.';
    } else if (link) {
        link.style.display = 'none';
    }

    // Both halves of the clock. ADR-118's whole failure was that nothing showed them together: the
    // Pi sat on Europe/London while the container ran on UTC, and Night & Quiet Hours followed the
    // container. A disagreement here is the symptom, made visible.
    const line = document.getElementById('ds-clock-line');
    if (line) {
        const hostTz = (host.conf && host.conf.host_timezone) || '—';
        const ctz = host.container_tz || {};
        const appTz = (ctz.tzname && ctz.tzname[0]) || '—';
        const appNow = ctz.now ? ctz.now.replace('T', ' ') : '';
        const disagree = ctz.matches_host === false;   // decided server-side, by UTC offset
        line.className = 'ds-hint' + (disagree ? ' ds-warn' : '');
        line.innerHTML = `Device: <b>${_esc(hostTz)}</b> · app clock: <b>${_esc(appTz)}</b>` +
            (appNow ? ` (${_esc(appNow)})` : '') +
            (disagree
                ? ' — these disagree, so Night &amp; Quiet Hours may fire at the wrong time. Saving the zone fixes both.'
                : ' · Night &amp; Quiet Hours follow this clock.');
    }
}

async function saveDisplayName() {
    const el = document.getElementById('ds-display-name');
    const value = (el.value || '').trim();
    if (!value) return;
    const queued = await applianceAction('set-display-name', { display_id: value }, {
        prompt: `Rename this display to “${value}”? The picture relaunches, and the phone remote will show the new name. Names are lowercased (“Living Room” becomes living_room).`,
    });
    if (queued) _dsLoaded = false;   // on cancel keep the typed value
}

// Renaming the network name MOVES this page: the old <name>.local stops answering once avahi
// re-announces, so the status poll below may die with it. Hence two exits to the new address — the
// normal one when the host reports `done`, and a timer for when the connection went first.
let _hostnameRedirectTimer = null;
// Mirrors sd-conf RESERVED_HOSTNAMES: sd-hostname re-rolls these on every boot (a test pins the pairing).
const _RESERVED_HOSTNAMES = ['raspberrypi', 'pieria', 'pieria-setup', 'pieria-bench-pi', 'localhost'];
const _isIpLiteral = h => /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':');

function _goToNewAddress(newName, ips) {
    if (_hostnameRedirectTimer) { clearTimeout(_hostnameRedirectTimer); _hostnameRedirectTimer = null; }
    const port = location.port ? `:${location.port}` : '';
    // Opened by IP? The IP survives a rename; <new>.local may not resolve from this browser. Stay put.
    const onIp = _isIpLiteral(location.hostname);
    const url = onIp ? `${location.protocol}//${location.host}/admin` : `${location.protocol}//${newName}.local${port}/admin`;
    const ip = onIp ? '' : (ips || []).find(a => /^\d+\.\d+\.\d+\.\d+$/.test(a));
    const statusEl = document.getElementById('maint-status');
    statusEl.style.display = 'block';
    statusEl.innerHTML = `✓ Renamed. Taking you to <a href="${_esc(url)}">${_esc(url)}</a>` +
        (ip ? ` · if that doesn\u2019t load, try <a href="${_esc(location.protocol + '//' + ip + port + '/admin')}">${_esc(ip)}</a>` : '') +
        '…';
    setTimeout(() => { location.href = url; }, 4000);
}

async function saveHostname() {
    const el = document.getElementById('ds-hostname');
    const value = (el.value || '').trim().toLowerCase();
    if (!value) return;
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(value) || _RESERVED_HOSTNAMES.includes(value)) {
        const hint = document.getElementById('ds-hostname-hint');
        hint.textContent = _RESERVED_HOSTNAMES.includes(value)
            ? `\u201c${value}\u201d is reserved \u2014 the device would rename itself on reboot. Pick another name.`
            : 'Use 1\u201363 lowercase letters, numbers or hyphens, not starting or ending with a hyphen.';
        return;
    }
    const queued = await applianceAction('set-hostname', { hostname: value }, {
        prompt: `Rename this device to “${value}”?\n\nThe admin address will change to ${value}.local — this page, any bookmarks and the phone remote will need the new address. The picture relaunches, and this page takes you to the new address when it\u2019s done.`,
        danger: true, confirmText: 'Rename',
    });
    if (!queued) return;   // cancelled / refused: keep what the user typed (don't let the poll re-sync the field)
    _dsLoaded = false;
    _hostnameRedirectTimer = setTimeout(() => _hostnameRedirectTimeout(value), 25000);
}

// The 25 s fallback must not navigate on faith: with no root watcher the job stays "queued" and nothing
// was renamed, so the new name never answers (Chrome error page). Go only if the host says done, or the
// new name actually answers (no-cors ping resolves on any HTTP response, rejects on DNS/connect failure).
async function _hostnameRedirectTimeout(newName) {
    _hostnameRedirectTimer = null;
    const port = location.port ? `:${location.port}` : '';
    let target = null;
    try {
        const d = await (await fetch(`${API_BASE}/api/appliance/update/status`, { cache: 'no-store' })).json();
        if (d && d.action === 'set-hostname' && d.state === 'done') target = d;
    } catch (e) { /* the old name may already be gone — fall through to the probe */ }
    if (!target) {
        try {
            const ctl = new AbortController();
            const t = setTimeout(() => ctl.abort(), 4000);
            await fetch(`${location.protocol}//${newName}.local${port}/api/demo`, { mode: 'no-cors', cache: 'no-store', signal: ctl.signal });
            clearTimeout(t);
            target = { new_hostname: newName, ips: [] };
        } catch (e) { /* not answering */ }
    }
    if (target) { _goToNewAddress(target.new_hostname || newName, target.ips); return; }
    if (_maintPoll) { clearInterval(_maintPoll); _maintPoll = null; }   // else the poll overwrites this message
    _maintButtons(false);
    const statusEl = document.getElementById('maint-status');
    statusEl.style.display = 'block';
    statusEl.textContent = `⏳ Rename still pending — the box may be busy. Check back shortly, or open this admin by the device’s IP address if ${newName}.local doesn’t answer.`;
}

async function saveTimezone() {
    const value = (document.getElementById('ds-timezone').value || '').trim();
    if (!value) return;
    const queued = await applianceAction('set-timezone', { timezone: value }, {
        prompt: `Set this device's time zone to ${value}?\n\nNight & Quiet Hours follow this clock, so if the schedule boundary moves across the current time the TV may switch on or off once as it catches up. The app restarts to pick up the new zone.`,
    });
    if (queued) _dsLoaded = false;   // on cancel keep the typed value
}

async function saveWatchdog() {
    const value = document.getElementById('ds-watchdog').value;
    const prompts = {
        enforce: 'Let this box fix itself? On a sustained failure it relaunches the browser, then restarts the app, then reboots — with a cap so it cannot boot-loop.',
        observe: 'Set self-heal to observe? It will watch and log problems but take no action.',
        off: 'Turn self-heal off? A frozen display will stay frozen until someone notices.',
    };
    const queued = await applianceAction('set-watchdog', { watchdog: value }, {
        prompt: prompts[value], danger: value === 'off',
    });
    if (queued) _dsLoaded = false;   // on cancel keep the selection
}

// Preview is the one action with no confirm: it IS the confirmation, and it undoes itself. The host
// arms a 30s revert to whatever the conf currently says, so a wrong pick on a keyboard-less wall
// mount cannot strand the display.
async function previewOrientation() {
    const value = document.getElementById('ds-orientation').value;
    const hint = document.getElementById('ds-orientation-hint');
    const keep = document.getElementById('ds-orientation-keep');
    const queued = await applianceAction('preview-orientation', { orientation: value }, { prompt: null });
    if (!queued) return;
    if (_previewTimer) clearInterval(_previewTimer);
    let left = 28;
    keep.style.display = '';
    hint.textContent = `Turning the picture… keep it within ${left}s or it goes back.`;
    keep.textContent = `Keep ✓ ${left}s`;
    _previewTimer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
            clearInterval(_previewTimer); _previewTimer = null;
            keep.style.display = 'none';
            hint.textContent = 'Preview ended — the picture went back to the saved orientation.';
            return;
        }
        keep.textContent = `Keep ✓ ${left}s`;
    }, 1000);
}

async function keepOrientation() {
    const value = document.getElementById('ds-orientation').value;
    if (_previewTimer) { clearInterval(_previewTimer); _previewTimer = null; }
    document.getElementById('ds-orientation-keep').style.display = 'none';
    document.getElementById('ds-orientation-hint').textContent = 'Saving…';
    await applianceAction('set-orientation', { orientation: value }, { prompt: null });
    document.getElementById('ds-orientation-hint').textContent =
        'Saved. The display restarts in the new orientation.';
    _dsLoaded = false;
}

window.saveDisplayName = saveDisplayName;
window.saveHostname = saveHostname;
window.saveTimezone = saveTimezone;
window.saveWatchdog = saveWatchdog;
window.previewOrientation = previewOrientation;
window.keepOrientation = keepOrientation;

// A reboot takes the server with it, so every fetch fails until it doesn't. Poll until one succeeds,
// then reload — the alternative is a page whose every control talks to a box that isn't there.
function _waitForDeviceBack(attempt = 0) {
    setTimeout(async () => {
        try {
            const res = await fetch(`${API_BASE}/api/health/host`, { cache: 'no-store' });
            if (res.ok) { location.reload(); return; }
        } catch (e) { /* still down */ }
        if (attempt < 120) _waitForDeviceBack(attempt + 1);   // ~5 minutes, then give up quietly
        else {
            const el = document.getElementById('maint-status');
            if (el) el.textContent = '⚠ The device hasn\u2019t come back yet. Reload this page once it has.';
        }
    }, 2500);
}

// --- Federation: subscriptions + trust badges -------------------------------
const _TRUST = {
    bundled:   { label: 'Official',  color: '#3b82f6' },
    verified:  { label: 'Verified',  color: '#10b981' },
    community: { label: 'Community', color: '#94a3b8' },
};

// Origin/trust badge for a collection (or a subscription row).
function trustBadge(origin, trust) {
    const key = origin === 'bundled' ? 'bundled' : (trust === 'verified' ? 'verified' : 'community');
    const b = _TRUST[key];
    return `<span class="trust-badge" style="font-size:0.62rem; padding:2px 8px; border-radius:10px; border:1px solid ${b.color}; color:${b.color}; white-space:nowrap;">${b.label}</span>`;
}

// L5 (ADR-148): publisher-key pinning warning row. 'changed' = feed BLOCKED until re-trusted; 'rotated' =
// a verified-registry rotation we followed (FYI, acknowledge). All strings escaped.
function _keyWarning(s) {
    if (s.key_status !== 'changed' && s.key_status !== 'rotated') return '';
    const changed = s.key_status === 'changed';
    const oldFp = changed ? s.pinned_fingerprint : s.pending_fingerprint;
    const newFp = changed ? s.pending_fingerprint : s.pinned_fingerprint;
    const colour = changed ? '#ef4444' : '#f59e0b';
    const head = changed ? 'Publisher key changed \u2014 review before trusting'
                         : 'Verified publisher key rotated (followed the registry)';
    const note = changed ? 'Syncing is paused; the last good works keep showing.' : 'Acknowledge to dismiss.';
    const fp = v => v ? `<code>${_esc(v)}</code>` : '<em>none (unsigned)</em>';
    return `<div style="margin-top:10px; padding:10px; border:1px solid ${colour}; border-radius:6px; font-size:0.78rem;">
        <strong style="color:${colour};">${_esc(head)}</strong><br>
        <small style="color:#94a3b8;">Old key: ${fp(oldFp)} &rarr; New key: ${fp(newFp)}<br>${_esc(note)}</small>
        <div style="display:flex; gap:8px; margin-top:8px;">
            <button class="secondary" onclick="retrustSubscription(${Number(s.id)}, '${_esc((s.title || s.url).replace(/'/g, ''))}', '${_esc(s.key_status)}')" style="padding:6px 12px; font-size:0.75rem;">${changed ? 'Trust' : 'Acknowledge'}</button>
            ${changed ? `<button class="secondary" onclick="removeSubscription(${Number(s.id)}, '${_esc((s.title || s.url).replace(/'/g, ''))}')" style="padding:6px 12px; font-size:0.75rem; border-color:#ef4444; color:#ef4444;">Remove</button>` : ''}
        </div>
    </div>`;
}

async function retrustSubscription(id, name, status) {
    if (status === 'changed' && !(await confirmModal(
        `Trust the new signing key for "${name}"? Only do this if you expect the publisher changed keys.`,
        { confirmText: 'Trust new key', danger: true }))) return;
    try {
        const res = await fetch(`${API_BASE}/api/subscriptions/${id}/retrust`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) { showToast(data.detail || 'Could not re-trust.', 'error'); return; }
        showToast(data.key_status === 'ok' ? 'Key trusted \u2713' : 'Feed key changed again \u2014 review it.',
                  data.key_status === 'ok' ? 'success' : 'error');
        loadSubscriptions();
    } catch (e) { showToast('Network error.', 'error'); }
}
window.retrustSubscription = retrustSubscription;

async function loadSubscriptions() {
    const list = document.getElementById('subscriptions-list');
    if (!list) return;
    try {
        const subs = await (await fetch(`${API_BASE}/api/subscriptions`)).json();
        if (!subs.length) {
            list.innerHTML = '<p style="font-size:0.8rem; color:#64748b;">No subscriptions yet.</p>';
            return;
        }
        list.innerHTML = subs.map(s => {
            const pub = (s.publisher && s.publisher.name) || 'Unknown publisher';
            const err = s.last_status && s.last_status !== 'ok'
                ? ` · <span style="color:#ef4444;">${_esc(s.last_status)}</span>` : '';
            return `<div style="border:1px solid var(--border-color); border-radius:8px; padding:12px; background:#0f172a;">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
                    <div>
                        <strong style="font-size:0.85rem;">${_esc(s.title || s.url)}</strong> ${trustBadge('subscription', s.trust)}<br>
                        <small style="color:#94a3b8;">${_esc(pub)} · ${s.item_count} works${err}</small>
                    </div>
                    <div style="display:flex; gap:8px;">
                        <button class="secondary" onclick="syncSubscription(${s.id})" style="padding:6px 12px; font-size:0.75rem;">Sync</button>
                        <button class="secondary" onclick="removeSubscription(${s.id}, '${_esc((s.title || s.url).replace(/'/g, ''))}')" style="padding:6px 12px; font-size:0.75rem; border-color:#ef4444; color:#ef4444;">Remove</button>
                    </div>
                </div>
                ${_keyWarning(s)}
            </div>`;
        }).join('');
    } catch (e) { console.error('[Admin] loadSubscriptions failed:', e); }
}

// --- Curated Art: the unified collections grid (owned + available + subscribe; ADR-040 #4) -------
// Covers are stored relative to packs.json (`cover: "covers/<id>.jpg"`); derive the registry dir.
function _coverBase(registryUrl) { return (registryUrl || '').replace(/[^/]*$/, ''); }

// Trust badge for a collection tile. /api/packs `trust`: 'official' (available, from the signed
// registry) | 'verified' | 'community' (installed, what the device verified at install).
function _collTrustBadge(trust) {
    const key = trust === 'official' ? 'bundled' : (trust === 'verified' ? 'verified' : 'community');
    const b = _TRUST[key];
    return `<span class="trust-badge" style="font-size:0.62rem; padding:2px 8px; border-radius:10px; border:1px solid ${b.color}; color:${b.color}; white-space:nowrap;">${b.label}</span>`;
}

// Resolution-tier badge (HD/4K/8K, spec_resolution_tags). Neutral/monochrome so it never competes with
// the colored trust badge. `plus=true` renders the collection roll-up form ("4K+" = every member is ≥4K).
// Absent tier (e.g. an available pack whose packs.json predates min_tier) → nothing, so it degrades cleanly.
function _resBadge(tier, plus) {
    if (!tier) return '';
    const label = plus ? `${tier}+` : tier;
    const tip = plus ? `Every work here is at least ${tier}` : `Delivered at ${tier} resolution`;
    return `<span class="res-badge" title="${tip}" style="font-size:0.6rem; font-weight:600; letter-spacing:0.3px; padding:2px 7px; border-radius:10px; border:1px solid #64748b; color:#94a3b8; white-space:nowrap;">${label}</span>`;
}

function _collectionTile(c, coverBase) {
    const mb = c.bytes ? `${(c.bytes / 1e6).toFixed(0)} MB` : '';
    const cover = c.cover ? _esc(coverBase + c.cover) : '';
    const escTitle = _esc((c.title || '').replace(/'/g, ''));
    let action, dim = '', galleryLink = '';
    if (c.installed) {
        action = `<button class="secondary" data-mutates="1" onclick="uninstallPack('${_esc(c.id)}', '${escTitle}', this)" style="border-color:#ef4444; color:#ef4444;">Remove</button>`;
        // Cross-link: an owned Collection seeded a Gallery of the same name — jump to it.
        galleryLink = `<br><small><a href="#" onclick="viewGallery('${escTitle}'); return false;" style="color:var(--accent-color); text-decoration:none;">🖼️ In your Galleries ↗</a></small>`;
    } else if (c.job === 'in_progress') {
        action = `<button class="secondary" disabled>Downloading…</button>`; dim = 'opacity:0.55;';
    } else {
        action = `<button class="primary" data-mutates="1" onclick="installPack('${_esc(c.id)}', '${escTitle}', this)">Download</button>`; dim = 'opacity:0.72;';
    }
    const img = cover
        ? `<img loading="lazy" src="${cover}" alt="${_esc(c.title)}" style="background:#0f172a; ${dim}" onerror="this.style.visibility='hidden'">`
        : `<div style="aspect-ratio:1; background:linear-gradient(135deg,#1e293b,#0f172a); ${dim}"></div>`;
    return `<div class="artwork-card" data-pack="${_esc(c.id)}">
        ${img}
        <div class="info">
            <strong>${_esc(c.title)}</strong> ${_collTrustBadge(c.trust)} ${_resBadge(c.min_tier, true)}<br>
            <small style="opacity:0.7;">${_esc(c.category || '')}</small><br>
            <small>${c.item_count} works${mb ? ` · ${mb}` : ''}</small>${galleryLink}
        </div>
        <div class="actions">${action}</div>
    </div>`;
}

// Cross-link from an owned Collection tile to its Gallery: switch to Galleries and select the matching one.
function viewGallery(collectionTitle) {
    switchView('playlists');
    const match = (currentPlaylists || []).find(
        p => p.source_collection === collectionTitle || p.name === collectionTitle);
    if (match) selectPlaylist(match.id);
    else showToast(`No gallery for “${collectionTitle}” — it may have been deleted.`, 'info');
}

// An external (URL-added) subscription — v1 is index-only: browse/sync/remove, no download-to-own yet.
function _communityTile(s) {
    const pub = (s.publisher && s.publisher.name) || 'Community';
    return `<div class="artwork-card" data-sub="${s.id}">
        <div style="aspect-ratio:1; background:linear-gradient(135deg,#1e293b,#0f172a); display:flex; align-items:center; justify-content:center; font-size:2rem;">🌐</div>
        <div class="info">
            <strong>${_esc(s.title || s.url)}</strong> ${_collTrustBadge(s.trust || 'community')}<br>
            <small style="opacity:0.7;">${_esc(pub)}</small><br>
            <small>${s.item_count} works</small>
        </div>
        <div class="actions">
            <button class="secondary" onclick="syncSubscription(${s.id})">Sync</button>
            <button class="secondary" onclick="removeSubscription(${s.id}, '${_esc((s.title || s.url).replace(/'/g, ''))}')" style="border-color:#ef4444; color:#ef4444;">Remove</button>
        </div>
    </div>`;
}

function _subscribeTile() {
    // A bespoke tile (not the .artwork-card overlay layout) so the URL input + button stack cleanly.
    return `<div class="artwork-card" style="border-style:dashed; display:flex; flex-direction:column; overflow:hidden;">
        <div style="flex:1; min-height:130px; background:#0f172a; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:8px; padding:18px; text-align:center;">
            <div style="font-size:2rem; opacity:0.55;">➕</div>
            <strong style="font-size:0.9rem;">Subscribe to a collection</strong>
            <small style="opacity:0.65; line-height:1.4;">Paste a publisher's manifest URL to index it here.</small>
        </div>
        <div style="padding:12px; display:flex; flex-direction:column; gap:8px;">
            <input type="url" id="subscription-url" placeholder="https://…/collection.json" onkeydown="if(event.key==='Enter') addSubscription()" style="width:100%; box-sizing:border-box; background:#0f172a; border:1px solid var(--border-color); color:var(--text-color); padding:9px 11px; border-radius:6px; font-size:0.78rem;">
            <button class="primary" onclick="addSubscription()" style="width:100%;">Subscribe</button>
        </div>
    </div>`;
}

async function renderCollectionsGrid() {
    const grid = document.getElementById('collections-grid');
    if (!grid) return;
    grid.innerHTML = '<p style="color:#94a3b8; grid-column:1/-1;">Loading collections…</p>';
    let packs = { collections: [] }, subs = [];
    try { packs = await (await fetch(`${API_BASE}/api/packs`)).json(); }
    catch (e) { console.error('[Curated] packs load failed:', e); }
    try { subs = await (await fetch(`${API_BASE}/api/subscriptions`)).json(); }
    catch (e) { /* subscriptions are optional here */ }

    const coverBase = _coverBase(packs.registry_url);
    const cols = packs.collections || [];
    const owned = cols.filter(c => c.installed);
    const available = cols.filter(c => !c.installed);
    // pack:<id> installs already surface via `cols`; only URL-added feeds are community tiles.
    const community = (subs || []).filter(s => s.url && !s.url.startsWith('pack:'));

    let html = '';
    if (packs.error) {
        html += `<p style="color:#64748b; grid-column:1/-1;">Official pack catalog is unavailable right now — your downloaded collections are unaffected.</p>`;
    }
    html += owned.map(c => _collectionTile(c, coverBase)).join('');
    html += community.map(_communityTile).join('');
    html += available.map(c => _collectionTile(c, coverBase)).join('');
    html += _subscribeTile();
    grid.innerHTML = html;
}

const _installTitles = {};  // collection id -> title, so the teach-the-link toast can name the new Gallery
async function installPack(id, title, btn) {
    if (title) _installTitles[id] = title;
    if (btn) { btn.disabled = true; btn.textContent = 'Starting…'; }
    try {
        await fetch(`${API_BASE}/api/packs/${encodeURIComponent(id)}/install`, { method: 'POST' });
        pollPacks();
    } catch (e) { console.error('[Curated] installPack failed:', e); renderCollectionsGrid(); }
}

async function uninstallPack(id, title, btn) {
    if (!confirm(`Remove “${title || id}” and reclaim its disk space?\n\nWorks shared with other collections (and your photos) are kept.`)) return;
    if (btn) { btn.disabled = true; btn.textContent = 'Removing…'; }
    try {
        const res = await fetch(`${API_BASE}/api/packs/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (!res.ok) { showToast('Could not remove collection.', 'error'); renderCollectionsGrid(); return; }
        const d = await res.json();
        showToast(`Removed ${title || id}${d.artworks_removed ? ` · ${d.artworks_removed} work(s) reclaimed` : ''} ✓`, 'success');
        renderCollectionsGrid();
        loadSubscriptions();
        refreshData();  // library / collection counts changed
    } catch (e) { showToast('Network error removing collection.', 'error'); renderCollectionsGrid(); }
}

let _packPoll = null;
function pollPacks() {
    if (_packPoll) return;
    _packPoll = setInterval(async () => {
        try {
            const jobs = await (await fetch(`${API_BASE}/api/packs/status`)).json();
            document.querySelectorAll('#collections-grid [data-pack]').forEach(row => {
                const st = jobs[row.getAttribute('data-pack')]?.state;
                const btn = row.querySelector('.actions button');
                if (st === 'in_progress' && btn) { btn.disabled = true; btn.textContent = 'Downloading…'; }
            });
            // Teach-the-link: when a download finishes, tell the user a Gallery was created.
            Object.entries(jobs).forEach(([cid, j]) => {
                if (j.state === 'done' && _installTitles[cid]) {
                    const title = _installTitles[cid]; delete _installTitles[cid];
                    showToast(`Added “${title}” — a matching Gallery was created. Arrange it under 🖼️ Galleries.`, 'success');
                }
            });
            const active = Object.values(jobs).some(j => j.state === 'in_progress');
            if (!active) {
                clearInterval(_packPoll); _packPoll = null;
                renderCollectionsGrid();  // refresh owned/available state
                loadSubscriptions();      // the newly-installed collection also appears as a subscription
                refreshData();            // the new Gallery shows in the sidebar
            }
        } catch (e) { clearInterval(_packPoll); _packPoll = null; }
    }, 2000);
}

async function addSubscription() {
    const input = document.getElementById('subscription-url');
    const url = (input.value || '').trim();
    if (!url) { showToast('Enter a manifest URL first.', 'error'); return; }
    try {
        const res = await fetch(`${API_BASE}/api/subscriptions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
        const data = await res.json();
        if (!res.ok) { showToast(data.detail || 'Could not subscribe.', 'error'); return; }
        input.value = '';
        showToast(`Subscribed to ${data.title || 'collection'} ✓`, 'success');
        loadSubscriptions();
        if (currentView === 'museum') enterMuseum();
    } catch (e) { showToast('Network error subscribing.', 'error'); }
}

async function syncSubscription(id) {
    try {
        const res = await fetch(`${API_BASE}/api/subscriptions/${id}/sync`, { method: 'POST' });
        const data = await res.json();
        const ok = data.last_status === 'ok';
        showToast(ok ? 'Synced ✓' : (data.last_status || 'Sync failed'), ok ? 'success' : 'error');
        loadSubscriptions();
    } catch (e) { showToast('Network error syncing.', 'error'); }
}

async function removeSubscription(id, name) {
    if (!(await confirmModal(`Unsubscribe from "${name}"? Already-added artworks stay in your library.`,
        { confirmText: 'Unsubscribe', danger: true }))) return;
    try {
        await fetch(`${API_BASE}/api/subscriptions/${id}`, { method: 'DELETE' });
        showToast('Unsubscribed.', 'success');
        loadSubscriptions();
        if (currentView === 'museum') enterMuseum();
    } catch (e) { showToast('Network error.', 'error'); }
}
window.addSubscription = addSubscription;
window.syncSubscription = syncSubscription;
window.removeSubscription = removeSubscription;

async function fetchLibrary() {
    try {
        const response = await fetch(`${API_BASE}/artworks`);
        const data = await response.json();

        // Re-render when the data actually changed — not just when the COUNT changed. The old
        // count-only guard meant an in-place metadata edit (same count) never repainted the grid, so a
        // saved edit looked lost (UX-A1). Diff the payload so edits re-render but idle polls don't churn.
        const newStr = JSON.stringify(data);
        if (window._lastLibraryJSON === newStr) return;
        window._lastLibraryJSON = newStr;
        fullLibrary = data;
        document.getElementById('library-count').textContent = fullLibrary.length;
        renderLibraryGrid();
    } catch (error) { console.error('[Admin] Fetch library failed:', error); }
}

async function fetchPlaylists() {
    try {
        const response = await fetch(`${API_BASE}/playlists`);
        const data = await response.json();
        
        // Comprehensive optimization check to prevent 5-second blinking/wiping of the grid.
        // It checks the stringified deeply-nested data to ensure ANY external artwork addition triggers a fresh render.
        const newDataStr = JSON.stringify(data);
        if (window._lastPlaylistsJSON === newDataStr) return;
        window._lastPlaylistsJSON = newDataStr;
        
        // Check if any playlist input is currently focused to avoid overwriting user edits
        const focusedEl = document.activeElement;
        const isEditingSidebar = focusedEl && focusedEl.tagName === 'INPUT' && focusedEl.closest('.playlist-item');

        currentPlaylists = data;
        document.getElementById('playlist-count').textContent = currentPlaylists.length;
        
        if (!isEditingSidebar) {
            renderSidebar();
        }
        
        if (currentPlaylistId) {
            const active = currentPlaylists.find(p => p.id === currentPlaylistId);
            if (active) {
                selectPlaylist(active.id);
            } else if (currentPlaylists.length > 0) {
                // Saved collection no longer exists (e.g. deleted) — fall back to the first.
                selectPlaylist(currentPlaylists[0].id);
            }
        } else if (currentPlaylists.length > 0) {
            selectPlaylist(currentPlaylists[0].id);
        }
    } catch (error) { console.error('[Admin] Fetch playlists failed:', error); }
}

async function fetchReviewQueue() {
    try {
        const response = await fetch(`${API_BASE}/artworks/pending`);
        const data = await response.json();
        
        // Always update count
        document.getElementById('review-count').textContent = data.length;

        // Re-render whenever the server data changes in ANY way — not just when the
        // count changes. Freshly-uploaded cards arrive blank and get their AI metadata
        // filled in by background enrichment a few seconds later; that's a content
        // change with no count change, so a length-only guard would leave the cards
        // blank until a manual page reload. renderReviewQueue reconciles by id and
        // preserves any field the user is actively editing.
        const dataStr = JSON.stringify(data);
        if (dataStr !== window._lastReviewJSON) {
            window._lastReviewJSON = dataStr;
            renderReviewQueue(data);
        }
    } catch (error) { console.error('[Admin] Fetch queue failed:', error); }
}

async function fetchDiscoveryQueue() {
    try {
        const response = await fetch(`${API_BASE}/api/discover/queue`);
        const data = await response.json();
        // The standalone Discover-count badge folded into Museum Art; update it only if present.
        const dc = document.getElementById('discover-count');
        if (dc) dc.textContent = data.length;
        // Drop items currently expanded inline so a poll can't re-add a card for one we've consumed.
        const filtered = data.filter(it => !inlineDiscoveryIds.has(it.id));
        if (filtered.length !== discoveryQueue.length) {
            discoveryQueue = filtered;
            renderDiscoveryGrid();
        }
    } catch (error) { console.error('[Admin] Fetch discovery failed:', error); }
}

// ADR-148: catalog thumbs are self-hosted on R2; if one is missing, fall back ONCE to the original
// hotlink (`thumbnail_source_url`) so a missing object never shows a broken image.
function catalogThumbFallback(img) {
    const fb = img.dataset.fallback;
    img.onerror = null;
    if (fb && img.src !== fb) img.src = fb;
}

// proposed_title/proposed_artist/source_api come verbatim from external museum-API JSON — every field
// is escaped (H2: a crafted title like `"><img src=x onerror=...>` would otherwise execute in the
// unauth admin the moment a scout returns it).
function discoveryCardHTML(item) {
    const thumbUrl = item.thumbnail_url + (item.thumbnail_url.includes('?') ? '&' : '?') + '_cb=' + encodeURIComponent(item.source_url);
    return `
                <img src="${_esc(thumbUrl)}" alt="${_esc(item.proposed_title)}">
                <div class="info">
                    <strong>${_esc(item.proposed_title)}</strong><br>
                    <small>${_esc(item.proposed_artist)}</small><br>
                    <small style="opacity:0.6">${_esc(item.source_api)}</small>
                </div>
                <div class="actions" style="grid-template-columns: 1fr 1fr;">
                    <button onclick="reviewDiscoveryInline(${item.id}, this)" class="success" title="Finalize &amp; publish right here — no tab hop">Review</button>
                    <button onclick="rejectDiscovery(${item.id}, this)" style="color: #ef4444;">Reject</button>
                </div>`;
}

function renderDiscoveryGrid() {
    // A card mid inline-review has had its dataset.id removed and its item dropped from discoveryQueue,
    // so it is invisible to reconcile (never matched, never pruned) and its form is left intact.
    reconcileGrid(document.getElementById('discover-grid'), discoveryQueue, it => it.id,
        'artwork-card', discoveryCardHTML);
}

async function dispatchScouts() {
    const searchInput = document.getElementById('scout-search');
    const query = searchInput.value.trim();
    const btn = document.getElementById('deploy-scout-btn');
    const statusArea = document.getElementById('scout-status');
    const statusText = document.getElementById('scout-status-text');
    const limitSelect = document.getElementById('scout-limit');
    const limit = parseInt(limitSelect.value) || 10;
    
    // Get selected sources
    const selectedSources = Array.from(document.querySelectorAll('input[name="scout-source"]:checked'))
                                 .map(cb => cb.value);
    
    if (selectedSources.length === 0) return showToast("Please select at least one source.", 'error');

    // UI Feedback
    btn.disabled = true;
    statusArea.style.display = 'block';
    statusText.textContent = `Scout is hunting in ${selectedSources.length} museum archives...`;

    try {
        const response = await fetch(`${API_BASE}/api/discover/dispatch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                search: query,
                sources: selectedSources,
                limit: limit
            })
        });
        
        if (response.ok) {
            const data = await response.json();
            currentSessionId = data.session_id;
            
            // Show classification feedback
            const intentType = data.intent?.type || 'freetext';
            const intentName = data.intent?.canonical || query;
            const intentLabel = intentType === 'artist' ? `🎨 Artist: ${intentName}`
                              : intentType === 'genre' ? `🖼️ Genre: ${intentName}`
                              : intentType === 'subject' ? `🔍 Subject: ${intentName}`
                              : `📝 Search: ${intentName}`;
            
            statusText.textContent = `Scout deployed! Classified as ${intentLabel}. Results incoming...`;
            
            // Show Load More button
            document.getElementById('load-more-btn').style.display = 'block';
            
            // Don't clear input — user might want to tweak and re-search
            setTimeout(() => {
                statusArea.style.display = 'none';
                btn.disabled = false;
            }, 4000);
            await refreshData();
        } else {
            throw new Error("Dispatch failed");
        }
    } catch (error) { 
        console.error('[Admin] Scout dispatch failed:', error); 
        statusText.textContent = "Scout lost contact with the museums. Try again.";
        setTimeout(() => {
            statusArea.style.display = 'none';
            btn.disabled = false;
        }, 5000);
    }
}

async function loadMoreDiscoveries() {
    if (!currentSessionId) {
        showToast('No active search session. Please run a new search first.', 'error');
        return;
    }
    
    const btn = document.getElementById('load-more-btn');
    const statusArea = document.getElementById('scout-status');
    const statusText = document.getElementById('scout-status-text');
    
    btn.disabled = true;
    btn.textContent = 'Loading...';
    statusArea.style.display = 'block';
    statusText.textContent = 'Fetching next batch of results...';
    
    try {
        const response = await fetch(`${API_BASE}/api/discover/more`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session_id: currentSessionId })
        });
        
        if (response.ok) {
            statusText.textContent = 'More masterpieces loaded!';
            setTimeout(() => {
                statusArea.style.display = 'none';
            }, 3000);
            // Wait a moment for background task to complete, then refresh
            setTimeout(async () => {
                await refreshData();
            }, 2000);
        } else {
            const err = await response.json();
            statusText.textContent = err.detail || 'Failed to load more results.';
            currentSessionId = null;
            document.getElementById('load-more-btn').style.display = 'none';
        }
    } catch (error) {
        console.error('[Admin] Load more failed:', error);
        statusText.textContent = 'Failed to load more. Try a new search.';
    } finally {
        btn.disabled = false;
        btn.textContent = 'Load More Results';
    }
}

function rejectDiscovery(id, btn) {
    btn.disabled = true;
    btn.textContent = "Queued...";
    btn.style.opacity = "0.7";
    enqueueAction(async () => {
        await fetch(`${API_BASE}/api/discover/reject/${id}`, { method: 'POST' });
    });
}

// ===== Inline review (Inc 4): finalize a live find without leaving Museum Art =====
// "Review" creates the artwork (which kicks off RAG enrichment) and expands the discovery card in
// place into the review form — Approve/Delete happen right here, no Review-Queue tab hop. The new
// artwork is shielded from both polls: its discovery id from fetchDiscoveryQueue (inlineDiscoveryIds)
// and its artwork id from the Review Queue (inlineReviewing — which instead streams enrichment into
// the inline card via renderReviewQueue).
const inlineReviewing = new Set();     // artwork ids currently expanded inline
const inlineDiscoveryIds = new Set();  // discovery-queue ids consumed by an inline expansion

function reviewDiscoveryInline(discoveryId, btn) {
    const card = btn.closest('.artwork-card');
    const item = discoveryQueue.find(it => it.id === discoveryId) || {};
    btn.disabled = true; btn.textContent = 'Opening…';
    enqueueAction(async () => {
        let res, data = null;
        try {
            res = await fetch(`${API_BASE}/api/discover/approve/${discoveryId}`, { method: 'POST' });
            data = await res.json();
        } catch (e) { res = null; }
        if (!res || !res.ok || !data || !data.artwork_id) {
            showToast("Couldn't fetch that artwork — the museum server may be busy.", 'error');
            btn.disabled = false; btn.textContent = 'Review';
            return;
        }
        const artId = data.artwork_id;
        inlineReviewing.add(artId);
        inlineDiscoveryIds.add(discoveryId);
        discoveryQueue = discoveryQueue.filter(it => it.id !== discoveryId);
        expandDiscoveryCard(card, discoveryId, artId, {
            id: artId, filename: '', title: item.proposed_title || '', agent_name: item.proposed_artist || '',
        });
    });
}

function expandDiscoveryCard(card, discoveryId, artId, seed) {
    delete card.dataset.id;                 // hide from renderDiscoveryGrid reconciliation
    card.dataset.inlineArt = artId;
    card.dataset.discId = discoveryId;
    card.className = 'review-card inline-review';
    card.style.gridColumn = '1 / -1';       // span the whole grid row
    card.innerHTML = `
        <div class="inline-review-spinner">✨ Writing the placard… you can edit as it lands.</div>
        <div class="inline-review-body">${reviewFormHTML(seed)}</div>`;
    // Treat the seeded proposed values as the server baseline, so enrichment cleanly replaces them
    // (unless the user edits first) — see syncReviewCardFields' data-server logic.
    REVIEW_FIELDS.forEach(([prefix]) => {
        const el = card.querySelector(`#${prefix}-${artId}`);
        if (el) el.dataset.server = el.value;
    });
    // Re-target the two actions so they also collapse the inline card.
    const actions = card.querySelector('.review-actions');
    const approveBtn = actions.querySelector('.success');
    const deleteBtn = actions.querySelector('.secondary');
    approveBtn.setAttribute('onclick', ''); approveBtn.onclick = () => approveInline(artId, card);
    deleteBtn.setAttribute('onclick', '');  deleteBtn.onclick = () => rejectInline(artId, card);
}

function _collapseInline(card) {
    inlineReviewing.delete(parseInt(card.dataset.inlineArt, 10));
    inlineDiscoveryIds.delete(parseInt(card.dataset.discId, 10));
    card.remove();
}

function approveInline(artId, card) {
    approveArtwork(artId);   // reads the inline fields synchronously, then PATCHes approve in the background
    _collapseInline(card);
    showToast('Published ✓', 'success');
}

async function rejectInline(artId, card) {
    if (!(await confirmModal('Discard this find? It removes the downloaded artwork.', { confirmText: 'Discard', danger: true }))) return;
    _collapseInline(card);
    try { await fetch(`${API_BASE}/artworks/${artId}`, { method: 'DELETE' }); }
    catch (e) { console.error('[Admin] inline discard failed:', e); }
}

async function clearRejectedHistory() {
    if (!(await confirmModal('Clear your rejected history? Scouts will be able to recommend previously denied artwork again.', { confirmText: 'Clear history' }))) return;

    enqueueAction(async () => {
        try {
            await fetch(`${API_BASE}/api/discover/history`, { method: 'DELETE' });
            showToast('Rejected history cleared — scouts will rediscover skipped artwork.', 'success');
        } catch (error) {
            console.error('[Admin] Clear history failed:', error);
            showToast('Failed to clear history. Check console.', 'error');
        }
    });
}

async function clearOrphanedHistory() {
    if (!(await confirmModal('Clear history for artworks you approved but later deleted? This allows scouts to recommend them again.', { confirmText: 'Clear' }))) return;

    enqueueAction(async () => {
        try {
            const res = await fetch(`${API_BASE}/api/discover/orphans`, { method: 'DELETE' });
            const data = await res.json();
            showToast(data.status + '. Scouts will now rediscover them.', 'success');
        } catch (error) {
            console.error('[Admin] Clear orphans failed:', error);
            showToast('Failed to clear orphaned history. Check console.', 'error');
        }
    });
}

async function clearPendingDiscoveries() {
    if (!(await confirmModal('Clear ALL pending discover items? This gives you a clean slate.', { confirmText: 'Clear pending', danger: true }))) return;

    enqueueAction(async () => {
        try {
            const res = await fetch(`${API_BASE}/api/discover/clear-pending`, { method: 'DELETE' });
            const data = await res.json();
            showToast(data.status, 'success');
            // Clear the discover grid UI
            document.getElementById('discover-grid').innerHTML = '';
            document.getElementById('load-more-btn').style.display = 'none';
            currentSessionId = null;
            loadDiscoverQueueThrottled();
        } catch (error) {
            console.error('[Admin] Clear pending failed:', error);
            showToast('Failed to clear pending items. Check console.', 'error');
        }
    });
}

async function factoryReset() {
    if (!(await confirmModal('⚠️ FACTORY RESET\n\nThis deletes ALL of your artwork — including the seed masterpieces — clears the entire discover queue, and removes playlist associations. This CANNOT be undone.\n\nAfter restarting, the server re-downloads the seed collections, which needs an internet connection.', { confirmText: 'Continue', danger: true }))) return;

    const typed = await promptModal('Type RESET to confirm factory reset:', { placeholder: 'RESET', confirmText: 'Reset', danger: true });
    if (typed !== 'RESET') {
        if (typed !== null) showToast('Factory reset cancelled.');
        return;
    }

    enqueueAction(async () => {
        try {
            const res = await fetch(`${API_BASE}/api/admin/factory-reset`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ confirm: 'RESET' }),
            });
            const data = await res.json();
            showToast(`${data.status} — ${data.artworks_removed} removed, ${data.seed_artworks_preserved} seeds kept.`, 'success');
            // Full page reload to reflect the reset state
            setTimeout(() => window.location.reload(), 1200);
        } catch (error) {
            console.error('[Admin] Factory reset failed:', error);
            showToast('Factory reset failed. Check console.', 'error');
        }
    });
}

// -----------------------------------------------------------------------------------------------
// Backup & Restore (ADR-138's reflash path)
// -----------------------------------------------------------------------------------------------
let _backupPoll = null;

function onBackupIncludeSecretsChange() {
    document.getElementById('backup-passphrase-row').style.display =
        document.getElementById('backup-include-secrets').checked ? 'grid' : 'none';
}
window.onBackupIncludeSecretsChange = onBackupIncludeSecretsChange;

// The download token lives ONLY here, in memory — GET /api/backup/status never carries it (it's
// unauthenticated, a bare LAN poll target). A page reload loses this variable; there is deliberately
// no way to recover a token for an already-built archive, so the poller below tells the admin to
// start a fresh backup instead of pretending a "ready" state it sees is downloadable.
let _backupToken = null;

async function startBackup() {
    const includeSecrets = document.getElementById('backup-include-secrets').checked;
    const passphrase = document.getElementById('backup-passphrase').value;
    if (includeSecrets) {
        const confirmPass = document.getElementById('backup-passphrase-confirm').value;
        if (passphrase.length < 12) { showToast('Passphrase must be at least 12 characters.', 'error'); return; }
        if (passphrase !== confirmPass) { showToast('Passphrases do not match.', 'error'); return; }
    }
    document.getElementById('backup-download-link').style.display = 'none';
    document.getElementById('backup-start-btn').disabled = true;
    document.getElementById('backup-progress').textContent = 'Starting…';
    _backupToken = null;
    try {
        const res = await fetch(`${API_BASE}/api/backup`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ include_secrets: includeSecrets, passphrase: includeSecrets ? passphrase : null }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            showToast(data.detail || 'Could not start the backup.', 'error');
            document.getElementById('backup-start-btn').disabled = false;
            return;
        }
        _backupToken = data.token || null;
    } catch (e) {
        showToast('Backup request failed. Check console.', 'error');
        console.error('[Admin] startBackup failed:', e);
        document.getElementById('backup-start-btn').disabled = false;
        return;
    }
    if (_backupPoll) clearInterval(_backupPoll);
    _backupPoll = setInterval(async () => {
        let data;
        try { data = await (await fetch(`${API_BASE}/api/backup/status`)).json(); }
        catch { return; }
        const el = document.getElementById('backup-progress');
        if (data.state === 'building') {
            el.textContent = `${data.message || 'Building…'} (${data.progress || 0}%)`;
        } else if (data.state === 'ready') {
            clearInterval(_backupPoll);
            document.getElementById('backup-start-btn').disabled = false;
            if (_backupToken) {
                el.textContent = 'Backup ready.';
                const link = document.getElementById('backup-download-link');
                link.href = `${API_BASE}/api/backup/download/${_backupToken}`;
                link.style.display = 'inline';
            } else {
                // Status alone can never carry the token (see the comment above) — this happens after
                // a page reload mid-build, or a second tab/device polling this same status.
                el.textContent = "A backup is ready, but this page doesn't hold its download link " +
                    "(e.g. after a reload) — start a new backup to get one.";
            }
        } else if (data.state === 'error') {
            clearInterval(_backupPoll);
            el.textContent = '';
            showToast(`Backup failed: ${data.message || 'unknown error'}`, 'error');
            document.getElementById('backup-start-btn').disabled = false;
        }
    }, 1500);
}
window.startBackup = startBackup;

let _restoreSummary = null;

async function onRestoreFileChosen() {
    const input = document.getElementById('restore-file-input');
    const file = input.files[0];
    if (!file) return;
    document.getElementById('restore-file-name').textContent = file.name;
    document.getElementById('restore-summary').style.display = 'none';
    document.getElementById('restore-confirm-btn').style.display = 'none';
    document.getElementById('restore-secrets-row').style.display = 'none';
    document.getElementById('restore-upload-progress').textContent = `Uploading ${file.name}…`;
    try {
        const res = await fetch(`${API_BASE}/api/restore/upload`, { method: 'POST', body: file });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            document.getElementById('restore-upload-progress').textContent = '';
            showToast(data.detail || 'Upload failed — not a valid backup.', 'error');
            input.value = '';
            return;
        }
        _restoreSummary = data;
        document.getElementById('restore-upload-progress').textContent = '';
        const summaryEl = document.getElementById('restore-summary');
        summaryEl.style.display = 'block';
        _renderRestoreSummary(summaryEl, data);
        document.getElementById('restore-secrets-row').style.display = data.has_secrets ? 'grid' : 'none';
        document.getElementById('restore-confirm-btn').style.display = 'inline-block';
    } catch (e) {
        document.getElementById('restore-upload-progress').textContent = '';
        showToast('Upload failed. Check console.', 'error');
        console.error('[Admin] onRestoreFileChosen failed:', e);
    }
}
window.onRestoreFileChosen = onRestoreFileChosen;

// Every field here comes from the uploaded archive's manifest.json, which is untrusted (archive-
// supplied) data — even though validate_uploaded_archive() checks its shape, string fields like
// hostname/app_version are free text. Built with createElement/textContent only, never innerHTML, so
// nothing in the archive can ever be parsed as markup.
function _renderRestoreSummary(el, data) {
    el.textContent = '';
    const line1 = document.createElement('div');
    line1.appendChild(document.createTextNode('Backup from '));
    const strong = document.createElement('strong');
    strong.textContent = data.created_at ? new Date(data.created_at).toLocaleString() : 'an unknown time';
    line1.appendChild(strong);
    line1.appendChild(document.createTextNode(
        ` (app ${String(data.app_version ?? '?')}, host ${String(data.hostname ?? '?')})`));
    el.appendChild(line1);

    const line2 = document.createElement('div');
    line2.textContent = `${data.artwork_count ?? 0} artwork(s), ${data.library_file_count ?? 0} ` +
        `library file(s), ${(data.packs || []).length} pack(s)`;
    el.appendChild(line2);

    if (data.has_secrets) {
        const line3 = document.createElement('div');
        line3.textContent = '🔑 Contains encrypted API keys.';
        el.appendChild(line3);
    }
}

async function confirmRestore() {
    if (!(await confirmModal('This replaces everything on this device — artwork library, settings, and playlists — with the backup\'s. This cannot be undone.', { confirmText: 'Continue', danger: true }))) return;
    const typed = await promptModal('Type RESTORE to confirm:', { placeholder: 'RESTORE', confirmText: 'Restore', danger: true });
    if (typed !== 'RESTORE') {
        if (typed !== null) showToast('Restore cancelled.');
        return;
    }
    const skipSecrets = document.getElementById('restore-skip-secrets').checked;
    const passphrase = document.getElementById('restore-passphrase').value;
    const resultEl = document.getElementById('restore-result');
    resultEl.textContent = 'Staging…';
    try {
        const res = await fetch(`${API_BASE}/api/restore/confirm`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ passphrase: skipSecrets ? null : passphrase, skip_secrets: skipSecrets }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { resultEl.textContent = ''; showToast(data.detail || 'Restore failed.', 'error'); return; }
        if (data.restart_required) {
            resultEl.textContent = '✓ Staged. Restart this container to apply it (docker compose restart).';
        } else if (data.restart_queued) {
            resultEl.textContent = '✓ Staged — restarting now…';
        } else {
            resultEl.textContent = '✓ Staged. Restart the app manually to apply it (the update bridge was busy).';
        }
        document.getElementById('restore-confirm-btn').style.display = 'none';
    } catch (e) {
        resultEl.textContent = '';
        showToast('Restore failed. Check console.', 'error');
        console.error('[Admin] confirmRestore failed:', e);
    }
}
window.confirmRestore = confirmRestore;

// Boot outcome (restored / restored_partial / failed) recorded by core/restore_boot.py under its own
// outcome/outcome_message/finished_at keys — kept separate from `state` precisely so the pack-redownload
// loop's own progress reporting (which read-modify-writes the same status.json right after boot) can
// never clobber it. textContent only: outcome_message ultimately traces back to an exception string,
// never markup.
const _RESTORE_OUTCOME_STYLES = {
    restored: { bg: 'rgba(34,197,94,0.12)', border: '#22c55e', prefix: '✓ Restore completed successfully.' },
    restored_partial: { bg: 'rgba(245,158,11,0.12)', border: '#f59e0b',
        prefix: '⚠ Restore completed, but:' },
    failed: { bg: 'rgba(239,68,68,0.12)', border: '#ef4444',
        prefix: '✗ Restore failed — this device was put back the way it was:' },
};

function _renderRestoreOutcome(el, data) {
    el.textContent = '';
    if (!data.outcome) { el.style.display = 'none'; return; }
    const s = _RESTORE_OUTCOME_STYLES[data.outcome] || _RESTORE_OUTCOME_STYLES.failed;
    el.style.display = 'flex';
    el.style.alignItems = 'flex-start';
    el.style.justifyContent = 'space-between';
    el.style.gap = '14px';
    el.style.background = s.bg;
    el.style.border = `1px solid ${s.border}`;

    const line = document.createElement('div');
    line.textContent = data.outcome === 'restored' ? s.prefix : `${s.prefix} ${data.outcome_message || ''}`;
    el.appendChild(line);

    const dismiss = document.createElement('button');
    dismiss.className = 'secondary';
    dismiss.textContent = 'Dismiss';
    dismiss.style.padding = '6px 12px'; dismiss.style.fontSize = '0.75rem'; dismiss.style.flexShrink = '0';
    dismiss.addEventListener('click', dismissRestoreOutcome);
    el.appendChild(dismiss);
}

async function dismissRestoreOutcome() {
    try { await fetch(`${API_BASE}/api/restore/outcome/clear`, { method: 'POST' }); }
    catch (e) { console.error('[Admin] dismissRestoreOutcome failed:', e); }
    refreshRestoreStatus();
}
window.dismissRestoreOutcome = dismissRestoreOutcome;

// ADR-142 — Admin -> About -> Credits: every installed work that requires attribution (CC BY).
// Read-only, so it's safe under demo mode (core/demo.py allows GET /api/credits).
async function refreshCredits() {
    const list = document.getElementById('credits-list');
    const note = document.getElementById('credits-note');
    if (!list) return;
    let data;
    try { data = await (await fetch(`${API_BASE}/api/credits`)).json(); }
    catch { return; }
    list.innerHTML = '';
    if (!data.items || !data.items.length) {
        const p = document.createElement('p');
        p.style.cssText = 'font-size:0.8rem; color:#94a3b8;';
        p.textContent = 'No CC BY works installed — everything here is public domain or CC0.';
        list.appendChild(p);
    } else {
        data.items.forEach(item => {
            const row = document.createElement('div');
            row.style.cssText = 'border:1px solid var(--border-color); border-radius:8px; padding:10px 14px; font-size:0.82rem;';
            const title = document.createElement('div');
            title.style.cssText = 'color:var(--text-color); font-weight:600;';
            title.textContent = item.title || 'Untitled';
            row.appendChild(title);
            if (item.attribution) {
                const credit = document.createElement('div');
                credit.style.cssText = 'color:#94a3b8; margin-top:2px;';
                credit.textContent = item.attribution;
                row.appendChild(credit);
            }
            const linkRow = document.createElement('div');
            linkRow.style.cssText = 'margin-top:4px; display:flex; gap:12px; flex-wrap:wrap;';
            // Only ever an <a href> for a safe http(s) URL — a manifest/catalog value is untrusted,
            // and license_name-as-plain-text is exactly as useful without one.
            if (item.license_url && /^https?:\/\//.test(item.license_url)) {
                const a = document.createElement('a');
                a.href = item.license_url; a.target = '_blank'; a.rel = 'noopener';
                a.style.cssText = 'color:var(--accent-color); font-size:0.78rem;';
                a.textContent = item.license_name || item.license || 'Licence';
                linkRow.appendChild(a);
            } else if (item.license_name || item.license) {
                const span = document.createElement('span');
                span.style.cssText = 'color:#94a3b8; font-size:0.78rem;';
                span.textContent = item.license_name || item.license;
                linkRow.appendChild(span);
            }
            if (item.source_page_url && /^https?:\/\//.test(item.source_page_url)) {
                const a = document.createElement('a');
                a.href = item.source_page_url; a.target = '_blank'; a.rel = 'noopener';
                a.style.cssText = 'color:var(--accent-color); font-size:0.78rem;';
                a.textContent = 'Source page ↗';
                linkRow.appendChild(a);
            }
            if (linkRow.childNodes.length) row.appendChild(linkRow);
            list.appendChild(row);
        });
    }
    if (note) note.textContent = data.note || '';
}

async function refreshRestoreStatus() {
    let data;
    try { data = await (await fetch(`${API_BASE}/api/restore/status`)).json(); }
    catch { return; }
    _renderRestoreOutcome(document.getElementById('restore-outcome'), data);
    const packsEl = document.getElementById('restore-packs-progress');
    packsEl.textContent = '';
    if (data.pending_packs && data.pending_packs.length) {
        packsEl.style.display = 'block';
        const span = document.createElement('span');
        span.textContent = `Re-downloading pack art: ${data.pending_packs.length} remaining`;
        const btn = document.createElement('button');
        btn.className = 'secondary';
        btn.textContent = 'Retry';
        btn.style.marginLeft = '10px'; btn.style.padding = '6px 12px'; btn.style.fontSize = '0.75rem';
        btn.addEventListener('click', retryPendingPacks);
        packsEl.appendChild(span);
        packsEl.appendChild(btn);
    } else {
        packsEl.style.display = 'none';
    }
    const confEl = document.getElementById('restore-device-settings');
    confEl.style.display = (data.pending_conf && Object.keys(data.pending_conf).length) ? 'block' : 'none';
}

async function retryPendingPacks() {
    const res = await fetch(`${API_BASE}/api/restore/retry-packs`, { method: 'POST' });
    if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        showToast(e.detail || 'Could not retry — check back shortly.', 'error');
        return;
    }
    showToast('Retrying pack re-download…');
    setTimeout(refreshRestoreStatus, 1500);
}
window.retryPendingPacks = retryPendingPacks;

// Queues one appliance bridge action and waits for it to reach a terminal state (done/error/idle) —
// unlike applianceAction() (which fires-and-forgets into the Devices tab's own #maint-status poller),
// this card needs each action to actually FINISH before the next one starts, so it can report exactly
// which one failed instead of racing several restarts/reboots against each other.
async function _queueApplianceActionAndWait(action, extra, timeoutMs = 60000) {
    try {
        const res = await fetch(`${API_BASE}/api/appliance/update`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, ...extra }),
        });
        if (!res.ok) return false;
    } catch {
        return false;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        let data;
        try { data = await (await fetch(`${API_BASE}/api/appliance/update/status`)).json(); }
        catch { continue; }   // transient (a restart/reboot action drops the server) — keep polling
        if (data.state === 'done') return true;
        if (data.state === 'error' || data.state === 'idle') return data.state !== 'error';
    }
    return false;   // timed out
}

async function applyRestoredDeviceSettings() {
    let data;
    try { data = await (await fetch(`${API_BASE}/api/restore/status`)).json(); }
    catch { showToast('Could not read the pending device settings.', 'error'); return; }
    const conf = data.pending_conf || {};
    const steps = [];
    if (conf.TIMEZONE) steps.push(['set-timezone', { timezone: conf.TIMEZONE }]);
    if ('ROTATE' in conf) steps.push(['set-orientation', { orientation: conf.ROTATE || 'landscape' }]);
    if (conf.WATCHDOG) steps.push(['set-watchdog', { watchdog: conf.WATCHDOG }]);
    if (conf.OS_UPDATE_SCHEDULE) {
        steps.push(['set-os-schedule', { schedule: conf.OS_UPDATE_SCHEDULE, time: conf.OS_UPDATE_TIME || '' }]);
    }

    const btn = document.querySelector('#restore-device-settings button');
    if (btn) btn.disabled = true;
    const failed = [];
    for (const [action, extra] of steps) {
        const ok = await _queueApplianceActionAndWait(action, extra);
        if (!ok) failed.push(action);
    }
    if (btn) btn.disabled = false;

    if (failed.length) {
        showToast(`Some device settings failed to apply: ${failed.join(', ')}`, 'error');
        return;   // restore_pending_conf is left intact so a retry click re-attempts everything
    }
    await fetch(`${API_BASE}/api/restore/pending-conf/clear`, { method: 'POST' });
    showToast('Device settings applied.', 'success');
    refreshRestoreStatus();
}
window.applyRestoredDeviceSettings = applyRestoredDeviceSettings;

async function batchEnrich() {
    if (!aiConfigured) { nudgeConnectModel(); return; }
    if (!(await confirmModal('Run RAG enrichment on the entire approved library? This uses AI and takes time.', { confirmText: 'Run enrichment' }))) return;
    try {
        await fetch(`${API_BASE}/api/curate/batch-enrich`, { method: 'POST' });
        showToast('Batch enrichment started in the background.', 'success');
    } catch (error) { console.error('[Admin] Batch enrich failed:', error); }
}

async function reenrichArtwork(id) {
    if (!aiConfigured) { nudgeConnectModel(); return; }
    const hint = await promptModal('AI Guidance (optional):', { placeholder: 'e.g. focus on the historical context', confirmText: 'Re-enrich' });
    if (hint === null) return; // Cancelled

    try {
        await fetch(`${API_BASE}/api/curate/reenrich/${id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hint: hint })
        });
        showToast('Artwork sent back to the Review Queue for re-enrichment.', 'success');
        await refreshData();
    } catch (error) { console.error('[Admin] Re-enrich failed:', error); }
}

// Card subtitle line. Personal photos have no artist — the caption IS the title, so the subtitle
// shows the date (or nothing), matching the jargon-free display placard (app.js is_personal branch).
// Museum works show the artist, falling back to "Unknown".
function cardSubtitle(art) {
    if (art.is_personal) return art.date_display || '';
    return art.agent_name || 'Unknown';
}

// Reconcile a list of id-keyed cards into `container` in place: prune removed cards, insert/reorder,
// and REPAINT matched cards so edited data actually shows (the old copies reused a matched card without
// ever rewriting it → "saved edit doesn't refresh the grid"). One helper replaces the four hand-rolled
// copies. `cardHTML(item)` returns the card's inner HTML — ALL untrusted text inside it MUST go through
// _esc() (these grids render external-museum metadata into the unauth admin → stored-XSS surface).
// opts.repaintOnReuse=false leaves a matched card's DOM alone (for cards with live <input>s the user may
// be editing — the caller patches those via opts.onCard instead). opts.onCard(card,item,isNew) runs for
// every card after placement.
function reconcileGrid(container, items, keyFn, cardClass, cardHTML, opts = {}) {
    const { repaintOnReuse = true, onCard = null } = opts;
    const ids = items.map(it => String(keyFn(it)));
    const newIds = new Set(ids);
    // Prune obsolete cards BEFORE indexing to prevent 'leapfrog' detaching on reorder.
    Array.from(container.children).forEach(card => {
        if (card.dataset.id && !newIds.has(card.dataset.id)) card.remove();
    });
    const existing = {};
    Array.from(container.children).forEach(card => {
        if (card.dataset.id) existing[card.dataset.id] = card;
    });
    items.forEach((item, i) => {
        const idStr = ids[i];
        let card = existing[idStr];
        const isNew = !card;
        if (card) {
            delete existing[idStr];
            if (repaintOnReuse) card.innerHTML = cardHTML(item);
            if (container.children[i] !== card) container.insertBefore(card, container.children[i]);
        } else {
            card = document.createElement('div');
            card.className = cardClass;
            card.dataset.id = idStr;
            card.innerHTML = cardHTML(item);
            if (i < container.children.length) container.insertBefore(card, container.children[i]);
            else container.appendChild(card);
        }
        if (onCard) onCard(card, item, isNew);
    });
}

function artworkCardHTML(art, view) {
    const removeBtn = view === 'collection'
        ? `<button onclick="removeArtworkFromPlaylist(${art.id})" title="Remove from this gallery" aria-label="Remove from this gallery" style="color: #f59e0b;">✕</button>`
        : `<button onclick="deleteArtworkPermanently(${art.id})" title="Delete from library" aria-label="Delete from library" style="color: #ef4444;">✕</button>`;
    return `
                <img loading="lazy" decoding="async" src="${API_BASE}/artworks/${art.id}/thumbnail?f=${encodeURIComponent(art.filename)}" alt="${_esc(art.filename)}" onclick="openEdit(${art.id})" style="cursor: pointer;">
                <div class="info">
                    <strong>${_esc(art.title || art.filename)}</strong> ${_resBadge(art.resolution_tier)}<br>
                    <small>${_esc(cardSubtitle(art))}</small>${art.is_seed ? '<br><span style="color: #10b981; font-weight: bold; font-size: 0.75rem;">🌱 Built-In</span>' : ''}
                </div>
                <div class="actions" data-mutates="1" style="grid-template-columns: 1fr auto;">
                    <button onclick="openEdit(${art.id}, '${view}')">Edit</button>
                    ${removeBtn}
                </div>`;
}

// A3: client-side filter over the already-loaded library (title/artist/tags/filename). Curation stops
// scaling past ~100 works without it; Museum Art already set the expectation that search exists.
let libraryFilter = '';

function _filteredLibrary() {
    const q = libraryFilter.trim().toLowerCase();
    if (!q) return fullLibrary;
    return fullLibrary.filter(a => (
        `${a.title || ''} ${a.agent_name || ''} ${a.tags || ''} ${a.filename || ''}`
    ).toLowerCase().includes(q));
}

function filterLibrary(q) { libraryFilter = q; renderLibraryGrid(); }

function renderLibraryGrid() {
    reconcileGrid(document.getElementById('library-grid'), _filteredLibrary(), a => a.id,
        'artwork-card', art => artworkCardHTML(art, 'library'));
}

function renderArtworkGrid(artworks) {
    reconcileGrid(document.getElementById('artwork-grid'), artworks, a => a.id,
        'artwork-card', art => artworkCardHTML(art, 'collection'));
    setupSortable();
}

async function removeArtworkFromPlaylist(artworkId) {
    if (!currentPlaylistId) return;
    try {
        await fetch(`${API_BASE}/playlists/${currentPlaylistId}/artworks/${artworkId}`, { method: 'DELETE' });
        await refreshData();
    } catch (error) { console.error('[Admin] Unlink failed:', error); }
}

async function deleteArtworkPermanently(id) {
    if (!(await confirmModal('Permanently delete this artwork from the library and all playlists? This wipes the file.', { confirmText: 'Delete', danger: true }))) return;
    enqueueAction(async () => {
        try {
            await fetch(`${API_BASE}/artworks/${id}`, { method: 'DELETE' });
        } catch (error) { console.error('[Admin] Delete failed:', error); }
    });
}

// Library picker is now multi-select: tap cards to toggle, then "Add N to collection" in one call.
let pickerSelected = new Set();

function openLibraryPicker() {
    const modal = document.getElementById('library-modal');
    const grid = document.getElementById('library-picker-grid');
    grid.innerHTML = '';
    pickerSelected = new Set();

    const playlist = currentPlaylists.find(p => p.id === currentPlaylistId);
    const existingIds = new Set(playlist.artworks.map(a => a.id));

    fullLibrary.filter(art => !existingIds.has(art.id)).forEach(art => {
        const card = document.createElement('div');
        card.className = 'picker-card';
        card.onclick = () => {
            if (pickerSelected.has(art.id)) { pickerSelected.delete(art.id); card.classList.remove('selected'); }
            else { pickerSelected.add(art.id); card.classList.add('selected'); }
            _renderPickerCount();
        };
        card.innerHTML = `
            <img loading="lazy" decoding="async" src="${API_BASE}/artworks/${art.id}/thumbnail?f=${encodeURIComponent(art.filename)}">
            <p>${_esc(art.title || art.filename)}</p>
        `;
        grid.appendChild(card);
    });
    _renderPickerCount();
    modal.style.display = 'flex';
}

function _renderPickerCount() {
    const n = pickerSelected.size;
    document.getElementById('picker-count').textContent = `${n} selected`;
    const btn = document.getElementById('picker-add-btn');
    btn.disabled = n === 0;
    btn.textContent = n ? `Add ${n} to collection` : 'Add selected';
}

async function addSelectedToPlaylist() {
    if (!pickerSelected.size) return;
    const n = pickerSelected.size;
    try {
        await fetch(`${API_BASE}/playlists/${currentPlaylistId}/artworks`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ artwork_ids: [...pickerSelected] }) });
        closeLibraryPicker();
        showToast(`Added ${n} to the gallery ✓`, 'success');
        await refreshData();
    } catch (error) { console.error('[Admin] bulk add failed:', error); showToast('Add failed.', 'error'); }
}

function closeLibraryPicker() { document.getElementById('library-modal').style.display = 'none'; pickerSelected = new Set(); }

// ===== Grid multi-select: bulk add-to-collection / remove / delete =====
let gridSelectMode = false;
const gridSelected = new Set();

function toggleSelectMode() { gridSelectMode ? exitSelectMode() : enterSelectMode(); }

function enterSelectMode() {
    gridSelectMode = true;
    gridSelected.clear();
    document.body.classList.add('selecting');
    updateBulkBar();
    document.getElementById('bulk-bar').classList.add('open');
}

function exitSelectMode() {
    gridSelectMode = false;
    gridSelected.clear();
    document.body.classList.remove('selecting');
    document.getElementById('bulk-bar').classList.remove('open');
    document.querySelectorAll('.artwork-card.selected, .review-card.selected').forEach(c => c.classList.remove('selected'));
    document.querySelectorAll('.review-select input:checked').forEach(cb => { cb.checked = false; });
}

// Review Queue uses explicit checkboxes (whole-card click would fight the form inputs).
function _reviewSelectToggle(id, checked) {
    if (checked) gridSelected.add(id); else gridSelected.delete(id);
    const card = document.querySelector(`.review-card[data-id="${id}"]`);
    if (card) card.classList.toggle('selected', checked);
    updateBulkBar();
}

// Capture-phase so a click in select mode toggles selection instead of opening Edit / firing ✕.
function _gridSelectClick(e) {
    if (!gridSelectMode) return;
    const card = e.target.closest('.artwork-card');
    if (!card || !card.dataset.id) return;
    e.stopPropagation(); e.preventDefault();
    const id = parseInt(card.dataset.id, 10);
    if (gridSelected.has(id)) { gridSelected.delete(id); card.classList.remove('selected'); }
    else { gridSelected.add(id); card.classList.add('selected'); }
    updateBulkBar();
}

function updateBulkBar() {
    document.getElementById('bulk-count').textContent = `${gridSelected.size} selected`;
    const inReview = currentView === 'review';
    const inLibrary = currentView === 'library';
    // Review Queue gets a single "Approve & Publish" action; the collection/library actions hide.
    document.getElementById('bulk-approve-btn').style.display = inReview ? '' : 'none';
    document.getElementById('bulk-add-target').style.display = inReview ? 'none' : '';
    document.getElementById('bulk-remove-btn').style.display = (inReview || inLibrary) ? 'none' : '';
    document.getElementById('bulk-delete-btn').style.display = (inLibrary && !inReview) ? '' : 'none';
    if (inReview) return;
    const sel = document.getElementById('bulk-add-target');
    sel.innerHTML = '<option value="">Add to collection…</option>' +
        (currentPlaylists || [])
            .filter(p => !(currentView === 'playlists' && p.id === currentPlaylistId))
            .map(p => `<option value="${p.id}">Add to: ${p.name}</option>`).join('');
}

async function bulkAddToCollection(pid) {
    const sel = document.getElementById('bulk-add-target');
    if (!pid || !gridSelected.size) { sel.value = ''; return; }
    const n = gridSelected.size;
    try {
        await fetch(`${API_BASE}/playlists/${pid}/artworks`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ artwork_ids: [...gridSelected] }) });
        showToast(`Added ${n} ✓`, 'success');
        exitSelectMode(); await refreshData();
    } catch (e) { console.error('[Admin] bulk add failed:', e); showToast('Add failed.', 'error'); }
    sel.value = '';
}

async function bulkRemoveFromCollection() {
    if (!gridSelected.size) return;
    if (!(await confirmModal(`Remove ${gridSelected.size} from this collection? They stay in your library.`, { confirmText: 'Remove' }))) return;
    try {
        await fetch(`${API_BASE}/playlists/${currentPlaylistId}/artworks`, {
            method: 'DELETE', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ artwork_ids: [...gridSelected] }) });
        showToast('Removed ✓', 'success'); exitSelectMode(); await refreshData();
    } catch (e) { console.error('[Admin] bulk remove failed:', e); showToast('Remove failed.', 'error'); }
}

// Bulk-approve pending Review-Queue items using their already-enriched stored values (no per-item
// edit — that's the point of bulk). Anything off can be fixed afterward via the Edit overlay.
async function bulkApproveSelected() {
    if (!gridSelected.size) return;
    const n = gridSelected.size;
    if (!(await confirmModal(`Approve & publish ${n} item(s) with their current details? You can edit any of them later.`, { confirmText: 'Approve' }))) return;
    try {
        await fetch(`${API_BASE}/artworks/approve-bulk`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ artwork_ids: [...gridSelected] }) });
        showToast(`Approved ${n} ✓`, 'success'); exitSelectMode(); await refreshData();
    } catch (e) { console.error('[Admin] bulk approve failed:', e); showToast('Approve failed.', 'error'); }
}

async function bulkDeleteSelected() {
    if (!gridSelected.size) return;
    if (!(await confirmModal(`Permanently delete ${gridSelected.size} artwork(s) from the library and all collections? This wipes the files.`, { confirmText: 'Delete', danger: true }))) return;
    try {
        await fetch(`${API_BASE}/artworks/delete`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ artwork_ids: [...gridSelected] }) });
        showToast('Deleted ✓', 'success'); exitSelectMode(); await refreshData();
    } catch (e) { console.error('[Admin] bulk delete failed:', e); showToast('Delete failed.', 'error'); }
}

['library-grid', 'artwork-grid'].forEach(gid => {
    const g = document.getElementById(gid);
    if (g) g.addEventListener('click', _gridSelectClick, true);
});

// ===== Curated-catalog multi-select (Inc 3) =====
// Catalog items aren't artworks yet — they're keyed by collection_id + item_index — so they get
// their own selection separate from gridSelected (which holds artwork ids). Items can span
// collections (flat search), so the value carries both halves for the bulk payload.
let catalogSelectMode = false;
const catalogSelected = new Map();  // "cid:idx" -> { collection_id, item_index }

function toggleCatalogSelect() { catalogSelectMode ? exitCatalogSelect() : enterCatalogSelect(); }

function enterCatalogSelect() {
    catalogSelectMode = true;
    catalogSelected.clear();
    document.body.classList.add('selecting');
    populateCatalogBulkTarget();
    updateCatalogBulkBar();
    document.getElementById('catalog-bulk-bar').classList.add('open');
    syncCatalogSelectButtons();
}

function exitCatalogSelect() {
    catalogSelectMode = false;
    catalogSelected.clear();
    document.body.classList.remove('selecting');
    const bar = document.getElementById('catalog-bulk-bar');
    if (bar) bar.classList.remove('open');
    document.querySelectorAll('#catalog-container .artwork-card.selected').forEach(c => c.classList.remove('selected'));
    syncCatalogSelectButtons();
}

function syncCatalogSelectButtons() {
    document.querySelectorAll('.catalog-select-btn').forEach(b => {
        b.textContent = catalogSelectMode ? '✕ Cancel select' : '☑ Select';
    });
}

function populateCatalogBulkTarget() {
    const sel = document.getElementById('catalog-bulk-target');
    if (sel) sel.innerHTML = '<option value="">Library only</option>' +
        (currentPlaylists || []).map(p => `<option value="${p.id}">Add to: ${_esc(p.name)}</option>`).join('');
}

function updateCatalogBulkBar() {
    const el = document.getElementById('catalog-bulk-count');
    if (el) el.textContent = `${catalogSelected.size} selected`;
}

// Capture-phase so a click in select mode toggles selection instead of firing the card's Add button.
// Only item cards carry data-cidx; collection-cover cards (level 1) are ignored, so their open-click
// still works even if select mode somehow lingers.
function _catalogSelectClick(e) {
    if (!catalogSelectMode) return;
    const card = e.target.closest('.artwork-card[data-cidx]');
    if (!card) return;
    if (card.dataset.added === '1') return;  // already in the library — not selectable
    e.stopPropagation(); e.preventDefault();
    const key = card.dataset.cidx;
    if (catalogSelected.has(key)) { catalogSelected.delete(key); card.classList.remove('selected'); }
    else { catalogSelected.set(key, { collection_id: card.dataset.cid, item_index: parseInt(card.dataset.idx, 10) }); card.classList.add('selected'); }
    updateCatalogBulkBar();
}
const _catContainer = document.getElementById('catalog-container');
if (_catContainer) _catContainer.addEventListener('click', _catalogSelectClick, true);

async function catalogBulkAdd() {
    if (!catalogSelected.size) return;
    const sel = document.getElementById('catalog-bulk-target');
    const playlistId = sel && sel.value ? parseInt(sel.value, 10) : null;
    const destName = sel && sel.value ? sel.options[sel.selectedIndex].text.replace(/^Add to: /, '') : 'the Library';
    const items = [...catalogSelected.values()];
    const keys = [...catalogSelected.keys()];
    const payload = { items };
    if (playlistId) payload.playlist_id = playlistId;
    const btn = document.getElementById('catalog-bulk-add-btn');
    btn.disabled = true; btn.textContent = '⏳ Adding…';
    try {
        const resp = await fetch(`${API_BASE}/api/catalog/add-bulk`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload) });
        const data = await resp.json();
        // Mark the added cards in place (preserves scroll/place) rather than re-rendering the grid.
        keys.forEach(key => {
            const card = document.querySelector(`#catalog-container .artwork-card[data-cidx="${CSS.escape(key)}"]`);
            if (!card) return;
            card.dataset.added = '1';
            const b = card.querySelector('.actions button');
            if (b) { b.disabled = true; b.textContent = 'Added ✓'; }
        });
        showToast(`Added ${data.added} to ${destName}${data.failed ? ` · ${data.failed} failed` : ''} ✓`, data.failed ? 'error' : 'success');
        exitCatalogSelect();
        fetchLibrary();
    } catch (e) {
        console.error('[Catalog] bulk add failed:', e); showToast('Bulk add failed.', 'error');
    } finally { btn.disabled = false; btn.textContent = 'Add selected'; }
}

function renderSidebar() {
    const list = document.getElementById('playlist-list');
    // Delegated delete handler (L3): the collection name is never interpolated into an inline onclick
    // string (a name like `x'); …//` used to break out). Bound once; survives innerHTML rebuilds.
    if (!list.dataset.delDelegated) {
        list.dataset.delDelegated = '1';
        list.addEventListener('click', async (e) => {
            const del = e.target.closest('.pl-delete');
            if (del) { e.stopPropagation(); deletePlaylist(parseInt(del.dataset.id, 10)); return; }
            const ren = e.target.closest('.pl-rename');
            if (ren) {   // A4: rename via promptModal (name never interpolated into inline onclick)
                e.stopPropagation();
                const id = parseInt(ren.dataset.id, 10);
                const cur = (currentPlaylists.find(p => p.id === id) || {}).name || '';
                const name = await promptModal('Rename gallery', { placeholder: cur, confirmText: 'Rename' });
                if (name === null || !name.trim()) return;
                const r = await fetch(`${API_BASE}/playlists/${id}`, {
                    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: name.trim() }),
                });
                if (!r.ok) { const d = await r.json().catch(() => ({})); showToast(d.detail || 'Rename failed', 'error'); return; }
                showToast('Renamed ✓', 'success');
                await refreshData();
            }
        });
    }
    list.innerHTML = '';
    currentPlaylists.forEach(p => {
        const li = document.createElement('li');
        li.className = `playlist-item ${p.id === currentPlaylistId ? 'active' : ''}`;
        li.dataset.id = p.id;
        li.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                <strong>${_esc(p.name)}</strong>
                <span data-mutates="1" style="display:flex; gap:8px; flex-shrink:0;">
                    <button class="pl-rename" data-id="${p.id}" title="Rename gallery" aria-label="Rename gallery" style="background:none; border:none; color:#94a3b8; cursor:pointer;">✎</button>
                    <button class="pl-delete" data-id="${p.id}" title="Delete gallery" aria-label="Delete gallery" style="background:none; border:none; color:#ef4444; cursor:pointer;">×</button>
                </span>
            </div>
            <div style="font-size:0.75rem; color:#94a3b8; margin-top:5px;">${p.artworks?.length || 0} images</div>
            ${p.source_collection ? `<div style="font-size:0.72rem; color:#64748b; margin-top:3px;">🏛️ from your <a href="#" onclick="event.stopPropagation(); switchView('museum'); return false;" style="color:#94a3b8; text-decoration:none;"><strong>${_esc(p.source_collection)}</strong></a> Collection${p.collection_modified ? ` · <span style="color:#f59e0b;">edited</span>` : ''}${p.collection_missing ? ` · <a href="#" data-mutates="1" onclick="event.stopPropagation(); restoreGallery(${p.id}); return false;" title="Re-add ${p.collection_missing} Collection work(s) you removed" style="color:var(--accent-color); text-decoration:none;">↻ Restore ${p.collection_missing}</a>` : ''}</div>` : ''}
            <div class="playlist-meta" data-mutates="1" onclick="event.stopPropagation()" style="display: grid; grid-template-columns: 1fr 1fr; gap: 5px; margin-top: 10px;">
                <div style="grid-column: span 2; margin-bottom: 5px;">
                    <label style="display:block;">Default Mode:</label>
                    <select onchange="updatePlaylistSetting(${p.id}, {default_mode: this.value})" style="width:100%; background:#0f172a; color:white; border:1px solid var(--border-color); border-radius:4px; font-size:0.7rem;">
                        <option value="ken-burns" ${p.default_mode === 'ken-burns' ? 'selected' : ''}>Ken Burns</option>
                        <option value="static-crop" ${p.default_mode === 'static-crop' ? 'selected' : ''}>Static Crop</option>
                        <option value="contain-matte" ${p.default_mode === 'contain-matte' ? 'selected' : ''}>Contain Matte</option>
                    </select>
                </div>
                <div style="grid-column: span 2; margin-bottom: 5px; display: flex; align-items: center; gap: 10px;">
                    <label style="display:flex; align-items:center; gap:5px; cursor:pointer;">
                        <input type="checkbox" ${p.shuffle ? 'checked' : ''} onchange="updatePlaylistSetting(${p.id}, {shuffle: this.checked})" style="width:auto; margin:0;">
                        Randomize Order
                    </label>
                </div>
                <details style="grid-column: span 2; margin-top: 4px;">
                    <summary style="cursor:pointer; color:#94a3b8; font-size:0.72rem; user-select:none;">⚙ Advanced timing</summary>
                    <div style="display:grid; grid-template-columns:1fr 1fr; gap:5px; margin-top:8px;">
                        <div>
                            <label title="Seconds each image is shown before advancing">Cycle (s):</label>
                            <input type="number" value="${p.display_time}" min="1" onchange="updatePlaylistSetting(${p.id}, {display_time: parseInt(this.value)})" style="width:100%;">
                        </div>
                        <div>
                            <label title="Seconds before the placard fades in after an image appears">Wait (s):</label>
                            <input type="number" value="${p.placard_initial_wait_sec}" min="0" onchange="updatePlaylistSetting(${p.id}, {placard_initial_wait_sec: parseInt(this.value)})" style="width:100%;">
                        </div>
                        <div>
                            <label title="Seconds the placard stays visible automatically">Show (s):</label>
                            <input type="number" value="${p.placard_initial_show_sec}" min="0" onchange="updatePlaylistSetting(${p.id}, {placard_initial_show_sec: parseInt(this.value)})" style="width:100%;">
                        </div>
                        <div>
                            <label title="Seconds the placard shows when you tap or click the screen">Manual (s):</label>
                            <input type="number" value="${p.placard_interaction_show_sec}" min="0" onchange="updatePlaylistSetting(${p.id}, {placard_interaction_show_sec: parseInt(this.value)})" style="width:100%;">
                        </div>
                    </div>
                </details>
            </div>
        `;
        li.onclick = () => selectPlaylist(p.id);
        list.appendChild(li);
    });
}

async function restoreGallery(id) {
    try {
        const res = await fetch(`${API_BASE}/playlists/${id}/restore-from-collection`, { method: 'POST' });
        const d = await res.json();
        if (!res.ok) { showToast(d.detail || 'Could not restore.', 'error'); return; }
        let msg = d.restored ? `Restored ${d.restored} work(s) from the Collection ✓`
                             : 'This gallery already has all its Collection works.';
        if (d.missing_masters) msg += ` · ${d.missing_masters} need a Collection re-download`;
        showToast(msg, d.restored ? 'success' : 'info');
        await refreshData();
    } catch (e) { showToast('Network error restoring.', 'error'); }
}

async function deletePlaylist(id) {
    const name = (currentPlaylists.find(p => p.id === id) || {}).name || 'this gallery';
    if (!(await confirmModal(`Delete gallery "${name}"? The art stays in your library and Collections — only this show is removed.`, { confirmText: 'Delete', danger: true }))) return;
    try {
        await fetch(`${API_BASE}/playlists/${id}`, { method: 'DELETE' });
        if (currentPlaylistId === id) currentPlaylistId = null;
        await refreshData();
    } catch (error) { console.error('[Admin] Delete failed:', error); }
}

function selectPlaylist(id) {
    currentPlaylistId = id;
    // Remember the open collection so a browser refresh returns to it instead of
    // resetting to the first collection in the list.
    try { localStorage.setItem('sd_admin_playlist', String(id)); } catch (e) {}
    const playlist = currentPlaylists.find(p => p.id === id);
    if (!playlist) return;
    document.querySelectorAll('.playlist-item').forEach(el => el.classList.toggle('active', parseInt(el.dataset.id) === id));
    document.getElementById('target-playlist-name').textContent = 'to ' + playlist.name;
    renderArtworkGrid(playlist.artworks || []);
    document.body.classList.remove('sidebar-open');  // close the mobile drawer on selection
}

function setupUploadZone() {
    const zones = [document.getElementById('upload-zone'), document.getElementById('library-upload-zone')];
    const inputs = [document.getElementById('file-input'), document.getElementById('library-file-input')];

    zones.forEach((zone, idx) => {
        if (!zone) return;
        zone.ondragover = (e) => { e.preventDefault(); zone.style.borderColor = '#3b82f6'; };
        zone.ondragleave = () => { zone.style.borderColor = '#334155'; };
        zone.ondrop = (e) => {
            e.preventDefault();
            zone.style.borderColor = '#334155';
            const pid = (zone.id === 'upload-zone') ? currentPlaylistId : null;
            if (e.dataTransfer.files) uploadFiles(e.dataTransfer.files, pid);
        };
    });

    document.getElementById('upload-zone').onclick = () => document.getElementById('file-input').click();
    document.getElementById('file-input').onchange = (e) => { if (e.target.files) uploadFiles(e.target.files, currentPlaylistId); };
}

async function uploadFiles(files, playlistId) {
    const failures = [];
    for (let file of files) {
        const fd = new FormData();
        fd.append('file', file);
        if (playlistId) fd.append('playlist_id', playlistId);
        try {
            const res = await fetch(`${API_BASE}/upload`, { method: 'POST', body: fd });
            if (!res.ok) {
                let detail = res.statusText;
                try { detail = (await res.json()).detail || detail; } catch (_) { /* non-JSON body */ }
                console.error(`[Admin] Upload failed for ${file.name}: ${res.status} ${detail}`);
                failures.push(`${file.name}: ${detail}`);
            }
        } catch (error) { console.error('[Admin] Upload failed:', error); failures.push(`${file.name}: ${error}`); }
    }
    if (failures.length) {
        showTransientNotice(`Upload failed — ${failures.join('; ')}`);
    }
    // Immediate refresh after upload completes
    await refreshData();

    // No model connected → auto-analysis didn't run. Tell the user (no silent empty metadata),
    // and un-dismiss the Review Queue banner so the manual path is obvious.
    if (!aiConfigured) {
        const banner = document.getElementById('ai-offline-banner');
        if (banner) delete banner.dataset.dismissed;
        applyAiGating();
        showTransientNotice('Uploaded to the Review Queue. Auto-analysis is off — add details there, or connect a model.', nudgeConnectModel);
        return;
    }

    // A model IS connected — but "connected" only means a key exists. Enrichment runs in the
    // background, so a broken key fails AFTER this function returns. Re-check health shortly after
    // and speak up if it failed, rather than leaving the user with silently empty metadata.
    setTimeout(async () => {
        await refreshAiHealth();
        if (aiLastError) {
            const banner = document.getElementById('ai-offline-banner');
            if (banner) delete banner.dataset.dismissed;
            applyAiGating();
            showTransientNotice(`Auto-analysis failed: ${aiLastError}`, nudgeConnectModel);
        }
    }, 6000);
}

// Minimal non-blocking toast (no framework). Optional action label jumps to the AI Engine panel.
function showTransientNotice(message, onAction) {
    const t = document.createElement('div');
    t.style.cssText = 'position:fixed; bottom:24px; left:50%; transform:translateX(-50%); z-index:9999; ' +
        'background:#1e293b; border:1px solid #f59e0b; color:#fcd34d; padding:12px 18px; border-radius:10px; ' +
        'font-size:0.82rem; max-width:520px; box-shadow:0 8px 24px rgba(0,0,0,0.4); display:flex; gap:14px; align-items:center;';
    const span = document.createElement('span');
    span.textContent = message;
    span.style.flexGrow = '1';
    t.appendChild(span);
    if (onAction) {
        const a = document.createElement('button');
        a.className = 'secondary';
        a.textContent = 'Connect a model';
        a.style.cssText = 'padding:5px 12px; font-size:0.75rem; white-space:nowrap;';
        a.onclick = () => { t.remove(); onAction(); };
        t.appendChild(a);
    }
    document.body.appendChild(t);
    setTimeout(() => { t.style.transition = 'opacity 0.5s'; t.style.opacity = '0'; setTimeout(() => t.remove(), 500); }, 6000);
}

async function updatePlaylistSetting(id, settings) {
    try {
        if (pollInterval) clearInterval(pollInterval);
        await fetch(`${API_BASE}/playlists/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(settings)
        });
        await refreshData();
        startPolling();
    } catch (error) { 
        console.error('[Admin] Update failed:', error); 
        startPolling();
    }
}

function setupSortable() {
    if (sortableInstance) { sortableInstance.destroy(); sortableInstance = null; }
    if (isDemoMode) return;   // POST /playlists/{id}/reorder is denied in demo — don't wire up drag at all
    const grid = document.getElementById('artwork-grid');
    sortableInstance = new Sortable(grid, {
        animation: 150, ghostClass: 'sortable-ghost',
        onEnd: async () => {
            const ids = Array.from(grid.children).map(el => parseInt(el.dataset.id));
            await saveOrder(ids);
        }
    });
}

async function saveOrder(ids) {
    if (!currentPlaylistId) return;
    try {
        await fetch(`${API_BASE}/playlists/${currentPlaylistId}/reorder`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ artwork_ids: ids })
        });
        await refreshData();
    } catch (error) { console.error('[Admin] Reorder failed:', error); }
}

// Review-card input id prefix -> artwork property. Used to live-sync enrichment
// data onto already-rendered cards without clobbering manual edits.
const REVIEW_FIELDS = [
    ['title', 'title'],
    ['agent', 'agent_name'],
    ['role', 'agent_role'],
    ['date', 'creation_date'],
    ['context', 'cultural_context'],
    ['medium', 'medium'],
    ['date-display', 'date_display'],
    ['tags', 'tags'],
    ['desc', 'description_narrative'],
];

/**
 * Pushes the latest server values onto a card's inputs, but only where the user
 * hasn't diverged. Each input remembers the last server value in data-server; if
 * the current value still matches it (and the field isn't focused), we overwrite
 * with the new server value. This fills in blank cards as enrichment lands while
 * leaving any field the user has typed into untouched.
 */
function syncReviewCardFields(art) {
    REVIEW_FIELDS.forEach(([prefix, key]) => {
        const el = document.getElementById(`${prefix}-${art.id}`);
        if (!el) return;
        const serverVal = art[key] || '';
        if (document.activeElement === el) return; // never yank text from under the cursor
        if (el.value === (el.dataset.server || '')) {
            el.value = serverVal;
        }
        el.dataset.server = serverVal;
    });
}

// The review card's image + editable form (everything but the bulk-select checkbox). Shared by the
// Review Queue and the inline discovery review (Inc 4), so both use identical fields, ids, and the
// same approve/regenerate/sync wiring.
function reviewFormHTML(art) {
    return `
                <div class="review-image"><img loading="lazy" decoding="async" src="${API_BASE}/artworks/${art.id}/thumbnail?f=${encodeURIComponent(art.filename || '')}"></div>
                <div class="review-form">
                    <div class="form-group"><label>Title</label><input type="text" id="title-${art.id}" value="${_esc(art.title || '')}"></div>
                    <div class="form-group"><label>Agent/Artist</label><input type="text" id="agent-${art.id}" value="${_esc(art.agent_name || '')}"></div>
                    <div class="form-group"><label>Role</label><input type="text" id="role-${art.id}" value="${_esc(art.agent_role || '')}"></div>
                    <div class="form-group"><label>Date/Year</label><input type="text" id="date-${art.id}" value="${_esc(_fmtDate(art.creation_date))}"></div>
                    <div class="form-group"><label>Context</label><input type="text" id="context-${art.id}" value="${_esc(art.cultural_context || '')}"></div>
                    <div class="form-group"><label>Medium</label><input type="text" id="medium-${art.id}" value="${_esc(art.medium || '')}"></div>
                    <div class="form-group"><label>Display Date</label><input type="text" id="date-display-${art.id}" value="${_esc(art.date_display || '')}"></div>
                    <div class="form-group"><label>Tags</label><input type="text" id="tags-${art.id}" value="${_esc(art.tags || '')}"></div>
                    <div class="form-group full"><label>Narrative Description</label><textarea id="desc-${art.id}" rows="3">${_esc(art.description_narrative || '')}</textarea></div>
                    <div class="form-group full" style="border-top: 1px solid var(--border-color); padding-top: 15px; margin-top: 5px;">
                        <label>AI Guidance (Optional)</label>
                        <div style="display: flex; gap: 10px;">
                            <input type="text" id="hint-${art.id}" placeholder="e.g., 'This is my dog Buster in 2021'" style="flex-grow: 1;">
                            <button class="primary" data-ai-action="1" id="regen-btn-${art.id}" onclick="regenerateArtworkMetadata(${art.id})" style="padding: 10px 20px;">
                                <span id="regen-text-${art.id}">Regenerate</span>
                            </button>
                        </div>
                    </div>
                    <div class="review-actions">
                        <button class="secondary" onclick="deleteArtworkPermanently(${art.id})">Delete</button>
                        <button class="success" onclick="approveArtwork(${art.id})">Approve & Publish</button>
                    </div>
                </div>`;
}

function renderReviewQueue(artworks) {
    const list = document.getElementById('review-list');

    // Items being reviewed inline (in the Museum discovery grid, Inc 4) are finalized there — stream
    // their enrichment into the inline card and keep them out of the Review-Queue list entirely.
    artworks.filter(a => inlineReviewing.has(a.id)).forEach(a => {
        syncReviewCardFields(a);
        const ic = document.querySelector(`.inline-review[data-inline-art="${a.id}"]`);
        if (ic) { const sp = ic.querySelector('.inline-review-spinner'); if (sp) sp.remove(); }
    });
    artworks = artworks.filter(a => !inlineReviewing.has(a.id));

    // A5: rich empty state that teaches what the queue is + where items come from; hide the ☑ Select
    // toolbar when there's nothing to select.
    const toolbar = document.getElementById('review-toolbar');
    if (artworks.length > 0 && list.innerHTML.includes('review-empty')) {
        list.innerHTML = '';
    } else if (artworks.length === 0) {
        if (toolbar) toolbar.style.display = 'none';
        list.innerHTML = `<div class="review-empty" style="text-align:center; color:#94a3b8; margin-top:40px;">
            <p style="font-size:1rem; color:var(--text-color);">Your review queue is empty.</p>
            <p style="font-size:0.85rem; max-width:440px; margin:8px auto 18px;">Live museum finds and your uploads land here for approval — so nothing reaches your walls unchecked.</p>
            <p><a href="#" onclick="switchView('museum');return false;">🏛️ Search live museums</a> &nbsp;·&nbsp; <a href="#" onclick="switchView('library');return false;">⬆ Upload to Library</a></p>
        </div>`;
        return;
    }
    if (toolbar) toolbar.style.display = '';
    
    // repaintOnReuse:false — these cards hold live <input>s the user may be editing, so we never
    // rewrite a matched card's DOM; syncReviewCardFields patches values in place (and is XSS-safe
    // because it assigns .value, not innerHTML — the escaping that matters is in reviewFormHTML above).
    reconcileGrid(list, artworks, a => a.id, 'review-card',
        art => `
                <label class="review-select" title="Select for bulk approve"><input type="checkbox" onchange="_reviewSelectToggle(${art.id}, this.checked)"></label>
                ${reviewFormHTML(art)}
            `,
        { repaintOnReuse: false, onCard: (card, art) => {
            // New cards: records the server baseline. Existing cards: fills in enrichment that
            // arrived since first render. Then keep the bulk-select checkbox in sync with gridSelected.
            syncReviewCardFields(art);
            const cb = card.querySelector('.review-select input');
            if (cb) { const sel = gridSelected.has(art.id); cb.checked = sel; card.classList.toggle('selected', sel); }
        }});

    applyAiGating(); // re-gate freshly rendered Regenerate buttons + toggle the no-AI banner
}

function regenerateArtworkMetadata(id) {
    if (!aiConfigured) { nudgeConnectModel(); return; }
    const hint = document.getElementById(`hint-${id}`).value;
    const btn = document.getElementById(`regen-btn-${id}`);
    const textSpan = document.getElementById(`regen-text-${id}`);
    
    // UI Feedback
    btn.disabled = true;
    btn.style.opacity = "0.7";
    const originalText = textSpan.textContent;
    textSpan.textContent = "Queued...";
    
    enqueueAction(async () => {
        textSpan.textContent = "Processing...";
        try {
            const response = await fetch(`${API_BASE}/api/curate/regenerate/${id}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ hint: hint })
            });
            
            if (!response.ok) throw new Error("Regeneration failed");
            
            const updatedArt = await response.json();
            
            // Dynamically update fields
            document.getElementById(`title-${id}`).value = updatedArt.title || '';
            document.getElementById(`agent-${id}`).value = updatedArt.agent_name || '';
            document.getElementById(`role-${id}`).value = updatedArt.agent_role || '';
            document.getElementById(`date-${id}`).value = _fmtDate(updatedArt.creation_date);
            document.getElementById(`context-${id}`).value = updatedArt.cultural_context || '';
            document.getElementById(`medium-${id}`).value = updatedArt.medium || '';
            document.getElementById(`date-display-${id}`).value = updatedArt.date_display || '';
            document.getElementById(`tags-${id}`).value = updatedArt.tags || '';
            document.getElementById(`desc-${id}`).value = updatedArt.description_narrative || '';
            
            // Clear hint
            document.getElementById(`hint-${id}`).value = '';
            
        } catch (error) {
            console.error('[Admin] Regen failed:', error);
            showToast("AI Regeneration failed. Check logs.", 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.style.opacity = "1";
                if(textSpan) textSpan.textContent = originalText;
            }
        }
    });
}

function approveArtwork(id) {
    const btn = document.querySelector(`#title-${id}`).closest('.review-form').querySelector('.success');
    btn.disabled = true;
    btn.textContent = "Queued...";
    btn.style.opacity = "0.7";
    
    const metadata = {
        title: document.getElementById(`title-${id}`).value,
        agent_name: document.getElementById(`agent-${id}`).value,
        agent_role: document.getElementById(`role-${id}`).value,
        creation_date: document.getElementById(`date-${id}`).value,
        cultural_context: document.getElementById(`context-${id}`).value,
        medium: document.getElementById(`medium-${id}`).value,
        date_display: document.getElementById(`date-display-${id}`).value,
        tags: document.getElementById(`tags-${id}`).value,
        description_narrative: document.getElementById(`desc-${id}`).value
    };
    
    enqueueAction(async () => {
        btn.textContent = "Approving...";
        try {
            await fetch(`${API_BASE}/artworks/${id}/approve`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(metadata)
            });
        } catch (error) { console.error('[Admin] Approval failed:', error); }
    });
}

// =============================================================================
// Unified full-screen Edit landing — one screen to crop, set the focal point,
// edit the placard, and re-enrich. Opened from Library + Collections (click the
// thumbnail or Edit). Branches on is_personal: museum = full metadata; personal
// = jargon-free caption + date. Both backends are reused, so no behaviour drift.
// =============================================================================
let editCropper = null, editId = null, editCtx = 'library', editIsPersonal = false;
let editFocalX = 0.5, editFocalY = 0.5;
const EDIT_MUSEUM_FIELDS = ['title','agent_name','agent_role','creation_date','date_display',
                            'cultural_context','medium','tags','description_narrative'];

function _findArt(id) {
    let a = fullLibrary.find(x => x.id === id);
    if (!a) { for (const p of (currentPlaylists || [])) { a = (p.artworks || []).find(x => x.id === id); if (a) break; } }
    return a;
}

function openEdit(id, ctx) {
    const art = _findArt(id);
    if (!art) { showToast('Could not load that artwork.', 'error'); return; }
    // Context decides the danger action: Delete (whole library) vs Remove (this collection only).
    editId = id; editCtx = ctx || (currentView === 'library' ? 'library' : 'collection'); editIsPersonal = !!art.is_personal;

    document.getElementById('edit-head-title').textContent = editIsPersonal ? 'Edit photo' : 'Edit artwork';
    document.getElementById('edit-museum').style.display = editIsPersonal ? 'none' : '';
    document.getElementById('edit-personal').style.display = editIsPersonal ? '' : 'none';

    if (editIsPersonal) {
        document.getElementById('edit-p-caption').value = art.title || '';
        document.getElementById('edit-p-date').value = art.date_display || '';
        document.getElementById('edit-personal-note').textContent = aiConfigured
            ? '✨ Suggest writes a short, album-style caption.'
            : '✨ auto-caption needs an AI model (Settings → AI Engine).';
    } else {
        EDIT_MUSEUM_FIELDS.forEach(k => { document.getElementById('edit-f-' + k).value = art[k] || ''; });
    }

    // Danger button: Delete (library) vs Remove from collection.
    const danger = document.getElementById('edit-danger');
    const dangerCtx = editCtx;   // capture for the async handler
    danger.textContent = dangerCtx === 'collection' ? 'Remove from collection' : 'Delete';
    danger.onclick = async () => { closeEdit(); if (dangerCtx === 'collection') await removeArtworkFromPlaylist(id); else await deleteArtworkPermanently(id); };

    // Focal mini-picker (thumbnail + draggable dot).
    document.getElementById('edit-focal-img').src = `${API_BASE}/artworks/${id}/thumbnail?f=${encodeURIComponent(art.filename)}`;
    _editSetDot(art.focal_x ?? 0.5, art.focal_y ?? 0.5);

    // Cropper on the full preview, restoring any saved crop rect.
    const cimg = document.getElementById('edit-cropper-image');
    cimg.src = `${API_BASE}/artworks/${id}/preview?f=${encodeURIComponent(art.filename)}`;
    document.getElementById('edit-overlay').classList.add('open');
    if (editCropper) editCropper.destroy();
    editCropper = new Cropper(cimg, {
        viewMode: 1, dragMode: 'move', autoCropArea: 0.9, restore: false,
        guides: true, center: true, highlight: false,
        ready() {
            if (art.crop_width > 1) {
                const cd = editCropper.getCanvasData();
                const r = cd.naturalWidth / art.original_width;
                editCropper.setData({ x: art.crop_x * r, y: art.crop_y * r, width: art.crop_width * r, height: art.crop_height * r });
            }
        }
    });
    document.querySelectorAll('#edit-ratios button').forEach((b, i) => b.classList.toggle('active', i === 2));
    editShapesInit(art);
}

function editSetRatio(ratio, btn) {
    if (!editCropper) return;
    editCropper.setAspectRatio(ratio);
    document.querySelectorAll('#edit-ratios button').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
}

// --- Tier 2: framing per screen shape (aspect_crops) --------------------------------------------
// One Cropper locked to the active shape's ratio, re-created on tab switch. Boxes are normalized 0..1
// against the WHOLE image (not the Tier-1 trim). Only shapes the user actually moved are sent on save,
// so re-saving never freezes pack framing the user didn't touch (ADR-148 F8).
const EDIT_SHAPES = ['16:9', '9:16', '4:3', '3:4'];
let editShapeCropper = null, editShape = null, editShapeBoxes = {}, editShapeDirty = new Set();
let editShapeDisplayShapes = null;   // shapes of this box's displays, or null = unknown -> show all
let editShapeEdited = false;         // aspect_crops_json is currently a user edit (server-side mark)

function _shapeRatio(k) { const [a, b] = k.split(':').map(Number); return a / b; }

// This box's own screen shapes. Displays don't report a pixel size, so use the appliance conf mirror
// (/api/health/host, 404 off-appliance): ROTATE 90/270 or EINK_ORIENTATION=portrait -> portrait.
async function _editOwnShapes() {
    if (isAppliance === false) return null;
    try {
        const res = await fetch(`${API_BASE}/api/health/host`);
        if (!res.ok) return null;
        const conf = ((await res.json()).conf || {}).values;
        if (!conf) return null;
        const portrait = ['90', '270'].includes(String(conf.ROTATE || '')) || conf.EINK_ORIENTATION === 'portrait';
        return portrait ? ['9:16', '3:4'] : ['16:9', '4:3'];
    } catch (e) { return null; }
}

function _editDefaultBox(art, shape) {
    const W = art.original_width, H = art.original_height, r = _shapeRatio(shape);
    if (!(W > 0 && H > 0)) return [0, 0, 1, 1];   // dims unknown even after image load: never emit NaN
    let bw, bh;
    if (W / H > r) { bh = 1; bw = (r * H) / W; } else { bw = 1; bh = W / (r * H); }
    const x0 = Math.min(1 - bw, Math.max(0, (art.focal_x ?? 0.5) - bw / 2));
    const y0 = Math.min(1 - bh, Math.max(0, (art.focal_y ?? 0.5) - bh / 2));
    return [x0, y0, x0 + bw, y0 + bh];
}

function _editBoxFits(art, shape, box) {
    if (!Array.isArray(box) || box.length !== 4) return false;
    if (!(art.original_width > 0 && art.original_height > 0)) {
        // No dimensions to check the ratio against: trust a structurally valid saved box rather than NaN-reject it.
        return box.every(v => typeof v === 'number' && v >= 0 && v <= 1) && box[0] < box[2] && box[1] < box[3];
    }
    const got = ((box[2] - box[0]) * art.original_width) / ((box[3] - box[1]) * art.original_height);
    return Math.abs(got / _shapeRatio(shape) - 1) <= 0.03;
}

async function editShapesInit(art) {
    if (editShapeCropper) { editShapeCropper.destroy(); editShapeCropper = null; }
    editShape = null; editShapeBoxes = {}; editShapeDirty = new Set();
    editShapeEdited = false;
    const saved = art.aspect_crops || {};
    const shapeImg = document.getElementById('edit-shape-image');
    shapeImg.src = `${API_BASE}/artworks/${art.id}/preview?f=${encodeURIComponent(art.filename)}`;
    document.getElementById('edit-shape-preview-img').src = shapeImg.src;
    // Pack installs historically stored original_width/height = 0 (backfilled at boot now, but an older
    // box or a failed backfill can still hand us zeros). Boxes are normalised, so the loaded image's
    // natural size is an equally correct W/H; without it the ratio check and default box go NaN.
    let dimsArt = art;
    if (!(art.original_width > 0 && art.original_height > 0)) {
        try { await shapeImg.decode(); } catch (e) { /* leave dims unknown; the guards above cope */ }
        if (editId !== art.id) return;
        if (shapeImg.naturalWidth > 0 && shapeImg.naturalHeight > 0) {
            dimsArt = { ...art, original_width: shapeImg.naturalWidth, original_height: shapeImg.naturalHeight };
        }
    }
    EDIT_SHAPES.forEach(k => {
        editShapeBoxes[k] = _editBoxFits(dimsArt, k, saved[k]) ? saved[k].slice() : _editDefaultBox(dimsArt, k);
    });
    document.getElementById('edit-shape-status').textContent = '';
    const id = art.id;
    editShapeDisplayShapes = await _editOwnShapes();
    if (editId !== id) return;   // modal closed/switched while the conf fetch was in flight
    document.getElementById('edit-shape-all-wrap').style.display = editShapeDisplayShapes ? '' : 'none';
    document.getElementById('edit-shape-all').checked = false;
    editShapesRenderTabs();
}

function editShapesRenderTabs() {
    const showAll = !editShapeDisplayShapes || document.getElementById('edit-shape-all').checked;
    const shapes = showAll ? EDIT_SHAPES : editShapeDisplayShapes;
    const tabs = document.getElementById('edit-shape-tabs');
    tabs.innerHTML = '';
    shapes.forEach(k => {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = k; b.dataset.shape = k;
        if (editShapeDisplayShapes && editShapeDisplayShapes.includes(k)) { b.classList.add('own'); b.title = "A shape of this box's screen"; }
        if (editShapeDirty.has(k)) b.classList.add('edited');
        b.onclick = () => editShapeSelect(k);
        tabs.appendChild(b);
    });
    document.getElementById('edit-shape-hint').textContent = editShapeDisplayShapes
        ? "• marks the shape of this box's screen." + (showAll ? '' : ' Tick "Show all shapes" for other screens.')
        : 'Screen shape unknown here, so every shape is shown.';
    editShapeSelect(shapes.includes(editShape) ? editShape : shapes[0]);
}

function _editShapeFlush() {
    if (!editShapeCropper || !editShapeCropper.ready || !editShape) return;
    const img = editShapeCropper.getImageData();
    const d = editShapeCropper.getData();
    editShapeBoxes[editShape] = [d.x / img.naturalWidth, d.y / img.naturalHeight,
                                 (d.x + d.width) / img.naturalWidth, (d.y + d.height) / img.naturalHeight];
}

function _editShapePreview() {
    if (!editShape) return;
    const [x0, y0, x1, y1] = editShapeBoxes[editShape];
    const bw = x1 - x0, bh = y1 - y0, r = _shapeRatio(editShape);
    const box = document.getElementById('edit-shape-preview');
    const W = r >= 1 ? 140 : Math.round(140 * r), H = Math.round(W / r);
    box.style.width = W + 'px'; box.style.height = H + 'px';
    const im = document.getElementById('edit-shape-preview-img');
    im.style.width = (100 / bw) + '%'; im.style.height = (100 / bh) + '%';
    im.style.left = (-x0 / bw * 100) + '%'; im.style.top = (-y0 / bh * 100) + '%';
}

function editShapeSelect(shape) {
    _editShapeFlush();
    editShape = shape;
    document.querySelectorAll('#edit-shape-tabs button').forEach(b => b.classList.toggle('active', b.dataset.shape === shape));
    if (editShapeCropper) { editShapeCropper.destroy(); editShapeCropper = null; }
    const cimg = document.getElementById('edit-shape-image');
    let ready = false;
    editShapeCropper = new Cropper(cimg, {
        viewMode: 1, dragMode: 'move', aspectRatio: _shapeRatio(shape), autoCropArea: 0.9, restore: false,
        guides: true, center: true, highlight: false, background: false,
        ready() {
            const me = editShapeCropper;
            // Natural-image coordinates of the saved box; applied now and re-asserted once layout has
            // settled (a freshly shown tab can report a stale canvas at `ready`, leaving the
            // autoCropArea-centred box on screen while the stored value is something else).
            const apply = () => {
                if (editShapeCropper !== me || !me.ready) return;
                const img = me.getImageData();
                const [x0, y0, x1, y1] = editShapeBoxes[shape];
                me.setData({ x: x0 * img.naturalWidth, y: y0 * img.naturalHeight,
                             width: (x1 - x0) * img.naturalWidth, height: (y1 - y0) * img.naturalHeight });
            };
            apply();
            ready = true;
            _editShapePreview();
            requestAnimationFrame(() => requestAnimationFrame(() => {
                if (editShapeDirty.has(shape) || editShapeCropper !== me) return;   // user already moved it
                const img = me.getImageData(), d = me.getData(), [x0, y0] = editShapeBoxes[shape];
                if (Math.abs(d.x - x0 * img.naturalWidth) > 2 || Math.abs(d.y - y0 * img.naturalHeight) > 2) apply();
            }));
        },
        crop() { if (!ready) return; _editShapeFlush(); _editShapePreview(); },
        cropend() {
            if (!ready) return;
            editShapeDirty.add(shape);
            const t = document.querySelector(`#edit-shape-tabs button[data-shape="${shape}"]`);
            if (t) t.classList.add('edited');
            document.getElementById('edit-shape-status').textContent = 'Changed — saved when you press Save.';
        }
    });
}

// Dirty shapes only, {shape: [x0,y0,x1,y1]}; null when nothing was moved.
function editShapesPayload() {
    _editShapeFlush();
    if (!editShapeDirty.size) return null;
    const out = {};
    editShapeDirty.forEach(k => { out[k] = editShapeBoxes[k].map(v => Math.round(Math.min(1, Math.max(0, v)) * 1e5) / 1e5); });
    return out;
}

async function editShapesReset() {
    if (editId == null) return;
    const art = _findArt(editId);
    if (!await confirmModal('Drop your framing edits for this work? The next pack refresh may restore the pack’s framing.', { confirmText: 'Reset' })) return;
    try {
        const r = await fetch(`${API_BASE}/artworks/${editId}/crop`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ crop_x: art.crop_x, crop_y: art.crop_y, crop_width: art.crop_width, crop_height: art.crop_height, reset_aspect_crops: true }) });
        if (!r.ok) throw new Error(r.status);
        editShapeDirty = new Set();
        document.getElementById('edit-shape-status').textContent = 'Reset — the pack may update this framing again.';
        editShapesRenderTabs();
        showToast('Framing released to the pack.', 'success');
    } catch (e) { showToast('Reset failed.', 'error'); }
}

function _editSetDot(fx, fy) {
    editFocalX = Math.min(1, Math.max(0, fx)); editFocalY = Math.min(1, Math.max(0, fy));
    const dot = document.getElementById('edit-focal-dot');
    dot.style.left = (editFocalX * 100) + '%'; dot.style.top = (editFocalY * 100) + '%';
}

// Wire the focal picker once (the element lives in static HTML).
(function wireEditFocal() {
    const wrap = document.getElementById('edit-focal-wrap');
    if (!wrap) return;
    let dragging = false;
    const set = e => {
        const r = wrap.getBoundingClientRect();
        const p = e.touches ? e.touches[0] : e;
        _editSetDot((p.clientX - r.left) / r.width, (p.clientY - r.top) / r.height);
    };
    wrap.addEventListener('mousedown', e => { dragging = true; set(e); });
    window.addEventListener('mousemove', e => { if (dragging) set(e); });
    window.addEventListener('mouseup', () => { dragging = false; });
    wrap.addEventListener('touchstart', e => { set(e); e.preventDefault(); }, { passive: false });
    wrap.addEventListener('touchmove', e => { set(e); e.preventDefault(); }, { passive: false });
})();

async function saveEdit() {
    if (editId == null) return;
    const id = editId;
    try {
        // Crop + focal in one /crop call (it already accepts both).
        const body = { crop_x: 0, crop_y: 0, crop_width: 0, crop_height: 0, focal_x: editFocalX, focal_y: editFocalY };
        if (editCropper) {
            const data = editCropper.getData();
            const cd = editCropper.getCanvasData();
            const art = _findArt(id);
            const r = art.original_width / cd.naturalWidth;
            body.crop_x = data.x * r; body.crop_y = data.y * r; body.crop_width = data.width * r; body.crop_height = data.height * r;
        }
        const shapes = editShapesPayload();
        if (shapes) body.aspect_crops = shapes;
        const cropRes = await fetch(`${API_BASE}/artworks/${id}/crop`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!cropRes.ok) {
            let why = ''; try { why = (await cropRes.json()).detail || ''; } catch (e) {}
            showToast('Crop not saved' + (why ? ': ' + why : '.'), 'error');
            return;
        }

        if (editIsPersonal) {
            await fetch(`${API_BASE}/api/studio/photo/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ caption: document.getElementById('edit-p-caption').value, date: document.getElementById('edit-p-date').value }) });
        } else {
            const meta = {};
            EDIT_MUSEUM_FIELDS.forEach(k => { meta[k] = document.getElementById('edit-f-' + k).value || ''; });
            await fetch(`${API_BASE}/artworks/${id}/metadata`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta) });
        }
        showToast('Saved ✓', 'success');
        closeEdit();
        await refreshData();
    } catch (e) { console.error('[Edit] save failed:', e); showToast('Save failed.', 'error'); }
}

function closeEdit() {
    document.getElementById('edit-overlay').classList.remove('open');
    if (editCropper) { editCropper.destroy(); editCropper = null; }
    if (editShapeCropper) { editShapeCropper.destroy(); editShapeCropper = null; }
    editId = null;
}

async function editReenrich() {
    if (!aiConfigured) { nudgeConnectModel(); closeEdit(); return; }
    const id = editId;
    closeEdit();
    await reenrichArtwork(id);   // re-enriches via AI and bounces the item to the Review Queue
}

async function editSuggest() {
    if (!aiConfigured) { nudgeConnectModel(); return; }
    const id = editId;
    const btn = document.getElementById('edit-suggest');
    btn.disabled = true; const old = btn.textContent; btn.textContent = '✨…';
    try {
        const cap = document.getElementById('edit-p-caption').value.trim();
        const r = await fetch(`${API_BASE}/api/studio/caption/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hint: cap || null }) });
        const d = await r.json();
        if (r.ok && d.caption) document.getElementById('edit-p-caption').value = d.caption;
        else showToast(d.detail || 'Could not suggest a caption.', 'error');
    } catch (e) { showToast('Caption service unavailable.', 'error'); }
    finally { btn.disabled = false; btn.textContent = old; }
}

document.addEventListener('DOMContentLoaded', init);

// -----------------------------------------------------------------------------
// Freemium API Configuration (Tier-2 Scouts)
// -----------------------------------------------------------------------------
async function loadPremiumSettings() {
    try {
        const response = await fetch(`${API_BASE}/api/settings/keys`);
        const keys = await response.json();
        
        if (keys.harvard) unlockPremiumScout('harvard', 'Harvard Art Museums');
        if (keys.smithsonian) unlockPremiumScout('smithsonian', 'Smithsonian');
        if (keys.europeana) unlockPremiumScout('europeana', 'Europeana');

    } catch (e) {
        console.error("Failed to load settings:", e);
    }
}

async function promptApiKey(source, name, registerUrl) {
    const key = await promptModal(`Unlock ${name}\n\nEnter your free developer API key (generate one instantly at ${registerUrl}):`, { placeholder: 'Paste API key', confirmText: 'Unlock' });
    if (!key) return; // User cancelled

    const label = document.getElementById(`premium-${source}`);
    const originalContent = label.innerHTML;
    label.innerHTML = "⏳ Validating...";
    label.style.pointerEvents = "none";

    try {
        const response = await fetch(`${API_BASE}/api/settings/keys/${source}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ api_key: key })
        });
        
        const data = await response.json();
        if (!response.ok) {
            showToast(data.detail || "Invalid key", 'error');
            label.innerHTML = originalContent;
            label.style.pointerEvents = "auto";
            return;
        }

        // Success! Convert to standard checkbox
        showToast(`${name} unlocked and available for scouting.`, 'success');
        unlockPremiumScout(source, name);
    } catch (e) {
        showToast("Network error validating API key.", 'error');
        label.innerHTML = originalContent;
        label.style.pointerEvents = "auto";
    }
}

function unlockPremiumScout(source, name) {
    const label = document.getElementById(`premium-${source}`);
    if (label) label.remove();
    
    // Add to standard checkboxes if it doesn't already exist
    const scoutsContainer = document.getElementById('scout-sources');
    if (!scoutsContainer) return;

    // Check if exists
    if (scoutsContainer.querySelector(`input[value="${source}"]`)) return;

    const newCb = document.createElement('label');
    newCb.style.cssText = "display: flex; align-items: center; gap: 6px; font-size: 0.8rem; cursor: pointer;";
    newCb.innerHTML = `<input type="checkbox" name="scout-source" value="${source}" checked style="width: auto; margin: 0;"> ${name}`;
    scoutsContainer.appendChild(newCb);
}

// -----------------------------------------------------------------------------
// AI Engine (model provider configuration)
// -----------------------------------------------------------------------------
let aiPresets = {};
let aiFetched = {};         // provider -> {models, fetched_at}: runtime model lists cached server-side (ADR-078)
let aiConfigured = false;   // mirrors /api/settings/ai has_key; gates AI-only controls
let aiLastError = '';       // mirrors /api/settings/ai last_error — health, NOT config (see below)

function _setVal(id, v) { const el = document.getElementById(id); if (el) el.value = v || ''; }

// Soft-disable AI-only controls (Batch Enrich / Enrich / Regenerate) when no model is connected.
// Visual cue only; the handlers themselves enforce the block via nudgeConnectModel().
function applyAiGating() {
    document.querySelectorAll('[data-ai-action]').forEach(el => {
        el.classList.toggle('ai-gated', !aiConfigured);
        el.title = aiConfigured ? '' : 'Connect a model in Settings → AI Engine to use this';
    });
    // Review Queue banner. TWO distinct states, and conflating them was a real bug: aiConfigured only
    // says a key EXISTS. A key that's invalid, expired, revoked or over quota passes that check and
    // then fails at call time — the artwork lands with empty metadata and the user is told nothing.
    const banner = document.getElementById('ai-offline-banner');
    if (banner && !banner.dataset.dismissed) {
        const hasPending = !!document.querySelector('#review-list .review-card');
        const text = document.getElementById('ai-banner-text');
        // Order matters. "No key at all" is a CONFIG state with its own friendlier message and a
        // connect-a-model link, and it also records an error (the pipeline still raises) — so check
        // it first, or the least-informative variant wins the most common case.
        if (aiConfigured && aiLastError && hasPending) {
            // textContent — the message is provider output, never trusted as markup.
            if (text) text.textContent = `Auto-analysis failed: ${aiLastError} — fill in the details below, or check Settings → AI Engine.`;
            banner.style.display = 'flex';
        } else if (!aiConfigured && hasPending) {
            if (text) text.innerHTML = 'No AI model connected — fill in the details below and <strong>Approve &amp; Publish</strong>, or <a href="#" onclick="nudgeConnectModel(); return false;" style="color:var(--accent-color);">connect a model</a> to auto-fill metadata.';
            banner.style.display = 'flex';
        } else {
            banner.style.display = 'none';
        }
    }
}

// Re-read AI health (cheap) and repaint the banner. Called when the Review Queue is opened and after
// an upload, since enrichment runs in the BACKGROUND — the failure lands after the upload returns.
async function refreshAiHealth() {
    try {
        const cfg = await (await fetch(`${API_BASE}/api/settings/ai`)).json();
        aiConfigured = !!cfg.has_key;
        aiLastError = cfg.last_error || '';
        applyAiGating();
    } catch (err) { console.error('[Admin] AI health check failed:', err); }
}

// Send the user to the AI Engine panel and flash it (used when they trigger a gated action).
function nudgeConnectModel() {
    switchView('settings');
    const card = document.getElementById('ai-engine-card');
    if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.remove('ai-flash');
        void card.offsetWidth; // restart the animation
        card.classList.add('ai-flash');
    }
}

async function loadAiSettings() {
    try {
        const resp = await fetch(`${API_BASE}/api/settings/ai`);
        const cfg = await resp.json();
        aiPresets = cfg.presets || {};
        aiFetched = cfg.fetched_models || {};
        aiConfigured = !!cfg.has_key;
        aiLastError = cfg.last_error || '';
        applyAiGating();

        const provSel = document.getElementById('ai-provider');
        if (!provSel) return; // panel not present
        provSel.innerHTML = '';
        Object.entries(aiPresets).forEach(([key, p]) => {
            const opt = document.createElement('option');
            opt.value = key; opt.textContent = p.label;
            provSel.appendChild(opt);
        });
        provSel.value = (cfg.provider in aiPresets) ? cfg.provider : 'anthropic';

        renderAiModels(provSel.value, cfg.model);
        _setVal('ai-base-url', cfg.base_url);
        _setVal('ai-model-fast', cfg.model_fast);
        _setVal('ai-temp', cfg.temperature);
        applyProviderUI(provSel.value);

        const status = document.getElementById('ai-status');
        if (status) {
            if (cfg.has_key) {
                const src = cfg.key_source === 'env' ? ' (key from environment)' : '';
                const label = aiPresets[cfg.provider] ? aiPresets[cfg.provider].label : cfg.provider;
                status.innerHTML = `✓ Connected — <strong>${label}</strong> · ${cfg.model || '(default model)'}${src}`;
                status.style.color = '#34d399';
            } else {
                status.textContent = '⚠ No model configured yet — enrichment & smart search are disabled until you set one.';
                status.style.color = '#f59e0b';
            }
        }
    } catch (e) {
        console.error('Failed to load AI settings:', e);
    }
}

function renderAiModels(provider, selected) {
    const sel = document.getElementById('ai-model');
    if (!sel) return;
    // Fetched (hard-filtered) list wins when present; the curated presets are the offline fallback.
    const fetched = aiFetched[provider] && aiFetched[provider].models;
    const models = (fetched && fetched.length) ? fetched : ((aiPresets[provider] && aiPresets[provider].models) || []);
    const note = document.getElementById('ai-models-note');
    if (note) note.textContent = (fetched && fetched.length)
        ? `${fetched.length} models from the provider · ${(aiFetched[provider].fetched_at || '').slice(0, 10)}`
        : 'Showing curated defaults.';
    sel.innerHTML = '';
    models.forEach(m => {
        const opt = document.createElement('option');
        opt.value = m; opt.textContent = m;
        sel.appendChild(opt);
    });
    const customOpt = document.createElement('option');
    customOpt.value = '__custom__'; customOpt.textContent = 'Custom…';
    sel.appendChild(customOpt);

    if (selected && models.includes(selected)) {
        sel.value = selected;
        toggleCustomModel(false);
    } else if (selected) {
        sel.value = '__custom__';
        toggleCustomModel(true, selected);
    } else {
        sel.selectedIndex = 0;
        toggleCustomModel(sel.value === '__custom__');
    }
}

function toggleCustomModel(show, val) {
    const inp = document.getElementById('ai-model-custom');
    if (!inp) return;
    inp.style.display = show ? 'block' : 'none';
    if (val !== undefined) inp.value = val || '';
}

function onAiModelChange() {
    const sel = document.getElementById('ai-model');
    toggleCustomModel(sel.value === '__custom__');
}

function applyProviderUI(provider) {
    const p = aiPresets[provider] || {};
    const keyRow = document.getElementById('ai-key-row');
    const oauthRow = document.getElementById('ai-oauth-row');
    const note = document.getElementById('ai-oauth-note');
    const link = document.getElementById('ai-key-link');
    // crypto.subtle (used by the OAuth PKCE flow) only works in a secure context
    // (HTTPS or localhost). Over http://<LAN-IP> it's unavailable, so fall back to paste-a-key.
    const oauthUsable = p.oauth && window.isSecureContext;
    if (keyRow) keyRow.style.display = oauthUsable ? 'none' : 'block';
    if (oauthRow) oauthRow.style.display = oauthUsable ? 'block' : 'none';
    if (note) note.style.display = (p.oauth && !window.isSecureContext) ? 'block' : 'none';
    if (link) {
        if (p.key_url) { link.style.display = 'inline'; link.href = p.key_url; }
        else { link.style.display = 'none'; }
    }
}

function onAiProviderChange() {
    const provider = document.getElementById('ai-provider').value;
    renderAiModels(provider, null);
    const base = document.getElementById('ai-base-url');
    if (base) base.value = (aiPresets[provider] && aiPresets[provider].base_url) || '';
    applyProviderUI(provider);
}

async function refreshAiModels() {
    const provider = document.getElementById('ai-provider').value;
    const btn = document.getElementById('ai-refresh-models-btn');
    const note = document.getElementById('ai-models-note');
    const keep = currentAiModel();
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = '⏳ Fetching…';
    try {
        const resp = await fetch(`${API_BASE}/api/settings/ai/models`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                provider,
                base_url: document.getElementById('ai-base-url').value.trim(),
                api_key: document.getElementById('ai-key').value.trim()
            })
        });
        const data = await resp.json();
        if (!resp.ok) { if (note) note.textContent = '✗ ' + (data.detail || 'Refresh failed'); return; }
        if (data.source === 'live') aiFetched[provider] = { models: data.models, fetched_at: data.fetched_at };
        else if (data.source === 'cache') aiFetched[provider] = { models: data.models, fetched_at: data.fetched_at };
        else delete aiFetched[provider];
        renderAiModels(provider, keep);
        if (note && data.error) note.textContent = `${note.textContent} — could not refresh (${data.error})`;
    } catch (e) {
        if (note) note.textContent = '✗ Network error';
    } finally {
        btn.disabled = false; btn.textContent = orig;
    }
}

function currentAiModel() {
    const sel = document.getElementById('ai-model');
    if (sel.value === '__custom__') return document.getElementById('ai-model-custom').value.trim();
    return sel.value;
}

async function saveAiSettings() {
    const provider = document.getElementById('ai-provider').value;
    const model = currentAiModel();
    const result = document.getElementById('ai-save-result');
    const btn = document.getElementById('ai-save-btn');
    if (!model) { result.textContent = 'Please choose or enter a model.'; result.style.color = '#f59e0b'; return; }

    const payload = {
        provider,
        api_key: document.getElementById('ai-key').value.trim(),
        model,
        model_fast: document.getElementById('ai-model-fast').value.trim(),
        base_url: document.getElementById('ai-base-url').value.trim(),
        temperature: document.getElementById('ai-temp').value.trim()
    };

    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = '⏳ Testing…'; result.textContent = '';
    try {
        const resp = await fetch(`${API_BASE}/api/settings/ai`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (!resp.ok) {
            result.textContent = '✗ ' + (data.detail || 'Save failed');
            result.style.color = '#ef4444';
        } else {
            result.textContent = '✓ Saved & verified';
            result.style.color = '#34d399';
            document.getElementById('ai-key').value = '';
            await loadAiSettings();
        }
    } catch (e) {
        result.textContent = '✗ Network error';
        result.style.color = '#ef4444';
    } finally {
        btn.disabled = false; btn.textContent = orig;
    }
}

// --- Samsung Frame TV ---
async function loadFrameSettings() {
    try {
        const [cfgResp, plResp] = await Promise.all([
            fetch(`${API_BASE}/api/settings/frame`),
            fetch(`${API_BASE}/playlists`)
        ]);
        const cfg = await cfgResp.json();
        const playlists = plResp.ok ? await plResp.json() : [];
        const sel = document.getElementById('frame-playlist');
        sel.innerHTML = '<option value="">First collection (default)</option>' +
            playlists.map(p => `<option value="${_esc(p.name)}">${_esc(p.name)}</option>`).join('');
        document.getElementById('frame-enabled').checked = !!cfg.enabled;
        document.getElementById('frame-host').value = cfg.host || '';
        sel.value = cfg.playlist || '';
        const mins = Math.round((cfg.interval_sec || 900) / 60);
        const intSel = document.getElementById('frame-interval-min');
        if ([...intSel.options].some(o => o.value == mins)) intSel.value = String(mins);
        document.getElementById('frame-resolution').value = `${cfg.width || 3840}x${cfg.height || 2160}`;
        document.getElementById('frame-matte').value = cfg.matte || 'none';
        const status = document.getElementById('frame-status');
        status.textContent = cfg.last_push_at
            ? `Last pushed artwork #${cfg.last_artwork_id} at ${new Date(cfg.last_push_at * 1000).toLocaleString()}.`
            : '';
    } catch (e) { /* non-fatal: panel just shows defaults */ }
}

async function saveFrameSettings() {
    const result = document.getElementById('frame-save-result');
    const btn = document.getElementById('frame-save-btn');
    const [w, h] = document.getElementById('frame-resolution').value.split('x').map(Number);
    const payload = {
        enabled: document.getElementById('frame-enabled').checked,
        host: document.getElementById('frame-host').value.trim(),
        playlist: document.getElementById('frame-playlist').value,
        interval_sec: parseInt(document.getElementById('frame-interval-min').value, 10) * 60,
        width: w, height: h,
        matte: document.getElementById('frame-matte').value
    };
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = '⏳ Saving…'; result.textContent = '';
    try {
        const resp = await fetch(`${API_BASE}/api/settings/frame`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (!resp.ok) { result.textContent = '✗ ' + (data.detail || 'Save failed'); result.style.color = '#ef4444'; }
        else { result.textContent = '✓ Saved'; result.style.color = '#34d399'; await loadFrameSettings(); }
    } catch (e) { result.textContent = '✗ Network error'; result.style.color = '#ef4444'; }
    finally { btn.disabled = false; btn.textContent = orig; }
}

async function testFramePush() {
    const result = document.getElementById('frame-save-result');
    const btn = document.getElementById('frame-test-btn');
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = '⏳ Pushing…'; result.textContent = ' (uses saved settings)';
    try {
        const resp = await fetch(`${API_BASE}/api/settings/frame/test`, { method: 'POST' });
        const data = await resp.json();
        if (data.status === 'pushed') { result.textContent = `✓ Pushed to Frame (artwork #${data.artwork_id})`; result.style.color = '#34d399'; }
        else if (data.status === 'unchanged') { result.textContent = '✓ Frame already shows the current artwork'; result.style.color = '#34d399'; }
        else if (data.status === 'skipped') { result.textContent = '⚠ ' + (data.reason || 'nothing to push'); result.style.color = '#f59e0b'; }
        else { result.textContent = '✗ ' + (data.reason || 'push failed'); result.style.color = '#ef4444'; }
    } catch (e) { result.textContent = '✗ Network error'; result.style.color = '#ef4444'; }
    finally { btn.disabled = false; btn.textContent = orig; }
}

// --- Catalog Source (remote-hosted manifest) ---
async function loadCatalogSource() {
    try {
        const resp = await fetch(`${API_BASE}/api/settings/catalog`);
        if (!resp.ok) return;
        const cfg = await resp.json();
        document.getElementById('catalog-url').value = cfg.catalog_url || '';
        const status = document.getElementById('catalog-source-status');
        status.textContent = cfg.using_remote
            ? `Currently serving a remote catalog from ${cfg.catalog_url}.`
            : 'Currently serving the bundled catalog.';
    } catch (e) { /* non-fatal: panel just shows defaults */ }
}

async function saveCatalogSource() {
    const result = document.getElementById('catalog-source-result');
    const btn = document.getElementById('catalog-save-btn');
    const url = document.getElementById('catalog-url').value.trim();
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = '⏳ Testing…'; result.textContent = '';
    try {
        const resp = await fetch(`${API_BASE}/api/settings/catalog`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ catalog_url: url })
        });
        const data = await resp.json();
        if (!resp.ok) { result.textContent = '✗ ' + (data.detail || 'Save failed'); result.style.color = '#ef4444'; }
        else if (data.warning) { result.textContent = '⚠ ' + data.warning; result.style.color = '#f59e0b'; await loadCatalogSource(); }
        else { result.textContent = '✓ ' + (data.message || 'Saved'); result.style.color = '#34d399'; await loadCatalogSource(); }
    } catch (e) { result.textContent = '✗ Network error'; result.style.color = '#ef4444'; }
    finally { btn.disabled = false; btn.textContent = orig; }
}

async function resetCatalogSource() {
    document.getElementById('catalog-url').value = '';
    await saveCatalogSource();   // empty URL ⇒ backend reverts to the bundled catalog
}

async function loadDefaultPlaylist() {
    const sel = document.getElementById('default-playlist-select');
    if (!sel) return;
    try {
        const [plsResp, defResp] = await Promise.all([
            fetch(`${API_BASE}/playlists`),
            fetch(`${API_BASE}/api/settings/default-playlist`)
        ]);
        const pls = await plsResp.json();
        const cur = (await defResp.json()).default_playlist || '';
        // Rebuild options (keep the leading "automatic" choice), then restore the saved selection.
        sel.length = 1;
        pls.forEach(p => {
            const o = document.createElement('option');
            o.value = p.name; o.textContent = `${p.name} (${p.artworks?.length || 0})`;
            sel.appendChild(o);
        });
        sel.value = cur;
    } catch (e) { /* non-fatal: panel just shows the automatic default */ }
}

async function saveDefaultPlaylist() {
    const sel = document.getElementById('default-playlist-select');
    const result = document.getElementById('default-playlist-result');
    const btn = document.getElementById('default-playlist-save-btn');
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = '⏳ Saving…'; result.textContent = '';
    try {
        const resp = await fetch(`${API_BASE}/api/settings/default-playlist`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ default_playlist: sel.value })
        });
        const data = await resp.json();
        if (!resp.ok) { result.textContent = '✗ ' + (data.detail || 'Save failed'); result.style.color = '#ef4444'; }
        else { result.textContent = sel.value ? `✓ Boots to “${sel.value}”` : '✓ Automatic'; result.style.color = '#34d399'; }
    } catch (e) { result.textContent = '✗ Network error'; result.style.color = '#ef4444'; }
    finally { btn.disabled = false; btn.textContent = orig; }
}

// --- Night & Quiet Hours (R1-F2) ---
const _SCHED_RANGES = {   // range input id -> live value-label id
    'sched-day-brightness': 'sched-day-b-val',
    'sched-night-brightness': 'sched-night-b-val',
    'sched-night-warmth': 'sched-warmth-val',
};
function _schedShowRangeVals() {
    for (const [inp, out] of Object.entries(_SCHED_RANGES)) {
        const i = document.getElementById(inp), o = document.getElementById(out);
        if (i && o) o.textContent = Math.round(parseFloat(i.value) * 100) + '%';
    }
}

function _schedModeToggle() {
    const sun = document.getElementById('sched-mode-sun').checked;
    document.getElementById('sched-sun-fields').style.display = sun ? '' : 'none';
    // Fixed HH:MM ramp times are not used while following the sun (they remain the polar/no-location fallback).
    document.getElementById('sched-fixed-fields').style.opacity = sun ? '0.45' : '1';
}

async function _schedLoadSunHint() {
    const el = document.getElementById('sched-sun-hint');
    if (!el) return;
    try {
        const j = await fetch(`${API_BASE}/api/settings/display-schedule/sun`).then(r => r.json());
        if (!j.location) {
            el.textContent = 'No location: enter latitude/longitude, or set the time zone (Device settings). Until then the fixed times above are used.';
        } else {
            const where = j.location.source === 'manual' ? 'using your latitude/longitude'
                : `using ${j.zone}\'s reference location`;
            el.textContent = `${where} (${j.location.latitude.toFixed(2)}, ${j.location.longitude.toFixed(2)})` +
                (j.sunrise ? ` · today: sunrise ${j.sunrise}, sunset ${j.sunset}` : ' · no sunrise/sunset today — the fixed times above are used');
        }
    } catch (e) { el.textContent = ''; }
}

async function loadNightSchedule() {
    const card = document.getElementById('night-schedule-card');
    if (!card) return;
    try {
        const s = await fetch(`${API_BASE}/api/settings/display-schedule`).then(r => r.json());
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        document.getElementById('sched-enabled').checked = !!s.enabled;
        document.getElementById('sched-quiet-enabled').checked = !!s.quiet_enabled;
        set('sched-day-brightness', s.day_brightness);
        set('sched-night-brightness', s.night_brightness);
        set('sched-night-warmth', s.night_warmth);
        set('sched-evening-start', s.evening_start);
        set('sched-night-start', s.night_start);
        set('sched-morning-start', s.morning_start);
        set('sched-day-start', s.day_start);
        set('sched-quiet-start', s.quiet_start);
        set('sched-quiet-end', s.quiet_end);
        set('sched-quiet-mode', s.quiet_mode);
        document.getElementById('sched-mode-sun').checked = s.mode === 'sun';
        set('sched-evening-offset', s.evening_offset_min);
        set('sched-night-offset', s.night_offset_min);
        set('sched-morning-offset', s.morning_offset_min);
        set('sched-day-offset', s.day_offset_min);
        set('sched-lat', s.latitude ?? '');
        set('sched-lon', s.longitude ?? '');
        _schedModeToggle();
        _schedLoadSunHint();
        _schedShowRangeVals();
        // Keep the % labels live as the sliders move.
        for (const inp of Object.keys(_SCHED_RANGES)) {
            const el = document.getElementById(inp);
            if (el) el.oninput = _schedShowRangeVals;
        }
    } catch (e) { /* non-fatal: the card just stays blank */ }
}

async function saveNightSchedule() {
    const btn = document.getElementById('sched-save-btn');
    const result = document.getElementById('sched-result');
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = '⏳ Saving…'; result.textContent = '';
    const v = id => document.getElementById(id).value;
    const payload = {
        enabled: document.getElementById('sched-enabled').checked,
        quiet_enabled: document.getElementById('sched-quiet-enabled').checked,
        day_brightness: parseFloat(v('sched-day-brightness')),
        night_brightness: parseFloat(v('sched-night-brightness')),
        night_warmth: parseFloat(v('sched-night-warmth')),
        evening_start: v('sched-evening-start'), night_start: v('sched-night-start'),
        morning_start: v('sched-morning-start'), day_start: v('sched-day-start'),
        quiet_start: v('sched-quiet-start'), quiet_end: v('sched-quiet-end'),
        quiet_mode: v('sched-quiet-mode'),
        mode: document.getElementById('sched-mode-sun').checked ? 'sun' : 'fixed',
        evening_offset_min: parseInt(v('sched-evening-offset'), 10), night_offset_min: parseInt(v('sched-night-offset'), 10),
        morning_offset_min: parseInt(v('sched-morning-offset'), 10), day_offset_min: parseInt(v('sched-day-offset'), 10),
        latitude: v('sched-lat') === '' ? null : parseFloat(v('sched-lat')),
        longitude: v('sched-lon') === '' ? null : parseFloat(v('sched-lon')),
    };
    try {
        const resp = await fetch(`${API_BASE}/api/settings/display-schedule`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (!resp.ok) { result.textContent = '✗ ' + (data.detail || 'Save failed'); result.style.color = '#ef4444'; }
        else { result.textContent = '✓ Saved — displays update within a minute'; result.style.color = '#34d399'; _schedLoadSunHint(); }
    } catch (e) { result.textContent = '✗ Network error'; result.style.color = '#ef4444'; }
    finally { btn.disabled = false; btn.textContent = orig; }
}

// --- OpenRouter OAuth (PKCE) ---
function _b64url(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function _randomVerifier() {
    const arr = new Uint8Array(48);
    crypto.getRandomValues(arr);
    return _b64url(arr);
}
async function _pkceChallenge(verifier) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return _b64url(digest);
}
async function startOpenRouterOAuth() {
    if (!window.isSecureContext) {
        showToast('One-click sign-in needs HTTPS or localhost — on a plain http://IP the browser blocks the required crypto. Paste an OpenRouter key instead, or open admin at localhost / over HTTPS.', 'error');
        return;
    }
    try {
        const verifier = _randomVerifier();
        const challenge = await _pkceChallenge(verifier);
        sessionStorage.setItem('sd_or_verifier', verifier);
        try { localStorage.setItem('sd_admin_view', 'settings'); } catch (e) {}
        const callback = window.location.origin + window.location.pathname;
        const resp = await fetch(`${API_BASE}/api/settings/ai/oauth/start?callback_url=${encodeURIComponent(callback)}&challenge=${encodeURIComponent(challenge)}`);
        const data = await resp.json();
        window.location.href = data.auth_url;
    } catch (e) {
        showToast('Could not start OpenRouter sign-in: ' + e, 'error');
    }
}
async function handleOAuthCallback() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    if (!code) return;
    const verifier = sessionStorage.getItem('sd_or_verifier');
    history.replaceState({}, document.title, window.location.pathname); // strip ?code= from URL
    if (!verifier) return;
    try {
        const resp = await fetch(`${API_BASE}/api/settings/ai/oauth/exchange`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, verifier })
        });
        const data = await resp.json();
        if (resp.ok) showToast('Connected to OpenRouter ✓', 'success');
        else showToast('OpenRouter sign-in failed: ' + (data.detail || 'unknown error'), 'error');
    } catch (e) {
        showToast('OpenRouter exchange error: ' + e, 'error');
    } finally {
        sessionStorage.removeItem('sd_or_verifier');
    }
}

// -----------------------------------------------------------------------------
// Browse Catalog (curated public-domain art; lazy high-res on add)
// -----------------------------------------------------------------------------
function _esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Level 1: the collections grid (covers + counts). Items load only when a collection is opened.
// ===== Museum Art — unified Browse-Catalog (curated) + live Discover, behind one search box =====
// `museumScope` decides which source the grid shows: 'curated' (the bundled catalog) or 'live' (a
// live scout search whose hits go to the Review Queue). The two backends are untouched — this is
// purely the shared front door.
let museumScope = 'curated';

function enterMuseum() {
    // The unified collections grid (owned + available + subscribe) is the front door...
    renderCollectionsGrid();
    // ...and the search bar below still finds a specific piece (curated search or live Scouts).
    setMuseumScope(museumScope, true);
}

// Curated scope with no active query: the collections grid above IS the browse now, so the search
// pane stays empty (the old per-collection catalog browse is retired from the user surface).
function showCuratedIdle() {
    if (catalogSelectMode) exitCatalogSelect();
    const c = document.getElementById('catalog-container');
    if (c) c.innerHTML = '';
}

function setMuseumScope(scope, forceRerender) {
    const changed = scope !== museumScope || forceRerender;
    museumScope = scope;
    document.getElementById('scope-curated').classList.toggle('active', scope === 'curated');
    document.getElementById('scope-live').classList.toggle('active', scope === 'live');
    // Live-only chrome: the repositories disclosure + the "goes to Review Queue" note.
    document.getElementById('museum-advanced').classList.toggle('hidden', scope !== 'live');
    document.getElementById('museum-live-note').classList.toggle('hidden', scope !== 'live');
    // Grid panes: curated browse/search lives in #catalog-container, live results in #discover-grid.
    document.getElementById('catalog-container').classList.toggle('hidden', scope !== 'curated');
    document.getElementById('discover-grid').classList.toggle('hidden', scope !== 'live');
    if (scope !== 'live') document.getElementById('load-more-btn').style.display = 'none';
    const btn = document.getElementById('museum-search-btn');
    if (btn) btn.textContent = scope === 'live' ? 'Search museums' : 'Search';
    if (!changed) return;
    if (scope === 'curated') {
        const q = (document.getElementById('scout-search').value || '').trim();
        if (q) renderCuratedSearch(q); else showCuratedIdle();
    } else {
        renderDiscoveryGrid();  // show whatever's already queued; new hits arrive via refreshData()
    }
}

// Autocomplete (BTW #1): suggest distinct catalog titles + artist names as the user types, via the
// native <datalist>. Debounced so a fast typist doesn't fire a request per keystroke.
let _suggestTimer = null;
function museumSuggest(value) {
    clearTimeout(_suggestTimer);
    const q = (value || '').trim();
    if (q.length < 2) { document.getElementById('catalog-suggest').innerHTML = ''; return; }
    _suggestTimer = setTimeout(async () => {
        try {
            const data = await (await fetch(`${API_BASE}/api/catalog/suggest?q=${encodeURIComponent(q)}`)).json();
            document.getElementById('catalog-suggest').innerHTML =
                (data.suggestions || []).map(s => `<option value="${_esc(s)}"></option>`).join('');
        } catch (e) { /* suggestions are best-effort — never block typing */ }
    }, 180);
}

function museumSearch() {
    const q = (document.getElementById('scout-search').value || '').trim();
    if (museumScope === 'live') {
        if (!q) { showToast('Type something to search the live museums.', 'error'); return; }
        dispatchScouts();
    } else {
        if (q) renderCuratedSearch(q); else showCuratedIdle();
    }
}

// Prominent "go live" call-to-action, shown when the curated catalog has few/no matches for a
// query. This is escalation, not a blend: curated stays instant-first, and the same query is
// handed to the live scouts only when the user asks. #scout-search still holds q, so the
// setMuseumScope('live') → museumSearch() handoff carries the query verbatim — one motion.
const MUSEUM_THIN_THRESHOLD = 3;  // ≤ this many curated hits → surface the prominent live CTA
function museumEscalateCTA(q) {
    return `
        <div style="margin-top:18px; padding:16px 18px; background:rgba(59,130,246,0.08);
                    border:1px solid var(--accent-color); border-radius:10px; display:flex;
                    flex-wrap:wrap; align-items:center; gap:12px; justify-content:space-between;">
            <div style="font-size:0.85rem; color:var(--text-color);">
                Not in the collection? Search the world's live museum APIs for “${_esc(q)}”.
            </div>
            <button class="success" onclick="setMuseumScope('live'); museumSearch(); return false;"
                    style="white-space:nowrap;">🌐 Search live museums →</button>
        </div>`;
}

// Flat curated search across all collections (server-side), rendered with the same card + add-path
// as a single collection — each result carries its own collection_id + item_index.
async function renderCuratedSearch(q) {
    if (catalogSelectMode) exitCatalogSelect();  // clean slate when navigating between catalog views
    const container = document.getElementById('catalog-container');
    if (!container) return;
    container.innerHTML = '<p style="color:#94a3b8;">Searching the catalog…</p>';
    try {
        const data = await (await fetch(`${API_BASE}/api/catalog/search?q=${encodeURIComponent(q)}`)).json();
        const results = data.results || [];
        const head = document.createElement('div');
        head.style.cssText = 'margin: 4px 0 16px;';
        head.innerHTML = `
            <button class="secondary" onclick="clearMuseumSearch()" style="font-size:0.75rem; padding:6px 12px; margin-bottom:10px;">← All collections</button>
            <div style="font-size:0.85rem; color:#94a3b8; display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                <span>${results.length} curated ${results.length === 1 ? 'match' : 'matches'} for “${_esc(q)}”.</span>
                <a href="#" onclick="setMuseumScope('live'); museumSearch(); return false;" style="color:var(--accent-color);">Search live museums →</a>
                ${results.length ? `<button class="secondary catalog-select-btn" onclick="toggleCatalogSelect()" style="font-size:0.72rem; padding:5px 10px; margin-left:auto;">☑ Select</button>` : ''}
            </div>`;
        container.innerHTML = '';
        container.appendChild(head);
        if (results.length) {
            const grid = document.createElement('div');
            grid.className = 'artwork-grid';
            results.forEach(it => {
                const card = document.createElement('div');
                card.className = 'artwork-card';
                const added = !!it.added;
                card.dataset.cid = it.collection_id;
                card.dataset.idx = it.item_index;
                card.dataset.cidx = `${it.collection_id}:${it.item_index}`;
                if (added) card.dataset.added = '1';
                card.innerHTML = `
                    <img loading="lazy" src="${_esc(it.thumbnail_url)}" alt="${_esc(it.title)}" style="background:#0f172a;"${it.thumbnail_source_url ? ` data-fallback="${_esc(it.thumbnail_source_url)}" onerror="catalogThumbFallback(this)"` : ''}>
                    <div class="info">
                        <strong>${_esc(it.title || 'Untitled')}</strong> ${_resBadge(it.resolution_tier)}<br>
                        <small>${_esc(it.agent_name || 'Unknown')}</small><br>
                        <small style="opacity:0.6">${_esc(it.collection_title || '')}</small>
                    </div>
                    <div class="actions">
                        <button class="success" ${added ? 'disabled' : ''} onclick="addCatalogItem('${_esc(it.collection_id)}', ${it.item_index}, this)">${added ? 'Added ✓' : 'Add to Library'}</button>
                    </div>`;
                grid.appendChild(card);
            });
            container.appendChild(grid);
            // Thin curated coverage → make the live escalation a real CTA, not just the header link.
            if (results.length <= MUSEUM_THIN_THRESHOLD) {
                const cta = document.createElement('div');
                cta.innerHTML = museumEscalateCTA(q);
                container.appendChild(cta.firstElementChild);
            }
        } else {
            const none = document.createElement('div');
            none.innerHTML = `<p style="color:#94a3b8; margin:0 0 4px;">No curated works match “${_esc(q)}”.</p>` + museumEscalateCTA(q);
            container.appendChild(none);
        }
    } catch (e) {
        console.error('[Museum] curated search failed:', e);
        container.innerHTML = '<p style="color:#ef4444;">Search failed.</p>';
    }
}

function clearMuseumSearch() {
    document.getElementById('scout-search').value = '';
    showCuratedIdle();
}

// Populate the "Curated Art" nav badge with the number of works you actually OWN — the sum of your
// installed collections' item counts (was the legacy bundled-catalog total before the browse retired).
async function loadCatalogCount() {
    const el = document.getElementById('catalog-count');
    if (!el) return;
    try {
        const packs = await (await fetch(`${API_BASE}/api/packs`)).json();
        const owned = (packs.collections || []).filter(c => c.installed);
        el.textContent = owned.reduce((n, c) => n + (c.item_count || 0), 0);
    } catch (e) { /* leave the placeholder 0 */ }
}

// Populate the My Photos badge so it's consistent with the other nav counts. /api/studio/photos
// returns a ready `count` of personal photos.
async function loadPhotosCount() {
    const el = document.getElementById('photos-count');
    if (!el) return;
    try {
        const data = await (await fetch(`${API_BASE}/api/studio/photos`)).json();
        el.textContent = data.count || 0;
    } catch (e) { /* leave the placeholder 0 */ }
}

async function addCatalogItem(collectionId, itemIndex, btn) {
    const orig = btn.textContent;
    btn.disabled = true; btn.textContent = '⏳ Adding…';
    const dest = document.getElementById('catalog-target');
    const playlistId = dest && dest.value ? parseInt(dest.value, 10) : null;
    const payload = { collection_id: collectionId, item_index: itemIndex };
    if (playlistId) payload.playlist_id = playlistId;
    try {
        const resp = await fetch(`${API_BASE}/api/catalog/add`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (!resp.ok) {
            showToast(data.detail || 'Add failed', 'error');
            btn.disabled = false; btn.textContent = orig;
            return;
        }
        btn.textContent = 'Added ✓';
        const dest = document.getElementById('catalog-target');
        const destName = dest && dest.value ? dest.options[dest.selectedIndex].text : 'the Library';
        showToast(`Added to ${destName} ✓`, 'success');
        fetchLibrary(); // refresh the Full Library count in the background
    } catch (e) {
        showToast('Network error adding artwork.', 'error');
        btn.disabled = false; btn.textContent = orig;
    }
}

// ===========================================================================
// Publisher Studio — folded-in view (was static/publish.html). All state +
// helpers are pub*-prefixed and only initialized via enterPublisher(), so they
// never bleed into the Personal (My Photos) or Subscriptions flows. Uses the
// shared showToast / confirmModal / promptModal / _esc instead of its old
// bespoke toast + native confirm/prompt/alert.
// ===========================================================================
const _pq = s => document.querySelector(s);
// core.licensing ids (ADR-142) — CC-BY-SA-4.0/proprietary are kept as OPTIONS (a subscriber's own
// device, not a pack, decides what to install — ADR-045's own reasoning); only PDM-1.0/CC0-1.0/CC-BY-4.0
// are PACK_ALLOWED, enforced server-side at pack build, not here.
const PUB_LICENSES = ["", "PDM-1.0", "CC0-1.0", "CC-BY-4.0", "CC-BY-SA-4.0", "proprietary"];
// Mirrors core/licensing.py LICENSE_URLS — kept in sync manually (this file is stdlib-free JS, that
// module is intentionally stdlib-only Python; duplicating three URLs is cheaper than a build step).
const PUB_LICENSE_URLS = {
    "PDM-1.0": "https://creativecommons.org/publicdomain/mark/1.0/",
    "CC0-1.0": "https://creativecommons.org/publicdomain/zero/1.0/",
    "CC-BY-4.0": "https://creativecommons.org/licenses/by/4.0/",
};
let pubCollections = [];
let pubCurrent = null;
let pubIdentity = { has_private_key: false };
let pubValidateTimer = null;

function enterPublisher() { pubLoadIdentity(); pubLoadCollections(); }

// Un-hide the Publisher nav only once an identity is configured (mirrors the Devices capability gate).
async function initPublisherCapability() {
    const btn = document.getElementById('nav-publisher');
    if (!btn) return;
    try {
        const id = await (await fetch(`${API_BASE}/api/publisher/identity`)).json();
        if (id && id.id) btn.style.display = '';
    } catch (e) { /* leave hidden */ }
}

function pubLicenseOptions(sel, selected) {
    sel.innerHTML = PUB_LICENSES.map(l => `<option value="${l}">${l || '— none —'}</option>`).join('');
    sel.value = selected || "";
}

async function pubLoadIdentity() {
    try { pubIdentity = await (await fetch(`${API_BASE}/api/publisher/identity`)).json(); } catch (e) { return; }
    _pq('#pub-id').value = pubIdentity.id || '';
    _pq('#pub-name').value = pubIdentity.name || '';
    _pq('#pub-url').value = pubIdentity.url || '';
    const st = _pq('#pub-identity-status');
    if (pubIdentity.has_private_key) {
        st.className = 'status ok'; st.textContent = '🔑 signing key ready';
        _pq('#pub-pubkey').textContent = pubIdentity.public_key ? ('public key: ' + pubIdentity.public_key) : '';
        _pq('#pub-regen-key').classList.remove('hidden');
    } else {
        st.className = 'status'; st.textContent = 'No signing key yet — saving identity generates one.';
        _pq('#pub-pubkey').textContent = ''; _pq('#pub-regen-key').classList.add('hidden');
    }
}

async function pubRegenKey() {
    if (await confirmModal('Regenerate your signing key? This invalidates the signature on anything you already published.', { confirmText: 'Regenerate', danger: true }))
        pubSaveIdentity(true);
}

async function pubSaveIdentity(regenerate) {
    const body = { id: _pq('#pub-id').value.trim(), name: _pq('#pub-name').value.trim(), url: _pq('#pub-url').value.trim(), regenerate };
    if (!body.id || !body.name) { showToast('Publisher ID and name are required', 'error'); return; }
    try {
        const r = await fetch(`${API_BASE}/api/publisher/identity`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const d = await r.json();
        if (!r.ok) { showToast(d.detail || 'Could not save identity', 'error'); return; }
        pubIdentity = d; await pubLoadIdentity();
        if (d.warning) { showToast('⚠ key rotated', 'error'); await confirmModal(d.warning, { confirmText: 'OK' }); }
        else showToast('✓ identity saved', 'success');
        const btn = document.getElementById('nav-publisher'); if (btn) btn.style.display = '';   // reveal the tab now
    } catch (e) { showToast('Could not save identity', 'error'); }
}

async function pubLoadCollections(selectId) {
    try { pubCollections = await (await fetch(`${API_BASE}/api/publisher/collections`)).json(); } catch (e) { pubCollections = []; }
    const sel = _pq('#pub-collection-sel');
    sel.innerHTML = pubCollections.length ? '' : '<option value="">— no collections yet —</option>';
    pubCollections.forEach(c => { const o = document.createElement('option'); o.value = c.id; o.textContent = `${c.title} (${c.item_count})`; sel.appendChild(o); });
    if (selectId) { sel.value = String(selectId); await pubSelectCollection(selectId); }
    else if (pubCollections.length) { sel.value = String(pubCollections[0].id); await pubSelectCollection(pubCollections[0].id); }
    else { pubCurrent = null; pubRenderEditor(); }
}

async function pubSelectCollection(id) {
    if (!id) { pubCurrent = null; pubRenderEditor(); return; }
    try { pubCurrent = await (await fetch(`${API_BASE}/api/publisher/collections/${id}`)).json(); } catch (e) { return; }
    pubRenderEditor();
}

async function pubNewCollection() {
    const title = (await promptModal('Collection title') || '').trim();
    if (!title) return;
    try {
        const r = await fetch(`${API_BASE}/api/publisher/collections`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, items: [] }) });
        const d = await r.json();
        if (!r.ok) { showToast(d.detail || 'Could not create', 'error'); return; }
        await pubLoadCollections(d.id);
    } catch (e) { showToast('Could not create collection', 'error'); }
}

async function pubDeleteCollection() {
    if (!pubCurrent) return;
    if (!(await confirmModal(`Delete collection "${pubCurrent.title}"? This cannot be undone.`, { confirmText: 'Delete', danger: true }))) return;
    await fetch(`${API_BASE}/api/publisher/collections/${pubCurrent.id}`, { method: 'DELETE' });
    await pubLoadCollections();
}

function pubRenderEditor() {
    const has = !!pubCurrent;
    _pq('#pub-collection-editor').classList.toggle('hidden', !has);
    _pq('#pub-items-panel').hidden = !has;
    _pq('#pub-del-collection').style.display = has ? '' : 'none';
    if (!has) return;
    _pq('#c-title').value = pubCurrent.title || '';
    _pq('#c-slug').value = pubCurrent.slug || '';
    _pq('#c-desc').value = pubCurrent.description || '';
    _pq('#c-cover').value = pubCurrent.cover_image || '';
    pubLicenseOptions(_pq('#c-license'), pubCurrent.default_license);
    pubRenderItems();
    pubScheduleValidate();
}

function pubRenderItems() {
    const wrap = _pq('#pub-items'); wrap.innerHTML = '';
    (pubCurrent.items || []).forEach((it, i) => wrap.appendChild(pubItemCard(it, i)));
}

function pubAddItem() {
    pubCurrent.items = pubCurrent.items || [];
    pubCurrent.items.push({ title: '', image: { full_url: '' } });
    pubRenderItems(); pubScheduleValidate();
}

function pubItemCard(it, idx) {
    const img = it.image || (it.image = {});
    const el = document.createElement('div'); el.className = 'item-card';
    const fp = img.focal_point;
    el.innerHTML = `
    <div class="thumb-wrap ${img.full_url ? '' : 'empty'}">
      ${img.full_url ? `<img alt="preview" src="${_esc(img.full_url)}">` : 'paste an image URL below to preview'}
      <span class="focal-dot" ${fp ? '' : 'hidden'}></span>
      <span class="focal-hint">${img.full_url ? 'tap the image to set the focus point' : ''}</span>
    </div>
    <div class="item-body">
      <div class="item-head"><span class="t">Artwork ${idx + 1}</span>
        <button class="secondary remove" style="color:#ef4444">Remove</button></div>
      <label class="field">Public image URL <span class="muted">(hosted by you)</span>
        <input type="url" class="f-url" placeholder="https://yoursite/art/piece.jpg" value="${_esc(img.full_url || '')}"></label>
      <span class="dims"></span>
      <div class="row">
        <label class="field">Title <input type="text" class="f-title" value="${_esc(it.title || '')}"></label>
        <label class="field">Artist <input type="text" class="f-artist" value="${_esc(it.artist || '')}"></label>
      </div>
      <div class="row">
        <label class="field">Date <input type="text" class="f-date" placeholder="1889" value="${_esc(it.date || '')}"></label>
        <label class="field">Medium <input type="text" class="f-medium" value="${_esc(it.medium || '')}"></label>
        <label class="field">Culture / movement <input type="text" class="f-culture" value="${_esc(it.culture || '')}"></label>
      </div>
      <label class="field">Placard <span class="muted">(short blurb on the display)</span>
        <textarea class="f-placard">${_esc(it.placard || '')}</textarea></label>
      <label class="field">Tags <span class="muted">(comma-separated)</span>
        <input type="text" class="f-tags" value="${_esc((it.tags || []).join(', '))}"></label>
      <div class="row">
        <label class="field">License <select class="f-license"></select></label>
        <label class="field f-attr-wrap">Attribution <span class="muted">(required for CC-BY*)</span>
          <input type="text" class="f-attribution" value="${_esc(img.attribution || '')}"></label>
        <label class="field">Rights holder <input type="text" class="f-rights" value="${_esc(img.rights_holder || '')}"></label>
      </div>
      <div class="row">
        <label class="field f-attr-wrap">Attribution / source page URL <span class="muted">(required for CC-BY*)</span>
          <input type="url" class="f-attribution-url" placeholder="https://…" value="${_esc(img.attribution_url || '')}"></label>
      </div>
    </div>`;
    const lic = el.querySelector('.f-license');
    pubLicenseOptions(lic, img.license || pubCurrent.default_license);
    const wrapEl = el.querySelector('.thumb-wrap');
    const dot = el.querySelector('.focal-dot');
    const dims = el.querySelector('.dims');
    if (fp) { dot.style.left = (fp[0] * 100) + '%'; dot.style.top = (fp[1] * 100) + '%'; }
    if (img.width && img.height) dims.textContent = `${img.width}×${img.height}px`;
    // URL change → client-side preview + auto width/height (bytes never round-trip through us)
    el.querySelector('.f-url').addEventListener('change', e => {
        const url = e.target.value.trim(); img.full_url = url;
        if (!url) { pubRenderItems(); return; }
        const probe = new Image();
        probe.onload = () => { img.width = probe.naturalWidth; img.height = probe.naturalHeight; pubRenderItems(); pubScheduleValidate(); };
        probe.onerror = () => { dims.textContent = '⚠ could not load a preview (the URL is still saved)'; pubScheduleValidate(); };
        probe.src = url;
    });
    // tap-to-set focal point
    wrapEl.addEventListener('click', ev => {
        if (!img.full_url) return;
        const r = wrapEl.getBoundingClientRect();
        const fx = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
        const fy = Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height));
        img.focal_point = [pubRound3(fx), pubRound3(fy)];
        dot.hidden = false; dot.style.left = (fx * 100) + '%'; dot.style.top = (fy * 100) + '%';
    });
    const bind = (cls, set) => el.querySelector(cls).addEventListener('change', e => { set(e.target.value); pubScheduleValidate(); });
    bind('.f-title', v => it.title = v);
    bind('.f-artist', v => it.artist = v);
    bind('.f-date', v => it.date = v);
    bind('.f-medium', v => it.medium = v);
    bind('.f-culture', v => it.culture = v);
    bind('.f-placard', v => it.placard = v);
    bind('.f-tags', v => it.tags = v.split(',').map(t => t.trim()).filter(Boolean));
    bind('.f-license', v => { img.license = v; img.license_url = PUB_LICENSE_URLS[v] || img.license_url; });
    bind('.f-attribution', v => img.attribution = v);
    bind('.f-rights', v => img.rights_holder = v);
    bind('.f-attribution-url', v => { img.attribution_url = v; img.origin_url = v; });
    el.querySelector('.remove').onclick = () => { pubCurrent.items.splice(idx, 1); pubRenderItems(); pubScheduleValidate(); };
    return el;
}

function pubCollectPayload() {
    return {
        slug: _pq('#c-slug').value.trim() || null,
        title: _pq('#c-title').value.trim(),
        description: _pq('#c-desc').value.trim() || null,
        cover_image: _pq('#c-cover').value.trim() || null,
        default_license: _pq('#c-license').value || null,
        items: (pubCurrent.items || []).map(it => {
            const img = it.image || {};
            return { id: it.id || null, title: it.title || '', artist: it.artist || null,
                artist_role: it.artist_role || null, date: it.date || null, creation_date: it.creation_date || null,
                medium: it.medium || null, culture: it.culture || null,
                tags: (it.tags && it.tags.length) ? it.tags : null, placard: it.placard || null,
                full_url: img.full_url || '', thumbnail_url: img.thumbnail_url || null,
                license: img.license || null, attribution: img.attribution || null,
                rights_holder: img.rights_holder || null,
                license_url: img.license_url || null, attribution_url: img.attribution_url || null,
                origin_url: img.origin_url || null,
                width: img.width || null, height: img.height || null,
                focal_point: img.focal_point || null };
        })
    };
}

async function pubSaveCollection() {
    if (!pubCurrent) return false;
    const r = await fetch(`${API_BASE}/api/publisher/collections/${pubCurrent.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pubCollectPayload()) });
    const d = await r.json();
    if (!r.ok) { showToast(d.detail || 'Save failed', 'error'); return false; }
    // Keep the LOCAL model authoritative — reassigning pubCurrent to the response would replace every
    // item object and detach the rendered cards' closures (silent edit loss). Only sync server-derived
    // fields back onto the existing object.
    pubCurrent.slug = d.slug; _pq('#c-slug').value = d.slug;
    const opt = [..._pq('#pub-collection-sel').options].find(o => o.value === String(pubCurrent.id));
    if (opt) opt.textContent = `${pubCurrent.title} (${(pubCurrent.items || []).length})`;
    return true;
}

async function pubSaveCollectionClick() { if (await pubSaveCollection()) showToast('✓ saved', 'success'); }

function pubScheduleValidate() { clearTimeout(pubValidateTimer); pubValidateTimer = setTimeout(pubValidateNow, 600); }

async function pubValidateNow() {
    if (!pubCurrent) return;
    if (!(await pubSaveCollection())) return;   // validation runs against the persisted draft
    try {
        const d = await (await fetch(`${API_BASE}/api/publisher/collections/${pubCurrent.id}/validate`, { method: 'POST' })).json();
        const v = _pq('#pub-validation');
        if (d.valid) { v.innerHTML = '✓ <span style="color:var(--success-color)">valid — ready to export</span>'; }
        else { v.innerHTML = `⚠ ${d.errors.length} issue(s):<ul>${d.errors.map(e => `<li>${_esc(e)}</li>`).join('')}</ul>`; }
    } catch (e) {}
}

async function pubExport() {
    if (!pubCurrent) return;
    if (!pubIdentity.has_private_key) { showToast('Set up your publisher identity first', 'error'); return; }
    if (!(await pubSaveCollection())) return;
    const r = await fetch(`${API_BASE}/api/publisher/collections/${pubCurrent.id}/export`, { method: 'POST' });
    if (!r.ok) {
        let detail; try { detail = (await r.json()).detail; } catch (e) {}
        if (Array.isArray(detail)) { _pq('#pub-validation').innerHTML = `⚠ fix before export:<ul>${detail.map(e => `<li>${_esc(e)}</li>`).join('')}</ul>`; showToast('Manifest invalid — see issues', 'error'); }
        else showToast(detail || 'Export failed', 'error');
        return;
    }
    const blob = await r.blob();
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = `${pubCurrent.slug}.json`; document.body.appendChild(a); a.click();
    a.remove(); URL.revokeObjectURL(a.href);
    showToast('✓ exported & signed', 'success');
}

function pubRound3(n) { return Math.round(n * 1000) / 1000; }
