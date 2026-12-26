import assert from "node:assert/strict";
import test from "node:test";
import type { AppDatabase } from "../src/shared/db";
import { syncHomesMobileNotifications } from "../src/homes/mobile-privacy-notifications/events";

test("pure projection advances past a full page of suppressed canonical events", async () => {
  const recorded=new Map<string,string>();
  const candidates=Array.from({length:201},(_,i)=>({id:String(i).padStart(3,"0"),kind:i<200?"match_alert":"interest_request",target_type:"match",target_id:`match-${i}`,search_id:`search-${i}`}));
  const db={
    async query(sql:string){
      if(sql.includes("candidates WHERE"))return candidates.filter(e=>!recorded.has(`canonical:${e.id}:participant`)).slice(0,200);
      if(sql.includes("pg_constraint"))return[{clause:"CHECK (kind = ANY (ARRAY['match_alert','interest_request','connection_update']))"}];
      if(sql.includes("notification_preferences"))return[{kind:"match_alert",enabled:false},{kind:"interest_request",enabled:true}];
      throw new Error(`Unexpected query: ${sql}`);
    },
    async queryOne(sql:string,params:unknown[]){
      assert.ok(sql.includes("idempotency_key"));
      return recorded.has(params[1] as string)?{id:params[1]}:undefined;
    },
    async execute(sql:string,params:unknown[]){
      assert.ok(sql.includes("INSERT INTO homes_mobile_notifications"));
      const suppressed=sql.includes("'suppressed'");
      recorded.set(params[suppressed?6:9] as string,suppressed?"suppressed":"queued");
      return {changes:1};
    },
  } as unknown as AppDatabase;
  assert.equal(await syncHomesMobileNotifications(db,{tenantId:"tenant",participantId:"participant"}),0);
  assert.equal(recorded.size,200);
  assert.equal(await syncHomesMobileNotifications(db,{tenantId:"tenant",participantId:"participant"}),1);
  assert.equal(recorded.get("canonical:200:participant"),"queued");
  assert.equal(await syncHomesMobileNotifications(db,{tenantId:"tenant",participantId:"participant"}),0);
  assert.equal(recorded.size,201);
});

test("pure report transaction rolls back an evidence failure and reuses a lost-response event", async () => {
  const {submitHomesListingReport}=await import("../src/homes/mobile-privacy-notifications/reports");
  let report: Record<string,unknown>|null=null;
  let evidence:Array<{evidence_kind:string;note:string}>=[];
  let failEvidence=true;
  const db={
    async withAdvisoryLock(_key:string,action:()=>Promise<unknown>){return action();},
    async transaction(action:(tx:unknown)=>Promise<unknown>){
      const savedReport=report,savedEvidence=[...evidence];
      try{return await action(db);}catch(error){report=savedReport;evidence=savedEvidence;throw error;}
    },
    async query(sql:string){
      if(sql.includes("homes_report_reasons"))return[{reason_code:"fixture_reason",label:"Fixture",guidance:"",evidence_kinds:'["text"]',requires_evidence:true}];
      if(sql.includes("homes_listing_report_evidence"))return evidence;
      throw new Error(`Unexpected query ${sql}`);
    },
    async queryOne(sql:string){
      if(sql.includes("FROM homes_participants"))return{erased_at:null};
      if(sql.includes("homes_listings"))return{id:"listing",owner_participant_id:"owner",status:"published"};
      if(sql.includes("homes_listing_reports"))return report;
      throw new Error(`Unexpected read ${sql}`);
    },
    async execute(sql:string,params:unknown[]){
      if(sql.includes("INSERT INTO homes_listing_reports"))report={id:params[0],listing_id:"listing",reason:"fixture_reason",details:null,status:"open",created_at:params[7],updated_at:params[8]};
      else if(sql.includes("INSERT INTO homes_listing_report_evidence")){
        if(failEvidence)throw new Error("controlled evidence write failure");
        if(!evidence.length)evidence.push({evidence_kind:params[3] as string,note:params[4] as string});
      }else throw new Error(`Unexpected write ${sql}`);
      return{changes:1};
    },
  } as unknown as AppDatabase;
  const input={tenantId:"tenant",listingId:"listing",reporterParticipantId:"reporter",reasonCode:"fixture_reason",evidence:[{kind:"text",note:"Private fixture detail"}],sourceEventId:"stable-report-event"};
  await assert.rejects(()=>submitHomesListingReport(db,input),/controlled evidence/);
  assert.equal(report,null);
  assert.equal(evidence.length,0);
  failEvidence=false;
  const first=await submitHomesListingReport(db,input);
  const replay=await submitHomesListingReport(db,input);
  assert.equal(first.id,replay.id);
  assert.equal(evidence.length,1);
});

