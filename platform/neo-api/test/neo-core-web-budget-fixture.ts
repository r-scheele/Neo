import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";

export function assertNeoPageBudget(html: string, htmlBytes: number, gzipBytes: number) {
  const size = Buffer.byteLength(html);
  const gzip = gzipSync(html).length;
  assert.ok(size <= htmlBytes, `HTML weighs ${size} bytes (maximum ${htmlBytes})`);
  assert.ok(gzip <= gzipBytes, `Gzip weighs ${gzip} bytes (maximum ${gzipBytes})`);
  assert.doesNotMatch(html, /<(script|img|link|iframe|video|audio|svg)\b/i);
}
