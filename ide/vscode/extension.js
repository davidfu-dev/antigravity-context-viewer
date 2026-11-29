'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { formatStatusBarState } = require('./status-bar');
const { buildWebviewHtml } = require('./webview-html');

const VIEW_TYPE_SIDEBAR = 'antigravityContextViewer.sidebarView';
const VIEW_TYPE_PANEL = 'antigravityContextViewer.panel';

/**
 * 解析运行时模块目录：优先使用已打包扩展内的 ./runtime，其次回退到源码仓库根目录。
 */
function resolveRuntimeDir(baseDir = __dirname) {
  const packagedRuntime = path.join(baseDir, 'runtime');
  if (fs.existsSync(path.join(packagedRuntime, 'ide-bridge.js'))) {
    return packagedRuntime;
  }
  return path.resolve(baseDir, '..', '..');
}

function getWorkspacePath(vscodeApi) {
  const folders = vscodeApi?.workspace?.workspaceFolders;
  if (Array.isArray(folders) && folders.length > 0) {
    return folders[0]?.uri?.fsPath || null;
  }
  return null;
}

function readConfiguration(vscodeApi) {
  const cfg = vscodeApi?.workspace?.getConfiguration?.('antigravityContextViewer');
  const get = (key, fallback) => (cfg && typeof cfg.get === 'function' ? cfg.get(key, fallback) : fallback);
  const refreshIntervalMs = Math.max(2000, Number(get('refreshIntervalMs', 5000)) || 5000);
  const showStatusBar = get('showStatusBar', true) !== false;
  const defaultPanel = ['context', 'quota', 'tokens'].includes(get('defaultPanel', 'context'))
    ? get('defaultPanel', 'context')
    : 'context';
  const lowQuotaThresholdPct = Math.min(90, Math.max(1, Number(get('lowQuotaThresholdPct', 20)) || 20));
  return { refreshIntervalMs, showStatusBar, defaultPanel, lowQuotaThresholdPct };
}

function isAllowedExternalUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true;
  } catch { }
  return false;
}

/**
 * 创建 VS Code 扩展控制器（支持注入 mock vscodeApi / bridge 进行单测）。
 */
