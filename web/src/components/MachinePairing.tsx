// Pairing another T3 machine directly: one-click Connect for full-access T3 links, or a one-time code from
// `t3 auth pairing create` on that machine. Shared by Settings → Machines and the guided setup.
import { useState } from "react";
import { Sparkles } from "lucide-react";
import { api } from "../lib/api";
import { PAIRING_COMMAND } from "../lib/remoteSetup";
import type { Machine } from "../lib/types";
import { loadMachines, toast } from "../store";
import { HelpTip } from "./HelpTip";
import { Pill } from "./ui";

export function threebotUnreachable(machine: Machine) {
  return machine.threebotHttpStatus ? `Threebot unreachable (HTTP ${machine.threebotHttpStatus})` : "Threebot unreachable";
}

export function PairControl({ machine }: { machine: Machine }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const autoPair = async () => {
    setBusy(true);
    try { await api.autoPairMachine(machine.environmentId); toast(`Connected directly to ${machine.label}`); await loadMachines(true); }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't auto-connect"); setOpen(true); }
    finally { setBusy(false); }
  };
  const pair = async () => {
    setBusy(true);
    try { await api.pairMachine(machine.environmentId, code.trim()); setOpen(false); setCode(""); toast(`Paired with ${machine.label}`); await loadMachines(true); }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't pair"); }
    finally { setBusy(false); }
  };
  const unpair = async () => {
    setBusy(true);
    try { await api.unpairMachine(machine.environmentId); await loadMachines(true); }
    catch (error) { toast(error instanceof Error ? error.message : "Couldn't unpair"); }
    finally { setBusy(false); }
  };
  if (machine.paired) return <Pill variant="ghost" disabled={busy} onClick={() => void unpair()}>Unpair</Pill>;
  if (machine.route === "direct") return null;
  if (open) {
    return <form className="pair-form flex w-full max-w-72 flex-col gap-1.5 sm:w-auto" onSubmit={(e) => { e.preventDefault(); void pair(); }}>
      <span className="flex items-center gap-1.5">
        <input aria-label={`Pairing code from ${machine.label}`} autoFocus value={code} onChange={(e) => setCode(e.target.value)} placeholder="Pairing code" className="settings-input min-w-0 flex-1" />
        <Pill type="submit" disabled={busy || !code.trim()}>{busy ? "Pairing…" : "Pair"}</Pill>
        <HelpTip topic="pairingCode" />
      </span>
      <span className="text-[11.5px] leading-4 text-muted">
        On {machine.label}, open a terminal, run <code className="select-all">{PAIRING_COMMAND}</code> and paste the one-time code here. Threebot then connects to it directly.
        If pairing fails, check {machine.label} is awake and make a fresh code.
      </span>
    </form>;
  }
  if (machine.canAutoPair) {
    return <div className="flex items-center gap-1.5">
      <Pill variant="soft" disabled={busy} onClick={() => void autoPair()} title="Connect directly using T3's peer link (no code needed)">
        <Sparkles size={13} /> {busy ? "Connecting…" : "Connect"}
      </Pill>
    </div>;
  }
  return <Pill variant="soft" disabled={machine.status !== "online"} onClick={() => setOpen(true)} title={machine.status === "online" ? "Show files and live threads from this machine" : "Pair while the machine is online"}>Pair</Pill>;
}
