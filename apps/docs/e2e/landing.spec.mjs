import { test, expect } from "./fixture.mjs";
import AxeBuilder from "@axe-core/playwright";

const contributors = [
  {
    login: "morshoto",
    type: "User",
    html_url: "https://github.com/morshoto",
    avatar_url: "https://avatars.githubusercontent.com/u/103382369",
  },
  {
    login: "renovate[bot]",
    type: "Bot",
    html_url: "https://github.com/apps/renovate",
    avatar_url: "https://avatars.githubusercontent.com/in/2740",
  },
];
test.beforeEach(async ({ page }) => {
  await page.route("https://api.github.com/**", (route) =>
    route.fulfill({
      json: route.request().url().includes("/contributors")
        ? contributors
        : {
            encoding: "base64",
            content: Buffer.from("github: morshoto").toString("base64"),
          },
    }),
  );
  await page.route("https://avatars.githubusercontent.com/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="#7060b5"/><circle cx="24" cy="19" r="8" fill="#fff"/><path d="M9 45a15 15 0 0 1 30 0" fill="#fff"/></svg>',
    }),
  );
  await page.route("https://github.com/*.png*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="52" height="52"><rect width="52" height="52" rx="26" fill="#7060b5"/></svg>',
    }),
  );
});

test("all English entry points offer working product and contributor routes", async ({
  page,
  site,
}) => {
  for (const route of ["/", "/en/"]) {
    await page.goto(`${site}${route}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Video editing with AI",
    );
    await expect(
      page.getByRole("navigation", { name: "Breadcrumb" }),
    ).toHaveCount(0);
    await page.getByRole("link", { name: "Install Framekit" }).click();
    await expect(page).toHaveURL(`${site}/en/docs/installation/`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Installation",
    );
  }
  await page.goto(`${site}/en/docs/`);
  await expect(page).toHaveURL(`${site}/en/docs/introduction/`);
  for (const [name, slug, heading] of [
    [/Work with a Framekit project/, "headless-editing", "Headless Editing"],
    [/Set up the integration/, "final-cut-pro", "Final Cut Pro"],
    [/Become a contributor/, "development", "Development"],
  ]) {
    await page.goto(`${site}/`);
    await page.getByRole("link", { name }).click();
    await expect(page).toHaveURL(`${site}/en/docs/${slug}/`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading);
  }
});

test("community includes automated contributors and survives GitHub failures", async ({
  page,
  site,
}) => {
  await page.goto(`${site}/`);
  await expect(
    page.getByRole("link", { name: /renovate.*automated contributor/i }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Become a sponsor" }),
  ).toHaveAttribute("href", "https://github.com/sponsors/morshoto");
  await page.evaluate(() => sessionStorage.clear());
  await page.route("https://api.github.com/**", (route) =>
    route.fulfill({ status: 403, json: { message: "Rate limit" } }),
  );
  await page.reload();
  await expect(page.getByText(/GitHub is unavailable/)).toBeVisible();
  await expect(
    page.getByRole("link", { name: /View all contributors/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Become a sponsor" }),
  ).toBeVisible();
});

test("the landing page links to a real edit in the documentation", async ({ page, site }) => {
  await page.goto(`${site}/en/`);
  await expect(page.locator("video")).toHaveCount(0);
  await expect(page.getByRole("figure", { name: "Framekit workflow illustration" })).toBeVisible();
  await page.getByRole("link", { name: "Try a sample edit" }).click();
  await expect(page).toHaveURL(`${site}/en/docs/introduction/#make-your-first-edit`);
  await expect(page.getByRole("heading", { name: "Make your first edit" })).toBeVisible();
  await expect(page.getByText("node first-video.mjs sample.webm", { exact: true })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Your First Video", exact: true }).click();
  await expect(page).toHaveURL(`${site}/en/docs/your-first-video/`);
  await expect(page.getByRole("link", { name: "recorded example", exact: true })).toBeVisible();
  await expect(page.locator("video")).toHaveCount(0);
});

test("responsive themes and enlarged text stay readable and accessible", async ({
  page,
  site,
}, info) => {
  test.skip(info.project.name !== "chromium", "deterministic layout matrix");
  for (const theme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [
      320, 375, 580, 581, 760, 761, 800, 801, 1000, 1001, 1440, 1920,
    ]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${site}/`, { waitUntil: "networkidle" });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `${theme} at ${width}`,
      ).toBe(true);
      await expect(
        page.getByRole("link", { name: "Install Framekit" }),
      ).toBeVisible();
      await expect(page.getByRole("link", { name: "Try a sample edit" })).toBeVisible();
      if ([375, 1440].includes(width)) {
        await expect(page.getByRole("banner")).toHaveCSS("border-bottom-width", "0px");
        await expect(page.getByRole("contentinfo")).toHaveCSS("border-top-width", "0px");
        await expect(page.locator("[data-workflow-demo]")).toHaveCSS("border-top-width", "0px");
        if (width === 1440) {
          expect(await page.getByRole("heading", { level: 1 }).evaluate(element => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return range.getClientRects().length;
          })).toBe(1);
        }
        expect((await new AxeBuilder({ page }).analyze()).violations).toEqual(
          [],
        );
        await info.attach(`landing-${theme}-${width}`, {
          body: await page.screenshot({
            fullPage: true,
            animations: "disabled",
          }),
          contentType: "image/png",
        });
      }
    }
  }
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`${site}/`, { waitUntil: "networkidle" });
  const description = page.getByText(/Use Framekit to inspect your project/);
  const before = await description.evaluate((element) =>
    parseFloat(getComputedStyle(element).fontSize),
  );
  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  await expect
    .poll(() =>
      description.evaluate((element) =>
        parseFloat(getComputedStyle(element).fontSize),
      ),
    )
    .toBeGreaterThanOrEqual(before * 1.9);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.getByRole("link", { name: "Install Framekit" }).focus();
  await expect(page.getByRole("link", { name: "Install Framekit" })).toBeFocused();
});

test("landing content and navigation work without JavaScript", async ({
  browser,
  site,
}) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  try {
    await page.goto(`${site}/`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Video editing with AI",
    );
    await expect(
      page.getByRole("link", { name: "Try a sample edit" }),
    ).toBeVisible();
    await expect(
      page.getByRole("figure", { name: "Framekit workflow illustration" }),
    ).toBeVisible();
    await expect(
      page.getByRole("contentinfo").getByRole("link", { name: "Releases" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Become a sponsor" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Install Framekit" }).click();
    await expect(page).toHaveURL(`${site}/en/docs/installation/`);
  } finally {
    await context.close();
  }
});
