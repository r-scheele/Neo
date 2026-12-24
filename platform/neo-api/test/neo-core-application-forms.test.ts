import assert from "node:assert/strict";
import { createServer } from "node:net";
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
    assert.equal(review.fields.find(({ field }) => field === "region")?.value, "South");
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
      assert.equal((await status(id)).status, "blocked");
      assert.equal(fixture.receiptReads.get(id), undefined);
      assert.equal(await first.service.reconcile(first.actor, id), false);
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
    assert.equal((await status(id)).status, "blocked");
    assert.equal(fixture.receiptReads.get(id), undefined);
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

  await t.test("a revised packet cannot send again after an uncertain attempt; a late trusted receipt reconciles", async () => {
    const draft = first.packet();
    const { id } = await first.start(draft);
    fixture.mode(id, "uncertain");
    await first.tick();
    await first.approve(id);
    await first.tick();
    await first.tick();
    assert.equal((await status(id)).status, "pending_verification");
    const updated = { ...draft, scope: { ...draft.scope, revision: draft.scope.revision + 1 }, expiresAt: draft.expiresAt + 1 };
    const key = first.service.packetBinding(first.actor, updated);
    assert.equal(typeof key, "string");
    first.packets.set(key as string, updated);
    assert.deepEqual(await first.service.start(first.actor, key as string),
      { status: "human_handoff", reason: "duplicate_attempt" });
    assert.equal(await first.service.reconcile(first.actor, id), false);
    fixture.mode(id, "success");
    assert.equal(await first.makeService().reconcile(first.actor, id), false);
    first.advance(121_000);
    assert.equal(await first.makeService().reconcile(first.actor, id), true);
    const run = await db.queryOne("SELECT status FROM neo_browser_runs WHERE id = $1", [id]);
    assert.equal(run?.status, "verified");
    assert.ok(await db.queryOne("SELECT id FROM neo_workspace_audit_events WHERE subject_id = $1 AND action = 'neo.browser.receipt_reconciled'", [id]));
    assert.equal((await status(id)).status, "verified");
    assert.equal(await first.service.reconcile(first.actor, id), false);
    assert.equal((await status(id)).status, "verified");
    assert.equal(fixture.receiptReads.get(id), 3);
    assert.equal(fixture.posts.get(id)?.length, 1);
  });

  await t.test("a stop after the send gate releases an attempt that never reached fetch", async () => {
    const draft = first.packet();
    const { id } = await first.start(draft);
    await first.tick();
    await first.approve(id);
    let transactions = 0;
    const racingDb = new Proxy(db, { get(target, property) {
      if (property === "transaction") return async (work: Parameters<typeof db.transaction>[0]) => {
        const position = ++transactions;
        const result = await target.transaction(work);
        if (position === 3) await worker.stop(first.actor, id);
        return result;
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const worker = first.makeService(racingDb);
    await first.tick(worker);
    assert.equal((await status(id)).status, "stopped");
    noPost(id);
    assert.equal(await db.queryOne("SELECT run_id FROM neo_application_attempts WHERE run_id = $1", [id]), undefined);
    assert.ok("id" in await first.start({ ...draft, scope: { ...draft.scope, revision: 2 } }));
    await first.tick();
  });

  await t.test("an issuer rejection is a handoff and does not block a corrected packet", async () => {
    const draft = first.packet();
    const { id } = await first.start(draft);
    fixture.mode(id, "rejected");
    await first.tick();
    await first.approve(id);
    await first.tick();
    await first.tick();
    assert.equal((await status(id)).status, "rejected");
    assert.equal(first.handoffs.get(id), "issuer_rejected");
    assert.equal(fixture.receiptReads.get(id), undefined);
    assert.equal(fixture.posts.get(id)?.length, 1);
    assert.ok("id" in await first.start({ ...draft, scope: { ...draft.scope, revision: 2 } }));
    await first.tick();
  });

  await t.test("a refused connection is a known non-submission and hands off", async (testCase) => {
    const draft = first.packet();
    const { id } = await first.start(draft);
    await first.tick();
    await first.approve(id);
    const fetchOriginal = globalThis.fetch;
    const interception = testCase.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]) === `${fixture.origin}/submit?run=${id}`) {
        throw new TypeError("Synthetic connection refused", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
      }
      return fetchOriginal(...args);
    });
    try {
      await first.tick();
      await first.tick();
    } finally {
      interception.mock.restore();
    }
    assert.equal((await status(id)).status, "rejected");
    assert.equal(first.handoffs.get(id), "connection_refused");
    assert.equal(fixture.receiptReads.get(id), undefined);
    noPost(id);
    assert.ok("id" in await first.start({ ...draft, scope: { ...draft.scope, revision: 2 } }));
    await first.tick();
  });

  for (const mode of ["421-listening", "421-closed"] as const) {
    await t.test(`${mode} sends one POST and keeps the unresolved duplicate fence`, async () => {
      const draft = first.packet();
      const { id } = await first.start(draft);
      fixture.mode(id, mode);
      await first.tick();
      await first.approve(id);
      try {
        await first.tick();
      } finally {
        await fixture.resume();
      }
      await first.tick();
      assert.equal((await status(id)).status, "pending_verification");
      assert.equal(first.handoffs.get(id), undefined);
      const received = fixture.posts.get(id);
      assert.equal(received?.length, 1);
      assert.match(received![0].toString(), /candidate@example.invalid/);
      const revised = { ...draft, scope: { ...draft.scope, revision: 2 } };
      const key = first.service.packetBinding(first.actor, revised);
      assert.equal(typeof key, "string");
      first.packets.set(key as string, revised);
      assert.deepEqual(await first.service.start(first.actor, key as string),
        { status: "human_handoff", reason: "duplicate_attempt" });
      assert.equal(fixture.posts.get(id)?.length, 1);
    });
  }

  await t.test("different approved revisions of one task can dispatch at most once", async () => {
    const a = first.packet();
    const b = { ...a, scope: { ...a.scope, revision: 2 } };
    const [one, two] = await Promise.all([first.start(a), first.start(b)]);
    await first.tick();
    await first.tick();
    await Promise.all([first.approve(one.id), first.approve(two.id)]);
    for (let i = 0; i < 2; i++) await Promise.all([first.tick(), first.tick()]);
    assert.equal((fixture.posts.get(one.id)?.length ?? 0) + (fixture.posts.get(two.id)?.length ?? 0), 1);
    const refused = fixture.posts.has(one.id) ? two.id : one.id;
    assert.equal(first.handoffs.get(refused), "duplicate_attempt");
    assert.equal((await status(refused)).status, "blocked");
  });

  await t.test("visible wording and resources must match the registered form", async (caseTest) => {
    let connections = 0;
    const unexpected = createServer((socket) => { connections++; socket.destroy(); });
    await new Promise<void>((resolve, reject) =>
      unexpected.once("error", reject).listen(0, "127.0.0.1", resolve));
    caseTest.after(() => new Promise<void>((resolve) => unexpected.close(() => resolve())));
    const address = unexpected.address();
    assert.ok(address && typeof address !== "string");
    const offOrigin = `http://127.0.0.1:${address.port}`;
    for (const change of [
      (html: string) => html.replace('Full name <input name="name"', 'Guarantor name <input name="name" aria-label="Full name"'),
      (html: string) => html.replace('<button type="submit">', '<p>By sending I declare under oath.</p><button type="submit">'),
      (html: string) => html.replace('<label for="region">', '<p>Choose where you will not work.</p><label for="region">'),
      (html: string) => html.replace('name="name" required', 'name="name" placeholder="Referee" title="Referee" dirname="extra" required'),
      (html: string) => html.replace('<option value="north">', '<optgroup label="Exclude"><option value="north">').replace('</select>', '</optgroup></select>'),
      (html: string) => html.replace('<fieldset><legend>Employment', '<fieldset><legend>Employers who fired you'),
      (html: string) => html.replace('<label>Full name', '<label hidden>Full name'),
      (html: string) => html.replace('<meta charset="utf-8">', `<meta charset="utf-8"><link rel="preconnect" href="${offOrigin}"><link rel="stylesheet" href="/style.css"><img src="${offOrigin}/image">`),
    ]) {
      const { id } = await first.start();
      fixture.change(id, change);
      await first.tick();
      assert.equal(first.handoffs.get(id), "form_changed");
      noPost(id);
    }
    assert.equal(connections, 0);
  });

  await t.test("an explicitly applicant-only mapped checkbox requires a human", () => {
    const service = first.makeService(db, { ...first.portal, fields: first.portal.fields.map((field) =>
      field.name === "updates" ? { ...field, handling: "applicant_only" } : field) });
    const packet = first.packet();
    packet.facts.updates!.value = true;
    assert.deepEqual(service.packetBinding(first.actor, packet),
      { status: "human_handoff", reason: "sensitive_declaration", field: "updates" });
  });

  await t.test("inspection interrupted after reservation can recover and still submit safely", async () => {
    const { id } = await first.start();
    const command = await claimNextOutboxCommand(db, "lost-after-inspection-reservation", {
      now: first.now().toISOString(), browserWorkspaceId: first.actor.workspaceId,
    });
    assert.ok(command?.leaseExpiresAt);
    let transactions = 0;
    const interrupted = new Proxy(db, {
      get(target, property) {
        if (property === "transaction") return async (work: Parameters<typeof db.transaction>[0]) => {
          if (++transactions > 1) throw new Error("Interrupted inspection");
          return target.transaction(work);
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(first.makeService(interrupted).browserStep.execute(command), /Interrupted inspection/);
    first.advance(30_001);
    await first.tick(first.makeService());
    await first.approve(id);
    await first.tick();
    await first.tick();
    assert.equal((await status(id)).status, "verified");
    assert.equal(fixture.posts.get(id)?.length, 1);
  });

  await t.test("two lost inspections leave no approvable run when the submit budget is exhausted", async () => {
    const { id } = await first.start();
    for (let i = 0; i < 2; i++) {
      const claim = await claimNextOutboxCommand(db, `lost-inspection-${i}`, {
        now: first.now().toISOString(), browserWorkspaceId: first.actor.workspaceId,
      });
      assert.ok(claim);
      let transactions = 0;
      const interrupted = new Proxy(db, { get(target, property) {
        if (property === "transaction") return async (work: Parameters<typeof db.transaction>[0]) => {
          if (++transactions > 1) throw new Error("Lost inspection");
          return target.transaction(work);
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      await assert.rejects(first.makeService(interrupted).browserStep.execute(claim), /Lost inspection/);
      first.advance(30_001);
    }
    await first.tick(first.makeService());
    assert.equal((await status(id)).status, "blocked");
    await assert.rejects(first.approve(id));
    noPost(id);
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
