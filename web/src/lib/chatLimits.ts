import { usageDisplayPercent, type UsageLimitBar } from "../../../shared/usage.mts";

// Hub accounts are independent subscriptions. Never average their percentages.
export function chatLimits(bars: UsageLimitBar[], instanceId: string, driver: string, now: number) {
  const valid = bars.filter(bar => Number.isFinite(bar.usedPercent)
    && (!bar.resetsAt || Date.parse(bar.resetsAt) > now));
  const direct = valid.filter(bar => bar.providerId === instanceId);
  const selected = direct.length ? direct : valid.filter(bar => bar.driver === driver
    && (bar.providerId.startsWith("hub-") || bar.providerName.startsWith("CLIProxyAPI")));
  return selected.map(bar => ({
    id: JSON.stringify([bar.providerId, bar.windowId]),
    name: bar.providerName.replace(/^CLIProxyAPI · codex /i, "Codex "),
    label: bar.windowLabel,
    remaining: 100 - usageDisplayPercent(bar.usedPercent),
    checkedAt: bar.checkedAt,
  })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}
