import { useEffect, useState } from "react";
import type { ApplePreview } from "../../../shared/apple-passwords.mts";
import { appleApi, AppleConflict, reviewAppleCsv } from "../lib/applePasswords";
import { vaultApi } from "../lib/vault";
import { useApp } from "../store";
import { Pill, Spinner } from "./ui";

const stages = { pending: "Pending", prepared: "CSV prepared", complete: "Confirmed" };

export function ApplePasswords() {
  const [preview, setPreview] = useState<ApplePreview>();
  const [reverse, setReverse] = useState(false);
  const [review, setReview] = useState<ReturnType<typeof reviewAppleCsv>>();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState<"export" | "complete" | "update" | "disable">();

  useEffect(() => {
    let active = true;
    appleApi.preview().then(value => { if (active) setPreview(value); })
      .catch(() => {
        if (active) {
          setNeedsRefresh(true);
          setError("Couldn’t load the transfer list.");
        }
      });
    return () => { active = false; };
  }, []);

  const reset = () => {
    setError("");
    setNotice("");
    setSelected([]);
    setConfirm(undefined);
    setReview(undefined);
  };
  const refresh = async () => {
    setBusy(true);
    try {
      setPreview(await appleApi.preview());
      setNeedsRefresh(false);
      reset();
    } catch {
      setError("Couldn’t refresh the transfer list. Try again.");
    } finally { setBusy(false); }
  };
  const changeMode = () => {
    reset();
    setReverse(!reverse);
  };
  const read = async (file: File) => {
    if (!preview || busy) return;
    reset();
    setBusy(true);
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error();
      setReview(reviewAppleCsv(await file.text(), preview.items));
    } catch {
      setError("Choose a valid Apple Passwords CSV up to 20 MB.");
    } finally { setBusy(false); }
  };
  const apply = async (action: "enable" | typeof confirm) => {
    if (!action || busy || !preview) return;
    const { revision } = preview;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      if (action === "enable" || action === "disable") {
        setPreview(await appleApi.track(action === "enable", revision));
      } else if (revision && action === "complete") {
        setPreview(await appleApi.complete(selected, revision));
        setNotice("Import marked complete for the selected logins.");
      } else if (revision && action === "export") {
        await appleApi.prepare(selected, revision);
        setNotice("Download requested. Check the file, then import it in Passwords on your Mac.");
        setPreview(await appleApi.preview());
      } else if (revision && action === "update") {
        const entry = review?.matches.find(row => row.id === selected[0]);
        if (!entry) return;
        const { updated } = await appleApi.update(entry, revision);
        setNotice(updated ? "Password updated in Vault." : "The passwords already match.");
        setReverse(false);
        const vault = await vaultApi.list().catch(() => null);
        if (vault) useApp.setState({ vault });
        setPreview(await appleApi.preview());
      }
    } catch (error) {
      setReverse(false);
      setNeedsRefresh(true);
      setError(error instanceof AppleConflict
        ? "Vault changed. Refresh the list and review your selection again."
        : "Couldn’t verify the transfer. Refresh the list and check Vault before trying again.");
    } finally {
      setBusy(false);
      setSelected([]);
      setReview(undefined);
      setConfirm(undefined);
    }
  };

  const items = preview?.items ?? [];
  const count = (stage: keyof typeof stages) => items.filter(item => item.stage === stage).length;
  const pending = items.filter(item => item.stage === "pending").slice(0, 1000);
  const selection = new Set(selected);
  const chosen = items.filter(item => selection.has(item.id));
  const rows = reverse ? review?.matches ?? [] : items;
  return <fieldset disabled={busy} className="min-w-0 space-y-3 break-words text-[13px] leading-relaxed">
    <p>Vault → Apple Passwords is a manual transfer on your Mac. Threebot can’t read iCloud Keychain or verify an import.</p>
    <p>CSV files contain plaintext passwords. Keep them private, avoid spreadsheets and delete them after use.</p>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {needsRefresh && <Pill variant="soft" onClick={refresh}>Refresh list</Pill>}
    {notice && <p role="status">{notice}</p>}
    {!preview && !error && <Spinner />}
    {preview && !preview.revision && !needsRefresh && <>
      <p>Tracking is off. Turn it on to list existing, new and changed HTTPS logins in this Vault. Each transfer needs your approval.</p>
      <Pill onClick={() => apply("enable")}>Track website logins</Pill>
    </>}
    {preview?.revision && <fieldset className="min-w-0 space-y-3" disabled={needsRefresh}>
      <div className="flex flex-wrap items-center gap-2">
        <Pill variant="soft" onClick={changeMode}>{reverse ? "Back to one-way" : "Two-way sync"}</Pill>
        {!reverse && <button className="text-muted hover:underline" onClick={() => setConfirm("disable")}>Turn off tracking</button>}
      </div>
      {reverse ? <>
        <p>Apple Passwords → Vault · One-time update</p>
        <p className="text-muted">Apple’s exchange picker isn’t available here. In Passwords, export the logins you want to check. This device checks the file for exact primary HTTPS origins and usernames. Only one password you select and confirm goes to your gateway. Bots can fill it on all sites saved for that login.</p>
        <label className="block">Choose Apple Passwords CSV
          <input type="file" accept=".csv,text/csv" className="mt-1 block w-full file:mr-2 file:rounded-full file:bg-pill-soft file:px-3 file:py-2" onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void read(file);
          }} />
        </label>
        {review && <p role="status">{review.matches.length} matches · {review.conflicts} conflicting rows · {review.skipped} skipped. Passwords haven’t been compared.</p>}
      </> : <>
        <p className="text-muted">Select up to 1,000 logins. Only the primary HTTPS site, username and password transfer. API tokens, 1Password sources and notes stay out.</p>
        <p className="text-muted">In Passwords, choose File → Import Passwords from File. Check skipped or existing entries yourself. Confirm only those you verified in Passwords.</p>
      </>}
      {!reverse && <>
        <p>{count("pending")} pending · {count("prepared")} prepared · {count("complete")} confirmed</p>
        <div className="flex flex-wrap items-center gap-3">
          <Pill variant="soft" disabled={!pending.length} onClick={() => {
            setConfirm(undefined);
            setSelected(pending.map(item => item.id));
          }}>Select pending ({pending.length})</Pill>
          {chosen.length > 0 && <button className="text-muted hover:underline" onClick={() => {
            setConfirm(undefined);
            setSelected([]);
          }}>Clear selection</button>}
        </div>
      </>}
      {preview.conflicts > 0 && <p>{preview.conflicts} ambiguous Vault logins excluded.</p>}
      {rows.length > 0 && <div className="scroll-thin max-h-56 divide-y divide-line overflow-y-auto rounded-xl border border-line">
        {rows.map(row => <label key={row.id} className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-hover">
          <input type={reverse ? "radio" : "checkbox"} name="apple-login" checked={selection.has(row.id)}
            disabled={!reverse && selected.length >= 1000 && !selection.has(row.id)}
            onChange={e => {
              setConfirm(undefined);
              setSelected(reverse ? [row.id] : e.target.checked ? [...selected, row.id] : selected.filter(id => id !== row.id));
            }} />
          <span className="min-w-0 flex-1 break-all"><bdi>{row.origin}</bdi><br /><bdi className="text-muted">{row.username}</bdi></span>
          {"stage" in row && <span className="text-xs text-muted">{stages[row.stage]}</span>}
        </label>)}
      </div>}
      {confirm ? <div className="space-y-2">
        <p>{confirm === "disable" ? "Clear transfer history? All logins stay in place." :
          confirm === "export" ? `Download ${chosen.length} selected passwords as plaintext? Delete the CSV after importing it.` :
          confirm === "complete" ? `Have you checked all ${chosen.length} selected logins in Apple Passwords?` :
          `Replace the Vault password for ${chosen[0].username} at ${chosen[0].origin}? This overwrites the current password, including any pending change.`}</p>
        <div className="flex flex-wrap gap-2">
          <Pill variant="soft" onClick={() => setConfirm(undefined)}>Cancel</Pill>
          <Pill onClick={() => apply(confirm)}>{confirm === "update" ? "Replace password" : confirm === "export" ? "Download CSV" : confirm === "complete" ? "I verified the import" : "Clear history"}</Pill>
        </div>
      </div> : reverse ? <Pill disabled={!chosen.length} onClick={() => setConfirm("update")}>Review update</Pill> :
        <div className="flex flex-wrap gap-2">
          <Pill disabled={!chosen.length || chosen.length > 1000} onClick={() => setConfirm("export")}>Prepare CSV ({chosen.length})</Pill>
          <Pill variant="soft" disabled={!chosen.length || chosen.length > 1000 || chosen.some(item => item.stage !== "prepared")} onClick={() => setConfirm("complete")}>Mark imported</Pill>
        </div>}
    </fieldset>}
  </fieldset>;
}
