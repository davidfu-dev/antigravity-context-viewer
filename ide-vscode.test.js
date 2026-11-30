'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { formatCompactTokens, formatStatusBarState } = require('./ide/vscode/status-bar');
const { buildWebviewHtml, serializeBootConfigJson } = require('./ide/vscode/webview-html');
const {
  VIEW_TYPE_SIDEBAR,
  VIEW_TYPE_PANEL,
  resolveRuntimeDir,
  isAllowedExternalUrl,
  createExtensionController
} = require('./ide/vscode/extension');
const { buildVsix } = require('./scripts/build-vscode');

test('status-bar: formatCompactTokens 与 formatStatusBarState 覆盖断连、正常与低额度/高上下文告警', () => {
  assert.equal(formatCompactTokens(null), '--');
  assert.equal(formatCompactTokens(850), '850');
  assert.equal(formatCompactTokens(624942), '625K');
  assert.equal(formatCompactTokens(1250000), '1.3M');

  const off = formatStatusBarState({ connected: false });
  assert.equal(off.isWarning, false);
  assert.match(off.text, /未连接/);

  const okState = formatStatusBarState({
    connected: true,
    sessionTitle: 'Repo Work',
    modelLabel: 'Gemini 4 Hydrogen (High)',
    usedTokens: 120000,
    limitTokens: 1000000,
    usagePct: 12,
    quotaSummary: '62%',
    lowestQuotaPct: 62,
    lowQuotaWarning: false,
    backendVersion: '0.9.3',
    pools: [{ title: 'Gemini Models', percentText: '62%', windowShort: '7d', countdownText: '4天' }]
  }, { lowQuotaThresholdPct: 20 });
  assert.equal(okState.isWarning, false);
  assert.match(okState.text, /^\$\(pulse\) AGY: 120K \(12%\) · 62%$/);
  assert.match(okState.tooltip, /Gemini Models: 62%/);

  const lowQuota = formatStatusBarState({
    connected: true,
    usedTokens: 50000,
    limitTokens: 1000000,
    usagePct: 5,
    quotaSummary: '15% (5h)',
    lowestQuotaPct: 15,
    lowQuotaWarning: false
  }, { lowQuotaThresholdPct: 20 });
  assert.equal(lowQuota.isWarning, true);
  assert.match(lowQuota.text, /^\$\(warning\)/);

  const highCtx = formatStatusBarState({
    connected: true,
    usedTokens: 900000,
    limitTokens: 1000000,
    usagePct: 90,
    quotaSummary: '80%',
    lowestQuotaPct: 80
  }, { lowQuotaThresholdPct: 20 });
  assert.equal(highCtx.isWarning, true);
});

test('webview-html: 生成严格 CSP、转义闭合 script 标签并映射 VS Code 主题变量', () => {
  const escaped = serializeBootConfigJson({ note: '</script><script>alert(1)</script>' });
  assert.equal(escaped.includes('</script>'), false);
  assert.ok(escaped.includes('\\u003c/script\\u003e'));

  const html = buildWebviewHtml({
    cspSource: 'vscode-webview://test-origin',
    coreUri: 'vscode-webview://test-origin/core.js',
    bootstrapUri: 'vscode-webview://test-origin/bootstrap.js',
    rendererUri: 'vscode-webview://test-origin/renderer.js',
    nonce: 'abc123nonce',
    bootConfig: { activeSessionId: '11111111-1111-1111-1111-111111111111', payload: '</script>' }
  });

  assert.match(html, /script-src 'nonce-abc123nonce' vscode-webview:\/\/test-origin/);
  assert.match(html, /--vscode-sideBar-background/);
  assert.equal(html.indexOf('core.js') < html.indexOf('bootstrap.js'), true);
  assert.equal(html.indexOf('bootstrap.js') < html.indexOf('renderer.js'), true);
  assert.equal(html.includes('</script><script>alert'), false);
});

