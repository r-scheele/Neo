import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

/** Every file that writes a <style> block for a Neo web page. Add a new page here. */
const PAGES = [
  "entry/admin-shell.ts", "entry/web.ts", "entry/neo-programme-pages.ts", "entry/neo-programme-reports.ts",
  "entry/neo-public-registration.ts", "entry/public-item.ts", "shared/public-page.ts", "shared/whatsapp-lab.ts",
];
/** Pages that add rules inside a shared shell; they take the type from it and may not set their own. */
const SHELLED = [
  "entry/neo-cost-admin.ts",  "shared/documentation.ts", "shared/legal-pages.ts", "entry/item-interest.ts", "entry/owner-publication.ts",
  "entry/personal-delivery.ts", "entry/personal-item-pages.ts",
];

test("every web page takes its type from shared/typography.ts", () => {
  for (const name of PAGES) {
    const source = readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
    assert.match(source, /\$\{(?:TYPOGRAPHY_CSS|NEO_FONT_SANS)\}|replace\("\/\* __NEO_TYPOGRAPHY__ \*\/", TYPOGRAPHY_CSS\)/, name);
    assert.doesNotMatch(source, /@font-face|Inter,|system-ui,sans-serif|font-weight:\s*(?:[789]\d\d)\b/, name);
  }
});

test("no other source file starts a page style of its own", () => {
  const root = new URL("../src/", import.meta.url);
  const styled = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts") && /<style>/.test(readFileSync(new URL(name, root), "utf8")));
  assert.deepEqual(styled.filter((name) => ![...PAGES, ...SHELLED].includes(name)), []);
});

test("no page tightens letters further than the system face is designed for", () => {
  for (const name of ["../assets/web/neo-web-system.css", ...[...PAGES, ...SHELLED].map((page) => `../src/${page}`), "../../../landing/landing-parent.html", "../../../landing/landing-404.html"]) {
    const source = readFileSync(new URL(name, import.meta.url), "utf8");
    assert.doesNotMatch(source, /letter-spacing:\s*-0?\.(?:0[2-9]|[1-9])\d*em/, name);
    assert.doesNotMatch(source, /font-weight:\s*(?:520|550|560|650|[789]\d\d)\b/, name);
  }
});
