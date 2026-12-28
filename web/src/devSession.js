import './devSession.css';

const WS_PATH = '/__tiny_dev/ws';
const OVERLAY_ID = 'tiny-dev-build-errors';

function isDevSession() {
  return new URLSearchParams(window.location.search).get('dev') === '1';
}

function ensureOverlay() {
  let overlay = document.getElementById(OVERLAY_ID);
  if (overlay) return overlay;
  overlay = document.createElement('section');
  overlay.id = OVERLAY_ID;
  overlay.hidden = true;
  overlay.setAttribute('role', 'alert');
  document.body.appendChild(overlay);
  return overlay;
}

function hideDiagnostics() {
  const overlay = document.getElementById(OVERLAY_ID);
  if (!overlay) return;
  overlay.hidden = true;
  overlay.replaceChildren();
}

function showDiagnostics(diagnostics) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
    hideDiagnostics();
    return;
  }
  const overlay = ensureOverlay();
  const title = document.createElement('strong');
  title.textContent = 'Build failed — fix the errors and save';
  const rows = diagnostics.map((line) => {
    const row = document.createElement('pre');
    row.textContent = String(line);
    return row;
  });
  overlay.replaceChildren(title, ...rows);
  overlay.hidden = false;
}

function waitForManager(timeoutMs = 15_000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      if (window.__tinyDevtoolApps) {
        resolve(window.__tinyDevtoolApps);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(check, 100);
    };
    check();
  });
}

let refreshing = false;
let refreshQueued = false;

async function refreshCurrentApp() {
  if (refreshing) {
    refreshQueued = true;
    return;
  }
  refreshing = true;
  try {
    const manager = await waitForManager();
    if (!manager) {
      console.error('[tiny dev] the debugger UI did not become ready for reload');
      return;
    }
    if (typeof manager.refreshCurrentApp === 'function') {
      await manager.refreshCurrentApp();
      return;
    }
    if (typeof manager.reloadActiveApp === 'function') {
      await manager.reloadActiveApp();
    }
  } catch (error) {
    console.error('[tiny dev] failed to reload the current app', error);
  } finally {
    refreshing = false;
    if (refreshQueued) {
      refreshQueued = false;
      void refreshCurrentApp();
    }
  }
}

async function applyHmrUpdate(update) {
  const manager = await waitForManager();
  if (!manager || typeof manager.applyHmr !== 'function') {
    await refreshCurrentApp();
    return;
  }
  if (update?.kind === 'style') {
    const res = await manager.applyHmr(update).catch(() => ({ applied: false }));
    if (res && res.applied === true) return;
  }
  // Tier 2/3 or fallback: use state-preserving refresh (`snapshotPageState` -> reload -> `restorePageState`).
  await refreshCurrentApp();
}

async function handleCdpRequest(socket, req) {
  const manager = await waitForManager(5_000);
  if (!manager) {
    socket.send(JSON.stringify({ type: 'cdpResponse', id: req.id, error: 'debugger manager unavailable' }));
    return;
  }
  try {
    let result = {};
    if (req.method === 'DOM.getDocument') {
      const tree = await manager.inspectTree();
      result = { root: tree ?? { nodeId: 1, nodeType: 9, nodeName: '#document', children: [] } };
    } else if (req.method === 'Tracing.start') {
      result = await manager.startTrace(req.params);
    } else if (req.method === 'Tracing.end') {
      await manager.stopTrace();
      await new Promise((r) => setTimeout(r, 80));
      result = await manager.exportTrace();
    }
    socket.send(JSON.stringify({ type: 'cdpResponse', id: req.id, result }));
  } catch (error) {
    socket.send(JSON.stringify({
      type: 'cdpResponse',
      id: req.id,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

/**
 * Connect the full devtool UI to `tiny dev` over bidirectional WebSocket
 * (`/__tiny_dev/ws`), handling tiered HMR, build diagnostics, and CDP bridge calls
 * (ADR-0037 Phase 4A + 4B).
 */
export function startDevSession() {
  if (!isDevSession()) return;

  window.__tinyDevSessionReady = false;
  let retryDelayMs = 300;
  let activeSocket = null;

  const connect = () => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}${WS_PATH}`);
    activeSocket = ws;

    ws.onopen = () => {
      retryDelayMs = 300;
      window.__tinyDevSessionReady = true;
      ws.send(JSON.stringify({ type: 'hello', client: 'devtool-web' }));
    };

    ws.onclose = () => {
      if (activeSocket !== ws) return;
      window.__tinyDevSessionReady = false;
      setTimeout(connect, retryDelayMs);
      retryDelayMs = Math.min(3000, retryDelayMs * 1.5);
    };

    ws.onerror = () => {
      window.__tinyDevSessionReady = false;
    };

    ws.onmessage = (event) => {
      let payload;
      try {
        payload = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (payload?.type === 'errors') {
        showDiagnostics(payload.diagnostics);
        return;
      }
      if (payload?.type === 'hmr') {
        hideDiagnostics();
        void applyHmrUpdate(payload.update);
        return;
      }
      if (payload?.type === 'reload') {
        hideDiagnostics();
        void refreshCurrentApp();
        return;
      }
      if (payload?.type === 'cdpRequest') {
        void handleCdpRequest(ws, payload);
      }
    };
  };

  connect();
}