test('extension controller: 注册命令与视图、处理 bridge-invoke、状态栏刷新、QuickPick 选会话及干净销毁', async () => {
  const registeredCommands = new Map();
  let registeredProvider = null;
  const createdPanels = [];
  const statusBarItem = {
    text: '',
    tooltip: '',
    command: '',
    backgroundColor: undefined,
    shown: false,
    disposed: false,
    show() { this.shown = true; },
    hide() { this.shown = false; },
    dispose() { this.disposed = true; }
  };

  const makeMockWebview = () => {
    const posted = [];
    let msgHandler = null;
    return {
      cspSource: 'vscode-webview://unit-test',
      options: null,
      html: '',
      posted,
      asWebviewUri: uri => ({ toString: () => `vscode-webview://unit-test/${path.basename(uri.fsPath)}` }),
      postMessage: async (msg) => { posted.push(msg); return true; },
      onDidReceiveMessage: fn => { msgHandler = fn; return { dispose() {} }; },
      triggerMessage: async msg => { if (msgHandler) await msgHandler(msg); }
    };
  };

  const mockVscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: 1, Beside: 2 },
    ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
    Uri: {
      file: p => ({ fsPath: p, toString: () => `file://${p}` }),
      parse: u => ({ toString: () => u })
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: 'C:\\Work\\MyApp' } }],
      getConfiguration: () => ({
        get: (k, def) => ({
          refreshIntervalMs: 60000,
          showStatusBar: true,
          defaultPanel: 'context',
          lowQuotaThresholdPct: 20
        }[k] ?? def)
      }),
      onDidChangeConfiguration: () => ({ dispose() {} })
    },
    window: {
      createStatusBarItem: () => statusBarItem,
      registerWebviewViewProvider: (viewId, provider) => {
        assert.equal(viewId, VIEW_TYPE_SIDEBAR);
        registeredProvider = provider;
        return { dispose() {} };
      },
      createWebviewPanel: (viewType, title) => {
        assert.equal(viewType, VIEW_TYPE_PANEL);
        const wv = makeMockWebview();
        let disposeHandler = null;
        const panel = {
          title,
          webview: wv,
          revealed: false,
          reveal() { this.revealed = true; },
          onDidDispose: fn => { disposeHandler = fn; },
          dispose() { disposeHandler?.(); }
        };
        createdPanels.push(panel);
        return panel;
      },
      showQuickPick: async items => items[1] || items[0] || null,
      showInformationMessage: () => {}
    },
    commands: {
      registerCommand: (id, fn) => {
        registeredCommands.set(id, fn);
        return { dispose() {} };
      }
    }
  };

  const sess1 = '11111111-1111-1111-1111-111111111111';
  const sess2 = '22222222-2222-2222-2222-222222222222';
  let bridgeDisposed = false;
  const mockBridge = {
    capabilities: { embedMode: 'ide-panel', nativeSettings: false },
    async dispatch(route, body) {
      if (route === '/ide-sessions') {
        return {
          ok: true,
          connected: true,
          activeSessionId: sess1,
          sessions: [
            { id: sess1, title: 'Chat One', workspaceMatched: true, stepCount: 10 },
            { id: sess2, title: 'Chat Two', workspaceMatched: false, stepCount: 4 }
          ]
        };
      }
      if (route === '/ide-status-summary') {
        return {
          ok: true,
          connected: true,
          activeSessionId: body?.sessionId || sess1,
          sessionTitle: 'Chat One',
          modelLabel: 'Gemini 4 Hydrogen (High)',
          usedTokens: 200000,
          limitTokens: 1000000,
          usagePct: 20,
          quotaSummary: '62%',
          lowestQuotaPct: 62,
          lowQuotaWarning: false,
          backendVersion: '0.9.3'
        };
      }
      if (route === '/runtime-info') {
        return { ok: true, backendSource: 'ide-bridge', backendVersion: '0.9.3' };
      }
      return { ok: true };
    },
    dispose() { bridgeDisposed = true; }
  };

  const context = { subscriptions: [] };
  const ctrl = createExtensionController(mockVscode, { bridge: mockBridge });
  ctrl.register(context);

  await ctrl.refreshAll({ force: true });
  assert.equal(statusBarItem.shown, true);
  assert.match(statusBarItem.text, /200K \(20%\) · 62%/);

  for (const cmd of [
    'antigravityContextViewer.openDashboard',
    'antigravityContextViewer.openQuota',
    'antigravityContextViewer.openTokens',
    'antigravityContextViewer.refresh',
    'antigravityContextViewer.selectSession',
    'antigravityContextViewer.switchAccount'
  ]) {
    assert.equal(registeredCommands.has(cmd), true, `应注册命令 ${cmd}`);
  }

  // 解析侧边栏 WebviewView 并模拟前端 bridge-invoke 与可见性恢复
  const sidebarWv = makeMockWebview();
  let visibilityHandler = null;
  const mockWebviewView = {
    visible: true,
    webview: sidebarWv,
    onDidChangeVisibility: fn => { visibilityHandler = fn; return { dispose() {} }; },
    onDidDispose() {}
  };
  registeredProvider.resolveWebviewView(mockWebviewView);
  assert.match(sidebarWv.html, /ag-ide-boot-config/);
  await sidebarWv.triggerMessage({ type: 'bridge-invoke', reqId: 'r1', route: '/runtime-info', body: {} });
  const r1 = sidebarWv.posted.find(m => m.type === 'bridge-result' && m.reqId === 'r1');
  assert.equal(r1?.result?.ok, true);
  assert.equal(r1?.result?.backendSource, 'ide-bridge');
  visibilityHandler?.();
  const ensureMsg = sidebarWv.posted.find(m => m.type === 'ensure-panel' && m.panel === 'context');
  assert.ok(ensureMsg, '侧边栏可见性恢复时应推送 ensure-panel');

  // QuickPick 切换会话
  const pickedId = await registeredCommands.get('antigravityContextViewer.selectSession')();
  assert.equal(pickedId, sess2);
  assert.equal(ctrl.getStateForTest().selectedSessionId, sess2);

  // 打开编辑器标签页 WebviewPanel（二次调用复用同一面板）
  registeredCommands.get('antigravityContextViewer.openDashboard')();
  assert.equal(createdPanels.length, 1);
  registeredCommands.get('antigravityContextViewer.openDashboard')();
  assert.equal(createdPanels.length, 1);
  assert.equal(createdPanels[0].revealed, true);

  assert.equal(isAllowedExternalUrl('https://github.com/elviscjn-cjn/antigravity-context-viewer'), true);
  assert.equal(isAllowedExternalUrl('http://127.0.0.1:56780/'), true);
  assert.equal(isAllowedExternalUrl('file:///C:/Windows/System32/calc.exe'), false);

  ctrl.dispose();
  assert.equal(statusBarItem.disposed, true);
  assert.equal(bridgeDisposed, true);
});

