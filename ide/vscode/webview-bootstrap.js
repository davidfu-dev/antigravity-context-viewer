(function () {
  'use strict';

  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  let bootConfig = {};
  try {
    const raw = document.getElementById('ag-ide-boot-config')?.textContent || '{}';
    bootConfig = JSON.parse(raw);
  } catch { }

  let currentSessionId = typeof bootConfig.activeSessionId === 'string' ? bootConfig.activeSessionId : null;
  let pinnedSessionId = typeof bootConfig.pinnedSessionId === 'string' && bootConfig.pinnedSessionId.trim()
    ? bootConfig.pinnedSessionId.trim()
    : null;
  let currentSessions = Array.isArray(bootConfig.initialSessions) ? bootConfig.initialSessions : [];
  let pendingReqSeq = 0;
  const pendingRequests = new Map();
  let initialPanelOpened = false;

  const EMBED_STYLE_CSS = `
    :host {
      position: relative !important;
      display: flex !important;
      align-items: center !important;
      justify-content: flex-start !important;
      gap: 4px !important;
      width: 100% !important;
      height: 36px !important;
      padding: 0 8px !important;
      margin: 0 !important;
      border-bottom: 1px solid var(--ag-divider, rgba(255, 255, 255, 0.08));
      box-sizing: border-box !important;
      overflow-x: auto !important;
      overflow-y: hidden !important;
    }
    #panel,
    #panel-tokens,
    #panel-tokens.cost-compact-view,
    #panel-tokens.requests-wide-view,
    #panel-quota {
      position: fixed !important;
      top: 72px !important;
      left: 0 !important;
      right: 0 !important;
      bottom: 0 !important;
      width: 100% !important;
      max-width: 100% !important;
      min-width: 0 !important;
      height: auto !important;
      max-height: none !important;
      margin: 0 !important;
      border-radius: 0 !important;
      border-left: none !important;
      border-right: none !important;
      border-bottom: none !important;
      box-shadow: none !important;
      overflow-y: auto !important;
      overflow-x: hidden !important;
      transform: none !important;
    }
    #close,
    #close-tokens,
    #close-quota,
    #badge-dock-wake,
    #btn-dock-page-back {
      display: none !important;
    }
    .switch-pill-btn:disabled {
      opacity: 0.42 !important;
      cursor: not-allowed !important;
    }
  `;

  function postToHost(msg) {
    if (vscode && typeof vscode.postMessage === 'function') {
      vscode.postMessage(msg);
    }
  }

  function renderSessionOptions() {
    const sel = document.getElementById('ag-ide-session-select');
    if (!sel) return;
    sel.textContent = '';
    if (!Array.isArray(currentSessions) || currentSessions.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '未检测到活跃会话（等待 Antigravity 连接）';
      sel.appendChild(opt);
      return;
    }
    const activeSess = currentSessions.find(s => s && s.id === currentSessionId) || currentSessions[0] || null;
    const activeTitle = activeSess?.title || (activeSess?.id ? `Session ${String(activeSess.id).slice(0, 8)}` : '当前会话');
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = `自动跟踪（${activeTitle}）`;
    autoOpt.selected = !pinnedSessionId;
    sel.appendChild(autoOpt);

    for (const sess of currentSessions) {
      const opt = document.createElement('option');
      opt.value = sess.id || '';
      const prefix = sess.workspaceMatched ? '★ ' : '';
      const title = sess.title || `Session ${String(sess.id || '').slice(0, 8)}`;
      opt.textContent = `${prefix}${title}`;
      if (pinnedSessionId && sess.id === pinnedSessionId) {
        opt.selected = true;
      }
      sel.appendChild(opt);
    }
  }

  function isLightVsCodeTheme() {
    const cls = document.body?.classList;
    return Boolean(cls && (cls.contains('vscode-light') || cls.contains('vscode-high-contrast-light')));
  }

  function syncThemeToMeterHost(host) {
    if (!host) return;
    const isLight = isLightVsCodeTheme();
    try {
      host.setAttribute('data-theme', isLight ? 'light' : 'dark');
    } catch { }
  }

  function openMeterPanel(target) {
    const cleanTarget = ['context', 'quota', 'tokens'].includes(target) ? target : 'context';
    if (typeof globalThis.__AGContextMeter?.showPanel === 'function') {
      try {
        globalThis.__AGContextMeter.showPanel(cleanTarget);
        return true;
      } catch { }
    }
    const host = document.getElementById('ag-context-meter');
    const root = host?.shadowRoot;
    if (!root) return false;
    const btnId = cleanTarget === 'quota'
      ? 'badge-quota'
      : (cleanTarget === 'tokens' ? 'badge-tokens' : 'badge');
    const panelId = cleanTarget === 'quota'
      ? 'panel-quota'
      : (cleanTarget === 'tokens' ? 'panel-tokens' : 'panel');
    const panelNode = root.getElementById(panelId);
    const btnNode = root.getElementById(btnId);
    if (panelNode && panelNode.hidden !== false && btnNode && typeof btnNode.click === 'function') {
      btnNode.click();
      return true;
    }
    return Boolean(panelNode && panelNode.hidden === false);
  }

  function ensurePanelVisible(target) {
    const host = document.getElementById('ag-context-meter');
    const root = host?.shadowRoot;
    if (!root) return false;
    const anyOpen = ['panel', 'panel-tokens', 'panel-quota'].some(id => {
      const node = root.getElementById(id);
      return Boolean(node && node.hidden === false);
    });
    if (!anyOpen) {
      return openMeterPanel(target || bootConfig.defaultPanel || 'context');
    }
    return true;
  }

  function applyHostEmbedSetup() {
    const host = document.getElementById('ag-context-meter');
    const mount = document.getElementById('ag-ide-mount');
    if (!host) return false;
    if (mount && host.parentElement !== mount) {
      try { mount.appendChild(host); } catch { }
    }
    syncThemeToMeterHost(host);
    const root = host.shadowRoot;
    if (root && !root.getElementById('ag-ide-embed-style')) {
      const styleEl = document.createElement('style');
      styleEl.id = 'ag-ide-embed-style';
      styleEl.textContent = EMBED_STYLE_CSS;
      root.appendChild(styleEl);
    }
    if (!initialPanelOpened && root) {
      initialPanelOpened = true;
      const targetPanel = bootConfig.defaultPanel || 'context';
      setTimeout(() => {
        ensurePanelVisible(targetPanel);
      }, 40);
      setTimeout(() => {
        ensurePanelVisible(targetPanel);
      }, 260);
    }
    return true;
  }

  window.__AGContextMeterHostTransport = {
    backendSource: 'ide-bridge',
    version: String(bootConfig.version || '0.9.3'),
    capabilities: bootConfig.capabilities || {},
    getActiveRoute() {
      if (!currentSessionId) return null;
      return { activeId: currentSessionId, panes: [currentSessionId] };
    },
    invoke(route, body, opts) {
      return new Promise((resolve, reject) => {
        if (opts?.signal?.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          return reject(err);
        }
        const reqId = `req_${++pendingReqSeq}_${Date.now()}`;
        let settled = false;
        const timeoutMs = route === '/accounts-action' ? 130000 : 30000;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          pendingRequests.delete(reqId);
          reject(new Error(`Bridge timeout for ${route}`));
        }, timeoutMs);

        const cleanup = () => {
          clearTimeout(timer);
          pendingRequests.delete(reqId);
        };

        if (opts?.signal && typeof opts.signal.addEventListener === 'function') {
          opts.signal.addEventListener('abort', () => {
            if (settled) return;
            settled = true;
            cleanup();
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        }

        pendingRequests.set(reqId, {
          resolve: val => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(val);
          },
          reject: err => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          }
        });

        postToHost({
          type: 'bridge-invoke',
          reqId,
          route,
          body: body || {}
        });
      });
    }
  };

  window.addEventListener('message', event => {
    const msg = event?.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'bridge-result' && msg.reqId) {
      const pending = pendingRequests.get(msg.reqId);
      if (!pending) return;
      if (msg.error) pending.reject(new Error(msg.error));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.type === 'sessions-update') {
      if (Array.isArray(msg.sessions)) currentSessions = msg.sessions;
      if (msg.pinnedSessionId !== undefined) pinnedSessionId = msg.pinnedSessionId || null;
      if (msg.activeSessionId !== undefined) currentSessionId = msg.activeSessionId || null;
      renderSessionOptions();
      try { globalThis.__AGContextMeter?.tick?.(); } catch { }
      return;
    }
    if (msg.type === 'show-panel' && msg.panel) {
      openMeterPanel(msg.panel);
      return;
    }
    if (msg.type === 'ensure-panel') {
      ensurePanelVisible(msg.panel);
      return;
    }
    if (msg.type === 'refresh') {
      try { void globalThis.__AGContextMeter?.refreshQuotaForTest?.(true); } catch { }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) ensurePanelVisible();
  });

  document.addEventListener('DOMContentLoaded', () => {
    renderSessionOptions();
    document.getElementById('ag-ide-session-bar')?.addEventListener('click', ev => {
      ev.stopPropagation();
    });
    const sel = document.getElementById('ag-ide-session-select');
    sel?.addEventListener('change', () => {
      const nextPinned = sel.value || null;
      pinnedSessionId = nextPinned;
      if (nextPinned) {
        currentSessionId = nextPinned;
      }
      postToHost({ type: 'select-session', sessionId: nextPinned });
    });
    document.getElementById('ag-ide-btn-refresh')?.addEventListener('click', () => {
      postToHost({ type: 'refresh-all' });
      try { void globalThis.__AGContextMeter?.refreshQuotaForTest?.(true); } catch { }
    });
    const tabBtn = document.getElementById('ag-ide-btn-tab');
    if (bootConfig.viewMode === 'panel' && tabBtn) {
      tabBtn.hidden = true;
    } else {
      tabBtn?.addEventListener('click', () => {
        postToHost({ type: 'open-in-tab' });
      });
    }

    if (!applyHostEmbedSetup()) {
      const obs = new MutationObserver(() => {
        if (applyHostEmbedSetup()) {
          // Keep observer only for theme updates on body
        }
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    } else {
      const themeObs = new MutationObserver(() => syncThemeToMeterHost(document.getElementById('ag-context-meter')));
      themeObs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
  });
})();
