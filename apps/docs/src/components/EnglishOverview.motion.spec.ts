// @vitest-environment node
import { fileURLToPath } from "node:url";
import { compile } from "sass";
import { expect, it } from "vitest";

// Issue #796: the landing hero must be legible at first paint. Entrance
// motion may move content, but must never start text or CTAs from a
// near-invisible opacity, color, filter, or visibility state.
const css = compile(
  fileURLToPath(new URL("./EnglishOverview.module.scss", import.meta.url)),
).css.replace(/\/\*[\s\S]*?\*\//g, "");

const legibilityProperties = /^(opacity|color|filter|visibility|-webkit-text-fill-color)$/;
const heroSelectors = [
  ".hero > *",
  ".hero h1",
  ".hero-description",
  ".hero-actions",
  ".hero-note",
];

function blocks(source: string, prelude: RegExp) {
  const found: { prelude: string; body: string }[] = [];
  let index = 0;
  while (index < source.length) {
    const open = source.indexOf("{", index);
    if (open === -1) break;
    const start = source.lastIndexOf("}", open) + 1;
    const head = source.slice(Math.max(start, index), open).trim();
    let depth = 1;
    let cursor = open + 1;
    while (depth > 0 && cursor < source.length) {
      if (source[cursor] === "{") depth += 1;
      if (source[cursor] === "}") depth -= 1;
      cursor += 1;
    }
    if (prelude.test(head)) {
      found.push({ prelude: head, body: source.slice(open + 1, cursor - 1) });
      index = cursor;
    } else {
      index = open + 1;
    }
  }
  return found;
}

function declarations(body: string) {
  return body
    .replace(/[^{}]*\{|\}/g, ";")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.includes(":"))
    .map((part) => {
      const [name, ...value] = part.split(":");
      return { name: name.trim(), value: value.join(":").trim() };
    });
}

function heroRules() {
  return blocks(css, /^[^@]*\.hero/).filter((rule) =>
    heroSelectors.some((selector) => rule.prelude.includes(selector)),
  );
}

function animationNames() {
  const names = new Set<string>();
  for (const rule of heroRules()) {
    for (const { name, value } of declarations(rule.body)) {
      if (name === "animation" || name === "animation-name") {
        for (const token of value.split(/[\s,]+/)) {
          if (/^[a-z][\w-]*$/i.test(token) && blocks(css, new RegExp(`^@keyframes\\s+${token}$`)).length) {
            names.add(token);
          }
        }
      }
    }
  }
  return [...names];
}

function milliseconds(value: string) {
  const match = /^(-?[\d.]+)(ms|s)$/.exec(value);
  if (!match) return undefined;
  return Number(match[1]) * (match[2] === "s" ? 1000 : 1);
}

it("animates the hero entrance without hiding text or CTAs", () => {
  const names = animationNames();
  expect(names.length, "hero entrance keyframes").toBeGreaterThan(0);
  for (const name of names) {
    for (const keyframes of blocks(css, new RegExp(`^@keyframes\\s+${name}$`))) {
      const hidden = declarations(keyframes.body).filter(({ name }) =>
        legibilityProperties.test(name),
      );
      expect(hidden, `@keyframes ${name} legibility properties`).toEqual([]);
    }
  }
});

it("keeps hero text and CTAs free of transparency-based transitions", () => {
  for (const rule of heroRules()) {
    for (const { name, value } of declarations(rule.body)) {
      if (legibilityProperties.test(name) && name !== "color") {
        throw new Error(`${rule.prelude} sets ${name}: ${value}`);
      }
    }
  }
});

it("finishes the above-the-fold entrance quickly", () => {
  let duration = 0;
  let latestDelay = 0;
  for (const rule of heroRules()) {
    for (const { name, value } of declarations(rule.body)) {
      if (name === "animation") {
        const [first] = value
          .split(/\s+/)
          .map(milliseconds)
          .filter((time) => time !== undefined);
        duration = Math.max(duration, first ?? 0);
      }
      if (name === "animation-duration") {
        duration = Math.max(duration, milliseconds(value) ?? 0);
      }
      if (name === "animation-delay") {
        latestDelay = Math.max(latestDelay, milliseconds(value) ?? 0);
      }
    }
  }
  expect(duration, "hero entrance duration").toBeGreaterThan(0);
  expect(duration + latestDelay, "hero entrance total time").toBeLessThanOrEqual(600);
});
