/**
 * Artwork Display Engine - Frontend Client (app.js)
 * Phase 4: Targeted WebSocket Routing for Multiple Displays.
 */

// 1. Digital Signage Rotation Logic
const urlParams = new URLSearchParams(window.location.search);
if (urlParams.get('rotate') === 'true') {
    document.body.classList.add('force-portrait');
}

// 2. True Fullscreen Trigger
document.addEventListener('click', (e) => {
    // C4: don't yank to fullscreen when the user is operating the controls/placard (❮ ❯, the playlist
    // dropdown, etc.) — only a click on the bare canvas should request it.
    if (e.target.closest('#controls') || e.target.closest('#placard')) return;
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(err => {
            console.warn(`[Client] Fullscreen failed: ${err.message}`);
        });
    }
}, { once: false });

// C3: keyboard / TV-remote (Fire TV, Android TV d-pad) control — the Canvas had no key handlers, so a
// mouse was required. ←/→ advance, Enter/OK reveals placard + controls, Esc hides them.
document.addEventListener('keydown', (e) => {
    switch (e.key) {
        case 'ArrowRight': startDisplayCycleManually(1); break;
        case 'ArrowLeft': startDisplayCycleManually(-1); break;
        case 'Enter': case ' ': showPlacard(8000); showControls(6000); break;
        case 'Escape':
            document.body.classList.remove('placard-visible', 'controls-visible');
            break;
        default: return;
    }
    e.preventDefault();
});

const API_BASE = (window.location.origin === 'null' || window.location.protocol === 'file:') 
    ? 'http://localhost:8000' 
    : window.location.origin;

