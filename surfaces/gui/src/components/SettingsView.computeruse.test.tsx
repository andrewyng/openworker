// The computer-use card on Settings ▸ General (OPE-486): the switch, why it is not
// available, and the programs the person allowed for good.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerUseStatus } from "../api";

const calls = vi.hoisted(() => ({
  getComputerUse: vi.fn(),
  setComputerUse: vi.fn(),
  forgetComputerUseApp: vi.fn(),
}));
vi.mock("../api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../api")>()), ...calls }));
vi.mock("../tauri", () => ({ isTauri: () => false, pickFolder: vi.fn() }));

import { ComputerUseCard } from "./SettingsView";

const status: ComputerUseStatus = {
  available: true, reason: null, enabled: false, stop_shortcut: "Ctrl+Alt+Escape",
  consent: null, access: null, ended: null, apps: [],
};

beforeEach(() => Object.values(calls).forEach((call) => call.mockReset()));
afterEach(cleanup);

describe("ComputerUseCard", () => {
  it("is off at first and switches on and off", async () => {
    calls.getComputerUse.mockResolvedValue(status);
    calls.setComputerUse.mockResolvedValue({ ok: true, computer_use: { ...status, enabled: true } });
    render(<ComputerUseCard />);
    const toggle = (await screen.findByTestId("computer-use-toggle")) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByTestId("computer-use-card").textContent).toContain("None yet.");
    fireEvent.click(toggle);
    await waitFor(() => expect(calls.setComputerUse).toHaveBeenCalledWith(true));
    await waitFor(() => expect(toggle.checked).toBe(true));
    calls.setComputerUse.mockResolvedValue({ ok: true, computer_use: status });
    fireEvent.click(toggle);
    await waitFor(() => expect(calls.setComputerUse).toHaveBeenLastCalledWith(false));
    await waitFor(() => expect(toggle.checked).toBe(false));
  });

  it("says why when this computer cannot offer it, and cannot be switched on", async () => {
    calls.getComputerUse.mockResolvedValue({ ...status, available: false, reason: "The helper program was not found." });
    render(<ComputerUseCard />);
    const toggle = (await screen.findByTestId("computer-use-toggle")) as HTMLInputElement;
    expect(toggle.disabled).toBe(true);
    expect(screen.getByTestId("computer-use-unavailable").textContent).toBe("The helper program was not found.");
    expect(screen.queryByTestId("computer-use-forget")).toBeNull();
  });

  it("shows the server's refusal when switching on fails", async () => {
    calls.getComputerUse.mockResolvedValue(status);
    calls.setComputerUse.mockResolvedValue({ ok: false, error: "The helper program did not start." });
    render(<ComputerUseCard />);
    fireEvent.click(await screen.findByTestId("computer-use-toggle"));
    await waitFor(() => expect(screen.getByTestId("computer-use-card").textContent).toContain("The helper program did not start."));
  });

  it("lists the programs allowed for good and removes one", async () => {
    calls.getComputerUse.mockResolvedValue({ ...status, enabled: true, apps: ["c:\\windows\\notepad.exe", "c:\\x\\calc.exe"] });
    calls.forgetComputerUseApp.mockResolvedValue({ ok: true, apps: ["c:\\x\\calc.exe"] });
    render(<ComputerUseCard />);
    const card = await screen.findByTestId("computer-use-card");
    expect(card.textContent).toContain("c:\\windows\\notepad.exe");
    fireEvent.click(screen.getAllByTestId("computer-use-forget")[0]);
    await waitFor(() => expect(calls.forgetComputerUseApp).toHaveBeenCalledWith("c:\\windows\\notepad.exe"));
    await waitFor(() => expect(card.textContent).not.toContain("notepad.exe"));
    expect(card.textContent).toContain("c:\\x\\calc.exe");
  });
});
