import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { start } from "../server.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.OW_PLAYWRIGHT_MODULE);
const ui = await start({
  port: 0, serviceUrl: process.env.OW_EVALS_URL,
  serviceId: "eval-qualification", namespace: "test",
});
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.OW_EVALS_CHROME });
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error=>errors.push(error.message));
  const button = name=>page.getByRole("button",{name,exact:true});
  const heading = name=>page.getByRole("heading",{name,exact:true}).waitFor();
  const section = name=>page.getByRole("navigation",{name:"Agent sections"}).getByRole("link",{name,exact:true});
  const dialog = name=>page.getByRole("dialog",{name,exact:true});
  const screenshots = process.env.OW_EVALS_SCREENSHOTS;
  async function capture(name) {
    if (!screenshots) return;
    await mkdir(screenshots,{recursive:true});
    await page.screenshot({path:join(screenshots,`managed-agents-${name}.png`),fullPage:true});
  }

  await page.goto(ui.url + "/#agents");
  await page.locator("#token").fill(process.env.OW_MANAGED_AGENT_TOKEN);
  await button("Sign in").click();
  await page.getByRole("link",{name:"Support demo",exact:true}).click();
  await heading("v2 · Pricing v2");
  await page.getByText("v1 → v2",{exact:true}).waitFor();
  await capture("versions");

  await section("Evals").click();
  await heading("Comparison");
  await page.getByRole("row").filter({hasText:"Pricing regression"}).waitFor();
  assert.equal(await page.getByRole("link",{name:"Open execution ↗"}).count(),2);
  await capture("evals");

  await section("Rollouts").click();
  await heading("Release channels");
  await page.getByText("1 regression",{exact:true}).waitFor();
  await capture("rollouts");
  await button("Promote").click();
  await dialog("Promote version").getByRole("button",{name:"Promote version",exact:true}).click();
  await page.locator(".ma-table tbody tr").first().getByText("support-demo@2 · Pricing v2",{exact:true}).waitFor();
  await button("Roll back").click();
  await dialog("Roll back").getByRole("button",{name:"Roll back",exact:true}).click();
  await page.locator(".ma-table tbody tr").first().getByText("support-demo@1 · Pricing v1",{exact:true}).waitFor();

  await section("Versions").click();
  await button("Copy to draft").click();
  const draft = dialog("New version");
  await draft.getByLabel("Version name").fill("Browser sample");
  await draft.getByRole("button",{name:"Save draft"}).click();
  await heading("Browser sample");
  await section("Documents & skills").click();
  await button("Upload").click();
  const uploader = dialog("Upload asset");
  await uploader.getByLabel("Asset ID").fill("ticket-guidance");
  await uploader.getByLabel("Name",{exact:true}).fill("Ticket guidance");
  await uploader.getByLabel("Type",{exact:true}).selectOption("skill");
  await uploader.locator("input[type=file]").setInputFiles({
    name:"SKILL.md",mimeType:"text/markdown",
    buffer:Buffer.from("---\nname: ticket-guidance\ndescription: Guidance for support tickets\n---\nRequest supervisor review."),
  });
  await uploader.getByRole("button",{name:"Upload",exact:true}).click();
  await page.getByText("Ticket guidance",{exact:true}).click();
  await button("Preview").click();
  assert.match(await dialog("Ticket guidance · v1").innerText(), /Request supervisor review/);
  await dialog("Ticket guidance · v1").getByRole("button",{name:"Close panel"}).click();
  await button("Pin to draft").click();
  await dialog("Pin revision").getByRole("button",{name:"Pin to draft",exact:true}).click();
  await section("Versions").click();
  await page.getByText("ticket-guidance · v1",{exact:true}).waitFor();
  await button("Publish version").click();
  await dialog("Publish version").getByRole("button",{name:"Publish version",exact:true}).click();
  await heading("v3 · Browser sample");

  await page.setViewportSize({width:390,height:844});
  await section("Rollouts").click();
  await heading("Release channels");
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors,[]);
  console.log("Verified managed version, asset, eval, and rollout UI with the real service.");
} finally {
  await browser?.close();
  await new Promise(resolve=>ui.server.close(resolve));
}
