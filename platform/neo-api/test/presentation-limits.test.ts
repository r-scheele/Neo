import assert from "node:assert/strict";
import test from "node:test";

import { LIST_PAGE_CONTENT_ROWS, WHATSAPP_PRESENTATION_LIMITS as L } from "../src/shared/presentation/limits";

test("limits are the single source of truth and match Meta + the code-enforced subset", () => {
  assert.equal(L.buttons, 3);
  assert.equal(L.buttonTitle, 20);
  assert.equal(L.buttonId, 256);
  assert.equal(L.listRows, 10);
  assert.equal(L.listRowTitle, 24);
  assert.equal(L.listRowDescription, 72);
  assert.equal(L.listRowId, 200);
  assert.equal(L.listButton, 20);
  assert.equal(L.header, 60);
  assert.equal(L.footer, 60);
  assert.equal(L.body, 1024);
  assert.equal(L.listBody, 4096);
  assert.equal(L.textBody, 4096);
  assert.equal(L.offerId, 64);
});

test("a paginated list page holds 9 content rows plus one See more row within the 10-row total", () => {
  assert.equal(LIST_PAGE_CONTENT_ROWS, 9);
  assert.equal(LIST_PAGE_CONTENT_ROWS + 1, L.listRows);
});