// 3. Targeted WebSocket Endpoint
// Connects to /ws/[display_id] based on ?display= URL parameter
const DISPLAY_ID = urlParams.get('display') || 'default';
const WS_URL = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/${encodeURIComponent(DISPLAY_ID)}`;

// Hide the mouse cursor on the display Canvas — reveal it briefly on movement, then
// re-hide. A kiosk never moves the mouse, so the cursor stays gone (no stray pointer
// sitting on the TV); a real viewer still gets it back the moment they wiggle the mouse.
(() => {
    let t;
    const hide = () => { if (document.body) document.body.style.cursor = 'none'; };
    const show = () => {
        if (document.body) document.body.style.cursor = '';
        clearTimeout(t);
        t = setTimeout(hide, 3000);
    };
    window.addEventListener('mousemove', show, { passive: true });
    window.addEventListener('DOMContentLoaded', hide);
    hide();
})();

// Global Defaults & URL Overrides
const globalConfig = {
    cycle_time: parseInt(urlParams.get('cycle_time')) || null,
    mode: urlParams.get('mode') || null,
    placard_wait: parseInt(urlParams.get('placard_wait')) || null,
    placard_show: parseInt(urlParams.get('placard_show')) || null,
    placard_manual: parseInt(urlParams.get('placard_manual')) || null,
    shuffle: urlParams.get('shuffle') !== null ? urlParams.get('shuffle') === 'true' : null
};

// Panel-sized images: ask /next-image for a window of the artwork cropped to this screen (core/panel.py)
// instead of decoding the whole 7680 px derivative. `?panel=off` opts out (always the full image).
const PANEL_IMAGES = urlParams.get('panel') !== 'off';

const DEFAULT_SETTINGS = {
    cycle_time: 30,
    mode: 'ken-burns',
    shuffle: false,
    placard_wait: 5,
    placard_show: 15,
    placard_manual: 10
};

let currentPlaylist = '';
let currentImageIndex = null;
let activeLayerId = 1;
let firstLoad = true;
let displayMode = 'ken-burns'; 
let placardTimeout = null;
let controlsTimeout = null;
let currentImageUrl = '';
let currentDisplayTime = 30000; 
let currentCropData = null;
let currentFocal = null;
// Per-shape crop presets for the current work ({"16:9":[x0,y0,x1,y1], ...} normalized) or null.
// Read straight out of module state by applyModeStyles, like currentCropData/currentFocal, so a
// mode toggle re-applies them without re-plumbing every call site.
let currentAspectCrops = null;
let cycleTimeout = null;
// Public API pause (ADR-147): the SERVER owns the flag (/next-image reports it as `paused`; the `pause` /
// `resume` WS commands flip it live). While true: no auto-advance timer, Ken Burns drift frozen.
let isPaused = false;
let currentPlaylists = [];
let socket = null;

// Telemetry State
let activeArtworkId = null;
let activeImageStartTime = 0;
let lastAdvanceAt = Date.now();   // last successful /next-image; recoverCycle() reads it

// Public demo mode (SD_DEMO_MODE=1, core/demo.py) — checked once at boot, before the WS connects,
// since the gate now refuses /ws/{id} outright in demo (a public visitor's socket cost a SQLite
// commit per heartbeat frame plus a 1 Hz command poller — too cheap to grief at scale). Reused by
// initDemoBadge() below so it doesn't re-fetch.
let isDemoMode = false;
async function fetchDemoStatus() {
    try {
        const demo = await fetch(`${API_BASE}/api/demo`).then(r => r.json());
        isDemoMode = !!(demo && demo.demo);
    } catch (e) { isDemoMode = false; }
}

async function init() {

    const requestedMode = urlParams.get('mode');
    const validModes = ['ken-burns', 'static-crop', 'contain-matte'];
    if (requestedMode && validModes.includes(requestedMode)) {
        displayMode = requestedMode;
    }

    setupUIInteraction();
    initModeToggles();
    initNavButtons();
    initCustomDropdown();
    await fetchDemoStatus();
    if (!isDemoMode) connectWS();   // demo mode: no WS at all — see fetchDemoStatus above

    showManageHint();
    initDemoBadge();   // no-op unless SD_DEMO_MODE=1 (core/demo.py) — corner badge, never over the placard

    initNightSchedule();

    await refreshPlaylists(true);
    setInterval(() => refreshPlaylists(false), 15000);
}

// R1-F2: Night & Quiet Hours. The server resolves the current brightness/warmth/quiet from the wall
// clock (hierarchy lives there); the Canvas just applies a GPU-cheap CSS veil. `?schedule=off` opts a
// given display out (dev-rule #4); `?now=HH:MM` (also honored server-side) is handy for demos/time-lapse.
function applyScheduleState(state) {
    const warm = document.getElementById('night-warm');
    const dim = document.getElementById('night-dim');
    const black = document.getElementById('quiet-blackout');
    if (!warm || !dim || !black) return;
    if (!state || !state.enabled) {   // feature off -> fully neutral
        warm.style.opacity = '0'; dim.style.opacity = '0'; black.style.opacity = '0';
        return;
    }
    warm.style.opacity = String(state.warmth || 0);
    dim.style.opacity = String(1 - (state.brightness ?? 1));   // brightness 1 -> no dim
    // Always software-blackout during quiet hours; on the appliance HDMI-CEC also powers the panel
    // off (this is the fallback that works on any TV / off-Pi).
    black.style.opacity = state.quiet ? '1' : '0';
}

async function refreshScheduleState() {
    try {
        const nowOverride = urlParams.get('now');
        const url = `${API_BASE}/api/displays/${encodeURIComponent(DISPLAY_ID)}/schedule-state`
            + (nowOverride ? `?now=${encodeURIComponent(nowOverride)}` : '');
        applyScheduleState(await fetch(url).then(r => r.json()));
    } catch (e) { /* transient — the next poll retries; art keeps showing */ }
}

function initNightSchedule() {
    if (urlParams.get('schedule') === 'off') return;   // dev/per-display opt-out
    refreshScheduleState();
    setInterval(refreshScheduleState, 60000);          // re-resolve each minute for the slow ramps
}

// Briefly point a first-time viewer at the admin, then fade out (so it's invisible on a wall).
function showManageHint() {
    const hint = document.getElementById('manage-hint');
    const url = document.getElementById('manage-url');
    if (!hint || !url) return;
    url.textContent = `${window.location.host}/admin`;
    hint.style.display = 'block';
    setTimeout(() => { hint.style.opacity = '0'; }, 7000);
    setTimeout(() => { hint.style.display = 'none'; }, 8000);
}

// --- Public demo mode (SD_DEMO_MODE=1, core/demo.py) ---------------------------------------------
// A small top-right corner badge (never over the left-hand placard or the bottom-center controls) —
// fades after ~8s of no activity, reappears on mouse-move/tap. Built entirely via createElement/
// textContent (no innerHTML), matching admin.js's demo banner.
function initDemoBadge() {
    if (!isDemoMode) return;

    const badge = document.createElement('div');
    badge.id = 'demo-badge';
    badge.style.cssText = 'position:absolute; top:20px; right:20px; z-index:210;'
        + ' background:rgba(15,23,42,0.85); color:#cbd5e1; padding:10px 16px; border-radius:10px;'
        + ' font-family:"Inter",system-ui,-apple-system,sans-serif; font-size:0.8rem;'
        + ' border:1px solid #334155; display:flex; gap:12px; opacity:1; transition:opacity 0.8s ease;';
    const label = document.createElement('span');
    label.textContent = 'Pieria demo';
    const browseLink = document.createElement('a');
    browseLink.href = '/admin'; browseLink.style.color = '#10b981'; browseLink.textContent = 'Browse the collection';
    const ghLink = document.createElement('a');
    ghLink.href = 'https://github.com/pieria-art/Pieria'; ghLink.target = '_blank'; ghLink.rel = 'noopener';
    ghLink.style.color = '#10b981'; ghLink.textContent = 'GitHub';
    badge.append(label, browseLink, ghLink);
    document.body.appendChild(badge);

    let fadeTimer;
    // pointer-events:none while faded so the invisible badge can't eat a click meant for the
    // canvas/placard underneath it.
    const fadeOut = () => { badge.style.opacity = '0'; badge.style.pointerEvents = 'none'; };
    const reveal = () => {
        badge.style.opacity = '1';
        badge.style.pointerEvents = 'auto';
        clearTimeout(fadeTimer);
        fadeTimer = setTimeout(fadeOut, 8000);
    };
    window.addEventListener('mousemove', reveal, { passive: true });
    window.addEventListener('touchstart', reveal, { passive: true });
    reveal();
}

// Show/hide the "no art yet" overlay (replaces a silent black screen).
function setEmptyState(show) {
    const el = document.getElementById('empty-state');
    if (!el) return;
    if (show) {
        const u = document.getElementById('empty-admin-url');
        if (u) u.textContent = `${window.location.host}/admin`;
        el.classList.remove('hidden');
    } else {
        el.classList.add('hidden');
    }
}

/**
 * Initializes Targeted WebSocket connection.
 */
// Page-owned liveness (2026-09-20). The server used to mark this display "live" for as long as the
// socket stayed open — but a socket stays open on protocol ping/pong that the BROWSER answers even when
// this page's main thread is wedged (the prod Pi held one frame for a week reporting `active: true`).
// So the page itself now says "I'm alive" every HEARTBEAT_MS; a wedged page falls silent and the host
// watchdog relaunches the kiosk. The server never echoes this frame.
const HEARTBEAT_MS = 5000;
let heartbeatTimer = null;

function sendHeartbeat() {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
        socket.send(JSON.stringify({ action: 'heartbeat', artwork_id: activeArtworkId }));
    } catch (e) { /* the onclose path reconnects; nothing to do here */ }
}

function connectWS() {
    socket = new WebSocket(WS_URL);

    socket.onopen = () => {
        wsBackoffMs = WS_BACKOFF_MIN_MS;                   // a good connection resets the ladder
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        sendHeartbeat();                                   // go live immediately, not 5s later
        heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
        if (wsEverOpened) recoverCycle();                  // a reopen: a rebuild/outage may have eaten our timer or commands
        wsEverOpened = true;                               // (the first open is init()'s job)
    };

    socket.onerror = () => { /* always followed by onclose, which owns the retry */ };

    socket.onmessage = async (event) => {
        try {
            const msg = JSON.parse(event.data);

            switch (msg.action) {
                case 'set_playlist':
                    handleRemotePlaylistSwitch(msg.playlist);
                    break;
                case 'set_mode':
                    if (msg.mode) {
                        setMode(msg.mode);
                        updateModeButtonUI();
                    }
                    break;
                case 'next_image':
                    startDisplayCycleManually(1);
                    break;
                case 'prev_image':
                    startDisplayCycleManually(-1);
                    break;
                case 'heartbeat':
                    break;                                 // an older server echoes our own beat back
                case 'pause':
                    pauseCycle();
                    break;
                case 'resume':
                    resumeCycle();
                    break;
                case 'show_artwork':
                    if (msg.artwork_id) startDisplayCycleManually(1, msg.artwork_id);
                    break;
                case 'refresh_schedule':
                    // Server changed a quiet setting/override: re-resolve now rather than at the 60 s tick.
                    if (urlParams.get('schedule') !== 'off') refreshScheduleState();
                    break;
                case 'show_placard':
                    if (placardTimeout) clearTimeout(placardTimeout);
                    const manualShowTime = globalConfig.placard_manual !== null ? globalConfig.placard_manual : (currentPlaylistData?.placard_manual !== undefined ? currentPlaylistData.placard_manual : DEFAULT_SETTINGS.placard_manual);
                    showPlacard(manualShowTime * 1000);
                    break;
                default:
                    console.warn('[Client] Unknown action:', msg.action);
            }
        } catch (err) {
            console.error('[Client] Message Parse Error:', err);
        }
    };

    socket.onclose = () => {
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
        scheduleReconnect();
    };
}

// Reconnect with exponential backoff + jitter (1 s -> 30 s cap), reset on a successful open. A fixed 5 s
// retry hammered a restarting server in lockstep, and the page never re-synced after a reopen, so
// auto-advance stalled after a container rebuild until someone tapped the Remote (prod incident).
const WS_BACKOFF_MIN_MS = 1000;
const WS_BACKOFF_MAX_MS = 30000;
let wsBackoffMs = WS_BACKOFF_MIN_MS;
let wsRetryTimer = null;
let wsEverOpened = false;

function scheduleReconnect() {
    if (wsRetryTimer) return;                                       // one pending retry at a time
    const delay = Math.round(wsBackoffMs * (0.5 + Math.random() * 0.5));   // jitter: 50-100% of the step
    wsBackoffMs = Math.min(wsBackoffMs * 2, WS_BACKOFF_MAX_MS);
    console.warn(`[Client] Hub connection lost. Retrying in ${delay}ms...`);
    wsRetryTimer = setTimeout(() => { wsRetryTimer = null; connectWS(); }, delay);
}

// Re-sync after the socket reopens, the network returns, or the tab becomes visible again. The server
// owns the pause flag and holds auto-advances while paused, so /next-image (via startDisplayCycle) is the
// authoritative "paused?" probe and a paused display stays paused. A healthy running cycle is left alone
// (no double-scheduling; startDisplayCycle also clears any pending timer first).
function recoverCycle() {
    if (isDemoMode) return;
    if (!currentPlaylist) { refreshPlaylists(false); return; }     // never got started: pick the preferred playlist
    refreshPlaylists(false);                                        // re-fetch playlists/config now, not at the next 15 s poll
    const stale = Date.now() - lastAdvanceAt > 2 * (currentDisplayTime || 30000);
    if (isPaused || !cycleTimeout || stale) startDisplayCycle();
}

function reconnectNow() {
    if (socket && socket.readyState !== WebSocket.CLOSED) { recoverCycle(); return; }
    if (wsRetryTimer) { clearTimeout(wsRetryTimer); wsRetryTimer = null; }
    wsBackoffMs = WS_BACKOFF_MIN_MS;
    connectWS();
}
window.addEventListener('online', () => { if (!isDemoMode) reconnectNow(); });
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !isDemoMode) reconnectNow();
});

async function handleRemotePlaylistSwitch(name) {
    const p = currentPlaylists.find(pl => pl.name === name);
    if (!p) return;

    currentPlaylist = name;
    currentDisplayTime = p.display_time * 1000;
    currentImageIndex = null; 
    
    updateDropdownLabel(p.name, p.artwork_count ?? p.artworks?.length ?? 0);
    showPlaylistTitle(currentPlaylist);
    startDisplayCycle();
}

/**
 * UI & Interaction Logic
 */
function setupUIInteraction() {
    const getManualTime = () => {
        return (globalConfig.placard_manual !== null ? globalConfig.placard_manual : (currentPlaylistData?.placard_manual !== undefined ? currentPlaylistData.placard_manual : DEFAULT_SETTINGS.placard_manual)) * 1000;
    };

    document.addEventListener('mousemove', (e) => {
        showPlacard(getManualTime());
        const isRotated = document.body.classList.contains('force-portrait');
        if (isRotated) {
            const threshold = window.innerWidth * 0.7; 
            if (e.clientX > threshold) showControls(10000);
        } else {
            const threshold = window.innerHeight * 0.7;
            if (e.clientY > threshold) showControls(10000);
        }
    });

    document.addEventListener('mousedown', (e) => {
        showPlacard(getManualTime());
        const isRotated = document.body.classList.contains('force-portrait');
        if (isRotated) {
            const threshold = window.innerWidth * 0.7;
            if (e.clientX > threshold) showControls(10000);
        } else {
            const threshold = window.innerHeight * 0.7;
            if (e.clientY > threshold) showControls(10000);
        }
    });
}

function showPlacard(duration) {
    document.body.classList.add('placard-visible');
    if (placardTimeout) clearTimeout(placardTimeout);
    placardTimeout = setTimeout(() => { document.body.classList.remove('placard-visible'); }, duration);
}

function showControls(duration) {
    document.body.classList.add('controls-visible');
    if (controlsTimeout) clearTimeout(controlsTimeout);
    controlsTimeout = setTimeout(() => {
        const options = document.getElementById('playlist-options');
        const isOptionsOpen = !options.classList.contains('hidden');
        const controls = document.getElementById('controls');
        const isHovering = controls.matches(':hover');
        if (!isOptionsOpen && !isHovering) {
            document.body.classList.remove('controls-visible');
        } else {
            showControls(2000); 
        }
    }, duration);
}

function initCustomDropdown() {
    const trigger = document.getElementById('playlist-current');
    const options = document.getElementById('playlist-options');
    trigger.addEventListener('click', (e) => { e.stopPropagation(); options.classList.toggle('hidden'); });
    document.addEventListener('click', () => { options.classList.add('hidden'); });
}

async function refreshPlaylists(isInitial = false) {
    try {
        const response = await fetch(`${API_BASE}/playlists?summary=1`);
        const playlists = await response.json();
        if (playlists.length === 0) {
            setEmptyState(true);   // C7: no collections at all → show guidance, never a silent black screen
            return;
        }
        if (playlists.length > 0) {
            currentPlaylists = playlists;
            populatePlaylistSelect(playlists);
            // `|| !currentPlaylist` is the out-of-box recovery, and it is not optional. On a freshly
            // flashed box the kiosk reaches this page BEFORE the first pack has finished downloading
            // from R2, so the initial call sees zero playlists, paints the "no art yet" overlay and
            // returns. Art then lands ~15-60s later, the 15s poll fires with isInitial=false, and the
            // old code updated the dropdown but never picked a playlist or started the cycle — so the
            // overlay stayed up FOREVER, on a box that owned 40 works, until someone reloaded the page.
            // Whether it happened at all came down to which side of the download the page load fell on:
            // it passed one bench run and failed the next with no code change (2026-07-22, Runs 1/2).
            if (isInitial || !currentPlaylist) {
                const requestedPlaylistName = urlParams.get('playlist');
                let activePlaylist = playlists.find(p => p.name === requestedPlaylistName);
                if (!activePlaylist) {
                    // No explicit ?playlist= — ask the server what THIS display should resume
                    // (last-played → configured default), then fall back to the first non-empty.
                    let preferredName = null;
                    try {
                        const pref = await fetch(`${API_BASE}/api/displays/${encodeURIComponent(DISPLAY_ID)}/preferred-playlist`).then(r => r.json());
                        preferredName = pref.playlist;
                    } catch (e) { /* offline/early boot — fall through to default below */ }
                    activePlaylist = playlists.find(p => p.name === preferredName)
                                  || playlists.find(p => (p.artwork_count ?? p.artworks?.length ?? 0) > 0) || playlists[0];
                }
                currentPlaylist = activePlaylist.name;
                currentDisplayTime = activePlaylist.display_time * 1000;
                updateDropdownLabel(activePlaylist.name, activePlaylist.artwork_count ?? activePlaylist.artworks?.length ?? 0);
                updateModeButtonUI();
                showPlaylistTitle(currentPlaylist);
                startDisplayCycle();
            }
        }
    } catch (error) { console.error('[Client] Sync Failed:', error); }
}

function updateModeButtonUI() {
    const modeMap = { 'ken-burns': 'mode-a', 'static-crop': 'mode-b', 'contain-matte': 'mode-c' };
    const activeBtnId = modeMap[displayMode];
    document.querySelectorAll('.mode-toggles button').forEach(btn => btn.classList.remove('active'));
    const btn = document.getElementById(activeBtnId);
    if (btn) btn.classList.add('active');
    document.getElementById('display-container').className = displayMode;
}

function updateDropdownLabel(name, count) {
    document.getElementById('playlist-current').textContent = `${name} (${count})`;
}

function populatePlaylistSelect(playlists) {
    const optionsContainer = document.getElementById('playlist-options');
    optionsContainer.innerHTML = '';
    playlists.forEach(p => {
        const div = document.createElement('div');
        div.className = `dropdown-option ${p.name === currentPlaylist ? 'active' : ''}`;
        div.textContent = `${p.name} (${p.artwork_count ?? p.artworks?.length ?? 0})`;
        div.onclick = (e) => {
            e.stopPropagation();
            currentPlaylist = p.name;
            currentDisplayTime = p.display_time * 1000;
            currentImageIndex = null;
            updateDropdownLabel(p.name, p.artwork_count ?? p.artworks?.length ?? 0);
            optionsContainer.classList.add('hidden');
            showPlaylistTitle(currentPlaylist);
            startDisplayCycle();
            document.querySelectorAll('.dropdown-option').forEach(el => el.classList.remove('active'));
            div.classList.add('active');
        };
        optionsContainer.appendChild(div);
    });
}

async function sendTelemetry(artworkId, startTime, skipped) {
    if (!artworkId || !startTime) return;
    const displayTimeSec = Math.round((Date.now() - startTime) / 1000);
    if (displayTimeSec < 1) return; // Ignore extreme rapid skipping or double-fires
    
    try {
        await fetch(`${API_BASE}/api/telemetry/heartbeat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                artwork_id: artworkId,
                display_time_sec: displayTimeSec,
                skipped: skipped
            })
        });
    } catch (e) {
        console.warn('[Telemetry] Failed to send heartbeat:', e.message);
    }
}

