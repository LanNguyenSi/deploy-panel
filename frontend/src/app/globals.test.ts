import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "globals.css"), "utf8");

function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `rule ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

// The full text of one @media block, braces counted, so a rule can be pinned
// to live inside it (and nowhere else) without hard-coding line numbers.
function mediaBlock(condition: string): string {
  const start = css.indexOf(`@media ${condition} {`);
  expect(start, `media block ${condition}`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = start; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces in ${condition}`);
}

describe("globals.css", () => {
  it("defines no glow tokens and uses no glow shadow", () => {
    expect(css).not.toMatch(/--(primary-glow|shadow-glow|glow-primary)/);
  });

  it("keeps a visible keyboard focus indicator on inputs and buttons", () => {
    for (const sel of [".input:focus", ".input-native:focus"]) {
      const r = rule(sel);
      expect(r).toContain("border-color: var(--primary)");
      expect(r).toContain("box-shadow: 0 0 0 3px var(--focus-ring)");
    }
    expect(rule(".select-native:focus")).toContain("box-shadow: 0 0 0 3px var(--focus-ring)");
    expect(rule(".btn:focus-visible")).toContain("outline: 2px solid var(--text)");
  });

  it("makes the focus ring itself at least 3:1 against the card background", () => {
    const ring = css.match(/--focus-ring:\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/)!;
    const card = css.match(/--bg-iron:\s*#([0-9a-fA-F]{6})/)!;
    expect(ring && card).toBeTruthy();
    const bg = [0, 2, 4].map((i) => parseInt(card[1].slice(i, i + 2), 16));
    const alpha = Number(ring[4]);
    const fg = [1, 2, 3].map((i, k) => Number(ring[i]) * alpha + bg[k] * (1 - alpha));
    const lum = (c: number[]) => {
      const [r, g, b] = c.map((v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    expect((hi + 0.05) / (lo + 0.05)).toBeGreaterThanOrEqual(3);
  });

  it("marks the active sidebar link without an inset side bar", () => {
    expect(css).not.toMatch(/inset\s+\d+px\s+0\s+0/);
  });

  it("paints card text in the readable theme colour instead of the button default", () => {
    expect(rule(".card")).toContain("color: var(--text)");
  });

  it("resets native button text colour to inherit so card buttons stay readable", () => {
    expect(rule("button")).toContain("color: inherit");
  });

  it("declares a dark color scheme so native controls render in dark chrome", () => {
    expect(rule(":root")).toContain("color-scheme: dark");
  });

  // A positional nth-child rule would hide columns 4 and 5 of EVERY .table,
  // which would take the audit log's Actor and When (its 4th and 5th
  // columns) with them. Hiding is opt-in per column, so a page decides
  // which of its own columns are secondary, and no table loses a column it
  // never marked.
  it("hides mobile columns by an opt-in class inside the 768px block only", () => {
    expect(css).not.toMatch(/\.table\s+(th|td):nth-child\(/);
    const mobile = mediaBlock("(max-width: 768px)");
    expect(mobile).toMatch(/\.col-hide-mobile\s*{\s*display:\s*none;\s*}/);
    // One declaration only: outside the block the class must change nothing.
    expect(css.match(/\.col-hide-mobile\s*{/g)).toHaveLength(1);
  });

  it("stacks a marked actions cell's buttons inside the 768px block only", () => {
    const mobile = mediaBlock("(max-width: 768px)");
    expect(mobile).toMatch(/\.col-actions-mobile > \*\s*{\s*display:\s*block;/);
    expect(mobile).toMatch(/\.col-actions-mobile > \* \+ \*\s*{\s*margin-top:\s*var\(--space-1\);\s*}/);
    expect(mediaBlock("(min-width: 769px)")).toMatch(
      /\.col-actions-mobile > \* \+ \*\s*{\s*margin-left:\s*var\(--space-2\);\s*}/,
    );
    // The three rules above and no other: none applies at every width.
    expect(css.match(/\.col-actions-mobile/g)).toHaveLength(3);
  });

  // The scheduled page's mono When date is one unbreakable chunk that kept
  // the stacked table wider than a 390px screen even with the actions
  // stacked. Wrapping is opt-in per cell, declared only inside the mobile
  // block, and must use `anywhere` (the one spelling that also shrinks
  // min-content, which is what relieves the wrapper's overflow).
  it("lets a marked cell wrap inside the 768px block only", () => {
    const mobile = mediaBlock("(max-width: 768px)");
    expect(mobile).toMatch(
      /\.col-wrap-mobile\s*{\s*white-space:\s*normal;\s*overflow-wrap:\s*anywhere;\s*}/,
    );
    // One declaration only: outside the block the class must change nothing.
    expect(css.match(/\.col-wrap-mobile\s*{/g)).toHaveLength(1);
  });

  // With the default padding the wrapping name columns of the scheduled table
  // get so little width on a phone that ordinary names break inside a word.
  it("narrows a compact table's side padding inside the 768px block only", () => {
    expect(mediaBlock("(max-width: 768px)")).toMatch(
      /\.table-compact-mobile th,\s*\.table-compact-mobile td\s*{\s*padding-left:\s*var\(--space-2\);\s*padding-right:\s*var\(--space-2\);\s*}/,
    );
    expect(css.match(/\.table-compact-mobile/g)).toHaveLength(2);
  });

  // A flex item does not shrink below its longest unbreakable run, so a long
  // step name widened the deploy panel past a phone screen.
  it("lets a long deploy step name wrap inside its row", () => {
    const name = rule(".deploy-step-name");
    expect(name).toContain("min-width: 0;");
    expect(name).toContain("overflow-wrap: anywhere;");
    // The floor would move the label after a short name on a wide screen.
    expect(mediaBlock("(max-width: 768px)")).toMatch(/\.deploy-step-name\s*{\s*min-width:\s*3em;/);
  });

  // The audit action filter is one native select that carries both
  // .select-native (shared with the server page's tag select) and
  // .select-filter. The 44px touch target and the width cap live on
  // .select-filter alone, so the compact shared select keeps its size.
  it("gives the filter select its 44px target and width cap without growing the shared select", () => {
    const compact = rule(".select-native");
    expect(compact).toContain("padding: 0.3rem 1.5rem 0.3rem 0.5rem;");
    expect(compact).not.toMatch(/min-height|max-width/);

    expect(rule(".select-filter")).toContain("max-width: 100%");

    const mobile = mediaBlock("(max-width: 768px)");
    expect(mobile).toMatch(/\.select-filter\s*{\s*min-height:\s*44px;/);
    // Exactly the two rules above: no other .select-filter block exists.
    expect(css.match(/\.select-filter\s*{/g)).toHaveLength(2);
  });
});
