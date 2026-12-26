// Computer use in the desktop window (OPE-486): the question, the program question,
// the status with time left, Stop, and the pause while Settings is open.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComputerUseStatus } from "../api";

const api = vi.hoisted(() => ({
  getComputerUse: vi.fn(),
  answerComputerUseConsent: vi.fn(),
  answerComputerUseApp: vi.fn(),
  stopComputerUse: vi.fn(),
  holdComputerUse: vi.fn(),
}));
vi.mock("../api", () => api);

import { COMPUTER_USE_CHANGED, ComputerUsePanel, timeLeft } from "./ComputerUsePanel";

const base: ComputerUseStatus = {
  available: true, reason: null, enabled: true, stop_shortcut: "Ctrl+Alt+Escape",
  consent: null, access: null, ended: null, apps: [],
};
const consent = (input: boolean): ComputerUseStatus => ({
  ...base, consent: { id: "q1", session_id: "s1", agent: "Coworker", input },
});
const access = (over: Partial<NonNullable<ComputerUseStatus["access"]>> = {}): ComputerUseStatus => ({
  ...base,
  access: { session_id: "s1", agent: "Coworker", input: true, scope: "session", seconds_left: 252, paused: false, app_request: null, ...over },
});

// What App.tsx does with a server event: only a computer-use change is passed on.
const onEvent = (msg: { type: string }) => {
  if (msg.type === "computer_use") window.dispatchEvent(new Event(COMPUTER_USE_CHANGED));
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
beforeEach(() => {
  Object.values(api).forEach((mock) => mock.mockReset());
  api.holdComputerUse.mockResolvedValue({ ok: true, paused: true });
});

const show = async (status: ComputerUseStatus, hold = false) => {
  api.getComputerUse.mockResolvedValue(status);
  const view = render(<ComputerUsePanel hold={hold} />);
  await act(async () => undefined);
  return view;
};

// The lines of the opened chip, joined with "|".
const details = () => Array.from(screen.getByTestId("computer-use-details").children).map((line) => line.textContent).join("|");

describe("ComputerUsePanel", () => {
  it("shows nothing when computer use is not offered or nothing is happening", async () => {
    await show({ ...base, available: false, reason: "Computer use is available on Windows only." });
    expect(screen.queryByTestId("computer-use-panel")).toBeNull();
    cleanup();
    await show(base);
    expect(screen.queryByTestId("computer-use-panel")).toBeNull();
  });

  it("asks to view; left as it is, the answer gives view only", async () => {
    api.answerComputerUseConsent.mockResolvedValue({ ok: true, computer_use: access({ input: false, scope: "turn" }) });
    await show(consent(false));
    const box = screen.getByTestId("computer-use-consent");
    expect(box.textContent).toContain('The agent "Coworker" wants to view your computer');
    expect(box.textContent).toContain("sends them to the model provider");
    expect(box.textContent).toContain("Press Ctrl+Alt+Escape to stop it at any time.");
    // Looking is always part of it; clicking and typing is offered, unticked.
    expect((screen.getByTestId("computer-use-view") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("computer-use-view") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId("computer-use-control") as HTMLInputElement).checked).toBe(false);
    expect(box.textContent).toContain("If the task needs a click, you are asked once more.");
    fireEvent.click(screen.getByTestId("computer-use-allow-turn"));
    await waitFor(() => expect(screen.getByTestId("computer-use-status")).toBeTruthy());
    expect(api.answerComputerUseConsent).toHaveBeenCalledWith("q1", { allow: true, input: false, scope: "turn" });
    expect(screen.getByTestId("computer-use-status").getAttribute("data-input")).toBe("view");
  });

  it("gives control on a question a look raised, so a task is asked about once", async () => {
    api.answerComputerUseConsent.mockResolvedValue({ ok: true, computer_use: access() });
    await show(consent(false));
    fireEvent.click(screen.getByTestId("computer-use-control"));
    fireEvent.click(screen.getByTestId("computer-use-allow-session"));
    await waitFor(() => expect(api.answerComputerUseConsent).toHaveBeenCalledWith("q1", { allow: true, input: true, scope: "session" }));
  });

  it("a control question starts unticked, shows the limits once ticked, and gives control only then", async () => {
    api.answerComputerUseConsent.mockResolvedValue({ ok: true, computer_use: access() });
    await show(consent(true));
    const box = screen.getByTestId("computer-use-consent");
    expect(box.textContent).toContain('The agent "Coworker" wants to control your computer');
    expect((screen.getByTestId("computer-use-control") as HTMLInputElement).checked).toBe(false);
    expect(box.textContent).not.toContain("some of it cannot be undone");
    fireEvent.click(screen.getByTestId("computer-use-control"));
    expect(box.textContent).toContain("It cannot use a terminal, the Run box, a code editor with a terminal, or this OpenWorker window.");
    expect(box.textContent).toContain("some of it cannot be undone");
    fireEvent.click(screen.getByTestId("computer-use-allow-session"));
    await waitFor(() => expect(api.answerComputerUseConsent).toHaveBeenCalled());
    expect(api.answerComputerUseConsent).toHaveBeenCalledWith("q1", { allow: true, input: true, scope: "session" });
  });

  it("gives view only when the person leaves the choice as it is", async () => {
    api.answerComputerUseConsent.mockResolvedValue({ ok: true, computer_use: base });
    await show(consent(true));
    fireEvent.click(screen.getByTestId("computer-use-allow-turn"));
    await waitFor(() => expect(api.answerComputerUseConsent).toHaveBeenCalledWith("q1", { allow: true, input: false, scope: "turn" }));
  });

  it("denies", async () => {
    api.answerComputerUseConsent.mockResolvedValue({ ok: true, computer_use: base });
    await show(consent(true));
    fireEvent.click(screen.getByTestId("computer-use-deny"));
    await waitFor(() => expect(api.answerComputerUseConsent).toHaveBeenCalledWith("q1", { allow: false }));
    await waitFor(() => expect(screen.queryByTestId("computer-use-consent")).toBeNull());
  });

  it("a second question does not inherit the earlier choice of control", async () => {
    const view = await show(consent(true));
    fireEvent.click(screen.getByTestId("computer-use-control"));
    api.getComputerUse.mockResolvedValue({ ...base, consent: { id: "q2", session_id: "s2", agent: "Code", input: true } });
    await act(async () => onEvent({ type: "computer_use" }));
    await waitFor(() => expect(screen.getByTestId("computer-use-consent").textContent).toContain('The agent "Code" wants'));
    expect((screen.getByTestId("computer-use-control") as HTMLInputElement).checked).toBe(false);
    view.unmount();
  });

  it("shows who holds the screen, what for, the time left and the stop key", async () => {
    await show(access());
    // A small chip: what was given and the minutes left. The sentence opens on a click.
    const strip = screen.getByTestId("computer-use-status");
    expect(screen.getByTestId("computer-use-chip").textContent).toBe("Screen: control · 4 min");
    expect(strip.getAttribute("data-input")).toBe("control");
    expect(screen.queryByTestId("computer-use-details")).toBeNull();
    fireEvent.click(screen.getByTestId("computer-use-chip"));
    expect(details()).toContain('The agent "Coworker" can control your screen|this session · 4 min 12s left|Ctrl+Alt+Escape stops');
    // A click elsewhere closes it.
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("computer-use-details")).toBeNull();
    cleanup();
    await show(access({ input: false, scope: "turn", seconds_left: 9, agent: "" }));
    expect(screen.getByTestId("computer-use-chip").textContent).toBe("Screen: view · 9s");
    fireEvent.click(screen.getByTestId("computer-use-chip"));
    expect(details()).toContain("An agent can view your screen|this turn · 9s left|Ctrl+Alt+Escape stops");
  });

  it("draws the chip in the top bar when there is one, and in the corner when there is not", async () => {
    const bar = document.createElement("div");
    bar.id = "computer-use-slot";
    document.body.appendChild(bar);
    try {
      await show(access());
      await waitFor(() => expect(bar.querySelector('[data-testid="computer-use-status"]')).toBeTruthy());
      expect(screen.queryByTestId("computer-use-chip-corner")).toBeNull();
    } finally {
      cleanup();
      bar.remove();
    }
    await show(access());
    expect(screen.getByTestId("computer-use-chip-corner")).toBeTruthy();
  });

  it("names the default agent as the picker does, and a persona by its own name in quotes", async () => {
    // The server's title for the default agent is "Cowork"; on screen it is "Coworker".
    await show({ ...base, consent: { id: "q1", session_id: "s1", agent: "Cowork", agent_id: "cowork", input: true } });
    expect(screen.getByTestId("computer-use-consent").textContent).toContain('The agent "Coworker" wants to control your computer');
    cleanup();
    await show(access({ agent: "Windows Security", agent_id: "p-1", app_request: { app: "c:\\x.exe", name: "x.exe" } }));
    expect(screen.getByTestId("computer-use-app").textContent).toContain('The agent "Windows Security" wants to click and type in x.exe');
    fireEvent.click(screen.getByTestId("computer-use-chip"));
    expect(details()).toContain('The agent "Windows Security" can control your screen');
  });

  it("names the conversation, with a way to open it, when it is not the one on screen", async () => {
    const asked = { ...base, consent: { id: "q1", session_id: "s1", agent: "Cowork", agent_id: "cowork", input: true, session_title: "Identifying Open Windows", session_agent: "cowork" } };
    const onOpen = vi.fn();
    api.getComputerUse.mockResolvedValue(asked);
    const view = render(<ComputerUsePanel sessionId="s2" onOpenSession={onOpen} />);
    await act(async () => undefined);
    expect(screen.getByTestId("computer-use-where").textContent).toBe("In the conversation “Identifying Open Windows” · Open");
    fireEvent.click(screen.getByTestId("computer-use-open"));
    expect(onOpen).toHaveBeenCalledWith("s1", "cowork");
    // The conversation on screen is the one asking: nothing to add.
    view.rerender(<ComputerUsePanel sessionId="s1" onOpenSession={onOpen} />);
    expect(screen.queryByTestId("computer-use-where")).toBeNull();
    // Settings is open: no conversation is on screen, so it is named again.
    view.rerender(<ComputerUsePanel sessionId="s1" onOpenSession={onOpen} hold />);
    expect(screen.getByTestId("computer-use-where")).toBeTruthy();
    view.unmount();

    api.getComputerUse.mockResolvedValue({ ...access(), access: { ...access().access!, session_title: "", session_agent: "cowork" } });
    render(<ComputerUsePanel sessionId="s2" onOpenSession={onOpen} />);
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId("computer-use-chip"));
    expect(details()).toContain("Ctrl+Alt+Escape stops|In the conversation “untitled” · Open");
  });

  it("stops when the tray menu says so, also with nothing on screen", async () => {
    api.stopComputerUse.mockResolvedValue({ ok: true, computer_use: { ...base, ended: { session_id: "s1", reason: "stopped" } } });
    await show(access());
    await act(async () => { window.dispatchEvent(new CustomEvent("coworker:stop-computer-use")); });
    await waitFor(() => expect(api.stopComputerUse).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("computer-use-status")).toBeNull());
  });

  it("says when input is paused for an answer", async () => {
    await show(access({ paused: true }));
    expect(screen.getByTestId("computer-use-chip").textContent).toBe("Screen: control · paused");
    fireEvent.click(screen.getByTestId("computer-use-chip"));
    expect(details()).toContain("paused for your answer");
  });

  it("asks about a program by name and path, and passes the answer on", async () => {
    const request = { app: "c:\\windows\\notepad.exe", name: "notepad.exe" };
    api.answerComputerUseApp.mockResolvedValue({ ok: true, computer_use: access() });
    await show(access({ paused: true, app_request: request }));
    expect(screen.getByTestId("computer-use-app").textContent).toContain('The agent "Coworker" wants to click and type in notepad.exe');
    expect(screen.getByTestId("computer-use-app-path").textContent).toBe("c:\\windows\\notepad.exe");
    fireEvent.click(screen.getByTestId("computer-use-chip"));
    expect(details()).toContain("asks to use notepad.exe");
    fireEvent.click(screen.getByTestId("computer-use-app-always"));
    await waitFor(() => expect(api.answerComputerUseApp).toHaveBeenCalledWith("c:\\windows\\notepad.exe", "always"));
    await waitFor(() => expect(screen.queryByTestId("computer-use-app")).toBeNull());
  });

  it.each([["computer-use-app-session", "session"], ["computer-use-app-deny", "deny"]])("program answer %s", async (button, answer) => {
    api.answerComputerUseApp.mockResolvedValue({ ok: true, computer_use: access() });
    await show(access({ app_request: { app: "c:\\x.exe", name: "x.exe" } }));
    fireEvent.click(screen.getByTestId(button));
    await waitFor(() => expect(api.answerComputerUseApp).toHaveBeenCalledWith("c:\\x.exe", answer));
  });

  it("Stop ends access and then says why it is off", async () => {
    api.stopComputerUse.mockResolvedValue({ ok: true, computer_use: { ...base, ended: { session_id: "s1", reason: "stopped" } } });
    await show(access());
    fireEvent.click(screen.getByTestId("computer-use-stop"));
    await waitFor(() => expect(screen.getByTestId("computer-use-ended").textContent).toContain("Screen access is off (stopped)"));
    expect(screen.queryByTestId("computer-use-status")).toBeNull();
    fireEvent.click(screen.getByTestId("computer-use-dismiss"));
    expect(screen.queryByTestId("computer-use-panel")).toBeNull();
  });

  it("shows a second ending in the same conversation after the first was dismissed", async () => {
    const stopped = { ...base, ended: { session_id: "s1", reason: "stopped" } };
    await show(stopped);
    fireEvent.click(screen.getByTestId("computer-use-dismiss"));
    expect(screen.queryByTestId("computer-use-ended")).toBeNull();
    api.getComputerUse.mockResolvedValue(access());
    await act(async () => onEvent({ type: "computer_use" }));
    expect(screen.getByTestId("computer-use-status")).toBeTruthy();
    api.getComputerUse.mockResolvedValue(stopped);
    await act(async () => onEvent({ type: "computer_use" }));
    expect(screen.getByTestId("computer-use-ended").textContent).toContain("Screen access is off (stopped)");
  });

  it.each([
    ["emergency_stop", "stopped with Ctrl+Alt+Escape"], ["expired", "time ran out"], ["screen_locked", "the screen was locked"],
    ["task_finished", "the turn that used it finished"], ["something_new", "Screen access is off"],
  ])("ending %s is explained", async (reason, words) => {
    await show({ ...base, ended: { session_id: "s1", reason } });
    expect(screen.getByTestId("computer-use-ended").textContent).toContain(words);
  });

  it("shows a refusal from the server", async () => {
    api.answerComputerUseConsent.mockResolvedValue({ ok: false, error: "That question is no longer open.", computer_use: consent(false) });
    await show(consent(false));
    fireEvent.click(screen.getByTestId("computer-use-allow-turn"));
    await waitFor(() => expect(screen.getByTestId("computer-use-error").textContent).toContain("That question is no longer open."));
  });

  it("looks again when the server says something changed, and every second while live", async () => {
    vi.useFakeTimers();
    api.getComputerUse.mockResolvedValue(access({ seconds_left: 61 }));
    render(<ComputerUsePanel />);
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId("computer-use-chip"));
    expect(screen.getByTestId("computer-use-left").textContent).toBe("1 min 01s left");
    api.getComputerUse.mockResolvedValue(access({ seconds_left: 59 }));
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByTestId("computer-use-left").textContent).toBe("59s left");
    api.getComputerUse.mockResolvedValue(consent(false));
    await act(async () => onEvent({ type: "computer_use" }));
    expect(screen.getByTestId("computer-use-consent")).toBeTruthy();
    const before = api.getComputerUse.mock.calls.length;
    await act(async () => onEvent({ type: "automation_run_started" }));
    expect(api.getComputerUse.mock.calls.length).toBe(before);
  });

  it("pauses every agent while Settings is open, renews it, and ends it on leaving", async () => {
    vi.useFakeTimers();
    api.getComputerUse.mockResolvedValue(base);
    const view = render(<ComputerUsePanel hold />);
    await act(async () => undefined);
    expect(api.holdComputerUse).toHaveBeenCalledTimes(1);
    const token = api.holdComputerUse.mock.calls[0][0];
    expect(api.holdComputerUse.mock.calls[0].length).toBe(1);
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(api.holdComputerUse.mock.calls.filter((call) => call[0] === token && !call[1]).length).toBeGreaterThanOrEqual(2);
    view.rerender(<ComputerUsePanel hold={false} />);
    await act(async () => undefined);
    expect(api.holdComputerUse).toHaveBeenLastCalledWith(token, true);
  });

  it("does not pause anything where computer use is off", async () => {
    await show({ ...base, enabled: false }, true);
    expect(api.holdComputerUse).not.toHaveBeenCalled();
  });

  it("formats the time left", () => {
    expect(timeLeft(3599)).toBe("59 min 59s");
    expect(timeLeft(60)).toBe("1 min 00s");
    expect(timeLeft(5)).toBe("5s");
    expect(timeLeft(-3)).toBe("0s");
  });
});