// E1: a monotonic generation guards against overlapping transitions. The WS onmessage handler is not
// awaited, so a burst (next_image/prev_image) plus the auto-cycle timer can launch concurrent
// fetchAndTransition calls; without this the slower response clobbers newer state and each caller
// schedules its own setTimeout, leaving an orphan timer that fires an extra advance.
let cycleGen = 0;

async function startDisplayCycle() {
    if (cycleTimeout) clearTimeout(cycleTimeout);
    const gen = await fetchAndTransition(1, false);
    if (gen === cycleGen && !isPaused) cycleTimeout = setTimeout(startDisplayCycle, currentDisplayTime);  // only the latest reschedules
}

function setKenBurnsPaused(paused) {
    document.querySelectorAll('.artwork-item').forEach(el => {
        if (!el._kbAnim) return;
        if (paused) el._kbAnim.pause(); else el._kbAnim.play();
    });
}

function pauseCycle() {
    isPaused = true;
    if (cycleTimeout) { clearTimeout(cycleTimeout); cycleTimeout = null; }
    setKenBurnsPaused(true);
}

function resumeCycle() {
    if (!isPaused) return;
    isPaused = false;
    setKenBurnsPaused(false);
    if (cycleTimeout) clearTimeout(cycleTimeout);
    cycleTimeout = setTimeout(startDisplayCycle, currentDisplayTime);   // a full dwell from now, then carry on
}

