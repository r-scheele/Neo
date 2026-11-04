import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  defineDomainReplayRegistration,
  PlatformDomainReplayError,
  replayDomainArtifact,
  type PlatformReplayArtifact,
} from "../src/shared/platform/domain-replay";

type ReferenceReplayVersion = "reference-operation-replay-v1" | "reference-operation-replay-v2";
type ReferenceReplayPayload = { amount: number; status: "awaiting_confirmation" | "confirmed" };

const referenceReplay = defineDomainReplayRegistration<"reference", ReferenceReplayVersion, ReferenceReplayPayload, string>({
  schemaVersion: "neo-domain-replay-registration-v1",
  domain: "reference",
  adapterVersion: "reference-domain-adapter-v1",
  codecs: {
    "reference-operation-replay-v1": {
      validate: (payload) => { if (payload.amount <= 0) throw new Error("Operation amount must be positive."); },
      replay: (payload) => `v1:${payload.status}:${payload.amount}`,
    },
    "reference-operation-replay-v2": {
      validate: (payload) => { if (payload.amount <= 0) throw new Error("Operation amount must be positive."); },
      replay: (payload) => `v2:${payload.status}:${payload.amount}`,
    },
  },
});

function artifact(schemaVersion: ReferenceReplayVersion = "reference-operation-replay-v1"): PlatformReplayArtifact<ReferenceReplayVersion, ReferenceReplayPayload> {
  return {
    version: "neo-platform-replay-artifact-v1",
    tenantId: "tenant-a",
    domain: "reference",
    adapterVersion: "reference-domain-adapter-v1",
    actorId: "user-1",
    subjectId: "subject-1",
    sessionId: "session-1",
    schemaVersion,
    payload: { amount: 12_000, status: "awaiting_confirmation" },
  };
}

test("Core dispatches historical domain replay codecs without reads, writes, or providers", () => {
  assert.equal(replayDomainArtifact(referenceReplay, artifact("reference-operation-replay-v1")), "v1:awaiting_confirmation:12000");
  assert.equal(replayDomainArtifact(referenceReplay, artifact("reference-operation-replay-v2")), "v2:awaiting_confirmation:12000");
});

test("domain replay validates every exact frozen binding and version fail closed", () => {
  const frozen = artifact();
  assert.equal(replayDomainArtifact(referenceReplay, frozen, { ...frozen }), "v1:awaiting_confirmation:12000");
  assert.throws(
    () => replayDomainArtifact(referenceReplay, { ...frozen, actorId: "user-2" }, { ...frozen }),
    (error: Error) => error instanceof PlatformDomainReplayError && error.code === "binding_mismatch",
  );
  assert.throws(
    () => replayDomainArtifact(referenceReplay, { ...frozen, domain: "commerce" }),
    (error: Error) => error instanceof PlatformDomainReplayError && error.code === "unknown_domain",
  );
  assert.throws(
    () => replayDomainArtifact(referenceReplay, { ...frozen, schemaVersion: "reference-operation-replay-v3" as ReferenceReplayVersion }),
    (error: Error) => error instanceof PlatformDomainReplayError && error.code === "unknown_version",
  );
});

test("Core replay contains no Commerce branches or I/O imports", async () => {
  const source = await readFile(new URL("../src/shared/platform/domain-replay.ts", import.meta.url), "utf8");
  for (const term of ["commerce", "database", "provider", "whatsapp", "product", "order"]) {
    assert.doesNotMatch(source, new RegExp(`\\b${term}\\b`, "i"));
  }
  assert.doesNotMatch(source, /from\s+["']\.\.\/db["']/);
});
