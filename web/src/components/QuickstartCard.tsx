import { useId, useState } from "react";
import clsx from "clsx";
import { ArrowRight, Check, X } from "lucide-react";
import { botMainThreadKey } from "../lib/botThreads";
import {
  dismissQuickstart,
  quickstartDismissed,
  quickstartSteps,
  quickstartVisible,
  routineReadyBots,
  STARTER_ROUTINES,
  starterRoutineById,
  starterRoutineInput,
  type QuickstartStep,
  type StarterRoutine,
} from "../lib/quickstart";
import { saveRoutine, testRoutine } from "../lib/routines";
import { uuid } from "../lib/t3";
import type { Bot } from "../lib/types";
import { openDialog, select, selectThread, toast, useApp } from "../store";
import { Modal, Pill, Spinner } from "./ui";

const DAY_NAMES = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
/** "Weekdays", "Fridays" or "Every day", for the line beside the time picker. */
export function starterDays(starter: Pick<StarterRoutine, "weekdays">): string {
  const days = starter.weekdays ?? [];
  if (!days.length || days.length === 7) return "Every day";
  if (days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.includes(day))) return "Weekdays";
  return days.map((day) => DAY_NAMES[day]).join(", ");
}

/**
 * The Day-1 checklist at the foot of the Bot list: three steps, the next one a click away, gone for good once
 * done or dismissed. Established installs never see it (see quickstartVisible).
 */
export function QuickstartCard({ large = false, suppressed = false, dismissed = quickstartDismissed(), onDismiss }: {
  large?: boolean; suppressed?: boolean; dismissed?: boolean; onDismiss?: () => void;
}) {
  const bots = useApp((s) => s.bots);
  const tasks = useApp((s) => s.tasks);
  const tasksLoaded = useApp((s) => s.tasksLoaded);
  const needsT3Setup = useApp((s) => s.needsT3Setup);
  const providers = useApp((s) => s.providers);
  const providersLoaded = useApp((s) => s.providersLoaded);
  const [routineOpen, setRoutineOpen] = useState(false);
  const titleId = useId();
  const visible = !suppressed && quickstartVisible({ bots, tasks, tasksLoaded, dismissed });
  if (!visible && !routineOpen) return null;

  // Until T3 Code has listed its accounts, don't send someone already connected back to setup.
  const steps = quickstartSteps({ connected: !needsT3Setup && (!providersLoaded || providers.length > 0), bots, tasks });
  const done = steps.filter((step) => step.done).length;
  const next = steps.find((step) => !step.done);
  const dismiss = () => { dismissQuickstart(); onDismiss?.(); };
  const act = (step: QuickstartStep) => {
    if (step.id === "connect") openDialog("setup");
    else if (step.id === "bot") openDialog("new-bot");
    else setRoutineOpen(true);
  };
  const actionLabel = next?.id === "connect" ? "Finish setup" : next?.id === "bot" ? "Meet your first Bot" : "Add a routine";

  return (
    <>
      {visible && next && (
        <section
          aria-labelledby={titleId}
          data-quickstart={next.id}
          className={clsx("quickstart-card mb-2 shrink-0 rounded-xl border border-line bg-elevated/60 px-3 pt-2 pb-2.5", large ? "mx-4" : "mx-2")}
        >
          <div className="flex items-center gap-2">
            <h2 id={titleId} className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg">Get started</h2>
            <span className="shrink-0 text-[11.5px] text-muted" aria-label={`${done} of ${steps.length} done`}>{done}/{steps.length}</span>
            <button type="button" onClick={dismiss} aria-label="Dismiss the getting started checklist" title="Don't show again"
              className="-me-1.5 grid size-7 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-fg">
              <X size={13} aria-hidden="true" />
            </button>
          </div>
          <ol className="mt-1 space-y-1">
            {steps.map((step) => (
              <li key={step.id} data-step={step.id} data-done={step.done || undefined} className={clsx("flex items-center gap-2 text-[12.5px]", step.done ? "text-muted line-through decoration-line-strong" : step === next ? "text-fg" : "text-muted")}>
                {step.done
                  ? <Check size={13} aria-hidden="true" className="shrink-0 text-emerald-400" />
                  : <span aria-hidden="true" className={clsx("inline-block size-3 shrink-0 rounded-full border", step === next ? "border-fg/60" : "border-line-strong")} />}
                <span className="min-w-0 truncate">{step.label}</span>
              </li>
            ))}
          </ol>
          <button type="button" onClick={() => act(next)}
            className="mt-2 inline-flex h-7 items-center gap-1 rounded-full bg-pill px-3 text-[12px] font-medium text-pill-fg transition-opacity hover:opacity-90">
            {actionLabel}<ArrowRight size={12} aria-hidden="true" />
          </button>
        </section>
      )}
      {routineOpen && <StarterRoutineDialog onClose={() => setRoutineOpen(false)} />}
    </>
  );
}

/**
 * Pick a ready-made routine, its time and its Bot; "Create & run now" saves it (on, in the Bot's chat) and runs
 * it once so the first result lands in the chat within a minute.
 */