let currentPlaylistData = null;

async function fetchAndTransition(direction = 1, isSkipped = false, showArtworkId = null) {
    if (!currentPlaylist) return cycleGen;
    const gen = ++cycleGen;   // this call is now the latest; any older in-flight call will bail below

    // Telemetry: Record completion of previous image before fetching next
    if (activeArtworkId) {
        sendTelemetry(activeArtworkId, activeImageStartTime, isSkipped);
    }

    try {
        const params = new URLSearchParams({ 
            playlist_name: currentPlaylist, 
            display_id: DISPLAY_ID,
            direction: direction
        });
        // A viewer/remote-initiated advance must move a paused display exactly once (the server holds
        // auto-advances while paused); `artwork_id` is the show-this-artwork-now command.
        if (isSkipped) params.append('manual', 'true');
        if (showArtworkId) params.append('artwork_id', String(showArtworkId));
        
        // Only append shuffle if it was explicitly overridden in the URL
        if (globalConfig.shuffle !== null) {
            params.append('shuffle', globalConfig.shuffle.toString());
        }
        // Device pixels of the artwork layer. clientWidth/Height are layout sizes, so they are already
        // the rotated dimensions under body.force-portrait (the CSS transform doesn't change them).
        const layerEl = document.getElementById(`artwork-${activeLayerId}`);
        const dpr = window.devicePixelRatio || 1;
        const sw = layerEl ? Math.round(layerEl.clientWidth * dpr) : 0;
        const sh = layerEl ? Math.round(layerEl.clientHeight * dpr) : 0;
        if (PANEL_IMAGES && sw > 0 && sh > 0) params.append('screen', `${sw}x${sh}`);

        const response = await fetch(`${API_BASE}/next-image?${params.toString()}`);
        if (gen !== cycleGen) return gen;                   // a newer transition started — don't clobber it
        if (!response.ok) { setEmptyState(true); return gen; }  // no approved images → guidance, not black
        const data = await response.json();
        if (gen !== cycleGen) return gen;
        setEmptyState(false);
        isPaused = !!data.paused;                           // the server's flag wins (reload-while-paused)

        currentPlaylistData = data;
        currentImageIndex = data.index;
        currentImageUrl = `${API_BASE}${data.image_url}`;
        currentCropData = data.crop;
        currentFocal = data.focal_point || { x: 0.5, y: 0.5 };
        currentAspectCrops = data.aspect_crops || null;
        
        // Update Telemetry state for the newly fetched image
        activeArtworkId = data.metadata.id;
        activeImageStartTime = Date.now();
        lastAdvanceAt = activeImageStartTime;
        
        // Resolve Settings Hierarchy (URL > Playlist > Global Default)
        const cycleTime = globalConfig.cycle_time || data.display_time || DEFAULT_SETTINGS.cycle_time;
        const resolvedMode = globalConfig.mode || data.default_mode || DEFAULT_SETTINGS.mode;
        const resolvedShuffle = data.shuffle; // Use the truth from the backend
        
        currentDisplayTime = cycleTime * 1000;
        if (displayMode !== resolvedMode) {
            setMode(resolvedMode);
            updateModeButtonUI();
        }

        // E2: this call has won the race (gen === cycleGen) — the old artwork's placard is about to go
        // stale, so drop it and any pending timers NOW, before the new image has even started loading.
        // Without this, updatePlacard() below immediately swaps in the new metadata while the OLD
        // placard is still on screen (or a stale timer is still counting down to show/hide it), so the
        // viewer briefly — or, if the image load stalls/is clobbered by a still-newer advance, indefinitely
        // — sees the new title over the old canvas image.
        if (placardTimeout) clearTimeout(placardTimeout);
        document.body.classList.remove('placard-visible');

        // Automatic Placard Flow
        const waitTime = globalConfig.placard_wait !== null ? globalConfig.placard_wait : (data.placard_wait !== undefined ? data.placard_wait : DEFAULT_SETTINGS.placard_wait);
        const showTime = globalConfig.placard_show !== null ? globalConfig.placard_show : (data.placard_show !== undefined ? data.placard_show : DEFAULT_SETTINGS.placard_show);

        // The placard is only scheduled to show once the new image has actually loaded onto the canvas
        // (performCrossfade's onload, gated on `gen` below) — never on a stale/discarded load, so a
        // rapid burst of advances converges on the last one: matching image + matching placard.
        // The placard TEXT is swapped here too, not before: the old placard takes 0.8 s to fade out and would
        // otherwise show the new title over the old image for that whole fade.
        // contain-matte always shows the whole image; the panel window only serves ken-burns/static-crop.
        const panel = (PANEL_IMAGES && data.panel_image && displayMode !== 'contain-matte')
            ? { url: `${API_BASE}${data.panel_image.url}`, origin: data.panel_image.origin } : null;
        performCrossfade(currentImageUrl, data.crop, currentFocal, gen, () => {
            updatePlacard(data.metadata);
            showPlacardFlow(waitTime, showTime);
        }, panel);

    } catch (error) { console.error('[Client] Transition Error:', error.message); }
    return gen;
}