test('extension controller: 接线 OAuth openExternal、切号弹窗取消/确认并重载窗口及 QuickPick 切号', async () => {
  const realBridgeMod = require('./ide-bridge');
  const registeredCommands = new Map();
  const executedCommands = [];
  const openedExternalUris = [];
  let warningPick = undefined;
  let capturedDispatchOpts = null;
  let capturedQuickPickItems = [];

  const mockVscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: 1, Beside: 2 },
    Uri: {
      file: p => ({ fsPath: p, toString: () => `file://${p}` }),
      parse: u => ({ toString: () => u })
    },
    env: {
      openExternal: async uri => {
        openedExternalUris.push(uri.toString());
        return true;
      }
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: 'C:\\Work\\MyApp' } }],
      getConfiguration: () => ({ get: (_k, def) => def }),
      onDidChangeConfiguration: () => ({ dispose() {} })
    },
    window: {
      createStatusBarItem: () => ({
        text: '', tooltip: '', command: '', backgroundColor: undefined,
        show() {}, hide() {}, dispose() {}
      }),
      registerWebviewViewProvider: () => ({ dispose() {} }),
      showWarningMessage: async (msg, opts, btn) => {
        assert.equal(opts?.modal, true);
        if (btn === '去登录授权') {
          assert.match(msg, /缺少有效的 OAuth 凭据/);
          return warningPick;
        }
        assert.equal(btn, '切换并重载窗口');
        return warningPick;
      },
      showQuickPick: async items => {
        capturedQuickPickItems = items;
        return items.find(i => !i.isActive) || null;
      },
      showInformationMessage: () => {},
      showErrorMessage: () => {}
    },
    commands: {
      registerCommand: (id, fn) => {
        registeredCommands.set(id, fn);
        return { dispose() {} };
      },
      executeCommand: async cmd => {
        executedCommands.push(cmd);
        return true;
      }
    }
  };

  const overview = {
    activeAccountEmail: 'a@example.com',
    accounts: [
      {
        email: 'a@example.com',
        maskedEmail: 'a***@example.com',
        isActive: true,
        hasRefreshToken: true,
        source: 'client_import',
        tierName: 'Google AI Pro',
        quotaSnapshot: {
          pools: [{
            poolKey: 'shared_gemini_main',
            buckets: [{ windowKey: '5h', percentText: '50%' }]
          }]
        }
      },
      {
        email: 'b@example.com',
        maskedEmail: 'b***@example.com',
        isActive: false,
        hasRefreshToken: true,
        source: 'oauth_login',
        tierName: 'g1-pro-tier',
        quotaSnapshot: {
          pools: [{
            poolKey: 'shared_gemini_main',
            buckets: [{ windowKey: '5h', percentText: '100%' }]
          }]
        }
      }
    ]
  };

  const mockMgr = {
    detectCurrentActiveAccount: async () => ({ email: 'a@example.com' }),
    getOverviewState: () => overview
  };

  const ctrl = createExtensionController(mockVscode, {
    reloadDelayMs: 0,
    ideBridgeModule: {
      IDE_BRIDGE_CAPABILITIES: realBridgeMod.IDE_BRIDGE_CAPABILITIES,
      createIdeBridge: opts => realBridgeMod.createIdeBridge({
        ...opts,
        discoverLiveDaemonHubs: () => [],
        getSharedAccountsManager: () => mockMgr,
        dispatchAccountsAction: async (mgr, payload, actionOpts) => {
          capturedDispatchOpts = { payload, actionOpts };
          if (payload.action === 'oauth_login') {
            await actionOpts.openExternal?.('https://accounts.google.com/o/oauth2/auth?x=1');
            await actionOpts.openExternal?.('file:///C:/Windows/System32/calc.exe');
            return { ok: true, overview: mgr.getOverviewState() };
          }
          if (payload.action === 'switch') {
            await actionOpts.restartClient?.();
            return { ok: true, restartPending: true, overview: mgr.getOverviewState() };
          }
          return { ok: true, overview: mgr.getOverviewState() };
        }
      })
    }
  });

  ctrl.register({ subscriptions: [] });

  // 1. OAuth login 放行 https:// 并拦截危险 scheme
  const oauthRes = await ctrl.bridge.dispatch('/accounts-action', { action: 'oauth_login' });
  assert.equal(oauthRes.ok, true);
  assert.deepEqual(openedExternalUris, ['https://accounts.google.com/o/oauth2/auth?x=1']);

  // 2. 切号弹窗点取消：不调用 dispatchAccountsAction，也不触发 reloadWindow
  capturedDispatchOpts = null;
  warningPick = undefined;
  const cancelledRes = await ctrl.bridge.dispatch('/accounts-action', { action: 'switch', email: 'b@example.com' });
  assert.equal(cancelledRes.ok, false);
  assert.equal(cancelledRes.cancelled, true);
  assert.equal(capturedDispatchOpts, null);
  assert.deepEqual(executedCommands, []);

  // 3. 通过 QuickPick 命令切号并确认弹窗：触发 requiresClientRestart 与 workbench.action.reloadWindow
  warningPick = '切换并重载窗口';
  const switchedRes = await registeredCommands.get('antigravityContextViewer.switchAccount')();
  assert.equal(switchedRes.ok, true);
  assert.equal(switchedRes.restartPending, true);
  assert.equal(capturedDispatchOpts.payload.action, 'switch');
  assert.equal(capturedDispatchOpts.payload.email, 'b@example.com');
  assert.equal(capturedDispatchOpts.actionOpts.requiresClientRestart, true);
  assert.deepEqual(executedCommands, ['workbench.action.reloadWindow']);
  assert.match(capturedQuickPickItems[0].description, /已导入凭据/);
  assert.match(capturedQuickPickItems[1].description, /OAuth 授权/);

  // 4. 目标账号缺少 refreshToken 时：弹窗引导点击「去登录授权」触发 oauth_login
  overview.accounts[1].hasRefreshToken = false;
  capturedDispatchOpts = null;
  warningPick = '去登录授权';
  const reauthRes = await registeredCommands.get('antigravityContextViewer.switchAccount')();
  assert.equal(reauthRes.ok, true);
  assert.equal(capturedDispatchOpts.payload.action, 'oauth_login');
  assert.match(capturedQuickPickItems[1].description, /宿主探测 · 无凭据/);

  ctrl.dispose();
});

