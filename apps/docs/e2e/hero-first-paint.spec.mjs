import { test, expect } from "./fixture.mjs";
import AxeBuilder from "@axe-core/playwright";

// Issue #796: hero copy and CTAs must be readable on the very first frame,
// in both themes, whether or not the visitor allows motion.
for (const colorScheme of ["light", "dark"]) {
  for (const reducedMotion of ["no-preference", "reduce"]) {
    test(`hero is readable at first paint: ${colorScheme}, ${reducedMotion}`, async ({
      page,
      site,
    }) => {
      await page.emulateMedia({ colorScheme, reducedMotion });
      await page.route("**/*", async (route) => {
        const request = route.request();
        if (new URL(request.url()).origin !== new URL(site).origin) {
          await route.abort();
          return;
        }
        if (request.resourceType() === "stylesheet") {
          const response = await route.fetch();
          await route.fulfill({
            response,
            // Freeze every entrance animation on its first frame.
            body: `${await response.text()}\n* { animation-play-state: paused !important; }`,
          });
          return;
        }
        await route.continue();
      });
      await page.goto(`${site}/`);

      const hero = page.getByRole("region", {
        name: "Video editing, in your own words.",
      });
      for (const [name, element] of [
        ["heading", hero.getByRole("heading", { level: 1 })],
        ["heading second line", hero.getByText("in your own words.")],
        ["description", hero.getByText(/Bring your video workflow into Codex/)],
        ["primary CTA", hero.getByRole("link", { name: /^Get started/ })],
        ["secondary CTA", hero.getByRole("link", { name: /^View on GitHub/ })],
        ["copy command", hero.getByRole("button", { name: "Copy code" })],
      ]) {
        await expect(element).toBeVisible();
        const opacity = await element.evaluate((node) => {
          let value = 1;
          for (let current = node; current; current = current.parentElement) {
            value *= Number(getComputedStyle(current).opacity);
          }
          return value;
        });
        expect.soft(opacity, `${name} initial effective opacity`).toBe(1);
      }

      const contrast = await new AxeBuilder({ page })
        .include('section[aria-labelledby="hero-title"]')
        .include('section[aria-labelledby="real-workflow-title"]')
        .withRules(["color-contrast"])
        .analyze();
      expect(contrast.violations).toEqual([]);
    });
  }
}
