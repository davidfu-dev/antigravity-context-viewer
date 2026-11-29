'use strict';

function escapeHtmlAttr(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function serializeBootConfigJson(bootConfig) {
  return JSON.stringify(bootConfig || {})
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 构建符合严格 CSP 与 VS Code 主题变量映射的 Webview HTML 宿主页面。
 */
function buildWebviewHtml({
  cspSource = '',
  coreUri = '',
  bootstrapUri = '',
  rendererUri = '',
  nonce = '',
  bootConfig = {}
} = {}) {
  const safeNonce = escapeHtmlAttr(nonce);
  const safeCsp = String(cspSource || '').trim() || "'self'";
  const csp = [
    "default-src 'none'",
    `img-src ${safeCsp} data: https:`,
    `style-src ${safeCsp} 'unsafe-inline'`,
    `script-src 'nonce-${safeNonce}' ${safeCsp}`,
    `font-src ${safeCsp} data:`
  ].join('; ');

  const bootJson = serializeBootConfigJson(bootConfig);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">
  <title>Antigravity Context Meter</title>
  <style>
    :root {
      --background: var(--vscode-sideBar-background, var(--vscode-editor-background, #181818));
      --ag-host-bg: var(--vscode-sideBar-background, var(--vscode-editor-background, #181818));
      --foreground: var(--vscode-foreground, #ececef);
      --secondary-foreground: var(--vscode-descriptionForeground, #b8b8c0);
      --secondary: var(--vscode-list-hoverBackground, rgba(255, 255, 255, 0.08));
      --border: var(--vscode-panel-border, var(--vscode-widget-border, rgba(255, 255, 255, 0.12)));
      --primary: var(--vscode-focusBorder, #38bdf8);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--background);
      color: var(--foreground);
      font-family: var(--vscode-font-family, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-size: 12px;
    }
    #ag-ide-shell {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }
    #ag-ide-session-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 36px;
      padding: 4px 8px;
      flex-shrink: 0;
      border-bottom: 1px solid var(--border);
      background: var(--vscode-editorGroupHeader-tabsBackground, var(--background));
    }
    #ag-ide-session-select {
      flex: 1;
      min-width: 0;
      height: 24px;
      padding: 0 6px;
      border-radius: 4px;
      border: 1px solid var(--vscode-dropdown-border, var(--border));
      background: var(--vscode-dropdown-background, var(--vscode-input-background, rgba(255, 255, 255, 0.06)));
      color: var(--vscode-dropdown-foreground, var(--foreground));
      font-size: 11.5px;
      outline: none;
    }
    .ag-ide-btn {
      height: 24px;
      padding: 0 8px;
      border-radius: 4px;
      border: 1px solid var(--border);
      background: var(--vscode-button-secondaryBackground, rgba(255, 255, 255, 0.08));
      color: var(--vscode-button-secondaryForeground, var(--foreground));
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }
    .ag-ide-btn:hover {
      background: var(--vscode-button-secondaryHoverBackground, rgba(255, 255, 255, 0.14));
    }
    #ag-ide-mount {
      position: relative;
      flex: 1;
      min-height: 0;
      overflow: hidden;
    }
  </style>
</head>
<body>
  <div id="ag-ide-shell">
    <div id="ag-ide-session-bar">
      <select id="ag-ide-session-select" aria-label="选择 Antigravity 会话"></select>
      <button id="ag-ide-btn-refresh" class="ag-ide-btn" type="button" title="刷新当前会话与额度">刷新</button>
      <button id="ag-ide-btn-tab" class="ag-ide-btn" type="button" title="在编辑器标签页中打开">标签页</button>
    </div>
    <div id="ag-ide-mount"></div>
  </div>
  <script id="ag-ide-boot-config" type="application/json">${bootJson}</script>
  <script nonce="${safeNonce}" src="${escapeHtmlAttr(coreUri)}"></script>
  <script nonce="${safeNonce}" src="${escapeHtmlAttr(bootstrapUri)}"></script>
  <script nonce="${safeNonce}" src="${escapeHtmlAttr(rendererUri)}"></script>
</body>
</html>`;
}

module.exports = {
  escapeHtmlAttr,
  serializeBootConfigJson,
  buildWebviewHtml
};
