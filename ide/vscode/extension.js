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

function formatAccountQuotaDetail(acc) {
  const names = {
    shared_gemini_main: 'Gemini',
    shared_3p_pool: 'Claude/3P'
  };
  const parts = [];
  for (const p of (acc?.quotaSnapshot?.pools || [])) {
    if (!p || p.noPermission || !names[p.poolKey]) continue;
    const buckets = Array.isArray(p.buckets) ? p.buckets.filter(Boolean) : [];
    const b5h = buckets.find(b => b.windowKey === '5h' || b.windowShort === '5h');
    const b7d = buckets.find(b => b.windowKey === 'weekly' || b.windowShort === '7d');
    const fmt = b => {
      if (!b) return '';
      if (b.percentText && b.percentText !== '未知') return b.percentText;
      if (b.remainingFraction != null && Number.isFinite(Number(b.remainingFraction))) {
        return `${Math.round(Number(b.remainingFraction) * 100)}%`;
      }
      return '';
    };
    const s5 = fmt(b5h);
    const s7 = fmt(b7d);
    if (s5 && s7) parts.push(`${names[p.poolKey]}: 5h ${s5} / 7d ${s7}`);
    else if (s5 || s7) parts.push(`${names[p.poolKey]}: ${s5 || s7}`);
    else if (p.percentText && p.percentText !== '未知') parts.push(`${names[p.poolKey]}: ${p.percentText}`);
  }
  return parts.join(' | ');
}

