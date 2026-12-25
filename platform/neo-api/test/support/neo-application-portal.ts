import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import type { Browser } from "@playwright/test";

import { syntheticOperator } from "../../benchmarks/opportunities/fixtures";
import { createUser } from "../../src/commerce/commerce";
import { applicationFormDigest, createApplicationFormFixture, type ApplicationPortal, type ConfirmedApplicationPacket } from "../../src/neo-core/application-forms";
import { createOpportunityDiscovery } from "../../src/neo-core/opportunity-discovery";
import { createNeoWorkspace } from "../../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../../src/shared/db";
import { runDurableWorkerOnce } from "../../src/shared/durable-queue";


const additions = {
  unknown: '<label>New required answer <input name="unknown" required></label>',
  unsupported: '<label>Full name <textarea name="name" required></textarea></label>',
  declaration: '<label>Personal declaration <input name="declaration" type="checkbox"></label>',
  login: '<label>Password <input name="login" type="password" required></label>',
  otp: '<label>One-time code <input name="otp" required></label>',
  captcha: '<label>Synthetic challenge <input name="captcha" required></label>',
  assessment: '<label>Personal assessment <input name="assessment" required></label>',
};

type Mode = "421-listening" | "421-closed" | "rejected" | "success" | "changed" | "changed_group" | "uncertain" | "wrong_receipt" | "redirect307" | "redirect308"
  | "disconnect" | keyof typeof additions;