function showPlacardFlow(waitSec, showSec) {
    if (placardTimeout) clearTimeout(placardTimeout);
    document.body.classList.remove('placard-visible');

    placardTimeout = setTimeout(() => {
        document.body.classList.add('placard-visible');
        placardTimeout = setTimeout(() => {
            document.body.classList.remove('placard-visible');
        }, showSec * 1000);
    }, waitSec * 1000);
}

// C1: AI enrichment emits Markdown emphasis (e.g. "*The Irish Question*"); placard fields are plain
// textContent, so the markers render literally. Strip the common inline emphasis to plain prose.
function stripMd(s) {
    if (!s) return '';
    return String(s)
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/\*([^*]+)\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/_([^_]+)_/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^#{1,6}\s+/gm, '');
}

function updatePlacard(metadata) {
    const placard = document.getElementById('placard');
    if (!metadata || !metadata.title) { placard.classList.add('hidden'); return; }
    placard.classList.remove('hidden');

    const isPersonal = !!metadata.is_personal;
    placard.classList.toggle('personal', isPersonal);

    document.getElementById('art-title').textContent = stripMd(metadata.title);
    const seriesEl = document.getElementById('art-series');
    const agentDate = document.getElementById('art-agent-date');
    const museumDetails = document.getElementById('art-museum-details');
    const description = document.getElementById('art-description');
    const tagsContainer = document.getElementById('art-tags');
    const qrContainer = document.getElementById('qrcode-container');
    const qrEl = document.getElementById('qrcode');
    const creditEl = document.getElementById('art-credit');
    tagsContainer.innerHTML = '';
    qrEl.innerHTML = '';

    if (isPersonal) {
        // Personal photo: just the caption + an optional date. No artist/medium/culture/museum
        // jargon, no series/tags, and no "Learn More" QR (there's nothing to look up).
        seriesEl.style.display = 'none';
        agentDate.textContent = metadata.date_display || metadata.creation_date || '';
        museumDetails.textContent = '';
        description.textContent = '';
        creditEl.style.display = 'none';
        qrContainer.style.display = 'none';
        return;
    }

    // ADR-142 decision A/B: an unobtrusive credit line, CC BY only — PD/CC0 works show nothing new
    // here (their courtesy credit lives on /art/{id} only).
    if (metadata.requires_attribution && metadata.attribution) {
        creditEl.textContent = `${metadata.attribution} · ${metadata.license_name || 'CC BY 4.0'}`;
        creditEl.style.display = '';
    } else {
        creditEl.textContent = '';
        creditEl.style.display = 'none';
    }

    qrContainer.style.display = '';
    // Series/set subtitle (e.g. a ukiyo-e "Famous Places…"), shown under the title only when present.
    seriesEl.style.display = metadata.series ? '' : 'none';
    seriesEl.textContent = stripMd(metadata.series || '');
    agentDate.textContent = `${metadata.agent_name || 'Unknown Artist'} ${metadata.agent_role && metadata.agent_role !== 'Artist' ? '(' + metadata.agent_role + ')' : ''} ${metadata.creation_date ? '• ' + metadata.creation_date : ''}`;

    // C2: drop date_display from the details row when it just repeats the byline's creation_date
    // (the common "… • 1503-1519" byline + "… | 1503-1519" details double-print).
    const dd = metadata.date_display;
    const dupDate = dd && dd.toLowerCase() === (metadata.creation_date || '').toLowerCase();
    const details = [metadata.cultural_context, metadata.medium, dupDate ? null : dd].filter(Boolean).join(' | ');
    museumDetails.textContent = details;
    description.textContent = stripMd(metadata.description || '');
    if (metadata.tags) {
        metadata.tags.split(',').forEach(tag => {
            const span = document.createElement('span');
            span.textContent = tag.trim();
            tagsContainer.appendChild(span);
        });
    }
    // Point at our own server-hosted detail page (works offline; no Google hand-off).
    const learnUrl = metadata.id
        ? `${window.location.origin}/art/${metadata.id}`
        : `https://www.google.com/search?q=${encodeURIComponent((metadata.agent_name || '') + ' ' + (metadata.title || ''))}`;
    new QRCode(qrEl, {
        text: learnUrl,
        width: 80, height: 80, colorDark : "#000000", colorLight : "#ffffff", correctLevel : QRCode.CorrectLevel.H
    });
}

