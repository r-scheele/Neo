import assert from "node:assert/strict";
import test from "node:test";

import { chromium, type Browser } from "@playwright/test";

import { claimNextOutboxCommand } from "../src/shared/durable-queue";
import { applicationHarness } from "./support/neo-application-portal";

test("deterministic application forms through the durable browser worker", {
  skip: process.env.NEO_BROWSER_FIXTURE_EVIDENCE ? false : "Set NEO_BROWSER_FIXTURE_EVIDENCE to run the Chromium fixture.",
}, async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const browsers = new Map<string, Browser>();
  const harness = await applicationHarness(async (id) => browsers.get(id) ?? browser);
  t.after(() => harness.close());
  const { db, fixture } = harness;
  const first = await harness.owner("+2348010052901");
  const second = await harness.owner("+2348010052902");
  const status = (id: string) => first.service.get(first.actor, id);
  const noPost = (id: string) => assert.equal(fixture.posts.get(id), undefined);

  await t.test("full review and trusted receipt, with one POST despite concurrent approval and worker calls", async () => {
    const draft = first.packet();
    const { id, key } = await first.start(draft);
    assert.equal((await first.service.start(first.actor, key) as { id: string }).id, id);
    await first.tick();
    noPost(id);
    await assert.rejects(second.service.preview(second.actor, id, "test-session"), { code: "not_found" });
    const review = await first.service.preview(first.actor, id, "test-session");
    assert.ok("token" in review);
    assert.equal(review.destination, `${fixture.origin}/submit?run=${id}`);
    assert.equal(review.fields.length, 11);
    assert.deepEqual(review.fields.map(({ field }) => field).slice(-4),
      ["employment.0.company", "employment.1.company", "education.0.school", "education.1.school"]);
    assert.equal(review.fields[1].sourceEvent, draft.facts.email?.sourceEvent);
    assert.equal(review.fields[1].version, "v1");
    assert.match(JSON.stringify(review.fields[6].value), /sha256/);
    assert.doesNotMatch(JSON.stringify(review), /PDF-1.4/);
    const outcomes = await Promise.allSettled(["once", "twice"].map((eventId) =>
      first.service.confirm(first.actor, id, { sessionId: "test-session", token: review.token, eventId })));
    assert.equal(outcomes.filter(({ status }) => status === "fulfilled").length, 1);
    await Promise.all([first.tick(), first.tick()]);
    await first.tick();
    assert.equal((await status(id)).status, "verified");
    const posts = fixture.posts.get(id)!;
    assert.equal(posts.length, 1);
    const sent = posts[0].toString();
    for (const value of ["candidate@example.invalid", "+2348010052900", "south", "later", "Example Studio",
      "Example Workshop", "Example College", "Example Academy", "synthetic.pdf", "%PDF-1.4 synthetic fixture"]) {
      assert.ok(sent.includes(value), value);
    }
    assert.doesNotMatch(sent, /name="updates"/);
    assert.equal((await first.tick()).outbox, undefined);
  });

  await t.test("missing, invalid or foreign facts are refused before a browser runs", async () => {
    const missing = first.packet();
    delete missing.facts.email;
    assert.deepEqual(first.service.packetBinding(first.actor, missing),
      { status: "human_handoff", reason: "missing_confirmed_fact", field: "email" });
    const foreign = first.packet();
    foreign.facts.cv = second.packet().facts.cv;
    assert.deepEqual(first.service.packetBinding(first.actor, foreign),
      { status: "human_handoff", reason: "missing_confirmed_fact", field: "cv" });
    const invalid = first.packet();
    invalid.facts.phone!.value = "no contact";
    assert.deepEqual(first.service.packetBinding(first.actor, invalid),
      { status: "human_handoff", reason: "missing_confirmed_fact", field: "phone" });
    assert.equal((await first.tick()).outbox, undefined);
  });

  const handoffCases = [
    ["changed", "form_changed"], ["changed_group", "form_changed"], ["unknown", "unknown_required_field"], ["unsupported", "unsupported_field"],
    ["declaration", "sensitive_declaration"], ["login", "login"], ["otp", "otp"], ["captcha", "captcha"], ["assessment", "assessment"],
  ] as const;
  for (const [mode, reason] of handoffCases) {
    await t.test(`structured handoff for ${mode}`, async () => {
      const { id } = await first.start();
      fixture.mode(id, mode);
      await first.tick();
      assert.equal(first.handoffs.get(id), reason);
      assert.equal((await status(id)).status, "blocked");
      noPost(id);
    });
  }

  await t.test("form, confirmed facts and document versions are rechecked after approval", async () => {
    for (const change of ["form", "fact", "document", "scope"] as const) {
      const draft = first.packet();
      const { id } = await first.start(draft);
      await first.tick();
      await first.approve(id);
      if (change === "form") fixture.mode(id, "changed");
      else if (change === "fact") draft.facts.name!.value = "Changed synthetic name";
      else if (change === "document") draft.facts.cv!.version = "v2";
      else draft.scope.revision++;
      await first.tick();
      await first.tick();
      assert.equal(first.handoffs.get(id), change === "form" ? "form_changed" : "approval_changed");
      noPost(id);
      assert.equal((await status(id)).receipt, null);
    }
  });

  for (const mode of ["uncertain", "wrong_receipt", "redirect307", "redirect308", "disconnect"] as const) {
    await t.test(`single dispatch with ${mode}`, async () => {
      const { id } = await first.start();
      fixture.mode(id, mode);
      await first.tick();
      await first.approve(id);
      await first.tick();
      await first.tick(first.makeService());
      await first.tick();
      const result = await status(id);
      assert.equal(result.status, mode === "disconnect" ? "verified" : "pending_verification");
      assert.equal(result.receipt, mode === "disconnect" ? id : null);
      assert.equal(fixture.posts.get(id)?.length, 1);
      assert.equal(fixture.redirected(), 0);
    });
  }

  await t.test("browser crash before a possible POST never triggers a submit retry", async () => {
    const { id } = await first.start();
    await first.tick();
    await first.approve(id);
    const crashed = await chromium.launch();
    browsers.set(id, crashed);
    await crashed.close();
    await first.tick();
    browsers.delete(id);
    await first.tick(first.makeService());
    assert.equal((await status(id)).status, "pending_verification");
    noPost(id);
  });

  await t.test("worker loss after taking the command can recover inspection; cancel before submit prevents a POST", async () => {
    const { id } = await first.start();
    const command = await claimNextOutboxCommand(db, "lost-worker", {
      now: first.now().toISOString(), browserWorkspaceId: first.actor.workspaceId,
    });
    assert.equal(command?.aggregateId, id);
    assert.equal((await first.tick()).outbox, undefined);
    first.advance(30_001);
    await first.tick(first.makeService());
    await first.approve(id);
    await first.service.stop(first.actor, id);
    await first.tick();
    assert.equal((await status(id)).status, "stopped");
    noPost(id);
  });

  await t.test("worker loss after the real POST recovers only the receipt", async () => {
    const { id, key } = await first.start();
    await first.tick();
    await first.approve(id);
    const command = await claimNextOutboxCommand(db, "lost-after-application-post", {
      now: first.now().toISOString(), browserWorkspaceId: first.actor.workspaceId,
    });
    assert.ok(command?.leaseExpiresAt);
    const interruptedDb = new Proxy(db, {
      get(target, property) {
        if (property !== "transaction") {
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return async (work: Parameters<typeof db.transaction>[0]) => {
          if (fixture.posts.has(id)) throw new Error("Synthetic worker loss before settlement");
          return target.transaction(work);
        };
      },
    });
    await assert.rejects(first.makeService(interruptedDb).browserStep.execute(command), /Synthetic worker loss/);
    assert.equal((await status(id)).status, "pending_verification");
    assert.equal(fixture.posts.get(id)?.length, 1);
    first.packets.delete(key);
    first.advance(30_001);
    await first.tick(first.makeService());
    assert.equal((await status(id)).receipt, id);
    assert.equal(fixture.posts.get(id)?.length, 1);
  });

  await t.test("concurrent workspaces send only their own confirmed fields", async () => {
    const firstDraft = first.packet("Synthetic First");
    firstDraft.facts.updates!.value = true;
    const secondDraft = second.packet("Synthetic Second");
    delete secondDraft.facts.updates;
    const [a, b] = await Promise.all([first.start(firstDraft), second.start(secondDraft)]);
    assert.deepEqual(await second.service.start(second.actor, a.key), {
      status: "human_handoff", reason: "missing_confirmed_fact",
    });
    await Promise.all([first.tick(), second.tick()]);
    await Promise.all([first.approve(a.id), second.approve(b.id)]);
    for (let i = 0; i < 2; i++) await Promise.all([first.tick(), second.tick()]);
    assert.equal((await status(a.id)).receipt, a.id);
    assert.equal((await second.service.get(second.actor, b.id)).receipt, b.id);
    assert.equal(fixture.posts.get(a.id)?.length, 1);
    assert.equal(fixture.posts.get(b.id)?.length, 1);
    assert.match(fixture.posts.get(a.id)![0].toString(), /Synthetic First/);
    assert.match(fixture.posts.get(b.id)![0].toString(), /Synthetic Second/);
    assert.doesNotMatch(fixture.posts.get(a.id)![0].toString(), /Synthetic Second/);
    assert.doesNotMatch(fixture.posts.get(b.id)![0].toString(), /Synthetic First|name="updates"/);
    assert.match(fixture.posts.get(a.id)![0].toString(), /name="updates"/);
  });
});
