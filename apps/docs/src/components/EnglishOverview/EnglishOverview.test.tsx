import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { EnglishOverview } from "./EnglishOverview";

beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
});

it("introduces the product with one hero and no article breadcrumb", () => {
  render(<EnglishOverview />);
  const hero = within(screen.getByRole("region", { name: "Video editing with AI" }));
  expect(hero.getAllByRole("link")).toHaveLength(2);
  expect(hero.getByRole("link", { name: "Try a sample edit" })).toHaveAttribute(
    "href", "/en/docs/introduction#make-your-first-edit",
  );
  expect(hero.getByRole("link", { name: "Install Framekit" })).toHaveAttribute(
    "href", "/en/docs/installation",
  );
  expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).not.toBeInTheDocument();
});

it("shows the labeled workflow illustration and links to product and contributor guides", () => {
  render(<EnglishOverview />);
  expect(screen.getByRole("figure", { name: "Framekit workflow illustration" })).toHaveTextContent("Illustration");
  expect(
    screen.getByRole("link", { name: /Work with a Framekit project/ }),
  ).toHaveAttribute("href", "/en/docs/headless-editing");
  expect(
    screen.getByRole("link", { name: /Set up the integration/ }),
  ).toHaveAttribute("href", "/en/docs/final-cut-pro");
  expect(
    screen.getByRole("link", { name: /Become a contributor/ }),
  ).toHaveAttribute("href", "/en/docs/development");
  expect(
    screen.getByRole("heading", { name: "Support Framekit" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("heading", { name: "Our contributors" }),
  ).toBeInTheDocument();
});

it("retains search, theme, and language controls on the landing page", async () => {
  render(<EnglishOverview />);
  const header = within(screen.getByRole("banner"));
  expect(header.getByRole("link", { name: "日本語" })).toBeInTheDocument();
  expect(
    header.getByRole("button", { name: /Switch to .* theme/ }),
  ).toBeInTheDocument();
  await userEvent.click(header.getByRole("button", { name: /^Search docs/ }));
  expect(
    screen.getByRole("dialog", { name: "Search documentation" }),
  ).toBeInTheDocument();
});

it("includes the GitHub star CTA in the single landing footer", () => {
  render(<EnglishOverview />);
  const footer = screen.getByRole("contentinfo");
  const starLink = within(footer).getByRole("link", {
    name: "Star on GitHub (opens in a new tab)",
  });
  expect(starLink).toHaveAttribute(
    "href",
    "https://github.com/morshoto/framekit",
  );
  expect(starLink).toHaveTextContent(/Star on GitHub/);
});
