// Computer use in the desktop window (OPE-486). One panel for the whole app, because
// there is one desktop: it shows the question an agent's call raised (view or control,
// for this turn or this session), the question about each program, who holds the screen
// with the time left, and Stop.
//
// Every rule is kept by the server and its helper program. This panel only shows the
// state and passes on what the person chose. The helper refuses clicks and typing into
// this window, so an agent that controls the screen cannot press these buttons.
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  answerComputerUseApp,
  answerComputerUseConsent,
  getComputerUse,
  holdComputerUse,
  stopComputerUse,
  type ComputerUseStatus,
} from "../api";
import { shortPersonaName } from "../personaScope";
import { Icon } from "./Icon";

// Minutes and seconds, so the person sees it counting down.
export const timeLeft = (seconds: number): string =>
  seconds >= 60 ? `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, "0")}s` : `${Math.max(0, seconds)}s`;

// The chip in the top bar is small and always there: whole minutes are enough until the
// last one, so it does not tick every second for an hour.
export const chipTime = (seconds: number): string =>
  seconds >= 60 ? `${Math.floor(seconds / 60)} min` : `${Math.max(0, seconds)}s`;

/** The place in the conversation's top bar (`.main-topbar`) where the chip is drawn. */
export const CHIP_SLOT = "computer-use-slot";
/** The window event the app sends when the server says computer use changed. The app
 * keeps the one connection to the server's events (App.tsx) and passes this on, so the
 * panel does not open a second one. */
export const COMPUTER_USE_CHANGED = "coworker:computer-use-changed";

const ENDINGS = ["stopped", "expired", "task_finished", "task_failed", "emergency_stop", "screen_locked", "computer_slept"];

const BOX = "pointer-events-auto w-[440px] max-w-[92vw] rounded-xl2 border border-lineStrong bg-panel shadow-xl p-4 text-left";
const BTN = "text-ui px-3 py-1.5 rounded-lg border border-lineStrong bg-panel disabled:opacity-40";
const BTN_ACCENT = "text-ui px-3 py-1.5 rounded-lg border border-accent text-accent font-medium disabled:opacity-40";

