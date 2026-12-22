import { useEffect, useState } from "react";
import { Pill, Switch } from "./ui";
import { toast } from "../store";
import { appleApi, type AppleQueue, type VaultItem } from "../lib/vault";
import { triggerBlobDownload } from "../lib/download";

/** Collects new logins so they can be imported into Apple Passwords together. Apple has no way for a Mac app to save them itself. */
export function ApplePasswords({ items }: { items: VaultItem[] | null }) {
  const [queue, setQueue] = useState<AppleQueue | null>(null);
  const [downloaded, setDownloaded] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  // Vault changes can add a waiting login or remove one.
  useEffect(() => {
    let active = true;
    // Any other answer (an older gateway, say) leaves the panel hidden.
    appleApi.get().then((next) => { if (active && Array.isArray(next.waiting)) setQueue(next); }).catch(() => {});
    return () => { active = false; };
  }, [items]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Couldn't update Apple Passwords.");
    }
    await appleApi.get().then(setQueue).catch(() => {});
    setBusy(false);
  };

  if (!queue) return null;
  const ready = queue.waiting.filter((login) => !login.problem).map((login) => login.id);
  const skipped = queue.waiting.filter((login) => login.problem);
  return (
    <div className="mt-4 rounded-xl bg-card px-3 py-2.5 text-[13px]">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div id="apple-passwords">Collect new accounts for Apple Passwords</div>
          <div className="text-[12px] text-muted">New logins wait here until you import them on your Mac.</div>
        </div>
        <Switch checked={queue.on} busy={busy} disabled={busy} labelledBy="apple-passwords" onChange={(on) => void run(() => appleApi.set(on))} />
      </div>
      {ready.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <span className="flex-1">{ready.length} waiting</span>
          <Pill variant="soft" disabled={busy} onClick={() => void run(async () => {
            triggerBlobDownload(await appleApi.csv(ready), "new-accounts-for-apple-passwords.csv");
            setDownloaded(ready);
          })}>Download</Pill>
          {downloaded.length > 0 && <Pill disabled={busy} onClick={() => void run(async () => {
            await appleApi.done(downloaded);
            setDownloaded([]);
          })}>I imported them</Pill>}
        </div>
      )}
      {downloaded.length > 0 && <p className="mt-2 text-[12px] text-muted">In Passwords, choose File → Import Passwords from File. Then delete the download. It holds your passwords in plain text.</p>}
      {skipped.length > 0 && (
        <div className="mt-2 text-[12px] text-muted">
          {skipped.map((login) => <div key={login.id}>{login.title} can’t be imported: {login.problem}</div>)}
          <button className="mt-1 underline-offset-2 hover:underline" disabled={busy} onClick={() => void run(() => appleApi.done(skipped.map((login) => login.id)))}>Dismiss</button>
        </div>
      )}
    </div>
  );
}