test("pure kind opt-out and final send admission serialize even before the first preference row", async () => {
  const {deliverHomesDeviceNotifications,updateHomesNotificationPreference}=await import("../src/homes/mobile-privacy-notifications/notifications");
  for(const stored of [false,true]){
    let enabled=true,existing=stored,inTransaction=false,status="queued";
    const order:string[]=[];
    const locks=new Map<string,Promise<unknown>>();
    let reached!:()=>void,resume!:()=>void;
    const paused=new Promise<void>(resolve=>{reached=resolve;}),released=new Promise<void>(resolve=>{resume=resolve;});
    const db={
      async withAdvisoryLock(key:string,action:()=>Promise<unknown>){
        const prior=locks.get(key)??Promise.resolve();let unlock!:()=>void;
        const next=new Promise<void>(resolve=>{unlock=resolve;});locks.set(key,prior.then(()=>next));
        await prior;try{return await action();}finally{unlock();}
      },
      async transaction(action:(db:unknown)=>Promise<unknown>){inTransaction=true;try{return await action(db);}finally{inTransaction=false;}},
      async query(sql:string){
        if(sql.includes("pg_constraint"))return[{clause:"CHECK (kind = ANY (ARRAY['match_alert','interest_request','connection_update']))"}];
        if(sql.includes("FROM homes_mobile_notification_preferences"))return existing?[{kind:"match_alert",enabled}]:[];
        if(sql.includes("SELECT * FROM homes_mobile_notifications"))return status==="queued"?[{id:"notification",tenant_id:"tenant",participant_id:"participant",kind:"match_alert",title:"Match",body:"Generic",deep_link:"/homes/privacy-notifications/notification/notification",target_type:"search",target_id:"search",status,attempts:0,created_at:"2026-10-21T10:00:00.000Z",updated_at:"2026-10-21T10:00:00.000Z"}]:[];
        if(sql.includes("SELECT d.id, d.push_token"))return[{id:"device",push_token:"fixture-token",token_fingerprint:"fingerprint"}];
        throw new Error(`Unexpected query ${sql}`);
      },
      async queryOne(sql:string){
        if(sql.includes("FROM homes_mobile_device_tokens"))return{id:"device",expires_at:"2030-01-01T00:00:00.000Z"};
        if(sql.includes("FOR SHARE"))return{expires_at:"2030-01-01T00:00:00.000Z"};
        if(sql.includes("notification_consent=TRUE")){
          if(inTransaction){reached();await released;}
          return{id:"search"};
        }
        if(sql.includes("FROM homes_search_subscriptions"))return{id:"search",status:"active",area_label:"Fixture"};
        throw new Error(`Unexpected read ${sql}`);
      },
      async execute(sql:string,params:unknown[]){
        if(sql.includes("INSERT INTO homes_mobile_notification_preferences")){enabled=params[3] as boolean;existing=true;order.push("optout-completed");}
        if(sql.includes("SET status=$1"))status=params[0] as string;
        return{changes:1};
      },
    } as unknown as AppDatabase;
    const send=deliverHomesDeviceNotifications(db,{tenantId:"tenant",participantId:"participant",clock:()=>"2026-10-21T10:00:00.000Z",provider:{name:"recording",async send(){order.push("send-start");return{providerReference:"fixture"};}}});
    await paused;
    const off=updateHomesNotificationPreference(db,{tenantId:"tenant",participantId:"participant",kind:"match_alert",enabled:false});
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(order.includes("optout-completed"),false);
    resume();await Promise.all([send,off]);
    assert.deepEqual(order,["send-start","optout-completed"]);
  }
});
