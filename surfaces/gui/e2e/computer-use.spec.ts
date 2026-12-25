// Computer use in the desktop window (OPE-486), through the real app with a scripted
// server: one question with two choices, the question about a program, the chip in the
// top bar with its details, the pause while Settings is open, Stop, and the Settings card.
// The rules themselves (who may answer, what is refused) are the server's and the helper
// program's; tests/test_computer_use.py covers them.
import { expect } from "@playwright/test";
import { test } from "./fixtures";

const base = {
  available: true, reason: null, enabled: true, stop_shortcut: "Ctrl+Alt+Escape",
  consent: null, access: null, ended: null, apps: [] as string[],
};
const who = { session_id: "cu-other", agent: "Cowork", agent_id: "cowork", session_title: "Identifying Open Windows", session_agent: "cowork" };

/** A server that keeps the computer-use state and records what the window sent. */
async function computerUse(page: import("@playwright/test").Page, start: Record<string, unknown>) {
  let state: any = { ...base, ...start };
  const sent: { path: string; body: any }[] = [];
  const access = (over: Record<string, unknown>) => ({
    ...who, input: true, scope: "session", seconds_left: 3595, paused: false, app_request: null, ...over,
  });
  await page.route(/\/v1\/(settings\/)?computer-use(\/[a-z/]+)?(\?.*)?$/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET") return route.fulfill({ json: state });
    const body = request.postDataJSON() ?? {};
    sent.push({ path, body });
    if (path.endsWith("/consent")) {
      state = body.allow
        ? { ...state, consent: null, access: access({ input: body.input, scope: body.scope, paused: true, app_request: body.input ? { app: "c:\\windows\\notepad.exe", name: "notepad.exe" } : null }) }
        : { ...state, consent: null };
    } else if (path.endsWith("/app/forget")) {
      state = { ...state, apps: state.apps.filter((app: string) => app !== body.app) };
      return route.fulfill({ json: { ok: true, apps: state.apps } });
    } else if (path.endsWith("/app")) {
      state = { ...state, access: { ...state.access, paused: false, app_request: null }, apps: body.answer === "always" ? [body.app] : state.apps };
    } else if (path.endsWith("/stop")) {
      state = { ...state, access: null, ended: { session_id: who.session_id, reason: "stopped" } };
    } else if (path.endsWith("/hold")) {
      return route.fulfill({ json: { ok: true } });
    } else if (path.endsWith("/settings/computer-use")) {
      state = { ...state, enabled: !!body.computer_use };
    }
    return route.fulfill({ json: { ok: true, computer_use: state } });
  });
  return { sent, of: (end: string) => sent.filter((call) => call.path.endsWith(end)) };
}