function createExtensionController(vscodeApi, options = {}) {
  const extensionDir = options.extensionDir || __dirname;
  const runtimeDir = options.runtimeDir || resolveRuntimeDir(extensionDir);
  const ideBridgeMod = options.ideBridgeModule || require(path.join(runtimeDir, 'ide-bridge.js'));
  const { createIdeBridge, IDE_BRIDGE_CAPABILITIES } = ideBridgeMod;
  const pkgVersion = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8')).version || '0.9.3';
    } catch {
      return '0.9.3';
    }
  })();

  const bridge = options.bridge || createIdeBridge({
    workspacePath: getWorkspacePath(vscodeApi),
    preferredHostKind: 'vscode'
  });

  let selectedSessionId = null;
  let lastSessionsPayload = { sessions: [], activeSessionId: null };
  let sidebarView = null;
  let editorPanel = null;
  let refreshTimer = null;
  let disposed = false;

  const statusBarItem = vscodeApi.window.createStatusBarItem(
    vscodeApi.StatusBarAlignment?.Right ?? 2,
    100
  );
  statusBarItem.command = 'antigravityContextViewer.openDashboard';

  function getActiveWebviews() {
    const list = [];
    if (sidebarView?.webview) list.push(sidebarView.webview);
    if (editorPanel?.webview) list.push(editorPanel.webview);
    return list;
  }

  function postSessionsToWebviews() {
    const msg = {
      type: 'sessions-update',
      sessions: lastSessionsPayload.sessions || [],
      activeSessionId: selectedSessionId || lastSessionsPayload.activeSessionId || null
    };
    for (const wv of getActiveWebviews()) {
      try { wv.postMessage(msg); } catch { }
    }
  }

  function renderWebviewContent(webview, viewMode = 'sidebar') {
    const nonce = crypto.randomBytes(16).toString('hex');
    const fileUri = filePath => webview.asWebviewUri(vscodeApi.Uri.file(filePath)).toString();
    const coreUri = fileUri(path.join(runtimeDir, 'meter-core.js'));
    const rendererUri = fileUri(path.join(runtimeDir, 'meter-renderer.js'));
    const bootstrapUri = fileUri(path.join(extensionDir, 'webview-bootstrap.js'));
    const cfg = readConfiguration(vscodeApi);

    webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscodeApi.Uri.file(extensionDir),
        vscodeApi.Uri.file(runtimeDir)
      ]
    };

    webview.html = buildWebviewHtml({
      cspSource: webview.cspSource || "'self'",
      coreUri,
      bootstrapUri,
      rendererUri,
      nonce,
      bootConfig: {
        version: pkgVersion,
        viewMode,
        defaultPanel: cfg.defaultPanel,
        capabilities: bridge.capabilities || IDE_BRIDGE_CAPABILITIES,
        initialSessions: lastSessionsPayload.sessions || [],
        activeSessionId: selectedSessionId || lastSessionsPayload.activeSessionId || null
      }
    });
  }

  function wireWebviewMessages(webview, disposablesTarget = []) {
    const disp = webview.onDidReceiveMessage(async msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'bridge-invoke' && msg.reqId) {
        try {
          const result = await bridge.dispatch(msg.route, msg.body || {});
          await webview.postMessage({ type: 'bridge-result', reqId: msg.reqId, result });
        } catch (err) {
          await webview.postMessage({
            type: 'bridge-result',
            reqId: msg.reqId,
            error: err?.message || String(err || 'Bridge invocation failed')
          });
        }
        return;
      }
      if (msg.type === 'select-session') {
        selectedSessionId = typeof msg.sessionId === 'string' && msg.sessionId.trim() ? msg.sessionId.trim() : null;
        postSessionsToWebviews();
        void refreshAll({ force: true });
        return;
      }
      if (msg.type === 'refresh-all') {
        void refreshAll({ force: true });
        return;
      }
      if (msg.type === 'open-in-tab') {
        openDashboardPanel(readConfiguration(vscodeApi).defaultPanel);
        return;
      }
      if (msg.type === 'open-external' && isAllowedExternalUrl(msg.url)) {
        try { await vscodeApi.env?.openExternal?.(vscodeApi.Uri.parse(msg.url)); } catch { }
      }
    });
    if (disp) disposablesTarget.push(disp);
  }

  async function refreshAll({ force = false } = {}) {
    if (disposed) return null;
    const cfg = readConfiguration(vscodeApi);
    const wsPath = getWorkspacePath(vscodeApi);
    try {
      const sessionsRes = await bridge.dispatch('/ide-sessions', {
        workspacePath: wsPath,
        sessionId: selectedSessionId || undefined
      });
      if (sessionsRes && Array.isArray(sessionsRes.sessions)) {
        lastSessionsPayload = {
          sessions: sessionsRes.sessions,
          activeSessionId: sessionsRes.activeSessionId || null
        };
        if (!selectedSessionId && sessionsRes.activeSessionId) {
          selectedSessionId = sessionsRes.activeSessionId;
        }
        postSessionsToWebviews();
      }
    } catch { }

    try {
      const summary = await bridge.dispatch('/ide-status-summary', {
        workspacePath: wsPath,
        sessionId: selectedSessionId || undefined,
        force
      });
      if (cfg.showStatusBar) {
        const sb = formatStatusBarState(summary, cfg);
        statusBarItem.text = sb.text;
        statusBarItem.tooltip = sb.tooltip;
        if (vscodeApi.ThemeColor) {
          statusBarItem.backgroundColor = sb.isWarning
            ? new vscodeApi.ThemeColor('statusBarItem.warningBackground')
            : undefined;
        }
        statusBarItem.show();
      } else {
        statusBarItem.hide();
      }
      return summary;
    } catch {
      if (cfg.showStatusBar) {
        const sb = formatStatusBarState({ connected: false }, cfg);
        statusBarItem.text = sb.text;
        statusBarItem.tooltip = sb.tooltip;
        statusBarItem.show();
      }
      return null;
    }
  }

  function openDashboardPanel(targetPanel = null) {
    const panelName = targetPanel || readConfiguration(vscodeApi).defaultPanel;
    if (editorPanel) {
      editorPanel.reveal(vscodeApi.ViewColumn?.Beside ?? 2);
      if (panelName) {
        try { editorPanel.webview.postMessage({ type: 'show-panel', panel: panelName }); } catch { }
      }
      return editorPanel;
    }
    const panelDisposables = [];
    editorPanel = vscodeApi.window.createWebviewPanel(
      VIEW_TYPE_PANEL,
      'Antigravity Context Meter',
      vscodeApi.ViewColumn?.Beside ?? 2,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    renderWebviewContent(editorPanel.webview, 'panel');
    wireWebviewMessages(editorPanel.webview, panelDisposables);
    editorPanel.onDidDispose(() => {
      for (const d of panelDisposables) {
        try { d.dispose?.(); } catch { }
      }
      editorPanel = null;
    });
    if (panelName) {
      setTimeout(() => {
        try { editorPanel?.webview?.postMessage({ type: 'show-panel', panel: panelName }); } catch { }
      }, 60);
    }
    return editorPanel;
  }

  function focusOrOpenPanel(targetPanel) {
    if (sidebarView?.webview) {
      try {
        sidebarView.show?.(true);
        sidebarView.webview.postMessage({ type: 'show-panel', panel: targetPanel });
        return;
      } catch { }
    }
    openDashboardPanel(targetPanel);
  }

  async function selectSessionViaQuickPick() {
    const sessions = lastSessionsPayload.sessions || [];
    if (sessions.length === 0) {
      await refreshAll({ force: true });
    }
    const items = (lastSessionsPayload.sessions || []).map(s => ({
      label: s.title || s.id,
      description: s.workspaceMatched ? '当前工作区' : (s.workspacePath || ''),
      detail: `ID: ${s.id} · Steps: ${s.stepCount || 0}`,
      sessionId: s.id
    }));
    if (items.length === 0) {
      vscodeApi.window.showInformationMessage?.('当前未发现可切换的 Antigravity 会话');
      return null;
    }
    const picked = await vscodeApi.window.showQuickPick?.(items, {
      placeHolder: '选择要监控的 Antigravity 会话'
    });
    if (picked?.sessionId) {
      selectedSessionId = picked.sessionId;
      postSessionsToWebviews();
      await refreshAll({ force: true });
    }
    return picked?.sessionId || null;
  }

  function resetPollingTimer() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    const { refreshIntervalMs } = readConfiguration(vscodeApi);
    refreshTimer = setInterval(() => {
      void refreshAll({ force: false });
    }, refreshIntervalMs);
    if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
  }

  function register(context) {
    const subs = context?.subscriptions || [];
    subs.push(statusBarItem);

    const provider = {
      resolveWebviewView(webviewView) {
        sidebarView = webviewView;
        renderWebviewContent(webviewView.webview, 'sidebar');
        const viewDisposables = [];
        wireWebviewMessages(webviewView.webview, viewDisposables);
        webviewView.onDidDispose?.(() => {
          for (const d of viewDisposables) {
            try { d.dispose?.(); } catch { }
          }
          if (sidebarView === webviewView) sidebarView = null;
        });
        void refreshAll({ force: false });
      }
    };

    if (vscodeApi.window.registerWebviewViewProvider) {
      subs.push(vscodeApi.window.registerWebviewViewProvider(VIEW_TYPE_SIDEBAR, provider, {
        webviewOptions: { retainContextWhenHidden: true }
      }));
    }

    const regCmd = (id, fn) => {
      if (vscodeApi.commands?.registerCommand) {
        subs.push(vscodeApi.commands.registerCommand(id, fn));
      }
    };
    regCmd('antigravityContextViewer.openDashboard', () => openDashboardPanel(readConfiguration(vscodeApi).defaultPanel));
    regCmd('antigravityContextViewer.openQuota', () => focusOrOpenPanel('quota'));
    regCmd('antigravityContextViewer.openTokens', () => focusOrOpenPanel('tokens'));
    regCmd('antigravityContextViewer.refresh', async () => {
      await refreshAll({ force: true });
      for (const wv of getActiveWebviews()) {
        try { wv.postMessage({ type: 'refresh' }); } catch { }
      }
    });
    regCmd('antigravityContextViewer.selectSession', () => selectSessionViaQuickPick());

    if (vscodeApi.workspace?.onDidChangeConfiguration) {
      subs.push(vscodeApi.workspace.onDidChangeConfiguration(ev => {
        if (ev?.affectsConfiguration?.('antigravityContextViewer')) {
          resetPollingTimer();
          void refreshAll({ force: false });
        }
      }));
    }

    resetPollingTimer();
    void refreshAll({ force: false });
  }

  function dispose() {
    disposed = true;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    try { statusBarItem.dispose?.(); } catch { }
    try { editorPanel?.dispose?.(); } catch { }
    try { bridge.dispose?.(); } catch { }
  }

  return {
    bridge,
    statusBarItem,
    register,
    refreshAll,
    openDashboardPanel,
    focusOrOpenPanel,
    selectSessionViaQuickPick,
    dispose,
    getStateForTest: () => ({
      selectedSessionId,
      sessionsCount: lastSessionsPayload.sessions?.length || 0,
      hasSidebarView: Boolean(sidebarView),
      hasEditorPanel: Boolean(editorPanel)
    })
  };
}

let activeController = null;

function activate(context) {
  const vscode = require('vscode');
  activeController = createExtensionController(vscode);
  activeController.register(context);
  context?.subscriptions?.push({
    dispose: () => {
      activeController?.dispose?.();
      activeController = null;
    }
  });
  return activeController;
}

function deactivate() {
  activeController?.dispose?.();
  activeController = null;
}

module.exports = {
  VIEW_TYPE_SIDEBAR,
  VIEW_TYPE_PANEL,
  resolveRuntimeDir,
  isAllowedExternalUrl,
  createExtensionController,
  activate,
  deactivate
};
