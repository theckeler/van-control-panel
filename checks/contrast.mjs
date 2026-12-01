// Fails when text or an icon would be hard to read in light or dark. It reads
// the color tokens straight from frontend/src/index.css, so a changed or new
// theme value is checked without anyone remembering to. Node only.
//
//   node checks/contrast.mjs
//
// It checks pairs of tokens, not screens: a new pairing needs a line below.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// An optional folder argument checks a copy of the repo, to test this script.
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.argv[2] ?? join(here, ".."));
const css = readFileSync(join(root, "frontend/src/index.css"), "utf8");

function block(selector) {
  const start = css.indexOf(`\n${selector} {`);
  if (start === -1) throw new Error(`No "${selector}" block in index.css`);
  const body = css.slice(start, css.indexOf("\n}", start + 1));
  return Object.fromEntries(
    [...body.matchAll(/--([\w-]+):\s*(\d+) (\d+) (\d+);/g)].map(
      ([, name, r, g, b]) => [name, [Number(r), Number(g), Number(b)]],
    ),
  );
}

const light = block(":root");
const themes = { light, dark: { ...light, ...block(':root[data-theme="dark"]') } };

const TEXT = 4.5;
const ICON = 3;

// [foreground, background, minimum]. A background is a token, or a token laid
// over another at some strength, like the class `bg-on/15` on a card.
const tint = (color, alpha) => ({ color, alpha, over: "surface" });
const SHARED = [
  ["ink", "surface", TEXT],
  ["ink", "page", TEXT],
  ["ink-muted", "surface", TEXT],
  ["ink-muted", "page", TEXT],
  ["ink-subtle", "surface", TEXT],
  ["on-text", "surface", TEXT],
  ["off-text", "surface", TEXT],
  ["warn-text", "surface", TEXT],
  ["danger-text", "surface", TEXT],
  ["info-text", "page", ICON], // the focus ring
  ["bright-ink", "on", TEXT],
  ["bright-ink", "off", TEXT],
  ["bright-ink", "warn", TEXT],
  ["deep-ink", "danger", TEXT],
  ["deep-ink", "control", TEXT],
  ["deep-ink", "toast", TEXT],
  ["on", "toast", ICON], // the "worked" check
  // Tinted tiles and chips.
  ["ink", tint("on", 0.15), TEXT],
  ["ink-muted", tint("on", 0.15), TEXT],
  ["ink", tint("off", 0.15), TEXT],
  ["ink-muted", tint("off", 0.15), TEXT],
  ["ink", tint("warn", 0.25), TEXT],
  ["ink-muted", tint("warn", 0.25), TEXT],
  ["ink", tint("on", 0.2), TEXT],
  ["ink-muted", tint("on", 0.2), TEXT],
  ["ink", tint("danger", 0.1), TEXT],
  ["ink-muted", tint("danger", 0.1), TEXT],
];
// The soft "on" relay tile exists only in dark.
const DARK_ONLY = [
  ["ink", tint("on", 0.18), TEXT],
  ["on-text", tint("on", 0.18), TEXT],
];

function color(theme, name) {
  const value = theme[name];
  // A missing token fails loudly, so a rename can't switch a check off.
  if (!value) throw new Error(`No --${name} token in index.css`);
  return value;
}

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

const failures = [];
for (const [themeName, theme] of Object.entries(themes)) {
  const pairs = themeName === "dark" ? [...SHARED, ...DARK_ONLY] : SHARED;
  for (const [fg, bg, minimum] of pairs) {
    let background;
    let label;
    if (typeof bg === "string") {
      background = color(theme, bg);
      label = bg;
    } else {
      const under = color(theme, bg.over);
      background = color(theme, bg.color).map(
        (v, i) => v * bg.alpha + under[i] * (1 - bg.alpha),
      );
      label = `${bg.color}/${bg.alpha * 100}`;
    }
    const found = ratio(color(theme, fg), background);
    if (found < minimum) {
      failures.push(
        `${themeName}: ${fg} on ${label} is ${found.toFixed(2)}:1, needs ${minimum}:1`,
      );
    }
  }
  console.log(`  checked   ${themeName}: ${pairs.length} color pairs`);
}

if (failures.length > 0) {
  for (const failure of failures) console.log(`  FAIL      ${failure}`);
  console.error("\nHard to read. Change the token in frontend/src/index.css.");
  process.exit(1);
}
console.log("  ok        every pair is readable");
