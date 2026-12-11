import { expect, type Locator } from "@playwright/test";
import { test } from "./fixtures";

const longUrl = `https://example.com/search?q=${"abcdefghij".repeat(30)}`;

async function expectContained(content: Locator, container: Locator) {
  const outer = await container.boundingBox();
  const inner = await content.boundingBox();
  expect(outer).not.toBeNull();
  expect(inner).not.toBeNull();
  expect(inner!.x).toBeGreaterThanOrEqual(outer!.x - 1);
  expect(inner!.x + inner!.width).toBeLessThanOrEqual(outer!.x + outer!.width + 1);
  expect(await content.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
}

for (const width of [1000, 1280]) {
  test.describe(`long URLs at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("user URL stays inside the right-aligned bubble", async ({ page }, testInfo) => {
      await page.goto("/");
      const composer = page.getByPlaceholder(/Ask the coworker/);
      await composer.fill(longUrl);
      await composer.press("Enter");
      const bubble = page.locator(".bubble-user").last();
      await expect(bubble).toContainText(longUrl);
      await page.screenshot({ path: testInfo.outputPath("layout.png") });
      await expectContained(bubble, page.locator(".transcript"));
      const transcript = await page.locator(".transcript").boundingBox();
      expect((await bubble.boundingBox())!.width).toBeLessThanOrEqual(transcript!.width * 0.78 + 1);
    });

    test("assistant URL wraps without truncating the link", async ({ page }, testInfo) => {
      await page.goto("/");
      const composer = page.getByPlaceholder(/Ask the coworker/);
      await composer.fill(longUrl);
      await composer.press("Enter");
      const bubble = page.locator(".bubble-assistant").last();
      await expect(bubble.getByRole("link", { name: longUrl })).toHaveAttribute("href", longUrl);
      await page.screenshot({ path: testInfo.outputPath("layout.png") });
      await expectContained(bubble, page.locator(".transcript"));
    });

    test("automation URL title and instructions leave actions accessible", async ({ page }, testInfo) => {
      await page.goto("/");
      // Use the existing API fixture's edit path, keeping the real form and layout.
      await page.getByTestId("scheduled-task-2").click();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await page.locator(".sched-edit-title").fill(longUrl);
      await page.locator(".sched-detail textarea").fill(longUrl);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      const title = page.locator(".sched-detail-head h2");
      await expect(title).toHaveText(longUrl);
      const instructions = page.locator(".sched-instructions");
      await expect(instructions).toHaveText(longUrl);
      await page.screenshot({ path: testInfo.outputPath("layout.png") });
      await expectContained(instructions, page.locator(".sched-detail"));
      await expectContained(title, page.locator(".sched-detail-head"));
      const actions = page.locator(".sched-detail-head .sched-actions");
      await expectContained(actions, page.locator(".sched-detail-head"));
      const titleBox = (await title.boundingBox())!;
      expect(titleBox.x + titleBox.width).toBeLessThan((await actions.boundingBox())!.x);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(page.locator(".sched-edit-title")).toHaveValue(longUrl);
      await expect(page.locator(".sched-detail textarea")).toHaveValue(longUrl);
    });
  });
}
