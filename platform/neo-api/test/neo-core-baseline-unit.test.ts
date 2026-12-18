import assert from "node:assert/strict";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import test from "node:test";

import { createNeoCoreTelemetry } from "../src/neo-core/operation-telemetry";
import { createObservability, type StructuredLogEvent } from "../src/shared/observability";
import { rateLimitClientAddress } from "../src/shared/rate-limit";

test("Neo Core telemetry distinguishes system errors from database errors", () => {
  const events: StructuredLogEvent[] = [];
  const telemetry = createNeoCoreTelemetry(createObservability({ write: (line) => events.push(JSON.parse(line)) }));
  for (const error of [
    Object.assign(new Error("private write failure"), { code: "EPIPE", syscall: "write" }),
    Object.assign(new Error("private read failure"), { code: "ECONNRESET", syscall: "read" }),
    Object.assign(new Error("private database failure"), { code: "42P01" }),
  ]) {
    const request = telemetry.request("registration", Date.now());
    request.recordFailure(error);
    request.finish(500);
  }
  assert.deepEqual(events.map(({ errorClass, errorCode }) => [errorClass, errorCode]), [
    ["SystemError", "EPIPE"],
    ["SystemError", "ECONNRESET"],
    ["DatabaseError", "42P01"],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private|syscall/);
});

function addressBucket(remoteAddress: string, forwardedFor?: string) {
  const request = new IncomingMessage(new Socket());
  Object.defineProperty(request.socket, "remoteAddress", { value: remoteAddress });
  if (forwardedFor !== undefined) request.headers["x-forwarded-for"] = forwardedFor;
  return rateLimitClientAddress(request, forwardedFor === undefined ? 0 : 1);
}

test("anonymous IPv6 buckets use the same /64 for direct and forwarded addresses", () => {
  const bucket = addressBucket("2001:db8::1:2:3:4");
  assert.equal(addressBucket("2001:0db8:0:0:ffff::2"), bucket);
  assert.equal(addressBucket("192.0.2.20", "2001:db8::8"), bucket);
  assert.equal(addressBucket("2001:db8::2", "invalid"), bucket);
  assert.notEqual(addressBucket("2001:db8:0:1::1"), bucket);
});

test("IPv4-mapped IPv6 addresses use the same bucket as plain IPv4", () => {
  const bucket = addressBucket("1.2.3.4");
  assert.equal(addressBucket("::ffff:1.2.3.4"), bucket);
  assert.equal(addressBucket("192.0.2.20", "0:0:0:0:0:ffff:102:304"), bucket);
  assert.notEqual(addressBucket("::ffff:1.2.3.5"), bucket);
});