export function StarterRoutineDialog({ onClose, initialBot, title = "Your first routine" }: { onClose: () => void; initialBot?: string; title?: string }) {
  const bots = useApp((s) => s.bots);
  const machines = useApp((s) => s.machines);
  const ready = routineReadyBots(bots, machines);
  const [choice, setChoice] = useState<StarterRoutine["id"]>(STARTER_ROUTINES[0].id);
  const starter = starterRoutineById(choice);
  const [times, setTimes] = useState<Record<string, string>>({});
  const timeOfDay = times[choice] ?? starter.timeOfDay;
  const [topic, setTopic] = useState("");
  const [slug, setSlug] = useState(() => (initialBot && ready.some((bot) => bot.slug === initialBot) ? initialBot : ready[0]?.slug) ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const bot: Bot | undefined = ready.find((candidate) => candidate.slug === slug) ?? ready[0];
  const ids = { topic: useId(), time: useId(), bot: useId() };

  const create = async () => {
    if (!bot || busy) return;
    setBusy(true);
    setError("");
    try {
      const key = botMainThreadKey(bot);
      const thread = key ? useApp.getState().threads[key] : undefined;
      const input = starterRoutineInput({ starter, bot, thread, timeOfDay, topic, commandId: uuid() });
      const task = await saveRoutine(input);
      let ran = true;
      try { await testRoutine(task); } catch { ran = false; }
      select(bot.slug);
      if (key) selectThread(bot, key, true);
      toast(ran ? `${input.title} is set. ${bot.name} is running it now.` : `${input.title} is set for ${starterDays(starter).toLowerCase()} at ${timeOfDay}.`);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't create the routine. Try again.");
      setBusy(false);
    }
  };

  return (
    <Modal onClose={busy ? () => {} : onClose} title={title} className="w-full max-w-[460px]">
      <div className="px-5 pb-5">
        {!bot ? (
          <p className="text-[13px] text-muted">Create a Bot first, then give it a routine.</p>
        ) : (
          <>
            <p className="text-[13px] text-muted">
              Pick one. {bot.name} runs it on schedule and posts in your chat. It runs once now, so you can see it work.
            </p>
            <div role="radiogroup" aria-label="Starter routines" className="mt-3 space-y-2">
              {STARTER_ROUTINES.map((routine) => {
                const checked = routine.id === choice;
                return (
                  <button key={routine.id} type="button" role="radio" aria-checked={checked} data-starter-routine={routine.id} onClick={() => setChoice(routine.id)}
                    className={clsx("flex w-full items-start gap-3 rounded-xl border px-3.5 py-2.5 text-start transition-colors", checked ? "border-line-strong bg-active" : "border-line hover:bg-hover")}>
                    <span aria-hidden="true" className={clsx("mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border", checked ? "border-fg" : "border-line-strong")}>
                      {checked && <span className="size-2 rounded-full bg-fg" />}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[13.5px] font-medium text-fg">{routine.title}</span>
                      <span className="block text-[12.5px] text-muted">{routine.blurb}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            {starter.topic && (
              <label htmlFor={ids.topic} className="mt-3 block text-[12.5px] text-muted">
                {starter.topic.label}
                <input id={ids.topic} value={topic} maxLength={120} onChange={(event) => setTopic(event.target.value)} placeholder={starter.topic.placeholder}
                  className="mt-1 h-9 w-full rounded-lg border border-line bg-app px-3 text-[13.5px] text-fg outline-none focus:border-line-strong" />
              </label>
            )}
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <label htmlFor={ids.time} className="block text-[12.5px] text-muted">
                {starterDays(starter)} at
                <input id={ids.time} type="time" required value={timeOfDay} onChange={(event) => event.target.value && setTimes((all) => ({ ...all, [choice]: event.target.value }))}
                  className="mt-1 block h-9 rounded-lg border border-line bg-app px-3 text-[13.5px] text-fg outline-none focus:border-line-strong" />
              </label>
              {ready.length > 1 && (
                <label htmlFor={ids.bot} className="block min-w-0 flex-1 text-[12.5px] text-muted">
                  Bot
                  <select id={ids.bot} value={bot.slug} onChange={(event) => setSlug(event.target.value)}
                    className="mt-1 block h-9 w-full rounded-lg border border-line bg-app px-2 text-[13.5px] text-fg outline-none focus:border-line-strong">
                    {ready.map((candidate) => <option key={candidate.slug} value={candidate.slug}>{candidate.name}</option>)}
                  </select>
                </label>
              )}
            </div>
            {error && <p role="alert" className="mt-3 text-[12.5px] text-danger">{error}</p>}
          </>
        )}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Pill variant="soft" disabled={busy} onClick={onClose}>Not now</Pill>
          {bot && (
            <Pill disabled={busy} onClick={() => void create()}>
              {busy && <Spinner size={13} />}
              {busy ? "Creating…" : "Create & run now"}
            </Pill>
          )}
        </div>
      </div>
    </Modal>
  );
}
