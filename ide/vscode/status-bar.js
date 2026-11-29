'use strict';

/**
 * 将 Token 数量格式化为紧凑字符串（如 625K、1.2M）。
 */
function formatCompactTokens(value) {
  if (value === null || value === undefined || value === '') return '--';
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '--';
  if (n >= 1000000) {
    const m = n / 1000000;
    return `${m >= 10 ? m.toFixed(0) : m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    return `${k >= 100 ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.round(n));
}

/**
 * 将 buildIdeStatusSummary 返回值转换为 VS Code StatusBarItem 状态与 Tooltip。
 */
function formatStatusBarState(summary, config = {}) {
  const threshold = Number.isFinite(Number(config?.lowQuotaThresholdPct))
    ? Number(config.lowQuotaThresholdPct)
    : 20;

  if (!summary || !summary.connected) {
    return {
      text: '$(pulse) AGY: 未连接',
      tooltip: 'Antigravity Context Meter\n未检测到运行中的 Antigravity 本地服务\n点击打开面板',
      isWarning: false
    };
  }

  const usedText = summary.usedTokens != null ? formatCompactTokens(summary.usedTokens) : '--';
  const ctxText = summary.usagePct != null
    ? `${usedText} (${summary.usagePct}%)`
    : usedText;
  const quotaText = summary.quotaSummary && summary.quotaSummary !== '未知'
    ? summary.quotaSummary
    : '未知';

  const lowQuota = Boolean(
    summary.lowQuotaWarning
    || (Number.isFinite(Number(summary.lowestQuotaPct)) && Number(summary.lowestQuotaPct) <= threshold)
  );
  const highContext = Boolean(Number.isFinite(Number(summary.usagePct)) && Number(summary.usagePct) >= 85);
  const isWarning = lowQuota || highContext;

  const icon = isWarning ? '$(warning)' : '$(pulse)';
  const text = `${icon} AGY: ${ctxText} · ${quotaText}`;

  const lines = [
    `Antigravity Context Meter (${summary.backendVersion || ''})`.trim(),
    summary.sessionTitle ? `会话: ${summary.sessionTitle}` : null,
    summary.modelLabel || summary.model ? `模型: ${summary.modelLabel || summary.model}` : null,
    summary.limitTokens != null
      ? `上下文: ${formatCompactTokens(summary.usedTokens)} / ${formatCompactTokens(summary.limitTokens)} (${summary.usagePct ?? '--'}%)`
      : `上下文: ${usedText} (上限未知)`,
    summary.planTierSummary?.tierName ? `订阅: ${summary.planTierSummary.tierName}` : null
  ].filter(Boolean);

  if (Array.isArray(summary.pools) && summary.pools.length > 0) {
    lines.push('模型额度池:');
    for (const pool of summary.pools) {
      const cd = pool.countdownText ? ` · 重置 ${pool.countdownText}` : '';
      const win = pool.windowShort ? ` [${pool.windowShort}]` : '';
      lines.push(`  - ${pool.title || pool.poolKey || 'Pool'}: ${pool.percentText || '--'}${win}${cd}`);
    }
  }

  lines.push('点击打开 Context Meter 看板');

  return {
    text,
    tooltip: lines.join('\n'),
    isWarning
  };
}

module.exports = {
  formatCompactTokens,
  formatStatusBarState
};
