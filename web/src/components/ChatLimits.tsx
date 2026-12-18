import { useEffect, useState } from "react";
import { useT } from "../i18n";
import { chatLimits } from "../lib/chatLimits";
import { fetchUsageDashboard, subscribeUsageDashboardInvalidation, type UsageLimitBar } from "../lib/usageApi";

export function ChatLimits({ instanceId, driver }: { instanceId: string; driver: string }) {
  const t = useT();
  const [bars, setBars] = useState<UsageLimitBar[]>([]);
  useEffect(() => {
    let active = true;
    let pending = false;
    const read = async () => {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const dashboard = await fetchUsageDashboard();
        if (active) setBars(dashboard.view.limitBars);
      } catch {
        if (active) setBars([]);
      } finally {
        pending = false;
      }
    };
    void read();
    const timer = window.setInterval(read, 60_000);
    document.addEventListener("visibilitychange", read);
    const unsubscribe = subscribeUsageDashboardInvalidation(read);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
      unsubscribe();
    };
  }, []);

  const limits = chatLimits(bars, instanceId, driver, Date.now());
  if (!limits.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-2 pb-2 text-[12px] text-muted tabular-nums" data-chat-limits="">
      {limits.map(({ id, name, label, remaining, checkedAt }) => (
        <span key={id} title={checkedAt ? new Date(checkedAt).toLocaleString() : undefined}>
          {name} · {label} <strong className={remaining <= 10 ? "text-danger" : "text-fg"}>
            {t("modelPicker.quotaLeft", { percent: remaining })}
          </strong>
        </span>
      ))}
    </div>
  );
}