function performCrossfade(imageUrl, cropData, focal, gen, onLoaded, panel = null) {
    const targetLayerId = activeLayerId === 1 ? 2 : 1;
    const activeLayer = document.getElementById(`artwork-${activeLayerId}`);
    const targetLayer = document.getElementById(`artwork-${targetLayerId}`);
    // `usePanel`: load the server-cropped window (panel) instead of the full image. A panel that fails
    // to load falls back to the full image once; so does one whose mode flipped to contain-matte while
    // it was in flight.
    const load = (usePanel) => {
        const img = new Image();
        img.src = usePanel ? panel.url : imageUrl;
        img.onerror = () => { if (usePanel && gen === cycleGen) load(false); };
        img.onload = () => {
            // E2: this load is async and un-awaited by the caller, so a still-newer advance can start (and
            // win) before it resolves. Without this check a slow-loading stale image can finish AFTER a
            // faster newer one and clobber the canvas back to the wrong artwork — discard it instead; the
            // newer transition's own performCrossfade call already painted (or will paint) the real image.
            if (gen !== cycleGen) return;
            if (usePanel && displayMode === 'contain-matte') { load(false); return; }
            const matteLayer = document.getElementById('matte-layer');
            if (displayMode === 'contain-matte') matteLayer.style.backgroundImage = `url('${imageUrl}')`;
            targetLayer._fullUrl = imageUrl;
            targetLayer._panel = usePanel ? panel.origin : null;
            if (usePanel) {
                targetLayer.style.backgroundImage = `url('${panel.url}')`;
                applyPanelStyles(targetLayer, panel.origin);
            } else {
                targetLayer.style.backgroundImage = `url('${imageUrl}')`;
                applyModeStyles(targetLayer, img, cropData, focal);
            }
            targetLayer.classList.add('active');
            activeLayer.classList.remove('active');
            activeLayerId = targetLayerId;
            firstLoad = false;
            // C5: don't yank the controls out from under a viewer who's mid-interaction when the cycle
            // advances — keep them up while the playlist dropdown is open or the controls are hovered.
            const options = document.getElementById('playlist-options');
            const controls = document.getElementById('controls');
            const isOptionsOpen = options && !options.classList.contains('hidden');
            const isHovering = controls && controls.matches(':hover');
            if (!isOptionsOpen && !isHovering) {
                document.body.classList.remove('controls-visible');
            }
            if (onLoaded) onLoaded();
        };
    };
    load(!!panel);
}

