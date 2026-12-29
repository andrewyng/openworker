// Runs against an isolated installation with an editable agent, a registered
// model profile, and an execution profile. Keeps the trace and closes the sandbox.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.OW_PLAYWRIGHT_MODULE);
const url = new URL(process.env.OW_STUDIO_URL);
const agent = process.env.OW_STUDIO_AGENT;
const token = process.env.OW_STUDIO_TOKEN;
assert(agent && token, "Set OW_STUDIO_AGENT and OW_STUDIO_TOKEN.");
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.OW_EVALS_CHROME,
});
const page = await browser.newPage({ viewport: { width: 1440, height: 890 } });
const dir = process.env.OW_EVALS_SCREENSHOTS;
const button = (name) => page.getByRole("button", { name, exact: true });
if (dir) await mkdir(dir, { recursive: true });
const capture = async (name) => {
  if (dir) await page.screenshot({ path: join(dir, name + ".png") });
};
const go = (hash) => page.goto(new URL(hash, url).href);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
let trace;
try {
  await go("#agents/" + agent + "/configure?section=Guardrails");
  await page.locator("#token").fill(token);
  await button("Sign in").click();
  await page.locator("#studio-redact").check();
  const secret = "ghp_" + "QualificationExample0123456789abcdefghij";
  await page
    .locator("#studio-sample")
    .fill(
      "OWSTUDIO_CHECK. Repeat only the redaction placeholder in this message. Value: " +
        secret,
    );
  await button("Test rule").click();
  await page
    .locator("#studio-preview")
    .getByText(/1 match/)
    .waitFor();
  assert(!(await page.locator("#studio-preview").innerText()).includes(secret));
  await capture("guardrail");
  await button("Try this sample").click();
  await button("Send").click();
  await page
    .locator("#studio-messages article")
    .nth(1)
    .waitFor({ timeout: 180000 });
  assert(
    !(await page.locator("#studio-messages").innerText()).includes(secret),
  );
  assert(
    (
      await page.locator("#studio-messages article").first().innerText()
    ).includes("[SECRET REDACTED]"),
  );
  await page
    .locator("#studio-findings")
    .getByText("Redacted", { exact: true })
    .waitFor();
  await page.locator("#studio-findings summary").first().click();
  await capture("chat");
  trace = await page
    .getByRole("link", { name: "Open full trace" })
    .getAttribute("href");
  await go(trace);
  await page
    .locator(".tr-turns")
    .getByText("Redacted", { exact: true })
    .first()
    .waitFor();
  await page.locator(".tr-turns .guardrail-finding summary").first().click();
  assert(
    (
      await page.locator(".tr-turns .guardrail-finding").first().innerText()
    ).includes("[SECRET REDACTED]"),
  );
  await capture("trace");
  await go("#agents/" + agent + "/try");
  await button("Save as test case").click();
  const dialog = page.getByRole("dialog", { name: "Add to dataset" });
  await dialog
    .getByLabel("Dataset", { exact: true })
    .fill("Studio secret redaction");
  await dialog.getByLabel("Expected response").fill("[SECRET REDACTED]");
  await dialog.getByText("Review captured evidence", { exact: true }).click();
  await dialog.getByLabel("Include request in the saved case").check();
  assert(!(await dialog.innerText()).includes(secret));
  await dialog.getByRole("button", { name: "Save case" }).click();
  await page.waitForURL(/#evals\/evalset_/);
  const dataset = new URL(page.url()).hash;
  if (dir)
    await writeFile(
      join(dir, "links.json"),
      JSON.stringify({ trace, dataset }),
    );
  console.log(JSON.stringify({ trace, dataset }));
  assert.deepEqual(errors, []);
} finally {
  if (trace) {
    await go("#agents/" + agent + "/try");
    await button("Close test chat").click();
    await page.waitForFunction(
      () => !document.querySelector("#studio-session a"),
    );
  }
  await browser.close();
}
