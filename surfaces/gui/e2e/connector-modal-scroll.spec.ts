import { expect } from "@playwright/test";
import { test } from "./fixtures";

const email = {
  name: "email",
  title: "Email (IMAP)",
  icon: "✉",
  blurb: "Read, search, and send mail from any IMAP account — Gmail, iCloud, Fastmail, or custom.",
  auth: "app_password",
  two_way: false,
  logo: "email",
  fields: [
    { key: "address", label: "Email address", secret: false, required: true, help: "", placeholder: "you@gmail.com" },
    {
      key: "app_password",
      label: "App password",
      secret: true,
      required: true,
      help: "Gmail/iCloud: generate an app password (requires 2-step verification). Not your account password.",
      placeholder: "",
    },
    {
      key: "display_name",
      label: "Display name",
      secret: false,
      required: false,
      help: "Shown as the From name on sent mail.",
      placeholder: "",
    },
    {
      key: "imap_host",
      label: "IMAP host (advanced)",
      secret: false,
      required: false,
      help: "Only needed for providers we don't auto-detect.",
      placeholder: "imap.example.com",
    },
    { key: "imap_port", label: "IMAP port (advanced)", secret: false, required: false, help: "", placeholder: "993" },
    { key: "smtp_host", label: "SMTP host (advanced)", secret: false, required: false, help: "", placeholder: "smtp.example.com" },
    { key: "smtp_port", label: "SMTP port (advanced)", secret: false, required: false, help: "", placeholder: "587" },
  ],
  instructions: [
    "Gmail: turn on 2-Step Verification, then create an app password at myaccount.google.com/apppasswords.",
    "iCloud: generate an app-specific password at account.apple.com → Sign-In and Security.",
    "Enter your address and the app password below. Gmail, iCloud, and Fastmail servers are detected automatically; for other providers fill in the IMAP/SMTP hosts.",
    "Note: Google Workspace and Microsoft 365 accounts often have IMAP or app passwords disabled by the org admin.",
  ],
  available: true,
  connected: false,
  enabled: false,
  account: null,
  tools: [],
  managed: false,
  managed_profile: false,
  channels: false,
  allowed_users: [],
};

for (const height of [600, 1200]) {
  test(`Email setup keeps Connect reachable at a window height of ${height}px`, async ({ page }) => {
    await page.setViewportSize({ width: 1000, height });
    await page.route("**/v1/connectors", (route) => route.fulfill({ json: { connectors: [email] } }));
    await page.goto("/");
    await page.getByTestId("account-row").click();
    await page.getByRole("button", { name: "Connectors", exact: true }).click();
    await page.getByTestId("connector-email").getByRole("button", { name: "Connect", exact: true }).click();

    const dialog = page.getByRole("dialog", { name: /Email \(IMAP\)/ });
    const connect = dialog.getByRole("button", { name: "Connect", exact: true });
    await expect(dialog).toBeVisible();
    if (height === 600) {
      await dialog.hover({ position: { x: 24, y: 24 } });
      await page.mouse.wheel(0, 1200);
    }
    await expect(connect).toBeInViewport({ ratio: 1 });
    await connect.click({ trial: true });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
}