// A panel image IS the window the screen shows (server-side, core/panel.py mirroring applyCropBox / CSS
// cover), so the layer just covers with it, anchored on the focal point's element-space position
// (`origin`, percent) — and Ken Burns zooms around that same point.
function applyPanelStyles(element, origin) {
    if (element._kbAnim) { element._kbAnim.cancel(); element._kbAnim = null; }
    element.style.backgroundSize = 'cover';
    element.style.backgroundPosition = `${origin.x}% ${origin.y}%`;
    if (displayMode === 'ken-burns') {
        startKenBurns(element, 0.5, 0.5, null, null, origin);
    } else {
        element.style.transform = 'none';
        element.style.transformOrigin = '';
    }
}

// Pick the authored crop whose key ratio is nearest this screen's ratio. Mirrors
// epaper.pick_crop_for_aspect (same log-space nearest-match) so the Canvas, the e-ink pull and the
// Frame push all frame a given work the same way. Returns [x0,y0,x1,y1] or null.
function pickCropForAspect(crops, w, h) {
    if (!crops || typeof crops !== 'object' || !(w > 0) || !(h > 0)) return null;
    const target = w / h;
    let best = null, bestDist = Infinity;
    for (const [key, box] of Object.entries(crops)) {
        const parts = String(key).split(':');
        const ratio = parseFloat(parts[0]) / parseFloat(parts[1]);
        if (!isFinite(ratio) || ratio <= 0) continue;
        if (!Array.isArray(box) || box.length !== 4) continue;
        const [x0, y0, x1, y1] = box.map(Number);
        if (!(x0 >= 0 && x1 <= 1 && x0 < x1 && y0 >= 0 && y1 <= 1 && y0 < y1)) continue;
        // a near-full box means "the whole frame already is the crop" — nothing to apply
        if (x0 <= 0.002 && y0 <= 0.002 && x1 >= 0.998 && y1 >= 0.998) continue;
        const dist = Math.abs(Math.log(target / ratio));
        if (dist < bestDist) { best = [x0, y0, x1, y1]; bestDist = dist; }
    }
    return best;
}

// Paint `box` (normalized, in image space) so it FILLS the element without distortion.
//
// Deliberately not the two-percentage background-size trick used by the legacy static-crop path:
// that scales X and Y independently, which stretches the art whenever the crop's aspect doesn't
// exactly match the viewport — and since we pick the NEAREST preset, it never exactly matches.
// Uniform scale keeps the geometry honest; the box always covers exactly in one dimension and the
// visible window lies INSIDE the box in the other. That leftover overflow is anchored on the focal
// point (window centred on it, clamped to stay within the box) rather than split equally off both
// edges — centring cut the subject on far-off shapes like a 21:9 ultrawide (Birth of Venus lost her
// head). Returns the focal point's position in ELEMENT space as {ox, oy} percentages (0..100), or
// false when the dimensions are unusable.
function applyCropBox(element, img, box, fx = 0.5, fy = 0.5) {
    const [x0, y0, x1, y1] = box;
    const W = img.naturalWidth, H = img.naturalHeight;
    const EW = element.clientWidth, EH = element.clientHeight;
    if (!(W > 0 && H > 0 && EW > 0 && EH > 0)) return false;

    const cw = (x1 - x0) * W, ch = (y1 - y0) * H;
    const scale = Math.max(EW / cw, EH / ch);
    // Window centre (image px), focal-centred and clamped inside the box; a window at least as big
    // as the box falls back to the box centre.
    const place = (f, lo, hi, size, view) => {
        const half = view / 2;
        if (view >= (hi - lo) * size) return ((lo + hi) / 2) * size;
        return Math.min(Math.max(f * size, lo * size + half), hi * size - half);
    };
    const cxImg = place(fx, x0, x1, W, EW / scale);
    const cyImg = place(fy, y0, y1, H, EH / scale);
    const offX = EW / 2 - cxImg * scale;
    const offY = EH / 2 - cyImg * scale;
    const clamp100 = v => Math.min(Math.max(v, 0), 100);

    element.style.backgroundSize = `${(W * scale).toFixed(2)}px ${(H * scale).toFixed(2)}px`;
    element.style.backgroundPosition = `${offX.toFixed(2)}px ${offY.toFixed(2)}px`;
    return {
        ox: clamp100(((fx * W * scale + offX) / EW) * 100),
        oy: clamp100(((fy * H * scale + offY) / EH) * 100),
    };
}

function applyModeStyles(element, img, cropData, focal) {
    const fx = (focal && typeof focal.x === 'number') ? focal.x : 0.5;
    const fy = (focal && typeof focal.y === 'number') ? focal.y : 0.5;
    const hasValidCrop = cropData && cropData.width > 1;
    // Did the USER actually crop this, or is it just the full-image rect that catalog install and
    // upload write by default? Every installed work has crop_* set to the whole image, so "width > 1"
    // alone can't tell those apart — compare against the natural size. This matters because a crop a
    // human set by hand must always beat a preset we generated: our boxes are a good default, not an
    // override of intent.
    const userCropped = hasValidCrop && img.naturalWidth > 0 && (
        cropData.width < img.naturalWidth * 0.995 || cropData.height < img.naturalHeight * 0.995
    );
    // contain-matte deliberately opts out: its whole job is showing the piece WHOLE.
    const box = (displayMode === 'contain-matte' || userCropped)
        ? null
        : pickCropForAspect(currentAspectCrops, element.clientWidth, element.clientHeight);

    // Stop any Ken Burns animation left running on this layer from a previous render.
    if (element._kbAnim) { element._kbAnim.cancel(); element._kbAnim = null; }

    if (displayMode === 'ken-burns') {
        startKenBurns(element, fx, fy, img, box);
        return;
    }
    if (displayMode === 'static-crop' && hasValidCrop && userCropped) {
        const zoomX = (img.naturalWidth / cropData.width) * 100;
        const zoomY = (img.naturalHeight / cropData.height) * 100;
        const posX = (cropData.x / (img.naturalWidth - cropData.width)) * 100 || 0;
        const posY = (cropData.y / (img.naturalHeight - cropData.height)) * 100 || 0;
        element.style.backgroundSize = `${zoomX}% ${zoomY}%`;
        element.style.backgroundPosition = `${posX}% ${posY}%`;
        element.style.transform = 'none';
        element.style.transformOrigin = '';
    } else if (displayMode === 'static-crop' && box && applyCropBox(element, img, box, fx, fy)) {
        // No hand-set crop, but we have a preset composed for THIS screen shape — use it.
        element.style.transform = 'none';
        element.style.transformOrigin = '';
    } else {
        element.style.backgroundSize = displayMode === 'contain-matte' ? 'contain' : 'cover';
        // Anchor a plain cover-crop on the focal point too, so an off-center subject isn't sliced
        // on a mismatched aspect ratio. (contain shows the whole image, so it stays centered.)
        element.style.backgroundPosition = displayMode === 'contain-matte'
            ? 'center'
            : `${(fx * 100).toFixed(1)}% ${(fy * 100).toFixed(1)}%`;
        element.style.transform = 'none';
        element.style.transformOrigin = '';
    }
}