function formatAccountLoginMode(acc) {
  if (!acc?.hasRefreshToken) return '宿主探测 · 无凭据';
  if (acc.authInvalid) return '需重登授权';
  if (acc.source === 'oauth_login') return 'OAuth 授权';
  return '已导入凭据';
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
  const reloadDelayMs = Number.isFinite(Number(options.reloadDelayMs))
    ? Math.max(0, Number(options.reloadDelayMs))
    : 0;

  const openExternalUrl = async (rawUrl) => {
    if (!isAllowedExternalUrl(rawUrl)) return false;
    try {
      return Boolean(await vscodeApi.env?.openExternal?.(vscodeApi.Uri.parse(rawUrl)));
    } catch {
      return false;
    }
  };

  const confirmAccountSwitch = async ({ email, activeEmail }) => {
    const activeNote = activeEmail ? `（当前账号: ${activeEmail}）` : '';
    const message = `确认切换到账号 ${email} 并重载当前 VS Code 窗口？${activeNote}\n切换会更新本机共享的 Antigravity 凭据（影响本机其他窗口），请确认当前对话已停止生成。`;
    const picked = await vscodeApi.window?.showWarningMessage?.(
      message,
      { modal: true },
      '切换并重载窗口'
    );
    return picked === '切换并重载窗口';
  };

  const restartHost = async () => {
    if (typeof vscodeApi.commands?.executeCommand !== 'function') {
      return { ok: false, supported: false, error: '无法调用 VS Code 窗口重载命令' };
    }
    if (reloadDelayMs > 0) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, reloadDelayMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
    }
    try {
      await vscodeApi.commands.executeCommand('workbench.action.reloadWindow');
      return { ok: true, supported: true };
    } catch (err) {
      return {
        ok: false,
        supported: true,
        error: `VS Code 窗口重载失败: ${err?.message || String(err || '未知错误')}`
      };
    }
  };

  const bridge = options.bridge || createIdeBridge({
    workspacePath: getWorkspacePath(vscodeApi),
    preferredHostKind: 'vscode',
    openExternal: openExternalUrl,
    confirmAccountSwitch,
    restartHost
  });

  let pinnedSessionId = null;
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

  function getEffectiveSessionId() {
    return pinnedSessionId || lastSessionsPayload.activeSessionId || null;
  }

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
      activeSessionId: getEffectiveSessionId(),
      pinnedSessionId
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
        activeSessionId: getEffectiveSessionId(),
        pinnedSessionId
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
        pinnedSessionId = typeof msg.sessionId === 'string' && msg.sessionId.trim() ? msg.sessionId.trim() : null;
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
        sessionId: pinnedSessionId || undefined
      });
      if (sessionsRes && Array.isArray(sessionsRes.sessions)) {
        lastSessionsPayload = {
          sessions: sessionsRes.sessions,
          activeSessionId: sessionsRes.activeSessionId || null
        };
        postSessionsToWebviews();
      }
    } catch { }

    try {
      const summary = await bridge.dispatch('/ide-status-summary', {
        workspacePath: wsPath,
        sessionId: pinnedSessionId || undefined,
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
    items.push({
      label: '$(sync) 自动跟踪当前活跃会话',
      description: pinnedSessionId ? '解除手动锁定' : '当前已启用',
      detail: '随当前工作区最新活跃对话自动切换',
      sessionId: null,
      isAutoTrack: true
    });
    const picked = await vscodeApi.window.showQuickPick?.(items, {
      placeHolder: '选择要监控的 Antigravity 会话'
    });
    if (picked?.isAutoTrack) {
      pinnedSessionId = null;
      postSessionsToWebviews();
      await refreshAll({ force: true });
      return null;
    }
    if (picked?.sessionId) {
      pinnedSessionId = picked.sessionId;
      postSessionsToWebviews();
      await refreshAll({ force: true });
    }
    return picked?.sessionId || null;
  }

  async function switchAccountViaQuickPick() {
    const overview = await bridge.dispatch('/accounts-overview', {});
    const accounts = Array.isArray(overview?.accounts) ? overview.accounts : [];
    if (accounts.length === 0) {
      vscodeApi.window?.showInformationMessage?.('当前未登记可切换的账号，请在 Context Meter 面板中点击“+ 登录添加”或“导入当前”');
      return null;
    }
    const items = accounts.map(acc => {
      const descParts = [];
      if (acc.isActive) descParts.push('当前');
      descParts.push(formatAccountLoginMode(acc));
      if (acc.tierName || acc.tierId) descParts.push(acc.tierName || acc.tierId);
      return {
        label: acc.maskedEmail || acc.email,
        description: descParts.join(' · '),
        detail: formatAccountQuotaDetail(acc) || acc.email,
        email: acc.email,
        isActive: Boolean(acc.isActive),
        hasRefreshToken: Boolean(acc.hasRefreshToken),
        authInvalid: Boolean(acc.authInvalid)
      };
    });
    const picked = await vscodeApi.window?.showQuickPick?.(items, {
      placeHolder: '选择要切换的 Antigravity 账号（确认后将写入凭据并重载当前窗口）'
    });
    if (!picked?.email) return null;
    if (picked.isActive) {
      vscodeApi.window?.showInformationMessage?.('该账号已是当前活跃账号');
      return null;
    }
    if (!picked.hasRefreshToken || picked.authInvalid) {
      const actionPick = await vscodeApi.window?.showWarningMessage?.(
        `账号 ${picked.label} 缺少有效的 OAuth 凭据，无法直接切换。请先完成一次 Google 登录授权以保存凭据。`,
        { modal: true },
        '去登录授权'
      );
      if (actionPick === '去登录授权') {
        return await bridge.dispatch('/accounts-action', { action: 'oauth_login' });
      }
      return { ok: false, cancelled: true, reason: 'missing_refresh_token' };
    }
    const res = await bridge.dispatch('/accounts-action', {
      action: 'switch',
      email: picked.email
    });
    if (res?.ok === false && !res.cancelled && res.error) {
      vscodeApi.window?.showErrorMessage?.(res.error);
    }
    return res;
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
        if (typeof webviewView.onDidChangeVisibility === 'function') {
          const visDisp = webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) {
              try {
                webviewView.webview.postMessage({
                  type: 'ensure-panel',
                  panel: readConfiguration(vscodeApi).defaultPanel
                });
              } catch { }
              void refreshAll({ force: false });
            }
          });
          if (visDisp) viewDisposables.push(visDisp);
        }
        webviewView.onDidDispose?.(() => {
          for (const d of viewDisposables) {
            try { d.dispose?.(); } catch { }
          }
          if (sidebarView === webviewView) sidebarView = null;
        });
        const initTimer = setTimeout(() => {
          if (disposed || sidebarView !== webviewView) return;
          try {
            webviewView.webview.postMessage({
              type: 'show-panel',
              panel: readConfiguration(vscodeApi).defaultPanel
            });
          } catch { }
        }, 60);
        if (typeof initTimer.unref === 'function') initTimer.unref();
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
    regCmd('antigravityContextViewer.switchAccount', () => switchAccountViaQuickPick());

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
    switchAccountViaQuickPick,
    dispose,
    getStateForTest: () => ({
      selectedSessionId: pinnedSessionId,
      pinnedSessionId,
      activeSessionId: getEffectiveSessionId(),
      isSessionPinned: Boolean(pinnedSessionId),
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
