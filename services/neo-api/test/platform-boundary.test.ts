import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const platformRoot = new URL("../src/shared/platform/", import.meta.url);

test("supported Core modules have no Commerce implementation imports or vocabulary", async () => {
  const files = (await readdir(platformRoot)).filter((file) => file.endsWith(".ts"));
  assert.ok(files.length >= 10);
  for (const file of files) {
    const source = await readFile(new URL(file, platformRoot), "utf8");
    assert.doesNotMatch(source, /from\s+["'][^"']*(commerce-conversation|conversation-plan|conversation-response|whatsapp|payments|shipments)[^"']*["']/i, file);
    for (const term of ["catalogue", "product", "seller", "buyer", "checkout", "whatsapp", "payout"]) {
      assert.doesNotMatch(source, new RegExp(`\\b${term}\\b`, "i"), `${file}:${term}`);
    }
  }
});

test("the historical Commerce plan facade dispatches through registrations instead of a tool switch", async () => {
  const source = await readFile(new URL("../src/shared/conversation-plan.ts", import.meta.url), "utf8");
  assert.match(source, /COMMERCE_CONVERSATION_DOMAIN_REGISTRATION/);
  assert.match(source, /dispatchDomainRead/);
  assert.match(source, /dispatchDomainAction/);
  assert.doesNotMatch(source, /switch\s*\(\s*step\.tool\s*\)/);
});