// Focal-adaptive Ken Burns, driven per-image via the Web Animations API (replaces a fixed CSS
// keyframe). The pan/zoom anchors on the artwork's focal point, and the DRIFT scales with how
// central that point is — full cinematic drift for centered subjects, near-pure zoom for edge
// subjects, so a portrait's head is never panned out of frame. Default focal (0.5, 0.5) ⇒ the
// prior centered zoom-and-drift.
function startKenBurns(element, fx, fy, img, box, panelOrigin = null) {
    const SCALE = 1.12, BASE_DRIFT = 4;           // zoom depth + max drift (% of layer)
    // With an authored crop the composition is already chosen, so Ken Burns pans WITHIN it: the
    // background is laid out to the crop (window anchored on the focal point) and the transform
    // origin is the focal point's position in ELEMENT space, so the zoom still anchors on the
    // subject. Without one, this is byte-for-byte the previous behaviour.
    let ax = fx, ay = fy;
    const placed = box && img && applyCropBox(element, img, box, fx, fy);
    let cropped = !!placed;
    if (placed) {
        ax = placed.ox / 100;
        ay = placed.oy / 100;
    } else if (panelOrigin) {                     // server-cropped panel image: layout already done
        ax = panelOrigin.x / 100;
        ay = panelOrigin.y / 100;
        cropped = true;
    }
    const cx = 1 - 2 * Math.abs(ax - 0.5);        // centrality: 1 at center → 0 at the edge
    const cy = 1 - 2 * Math.abs(ay - 0.5);
    const ox = (ax * 100).toFixed(1), oy = (ay * 100).toFixed(1);
    const dx = (-BASE_DRIFT * cx).toFixed(2), dy = (-BASE_DRIFT * cy).toFixed(2);
    if (!cropped) {
        element.style.backgroundSize = 'cover';
        element.style.backgroundPosition = `${ox}% ${oy}%`;
    }
    element.style.transformOrigin = `${ox}% ${oy}%`;
    element.style.transform = 'none';
    element._kbAnim = element.animate(
        [
            { transform: 'scale(1) translate(0%, 0%)' },
            { transform: `scale(${SCALE}) translate(${dx}%, ${dy}%)` },
        ],
        { duration: 45000, iterations: Infinity, direction: 'alternate', easing: 'linear' }
    );
    if (isPaused) element._kbAnim.pause();        // a paused display's explicit next stays frozen
}

function initNavButtons() {
    document.getElementById('prev-btn').addEventListener('click', () => startDisplayCycleManually(-1));
    document.getElementById('next-btn').addEventListener('click', () => startDisplayCycleManually(1));
}

async function startDisplayCycleManually(direction, showArtworkId = null) {
    if (cycleTimeout) clearTimeout(cycleTimeout);
    const gen = await fetchAndTransition(direction, true, showArtworkId); // true = user skipped
    if (gen === cycleGen && !isPaused) cycleTimeout = setTimeout(startDisplayCycle, currentDisplayTime);  // only the latest reschedules
}

function initModeToggles() {
    const modeButtons = { 'ken-burns': document.getElementById('mode-a'), 'static-crop': document.getElementById('mode-b'), 'contain-matte': document.getElementById('mode-c') };
    Object.entries(modeButtons).forEach(([mode, btn]) => {
        btn.addEventListener('click', () => { setMode(mode); Object.values(modeButtons).forEach(b => b.classList.remove('active')); btn.classList.add('active'); });
    });
}

function setMode(mode) {
    displayMode = mode;
    document.getElementById('display-container').className = mode;
    const activeLayer = document.getElementById(`artwork-${activeLayerId}`);
    const activeImg = new Image();
    const urlMatch = activeLayer.style.backgroundImage.match(/url\(['"]?(.*?)['"]?\)/);
    if (activeLayer._panel) {
        // The layer holds a server-cropped window, not the whole image — applyModeStyles can't use it.
        const tok = activeLayer._panel;
        if (mode === 'contain-matte') {
            // contain-matte shows the piece whole: swap the full image in, then lay it out as usual.
            const full = activeLayer._fullUrl;
            activeImg.src = full;
            activeImg.onload = () => {
                if (activeLayer._panel !== tok || displayMode !== mode) return;   // layer moved on
                activeLayer.style.backgroundImage = `url('${full}')`;
                activeLayer._panel = null;
                applyModeStyles(activeLayer, activeImg, currentCropData, currentFocal);
            };
        } else {
            applyPanelStyles(activeLayer, tok);
        }
    } else if (urlMatch && urlMatch[1]) {
        activeImg.src = urlMatch[1];
        activeImg.onload = () => applyModeStyles(activeLayer, activeImg, currentCropData, currentFocal);
    }
    const matteLayer = document.getElementById('matte-layer');
    if (mode === 'contain-matte') {
        matteLayer.classList.remove('hidden');
        if (currentImageUrl) matteLayer.style.backgroundImage = `url('${currentImageUrl}')`;
    } else {
        matteLayer.classList.add('hidden');
    }
}

function showPlaylistTitle(title) {
    const overlay = document.getElementById('overlay');
    const titleEl = document.getElementById('playlist-title');
    titleEl.textContent = title;
    overlay.classList.add('show');
    setTimeout(() => overlay.classList.remove('show'), 5000);
}

document.addEventListener('DOMContentLoaded', init);