test('buildVsix: 零依赖打包有效 .vsix 且 staged runtime/ide-bridge.js 可独立加载', () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vsix-build-'));
  try {
    const res = buildVsix({ outDir: tmpOut });
    assert.equal(res.ok, true);
    assert.ok(fs.existsSync(res.vsixPath));
    assert.ok(res.bytes > 10000);

    // 验证 ZIP 魔数 PK\x03\x04 与 staged runtime 独立加载
    const buf = fs.readFileSync(res.vsixPath);
    assert.equal(buf[0], 0x50);
    assert.equal(buf[1], 0x4b);
    assert.equal(buf[2], 0x03);
    assert.equal(buf[3], 0x04);

    assert.ok(fs.existsSync(path.join(tmpOut, '[Content_Types].xml')));
    assert.ok(fs.existsSync(path.join(tmpOut, 'extension.vsixmanifest')));
    assert.ok(fs.existsSync(path.join(res.stageDir, 'extension.js')));
    assert.ok(fs.existsSync(path.join(res.stageDir, 'runtime', 'ide-bridge.js')));
    assert.ok(fs.existsSync(path.join(res.stageDir, 'runtime', 'meter-renderer.js')));
    assert.equal(resolveRuntimeDir(res.stageDir), path.join(res.stageDir, 'runtime'));

    const loaded = execFileSync(
      process.execPath,
      ['-e', `const b = require(${JSON.stringify(path.join(res.stageDir, 'runtime', 'ide-bridge.js'))}); console.log(b.IDE_BRIDGE_CAPABILITIES.embedMode);`],
      { encoding: 'utf8' }
    ).trim();
    assert.equal(loaded, 'ide-panel');

    // 若本机有 PowerShell Expand-Archive 或 tar，验证 .vsix 可被标准 ZIP 工具解压
    if (process.platform === 'win32') {
      const unzipDir = path.join(tmpOut, 'unzipped');
      fs.mkdirSync(unzipDir, { recursive: true });
      execFileSync('C:\\Windows\\System32\\tar.exe', ['-xf', res.vsixPath, '-C', unzipDir], { stdio: 'pipe' });
      assert.ok(fs.existsSync(path.join(unzipDir, '[Content_Types].xml')));
      assert.ok(fs.existsSync(path.join(unzipDir, 'extension.vsixmanifest')));
      assert.ok(fs.existsSync(path.join(unzipDir, 'extension', 'package.json')));
      assert.ok(fs.existsSync(path.join(unzipDir, 'extension', 'runtime', 'ide-bridge.js')));
    }
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