export function ComputerUsePanel({
  hold = false,
  sessionId = "",
  onOpenSession,
}: {
  hold?: boolean;
  /** The conversation on screen: the panel says so when another one asks or holds the screen. */
  sessionId?: string;
  onOpenSession?: (sessionId: string, agent: string) => void;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<ComputerUseStatus | null>(null);
  const [control, setControl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState("");
  const asked = useRef("");

  const refresh = useCallback(async () => {
    try {
      setStatus(await getComputerUse());
    } catch {
      /* the server is restarting: the next look tries again */
    }
  }, []);

  // Look again when the server says something changed, and on a timer: every second
  // while a question is open or an agent holds the screen (the time left), seldom otherwise.
  const live = !!(status?.consent || status?.access);
  const offered = !!(status?.available && status.enabled);
  useEffect(() => {
    void refresh();
    const changed = () => void refresh();
    window.addEventListener(COMPUTER_USE_CHANGED, changed);
    return () => window.removeEventListener(COMPUTER_USE_CHANGED, changed);
  }, [refresh]);
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), live ? 1000 : offered ? 5000 : 30000);
    return () => window.clearInterval(timer);
  }, [live, offered, refresh]);

  // A new question starts from the smaller choice, whatever the agent asked for.
  const consent = status?.consent ?? null;
  useEffect(() => {
    if (consent && consent.id !== asked.current) {
      asked.current = consent.id;
      setControl(false);
      setError("");
    }
  }, [consent]);

  // A notice the person dismissed stays away only until access is given again: the next
  // ending in the same conversation, for the same reason, is new and is shown.
  const active = !!(status?.consent || status?.access);
  useEffect(() => {
    if (active) setDismissed("");
  }, [active]);

  // Settings or the Inbox is open: no agent may click or type meanwhile. Renewed while
  // it stays open, because the server lets a pause lapse when the window goes away.
  const holding = hold && offered;
  useEffect(() => {
    if (!holding) return;
    const token = `window-${Math.random().toString(36).slice(2)}`;
    void holdComputerUse(token).catch(() => undefined);
    const timer = window.setInterval(() => void holdComputerUse(token).catch(() => undefined), 5000);
    return () => {
      window.clearInterval(timer);
      void holdComputerUse(token, true).catch(() => undefined);
    };
  }, [holding]);

  const send = async (call: () => Promise<{ ok: boolean; error?: string; computer_use?: ComputerUseStatus }>) => {
    setBusy(true);
    setError("");
    try {
      const answer = await call();
      if (!answer.ok) setError(answer.error || "");
      if (answer.computer_use) setStatus(answer.computer_use);
      else await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // The tray menu's "Stop computer use" (src-tauri/src/lib.rs): it works while the window
  // is hidden, when the chip's Stop button cannot be reached.
  useEffect(() => {
    const stop = () => {
      stopComputerUse().then((answer) => answer.computer_use && setStatus(answer.computer_use)).catch(() => undefined);
    };
    window.addEventListener("coworker:stop-computer-use", stop);
    return () => window.removeEventListener("coworker:stop-computer-use", stop);
  }, []);

  // The chip in the top bar: whether its details are open, and where the bar is.
  const [open, setOpen] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const chipRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const found = document.getElementById(CHIP_SLOT);
    if (found !== slot) setSlot(found);
  });
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !chipRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  if (!status || !status.available) return null;
  const access = status.access;
  const request = access?.app_request ?? null;
  const ended = !access && !consent && status.ended ? status.ended : null;
  const endedKey = ended ? `${ended.session_id}:${ended.reason}` : "";
  if (!consent && !access && (!ended || dismissed === endedKey)) return null;

  // The name the picker shows for this agent ("Coworker" for the default one), so the
  // question names something the person has seen. The texts put "The agent" in front and
  // the name in quotes: a persona can be called anything, and it must not read as Windows.
  const name = (who: { agent: string; agent_id?: string }) => shortPersonaName(who.agent, who.agent_id);
  const words = (key: string, who: { agent: string; agent_id?: string }, more: Record<string, string> = {}) =>
    name(who) ? t(key, { agent: name(who), ...more }) : t(`${key}_unnamed`, more);

  // The question and the strip are for the whole app, so they can belong to a conversation
  // that is not the one on screen: name it, with a way to open it.
  const elsewhere = (who: { session_id: string; session_title?: string; session_agent?: string; agent_id?: string }) =>
    who.session_id !== sessionId || hold ? (
      <span className="text-meta" data-testid="computer-use-where">
        {t("computeruse.asked_in", { title: who.session_title || t("computeruse.untitled") })}
        {onOpenSession && (
          <>
            {" · "}
            <button
              className="underline"
              onClick={() => onOpenSession(who.session_id, who.session_agent || who.agent_id || "")}
              data-testid="computer-use-open"
            >
              {t("computeruse.open")}
            </button>
          </>
        )}
      </span>
    ) : null;

  // Who holds the screen: a small chip in the top bar, which covers nothing and is in the
  // same place on every page. The sentence it stands for opens on a click. Pages without
  // the top bar (Settings, the Inbox) get the chip in the window's top right corner.
  const waiting = !!access && access.input && (!!request || access.paused);
  const chip = access && (
    <div
      ref={chipRef}
      className={
        "pointer-events-auto relative flex items-center gap-1 rounded-full border border-lineStrong px-1 py-0.5 text-meta " +
        (waiting ? "bg-panel text-muted" : "bg-warnSoft text-warnInk")
      }
      data-testid="computer-use-status"
      data-input={access.input ? "control" : "view"}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        className="flex items-center gap-1.5 rounded-full px-2 py-0.5 whitespace-nowrap"
        onClick={() => setOpen((was) => !was)}
        aria-expanded={open}
        title={t("computeruse.chip_details")}
        data-testid="computer-use-chip"
      >
        <Icon name="monitor" size={13} />
        <span>
          {t(access.input ? "computeruse.chip_control" : "computeruse.chip_view")}
          {" · "}
          {waiting ? t("computeruse.chip_paused") : chipTime(access.seconds_left)}
        </span>
      </button>
      <button
        className="text-meta px-2.5 py-0.5 rounded-full border border-lineStrong bg-panel text-ink disabled:opacity-40"
        disabled={busy}
        onClick={() => send(stopComputerUse)}
        data-testid="computer-use-stop"
      >
        {t("computeruse.stop")}
      </button>
      {open && (
        <div
          className="absolute right-0 top-full mt-2 w-[300px] max-w-[80vw] rounded-lg border border-lineStrong bg-panel text-ink shadow-xl px-3 py-2 text-meta leading-relaxed text-left whitespace-normal z-50"
          data-testid="computer-use-details"
        >
          <div>{words(access.input ? "computeruse.status_control" : "computeruse.status_view", access)}</div>
          <div className="text-muted">
            {t(access.scope === "session" ? "computeruse.scope_session" : "computeruse.scope_turn")}
            {" · "}
            <span data-testid="computer-use-left">{t("computeruse.left", { time: timeLeft(access.seconds_left) })}</span>
          </div>
          {access.input && request && <div className="text-muted">{t("computeruse.asks_app", { name: request.name })}</div>}
          {access.input && !request && access.paused && <div className="text-muted">{t("computeruse.paused")}</div>}
          <div className="text-muted">{t("computeruse.stops_with", { shortcut: status.stop_shortcut })}</div>
          {elsewhere(access) && <div className="text-muted">{elsewhere(access)}</div>}
        </div>
      )}
    </div>
  );

  return (
    <>
    {chip && (slot ? createPortal(chip, slot) : (
      <div className="fixed top-2.5 right-4 z-50 flex pointer-events-none" data-testid="computer-use-chip-corner">{chip}</div>
    ))}
    {/* Below the 48px top bar (`.main-topbar`), so the conversation's title stays readable. */}
    <div
      className="fixed inset-x-0 top-14 z-50 flex flex-col items-center gap-2 pointer-events-none"
      data-testid="computer-use-panel"
    >
      {consent && (
        <div className={BOX} role="dialog" aria-label={t("computeruse.settings_title")} data-testid="computer-use-consent">
          <div className="text-ui font-medium text-ink">
            {words(consent.input ? "computeruse.consent_title_control" : "computeruse.consent_title_view", consent)}
          </div>
          {elsewhere(consent) && <div className="text-muted mt-1">{elsewhere(consent)}</div>}
          <p className="text-meta text-muted mt-2 leading-relaxed">{t("computeruse.consent_shared")}</p>
          {/* One question for both: looking is always part of it, clicking and typing only
              when the person ticks it. Unticked at first, whatever the agent's call needed. */}
          <label className="flex items-start gap-2 mt-3">
            <input type="checkbox" className="mt-1" checked disabled readOnly data-testid="computer-use-view" />
            <span>
              <span className="block text-ui text-ink">{t("computeruse.view_label")}</span>
              <span className="block text-meta text-muted">{t("computeruse.view_desc")}</span>
            </span>
          </label>
          <label className="flex items-start gap-2 mt-2">
            <input
              type="checkbox"
              className="mt-1"
              checked={control}
              onChange={(e) => setControl(e.target.checked)}
              data-testid="computer-use-control"
            />
            <span>
              <span className="block text-ui text-ink">{t("computeruse.control_label")}</span>
              <span className="block text-meta text-muted leading-relaxed">{t("computeruse.control_desc")}</span>
              {control && (
                <>
                  <span className="block text-meta text-muted leading-relaxed mt-1">{t("computeruse.control_limits")}</span>
                  <span className="block text-meta text-warnInk leading-relaxed mt-1">{t("computeruse.control_warning")}</span>
                </>
              )}
              {!control && (
                <span className="block text-meta text-faint leading-relaxed mt-1">{t("computeruse.control_later")}</span>
              )}
            </span>
          </label>
          <p className="text-meta text-muted mt-3">{t("computeruse.stop_hint", { shortcut: status.stop_shortcut })}</p>
          <div className="flex flex-wrap gap-2 mt-3">
            <button
              className={BTN_ACCENT}
              disabled={busy}
              onClick={() => send(() => answerComputerUseConsent(consent.id, { allow: true, input: control, scope: "turn" }))}
              data-testid="computer-use-allow-turn"
            >
              {t("computeruse.allow_turn")}
            </button>
            <button
              className={BTN}
              disabled={busy}
              onClick={() => send(() => answerComputerUseConsent(consent.id, { allow: true, input: control, scope: "session" }))}
              data-testid="computer-use-allow-session"
            >
              {t("computeruse.allow_session")}
            </button>
            <button
              className={BTN}
              disabled={busy}
              onClick={() => send(() => answerComputerUseConsent(consent.id, { allow: false }))}
              data-testid="computer-use-deny"
            >
              {t("computeruse.deny")}
            </button>
          </div>
        </div>
      )}

      {access && request && (
        <div className={BOX} role="dialog" aria-label={t("computeruse.settings_title")} data-testid="computer-use-app">
          <div className="text-ui font-medium text-ink">
            {words("computeruse.app_title", access, { name: request.name })}
          </div>
          <div className="text-meta text-faint mt-1 break-all" data-testid="computer-use-app-path">{request.app}</div>
          {elsewhere(access) && <div className="text-muted mt-1">{elsewhere(access)}</div>}
          <p className="text-meta text-muted mt-2">{t("computeruse.app_wait")}</p>
          <div className="flex flex-wrap gap-2 mt-3">
            <button
              className={BTN_ACCENT}
              disabled={busy}
              onClick={() => send(() => answerComputerUseApp(request.app, "session"))}
              data-testid="computer-use-app-session"
            >
              {t("computeruse.app_session", { name: request.name })}
            </button>
            <button
              className={BTN}
              disabled={busy}
              onClick={() => send(() => answerComputerUseApp(request.app, "always"))}
              data-testid="computer-use-app-always"
            >
              {t("computeruse.app_always", { name: request.name })}
            </button>
            <button
              className={BTN}
              disabled={busy}
              onClick={() => send(() => answerComputerUseApp(request.app, "deny"))}
              data-testid="computer-use-app-deny"
            >
              {t("computeruse.deny")}
            </button>
          </div>
        </div>
      )}

      {ended && (
        <div
          className="pointer-events-auto flex items-center gap-3 rounded-full border border-line bg-panel text-muted px-4 py-1.5 text-meta shadow"
          data-testid="computer-use-ended"
        >
          <span>
            {t(ENDINGS.includes(ended.reason) ? `computeruse.ended_${ended.reason}` : "computeruse.ended_other")}
          </span>
          <button className="text-meta text-faint" onClick={() => setDismissed(endedKey)} data-testid="computer-use-dismiss">
            {t("computeruse.dismiss")}
          </button>
        </div>
      )}

      {error && (
        <div className="pointer-events-auto rounded-lg border border-line bg-panel text-danger px-3 py-1.5 text-meta" data-testid="computer-use-error">
          {t("computeruse.error", { error })}
        </div>
      )}
    </div>
    </>
  );
}