test("one question gives view and control; the program is asked about; the chip shows it and stops it", async ({ page }) => {
  const server = await computerUse(page, { consent: { id: "q1", ...who, input: false } });
  await page.goto("/");

  // The question, raised by a look in another conversation.
  const card = page.getByTestId("computer-use-consent");
  await expect(card).toContainText('The agent "Coworker" wants to view your computer');
  await expect(page.getByTestId("computer-use-where")).toContainText("In the conversation “Identifying Open Windows” · Open");
  await expect(page.getByTestId("computer-use-view")).toBeChecked();
  await expect(page.getByTestId("computer-use-view")).toBeDisabled();
  await expect(page.getByTestId("computer-use-control")).not.toBeChecked();
  await expect(card).not.toContainText("some of it cannot be undone");
  // No chip yet: nothing was given.
  await expect(page.getByTestId("computer-use-status")).toHaveCount(0);

  await page.getByTestId("computer-use-control").check();
  await expect(card).toContainText("some of it cannot be undone");
  await page.screenshot({ path: "test-results/computer-use-question.png" });
  await page.getByTestId("computer-use-allow-session").click();
  expect(server.of("/consent")[0].body).toEqual({ id: "q1", allow: true, input: true, scope: "session" });

  // The program question; the chip is grey and says paused meanwhile.
  await expect(page.getByTestId("computer-use-app")).toContainText('The agent "Coworker" wants to click and type in notepad.exe');
  await expect(page.getByTestId("computer-use-app-path")).toHaveText("c:\\windows\\notepad.exe");
  await expect(page.getByTestId("computer-use-chip")).toHaveText("Screen: control · paused");
  await page.getByTestId("computer-use-app-always").click();
  expect(server.of("/app")[0].body).toEqual({ app: "c:\\windows\\notepad.exe", answer: "always" });
  await expect(page.getByTestId("computer-use-app")).toHaveCount(0);

  // The chip sits in the top bar and covers nothing; the sentence opens on a click.
  const chip = page.locator("#computer-use-slot").getByTestId("computer-use-status");
  await expect(chip).toBeVisible();
  await expect(page.getByTestId("computer-use-chip")).toHaveText("Screen: control · 59 min");
  const bar = await page.locator(".main-topbar").boundingBox();
  const box = await chip.boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(bar!.y);
  expect(box!.y + box!.height).toBeLessThanOrEqual(bar!.y + bar!.height);
  // The title ends before the chip begins, also in a narrow window.
  const title = await page.locator(".main-title").boundingBox();
  expect(title!.x + title!.width).toBeLessThanOrEqual(box!.x);
  await page.getByTestId("computer-use-chip").click();
  const details = page.getByTestId("computer-use-details");
  await expect(details).toContainText('The agent "Coworker" can control your screen');
  await expect(details).toContainText("this session");
  await expect(details).toContainText("Ctrl+Alt+Escape stops");
  await expect(details).toContainText("In the conversation “Identifying Open Windows”");
  await page.screenshot({ path: "test-results/computer-use-chip.png" });
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);

  // Settings open: the window tells the server to hold every agent's input, the chip
  // moves to the corner, and the program allowed for good is listed and can be removed.
  await page.getByTestId("account-row").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByTestId("computer-use-card")).toContainText("c:\\windows\\notepad.exe");
  await expect.poll(() => server.of("/hold").some((call) => call.body.release === false)).toBe(true);
  await expect(page.getByTestId("computer-use-chip-corner")).toBeVisible();
  await page.getByTestId("computer-use-forget").click();
  await expect(page.getByTestId("computer-use-card")).toContainText("None yet.");
  await page.getByTestId("settings-back").click();
  await expect.poll(() => server.of("/hold").some((call) => call.body.release === true)).toBe(true);

  // Stop ends it, and the notice says so.
  await page.getByTestId("computer-use-stop").click();
  expect(server.of("/stop")).toHaveLength(1);
  await expect(page.getByTestId("computer-use-status")).toHaveCount(0);
  await expect(page.getByTestId("computer-use-ended")).toContainText("Screen access is off");
  await page.getByTestId("computer-use-dismiss").click();
  await expect(page.getByTestId("computer-use-ended")).toHaveCount(0);
});

test("left unticked, the answer gives view only", async ({ page }) => {
  const server = await computerUse(page, { consent: { id: "q2", ...who, input: true } });
  await page.goto("/");
  await expect(page.getByTestId("computer-use-consent")).toContainText('The agent "Coworker" wants to control your computer');
  await expect(page.getByTestId("computer-use-control")).not.toBeChecked();
  await page.getByTestId("computer-use-allow-turn").click();
  expect(server.of("/consent")[0].body).toEqual({ id: "q2", allow: true, input: false, scope: "turn" });
  await expect(page.getByTestId("computer-use-status")).toHaveAttribute("data-input", "view");
  await expect(page.getByTestId("computer-use-app")).toHaveCount(0);
});

test("Settings: the switch turns computer use on and off", async ({ page }) => {
  const server = await computerUse(page, { enabled: false });
  await page.goto("/");
  await page.getByTestId("account-row").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const toggle = page.getByTestId("computer-use-toggle");
  await expect(toggle).not.toBeChecked();
  // The switch shows the server's answer, so it changes once the answer is back.
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(server.of("/settings/computer-use")[0].body).toEqual({ computer_use: true });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  expect(server.of("/settings/computer-use")[1].body).toEqual({ computer_use: false });
});
