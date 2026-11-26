import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Guards the theme tokens in styles.css against WCAG AA (4.5:1 for body text).
const css = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");

function tokens(selector) {
  const start = css.indexOf(`${selector} {`);
  const block = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+):\s*(\d+)\s+(\d+)\s+(\d+);/g)].map((m) => [m[1], [+m[2], +m[3], +m[4]]]),
  );
}

function luminance([r, g, b]) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const themes = { light: tokens(":root"), dark: tokens(':root[data-theme="dark"]') };

for (const [name, t] of Object.entries(themes)) {
  test(`${name} theme: text colours reach 4.5:1 on card and page background`, () => {
    for (const fg of ["fg", "muted", "warn", "danger", "ok"]) {
      for (const bg of ["card", "bg"]) {
        const ratio = contrast(t[fg], t[bg]);
        assert.ok(ratio >= 4.5, `--${fg} on --${bg}: ${ratio.toFixed(2)}:1`);
      }
    }
  });

  test(`${name} theme: filled buttons are readable`, () => {
    assert.ok(contrast(t["primary-fg"], t.primary) >= 4.5, "btn-primary");
    const danger = contrast(t["primary-fg"], t.danger);
    assert.ok(danger >= 4.5, `btn-danger: ${danger.toFixed(2)}:1`);
  });
}