function form(run: string, mode: Mode) {
  const name = mode === "unsupported" ? additions.unsupported
    : `<label>${mode === "changed" ? "Changed label" : "Full name"} <input name="name" required></label>`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Synthetic job application</title>
    <h1>Synthetic job application</h1><form action="/submit?run=${run}" method="post" enctype="multipart/form-data">
    ${name}
    <label>Email address <input name="email" type="email" required></label>
    <label>Telephone <input name="phone" type="tel" required></label>
    <label for="region">Preferred region</label> <select id="region" name="region" required><option value="north">North</option><option value="south">South</option></select>
    <fieldset><legend>${mode === "changed_group" ? "Changed question" : "Availability"}</legend>
    <label>Next month <input name="availability" value="soon" type="radio" required></label>
    <label>Later <input name="availability" value="later" type="radio" required></label></fieldset>
    <label>Job updates <input name="updates" type="checkbox"></label>
    <label>CV <input name="cv" type="file" required></label>
    <fieldset><legend>Employment</legend>
    <label>Employer 1 <input name="employment.0.company" required></label>
    <label>Employer 2 <input name="employment.1.company" required></label></fieldset>
    <fieldset><legend>Education</legend>
    <label>School 1 <input name="education.0.school" required></label>
    <label>School 2 <input name="education.1.school" required></label></fieldset>
    ${mode !== "unsupported" && Object.hasOwn(additions, mode) ? additions[mode as keyof typeof additions] : ""}
    <button type="submit">Send application</button></form></html>`;
}

const portal = {
  version: "synthetic-jobs-v1",
  formDigest: applicationFormDigest(form("fixture-reference", "success"), "fixture-reference"),
  fields: [
    { name: "name", label: "Full name", handling: "routine", kind: "text", required: true },
    { name: "email", label: "Email address", handling: "routine", kind: "email", required: true },
    { name: "phone", label: "Telephone", handling: "routine", kind: "tel", required: true },
    { name: "region", label: "Preferred region", handling: "routine", kind: "select-one", required: true,
      options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
    { name: "availability", label: "Availability", handling: "routine", kind: "radio", group: "Availability", required: true,
      options: [{ value: "soon", label: "Next month" }, { value: "later", label: "Later" }] },
    { name: "updates", label: "Job updates", handling: "routine", kind: "checkbox", required: false },
    { name: "cv", label: "CV", handling: "routine", kind: "file", required: true },
    { name: "company", label: "Employer 1", handling: "routine", kind: "text", required: true, group: "Employment", repeat: { group: "employment", index: 0 } },
    { name: "company", label: "Employer 2", handling: "routine", kind: "text", required: true, group: "Employment", repeat: { group: "employment", index: 1 } },
    { name: "school", label: "School 1", handling: "routine", kind: "text", required: true, group: "Education", repeat: { group: "education", index: 0 } },
    { name: "school", label: "School 2", handling: "routine", kind: "text", required: true, group: "Education", repeat: { group: "education", index: 1 } },
  ],
  handoffs: { declaration: "sensitive_declaration", login: "login", otp: "otp", captcha: "captcha", assessment: "assessment" },
  submitLabel: "Send application",
} satisfies ApplicationPortal;

export async function ownedApplicationPortal() {
  const secret = randomUUID();
  const modes = new Map<string, Mode>();
  const posts = new Map<string, Buffer[]>();
  const receipts = new Map<string, { binding: string; dispatchRef: string; issuerReceipt: string }>();
  const changed = new Map<string, (html: string) => string>();
  const traffic = new Map<string, { bytes: number; connections: number }>();
  let redirects = 0;
  const receiptReads = new Map<string, number>();
  let port = 9483;
  let paused: Promise<void> | undefined;
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    const run = url.searchParams.get("run") ?? "";
    const dispatch = /^application\/neo-([a-f0-9]{64})\.([a-f0-9-]{36})$/.exec(request.headers.accept ?? "");
    const mode = modes.get(run) ?? "success";
    if (url.pathname === "/receipt") receiptReads.set(run, (receiptReads.get(run) ?? 0) + 1);
    const socket = request.socket;
    response.setHeader("Connection", "close");
    // One request per connection. Count HTTP framing and headers in both directions.
    socket.once("close", () => {
      const prior = traffic.get(run) ?? { bytes: 0, connections: 0 };
      traffic.set(run, { bytes: prior.bytes + socket.bytesRead + socket.bytesWritten, connections: prior.connections + 1 });
    });
    if (request.headers["x-fixture-authorization"] !== secret || !/^[a-f0-9-]{36}$/.test(run)) {
      response.writeHead(403).end();
    } else if (request.method === "GET" && url.pathname === "/form") {
      response.setHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'");
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      const page = form(run, mode);
      response.end(changed.get(run)?.(page) ?? page);
    } else if (request.method === "POST" && url.pathname === "/submit" && dispatch) {
      const parts: Buffer[] = [];
      let length = 0;
      request.on("data", (part: Buffer) => {
        length += part.byteLength;
        if (length > 128 * 1024) request.destroy();
        else parts.push(part);
      }).on("end", () => {
        const seen = posts.get(run) ?? [];
        seen.push(Buffer.concat(parts));
        posts.set(run, seen);
        if (mode === "redirect307" || mode === "redirect308") {
          response.writeHead(mode === "redirect307" ? 307 : 308, { Location: `/redirected?run=${run}` }).end();
          return;
        }
        if (mode === "421-listening" || mode === "421-closed") {
          if (mode === "421-closed") paused = new Promise<void>((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve()));
          response.writeHead(421).end();
          return;
        }
        if (mode === "rejected") {
          response.writeHead(422, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "rejected", dispatchRef: dispatch[2] }));
          return;
        }
        receipts.set(run, { binding: dispatch[1], dispatchRef: dispatch[2], issuerReceipt: randomUUID() });
        if (mode === "disconnect") socket.destroy();
        else response.end("A transport acknowledgement is not an application receipt.");
      });
    } else if (url.pathname === "/redirected") {
      redirects++;
      response.writeHead(405).end();
    } else if (request.method === "GET" && url.pathname === "/receipt" && !dispatch && mode !== "uncertain" && receipts.has(run)) {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ status: "accepted", runId: mode === "wrong_receipt" ? randomUUID() : run, ...receipts.get(run) }));
    } else {
      response.writeHead(404).end();
    }
  });
  // Keep ports 9481 and 9482 free for the original runtime fixture.
  while (true) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject).listen(port, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || port === 9489) throw error;
      server.removeAllListeners("error");
      port++;
    }
  }
  return {
    origin: `http://127.0.0.1:${port}`, secret, posts, receiptReads, change: (id: string, transform: (html: string) => string) => changed.set(id, transform), mode: (id: string, mode: Mode) => modes.set(id, mode),
    async resume() {
      if (!paused) return;
      await paused;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject).listen(port, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      paused = undefined;
    },
    redirected: () => redirects, traffic: (id: string) => traffic.get(id) ?? { bytes: 0, connections: 0 },
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

/** Open catalogue records written directly. Sources and their decisions go through the discovery service. */
async function syntheticCatalogue(db: ReturnType<typeof openDatabase>) {
  const operator = await syntheticOperator(db, "+2348050000532");
  const discovery = createOpportunityDiscovery(db);
  let sources = 0;
  return {
    /** Adds `count` new openings, or a listing of the existing `ids`, to a new source or to `sourceId`. It grants nothing. */
    async add(count: number, options: { ids?: string[]; possibleDuplicateOf?: string; requisition?: string; url?: string; sourceId?: string } = {}) {
      const key = `application-fixture-${++sources}`;
      const sourceId = options.sourceId ?? await discovery.registerSource(operator, {
        key, kind: "feed", feedUrl: `https://feeds.neo.test/${key}.xml`, linkHosts: ["jobs.neo.test"], issuerKey: "synthetic.example",
        issuerName: "Synthetic Employer", authoritative: false, maxRequestsPerDay: 1, minIntervalSeconds: 3_600, staleAfterSeconds: 86_400,
      });
      const ids = options.ids ?? Array.from({ length: count }, () => randomUUID());
      await db.execute("INSERT INTO neo_opportunity_runs (id, source_id, started_at, finished_at, outcome) VALUES ($1, $1, now(), now(), 'complete') ON CONFLICT DO NOTHING", [sourceId]);
      await db.execute(`INSERT INTO neo_opportunities (id, status, facts, provenance, permitted_until, possible_duplicate_of, created_at)
        SELECT id, 'open', '{}', '{}', now() + interval '30 days', $2, now() FROM unnest($1::text[]) id ON CONFLICT DO NOTHING`,
      [ids, options.possibleDuplicateOf ?? null]);
      await db.execute(`INSERT INTO neo_opportunity_listings (id, source_id, external_id, opportunity_id, requisition_key, canonical_url, record, content_hash, version, state,
          first_seen_at, last_verified_at, last_run_id)
        SELECT gen_random_uuid()::text, $2, id, id, $3, $4, '{}', repeat('0', 64), 1, 'open', now(), now(), $2 FROM unnest($1::text[]) id`,
      [ids, sourceId, options.requisition ?? null, options.url ?? null]);
      return { sourceId, ids, id: ids[0]! };
    },
    decide: (sourceId: string, decision: "granted" | "denied", effectiveUntil?: Date, scope: "discovery" | "submission" = "submission") =>
      discovery.decidePermission(operator, { sourceId, scope, decision, evidenceUrl: "https://employer.example/terms",
        effectiveUntil: effectiveUntil?.toISOString(), reviewAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }),
  };
}

export async function applicationHarness(browser: (runId: string) => Promise<Browser>) {
  const db = openDatabase(testPostgresDatabaseUrl(),
    { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    const listings = await syntheticCatalogue(db);
    // Each owner takes these in turn, one per packet.
    const granted = await listings.add(200);
    await listings.decide(granted.sourceId, "granted");
    const fixture = await ownedApplicationPortal();
    return { db, fixture, listings, owner: (phone: string) => owner(db, fixture, phone, granted.ids), async close() { try { await fixture.close(); } finally { await db.close(); } } };
  } catch (error) {
    await db.close();
    throw error;
  }

  // Every fixture owner has a separate workspace and a separate packet store.
  async function owner(db: ReturnType<typeof openDatabase>, fixture: Awaited<ReturnType<typeof ownedApplicationPortal>>, phoneNumber: string, opportunities: string[]) {
    let used = 0;
    const user = await createUser(db, { phoneNumber, name: "Synthetic Fixture Owner" });
    const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Synthetic Applications", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: user.id };
    const packets = new Map<string, ConfirmedApplicationPacket>();
    const handoffs = new Map<string, string>();
    let offset = 0;
    const now = () => new Date(Date.now() + offset);
    const config = {
      environment: "test" as const,
      enabled: () => true,
      fixture: { workspaceId: workspace.id, origin: fixture.origin, credentialRef: "synthetic-application" },
      credential: fixture.secret, portal, browser, now,
      loadPacket: async (requestActor: typeof actor, id: string) =>
        requestActor.workspaceId === actor.workspaceId && requestActor.actorUserId === actor.actorUserId ? packets.get(id) : undefined,
      onHandoff: async (requestActor: typeof actor, id: string, result: { reason: string }) => {
        assert.deepEqual(requestActor, actor);
        handoffs.set(id, result.reason);
      },
    };
    const makeService = (database = db, registration = portal as ApplicationPortal) => createApplicationFormFixture(database, { ...config, portal: registration });
    const service = makeService();
    const tick = async (runtime = service) => runDurableWorkerOnce(db, {
      inbox: () => { throw new Error("Unexpected fixture inbox"); },
      outbox: () => { throw new Error("Unexpected fixture outbox"); },
      browserStep: runtime.browserStep,
    }, { now: now().toISOString() });
    const packet = (name = "Synthetic Applicant"): ConfirmedApplicationPacket => {
      const values = {
        name, email: "candidate@example.invalid", phone: "+2348010052900", region: "south", availability: "later", updates: false,
        cv: { name: "synthetic.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-1.4 synthetic fixture") },
        "employment.0.company": "Example Studio", "employment.1.company": "Example Workshop",
        "education.0.school": "Example College", "education.1.school": "Example Academy",
      };
      const opportunityId = opportunities[used++];
      assert.ok(opportunityId, "The synthetic catalogue has no opening left.");
      return { scope: { ...actor, taskId: randomUUID(), revision: 1, opportunityId }, expiresAt: now().getTime() + 120_000,
        facts: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, {
          ...actor, value, provenance: "participant_confirmed", confidence: "confirmed", version: "v1", sourceEvent: randomUUID(),
        }])) };
    };
    const start = async (draft = packet()) => {
      const key = service.packetBinding(actor, draft);
      assert.equal(typeof key, "string", JSON.stringify(key));
      packets.set(key as string, draft);
      const result = await service.start(actor, key as string);
      assert.ok("id" in result);
      return { id: result.id, key: key as string };
    };
    const approve = async (id: string) => {
      const review = await service.preview(actor, id, "test-session");
      assert.ok("token" in review);
      const confirmed = await service.confirm(actor, id, { sessionId: "test-session", token: review.token, eventId: randomUUID() });
      assert.ok("id" in confirmed, JSON.stringify(confirmed));
      return review;
    };
    return { actor, packets, handoffs, portal, service, makeService, tick, packet, start, approve, now,
      advance: (ms: number) => { offset += ms; } };
  }
}
