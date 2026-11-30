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
const { buildVsix, createZipBuffer } = require('./scripts/build-vscode');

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

  const unknownQuota = formatStatusBarState({
    connected: true,
    usedTokens: 100000,
    limitTokens: 200000,
    usagePct: 50,
    quotaSummary: '未知',
    lowestQuotaPct: null,
    lowQuotaWarning: false
  }, { lowQuotaThresholdPct: 20 });
  assert.equal(unknownQuota.isWarning, false, '未知额度 null 不应触发低额度告警');
  assert.match(unknownQuota.text, /^\$\(pulse\) AGY: 100K \(50%\) · 未知$/);

  const explicitZeroQuota = formatStatusBarState({
    connected: true,
    usedTokens: 100000,
    limitTokens: 200000,
    usagePct: 50,
    quotaSummary: '0%',
    lowestQuotaPct: 0,
    lowQuotaWarning: false
  }, { lowQuotaThresholdPct: 20 });
  assert.equal(explicitZeroQuota.isWarning, true, '显式 0% 额度应正常触发低额度告警');
  assert.match(explicitZeroQuota.text, /^\$\(warning\)/);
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

test('buildVsix: 零依赖打包有效 .vsix 且 staged runtime/ide-bridge.js 与 attachment_scan.py 可独立加载扫描', () => {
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

    const contentTypesXml = fs.readFileSync(path.join(tmpOut, '[Content_Types].xml'), 'utf8');
    assert.match(contentTypesXml, /Extension="\.py"/);
    assert.ok(fs.existsSync(path.join(tmpOut, 'extension.vsixmanifest')));
    assert.ok(fs.existsSync(path.join(res.stageDir, 'extension.js')));
    assert.ok(fs.existsSync(path.join(res.stageDir, 'runtime', 'ide-bridge.js')));
    assert.ok(fs.existsSync(path.join(res.stageDir, 'runtime', 'meter-renderer.js')));
    assert.ok(fs.existsSync(path.join(res.stageDir, 'runtime', 'attachment_scan.py')));
    assert.equal(resolveRuntimeDir(res.stageDir), path.join(res.stageDir, 'runtime'));

    const loaded = execFileSync(
      process.execPath,
      ['-e', `const b = require(${JSON.stringify(path.join(res.stageDir, 'runtime', 'ide-bridge.js'))}); console.log(b.IDE_BRIDGE_CAPABILITIES.embedMode);`],
      { encoding: 'utf8' }
    ).trim();
    assert.equal(loaded, 'ide-panel');

    // 若本机有 PowerShell Expand-Archive 或 tar，验证 .vsix 可被标准 ZIP 工具解压并执行打包后附件扫描
    if (process.platform === 'win32') {
      const unzipDir = path.join(tmpOut, 'unzipped');
      fs.mkdirSync(unzipDir, { recursive: true });
      execFileSync('C:\\Windows\\System32\\tar.exe', ['-xf', res.vsixPath, '-C', unzipDir], { stdio: 'pipe' });
      assert.ok(fs.existsSync(path.join(unzipDir, '[Content_Types].xml')));
      assert.ok(fs.existsSync(path.join(unzipDir, 'extension.vsixmanifest')));
      assert.ok(fs.existsSync(path.join(unzipDir, 'extension', 'package.json')));
      assert.ok(fs.existsSync(path.join(unzipDir, 'extension', 'runtime', 'ide-bridge.js')));
      assert.ok(fs.existsSync(path.join(unzipDir, 'extension', 'runtime', 'attachment_scan.py')));

      const sampleDocx = path.join(tmpOut, 'sample.docx');
      fs.writeFileSync(sampleDocx, createZipBuffer([{
        name: 'word/document.xml',
        data: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Packaged VSIX Attachment Test</w:t></w:r></w:p></w:body></w:document>'
      }]));

      const scanOut = execFileSync(
        process.execPath,
        [
          '-e',
          `const c = require(${JSON.stringify(path.join(unzipDir, 'extension', 'runtime', 'meter-collector.js'))}); c.pythonScan([{ key: 'doc1', path: ${JSON.stringify(sampleDocx)} }]).then(r => console.log(JSON.stringify(r))).catch(e => { if (/Python 解析环境不可用/.test(e.message)) { console.log(JSON.stringify([{ skippedNoPython: true }])); } else { console.error(e); process.exit(1); } });`
        ],
        { encoding: 'utf8' }
      ).trim();
      const parsed = JSON.parse(scanOut);
      if (!parsed[0]?.skippedNoPython) {
        assert.equal(parsed[0].key, 'doc1');
        assert.equal(parsed[0].status, 'parsed');
        assert.ok(parsed[0].chars >= 29);
      }
    }
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('extension controller: 默认重载路径下 reloadWindow 失败立即回滚凭据并返回失败', async () => {
  const realBridgeMod = require('./ide-bridge');
  const { createAccountsManager } = require('./meter-accounts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-vsix-reload-rb-'));
  try {
    let activeCred = {
      email: 'a@example.com',
      accessToken: 'tok-a',
      refreshToken: 'ref-a',
      expiresAt: new Date(Date.now() + 3600000).toISOString()
    };
    let applyCount = 0;
    let restoreCount = 0;
    let restoredSnap = null;
    const mockCredStore = {
      getPaths: () => ({ desktopDbPath: '', ideDbPath: '', googleAccountsPath: '', oauthCredsPath: '' }),
      readWindowsSystemCredential: () => null,
      readMacKeychainCredential: () => null,
      captureSnapshot: () => ({ ...activeCred }),
      applyCredential: cred => {
        applyCount += 1;
        activeCred = { ...cred };
        return { ok: true };
      },
      restoreSnapshot: snap => {
        restoreCount += 1;
        restoredSnap = { ...snap };
        activeCred = { ...snap };
        return { ok: true };
      }
    };

    const mgr = createAccountsManager({
      stateDir: tmpDir,
      credentialStore: mockCredStore,
      getHostUserStatus: async () => ({ email: 'a@example.com' })
    });
    mgr.addAccountWithCredential({
      email: 'a@example.com',
      accessToken: 'tok-a',
      refreshToken: 'ref-a',
      expiresAt: new Date(Date.now() + 3600000).toISOString()
    });
    mgr.addAccountWithCredential({
      email: 'b@example.com',
      accessToken: 'tok-b',
      refreshToken: 'ref-b',
      expiresAt: new Date(Date.now() + 3600000).toISOString()
    });
    await mgr.detectCurrentActiveAccount();

    const mockVscode = {
      StatusBarAlignment: { Left: 1, Right: 2 },
      ViewColumn: { Active: 1, Beside: 2 },
      Uri: { file: p => ({ fsPath: p }), parse: u => ({ toString: () => u }) },
      workspace: {
        workspaceFolders: [{ uri: { fsPath: tmpDir } }],
        getConfiguration: () => ({ get: (_k, def) => def }),
        onDidChangeConfiguration: () => ({ dispose() {} })
      },
      window: {
        createStatusBarItem: () => ({
          text: '', tooltip: '', command: '', backgroundColor: undefined,
          show() {}, hide() {}, dispose() {}
        }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showWarningMessage: async (_msg, _opts, btn) => btn
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        executeCommand: async cmd => {
          if (cmd === 'workbench.action.reloadWindow') {
            throw new Error('reload command unavailable');
          }
          return true;
        }
      }
    };

    // 不传 reloadDelayMs，验证默认路径同样等待并传播 reloadWindow 错误
    const ctrl = createExtensionController(mockVscode, {
      ideBridgeModule: {
        IDE_BRIDGE_CAPABILITIES: realBridgeMod.IDE_BRIDGE_CAPABILITIES,
        createIdeBridge: opts => realBridgeMod.createIdeBridge({
          ...opts,
          discoverLiveDaemonHubs: () => [],
          getSharedAccountsManager: () => mgr
        })
      }
    });

    const events = [];
    ctrl.bridge.subscribe(ev => events.push(ev));

    const res = await ctrl.bridge.dispatch('/accounts-action', {
      action: 'switch',
      email: 'b@example.com'
    });

    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true);
    assert.match(res.error, /reload command unavailable|窗口重载失败/);
    assert.equal(applyCount, 1);
    assert.equal(restoreCount, 1);
    assert.equal(restoredSnap.email, 'a@example.com');
    assert.equal(activeCred.email, 'a@example.com');
    assert.equal(events.some(e => e.type === 'accounts-updated'), false);

    ctrl.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extension controller: 自动跟踪与手动锁定分离，切换新对话 A -> B 自动更新且可手动锁定与解锁', async () => {
  const sessA = 'aaaaaaaa-1111-1111-1111-111111111111';
  const sessB = 'bbbbbbbb-2222-2222-2222-222222222222';
  let backendLatest = sessA;
  const sessionReqIds = [];
  const summaryReqIds = [];
  const quickPickChoices = [];

  const statusBarItem = {
    text: '', tooltip: '', command: '', backgroundColor: undefined,
    show() {}, hide() {}, dispose() {}
  };
  let registeredProvider = null;
  let quickPickIdx = 0;

  const makeMockWebview = () => {
    const posted = [];
    let msgHandler = null;
    return {
      cspSource: 'vscode-webview://unit-test',
      options: null,
      html: '',
      posted,
      asWebviewUri: uri => ({ toString: () => `vscode-webview://unit-test/${path.basename(uri.fsPath)}` }),
      postMessage: async msg => { posted.push(msg); return true; },
      onDidReceiveMessage: fn => { msgHandler = fn; return { dispose() {} }; },
      triggerMessage: async msg => { if (msgHandler) await msgHandler(msg); }
    };
  };

  const mockVscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: 1, Beside: 2 },
    Uri: { file: p => ({ fsPath: p }), parse: u => ({ toString: () => u }) },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: 'C:\\Work\\TrackTest' } }],
      getConfiguration: () => ({ get: (_k, def) => def }),
      onDidChangeConfiguration: () => ({ dispose() {} })
    },
    window: {
      createStatusBarItem: () => statusBarItem,
      registerWebviewViewProvider: (_id, provider) => {
        registeredProvider = provider;
        return { dispose() {} };
      },
      showQuickPick: async items => {
        quickPickChoices.push(items);
        const choice = quickPickIdx === 0 ? items[0] : items[items.length - 1];
        quickPickIdx += 1;
        return choice;
      }
    },
    commands: {
      registerCommand: () => ({ dispose() {} })
    }
  };

  const mockBridge = {
    capabilities: { embedMode: 'ide-panel' },
    async dispatch(route, body) {
      if (route === '/ide-sessions') {
        sessionReqIds.push(body?.sessionId ?? null);
        const sessions = backendLatest === sessB
          ? [
              { id: sessB, title: 'Chat B', workspaceMatched: true, stepCount: 3 },
              { id: sessA, title: 'Chat A', workspaceMatched: true, stepCount: 10 }
            ]
          : [{ id: sessA, title: 'Chat A', workspaceMatched: true, stepCount: 10 }];
        const activeId = body?.sessionId || backendLatest;
        return { ok: true, connected: true, activeSessionId: activeId, sessions };
      }
      if (route === '/ide-status-summary') {
        summaryReqIds.push(body?.sessionId ?? null);
        const effective = body?.sessionId || backendLatest;
        return {
          ok: true,
          connected: true,
          activeSessionId: effective,
          sessionTitle: effective === sessB ? 'Chat B' : 'Chat A',
          usedTokens: effective === sessB ? 20000 : 80000,
          limitTokens: 200000,
          usagePct: effective === sessB ? 10 : 40,
          quotaSummary: '90%',
          lowestQuotaPct: 90,
          lowQuotaWarning: false
        };
      }
      return { ok: true };
    },
    dispose() {}
  };

  const ctrl = createExtensionController(mockVscode, { bridge: mockBridge });
  ctrl.register({ subscriptions: [] });
  const sidebarWv = makeMockWebview();
  registeredProvider.resolveWebviewView({
    visible: true,
    webview: sidebarWv,
    onDidChangeVisibility: () => ({ dispose() {} }),
    onDidDispose() {}
  });

  // 1. 首次轮询自动发现 sessA，但不能把 sessA 锁死为 pinnedSessionId
  await ctrl.refreshAll({ force: true });
  assert.equal(ctrl.getStateForTest().pinnedSessionId, null);
  assert.equal(ctrl.getStateForTest().activeSessionId, sessA);
  assert.match(statusBarItem.tooltip, /会话: Chat A/);

  // 2. 后端切换到新对话 sessB：自动跟踪模式下仍传 sessionId: undefined，随之自动切到 sessB
  backendLatest = sessB;
  await ctrl.refreshAll({ force: true });
  assert.equal(sessionReqIds.at(-1), null);
  assert.equal(summaryReqIds.at(-1), null);
  assert.equal(ctrl.getStateForTest().pinnedSessionId, null);
  assert.equal(ctrl.getStateForTest().activeSessionId, sessB);
  assert.match(statusBarItem.tooltip, /会话: Chat B/);
  const lastUpdate = sidebarWv.posted.filter(m => m.type === 'sessions-update').at(-1);
  assert.equal(lastUpdate.activeSessionId, sessB);
  assert.equal(lastUpdate.pinnedSessionId, null);

  // 3. 手动选择锁定到 sessA：后续轮询持续查询 sessA
  await sidebarWv.triggerMessage({ type: 'select-session', sessionId: sessA });
  await new Promise(r => setImmediate(r));
  assert.equal(ctrl.getStateForTest().pinnedSessionId, sessA);
  await ctrl.refreshAll({ force: false });
  assert.equal(sessionReqIds.at(-1), sessA);
  assert.equal(summaryReqIds.at(-1), sessA);
  assert.match(statusBarItem.tooltip, /会话: Chat A/);

  // 4. 切回自动跟踪（sessionId: null）：恢复跟踪 sessB
  await sidebarWv.triggerMessage({ type: 'select-session', sessionId: null });
  await new Promise(r => setImmediate(r));
  assert.equal(ctrl.getStateForTest().pinnedSessionId, null);
  assert.equal(ctrl.getStateForTest().activeSessionId, sessB);
  assert.equal(summaryReqIds.at(-1), null);
  assert.match(statusBarItem.tooltip, /会话: Chat B/);

  // 5. QuickPick 支持手动锁定一项后再选最后一项解除锁定
  await ctrl.selectSessionViaQuickPick(); // items[0] -> sessB
  assert.equal(ctrl.getStateForTest().pinnedSessionId, sessB);
  await ctrl.selectSessionViaQuickPick(); // last item -> 自动跟踪
  assert.equal(ctrl.getStateForTest().pinnedSessionId, null);
  assert.equal(quickPickChoices[0].at(-1).isAutoTrack, true);

  ctrl.dispose();
});
