import { publicHomesAreaLabel } from "./homes-listings";
import { getUser } from "../commerce/commerce";
import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "../shared/db";
import { cutHeldNumbersFromStaffText } from "./homes-privacy";
import { isAdminUser, type AdminSessionContext } from "../commerce/admin-auth";
import { homesCostBreakdown, readHomesCostFees, type HomesCostFee } from "./homes-costs";

export type HomesRenterScope = { tenantId: string; participantId: string };
export type HomesPropertyDetail = { id: string; listingId: string; area: string; apartmentType: string; source: string; observedAt: string; availableFrom: string | null; reasons: string[]; current: boolean; saved: boolean; note: string; costs: ReturnType<typeof homesCostBreakdown>; media: { id: string; media_type: string; classification: string }[] };
export type HomesOperationTask = { id: string; tenant_id: string; participant_id: string; match_id: string | null; kind: string; status: string; owner_user_id: string | null; owner_name?: string | null; context_json: string; question: string; reply: string; version: number; created_at: string; updated_at: string };
export type HomesSelfVisit = { id: string; tenant_id: string; participant_id: string; match_id: string; status: string; version: number; slot_at: string | null; charges_text:string;meeting_details:string;meeting_authorized:boolean; access_evidence: string; outcome: string; updated_at: string };
type PropertyRow = { id: string; listing_id: string; status: string; listing_version: number; subscription_version: number; live_listing_version: number; live_search_version: number; listing_status: string; search_status: string; listing_expiry: string|null; search_expiry: string|null; area_label: string|null; apartment_type: string|null; published_at: string; availability_date: string|null; rent_minor_units: number|null; rent_period: "monthly"|"annual"|null; rent_periods_due_upfront: number|null; fees_confirmed: boolean; rental_costs_json: string | null; reason_json: string; source_route_id: string; saved: boolean|null; note: string|null };
const PROPERTY_SELECT = `SELECT m.id,m.listing_id,m.status,m.listing_version,m.subscription_version,l.version AS live_listing_version,s.version AS live_search_version,l.status AS listing_status,s.status AS search_status,l.expires_at AS listing_expiry,s.expires_at AS search_expiry,l.area_label,l.apartment_type,l.published_at,l.availability_date,l.rent_minor_units,l.rent_period,l.rent_periods_due_upfront,l.fees_confirmed,l.rental_costs_json,m.reason_json,l.source_route_id,q.saved,q.note
    FROM homes_matches m JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id JOIN homes_search_subscriptions s ON s.id=m.subscription_id AND s.tenant_id=m.tenant_id AND s.participant_id=m.seeker_participant_id
    LEFT JOIN homes_shortlist q ON q.match_id=m.id AND q.tenant_id=m.tenant_id AND q.participant_id=m.seeker_participant_id`;
export async function homesPropertyDetail(db: AppDatabase, scope: HomesRenterScope, matchId: string, requireCurrent = false): Promise<HomesPropertyDetail> {
  const now = new Date().toISOString();
  if(requireCurrent) await db.query("SELECT l.id,s.id FROM homes_matches m JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id JOIN homes_search_subscriptions s ON s.id=m.subscription_id AND s.tenant_id=m.tenant_id WHERE m.id=$1 AND m.tenant_id=$2 AND m.seeker_participant_id=$3 FOR UPDATE OF l,s",[matchId,scope.tenantId,scope.participantId]);
  const row = await db.queryOne<PropertyRow>(`${PROPERTY_SELECT} WHERE m.id=$1 AND m.tenant_id=$2 AND m.seeker_participant_id=$3 AND s.status<>'deleted'`,[matchId,scope.tenantId,scope.participantId]);
  if (!row) throw new Error("Property unavailable for this Homes search.");
  if (requireCurrent && !isCurrentProperty(row,now)) throw new Error("This property or search changed. Review current matches first.");
  return propertyDetail(row,await readHomesCostFees(db,scope.tenantId,[row.listing_id]),now);
}
/** The same details for several matches, in the order asked. Any match the renter cannot open fails the whole read. */
export async function homesPropertyDetails(db: AppDatabase, scope: HomesRenterScope, matchIds: string[]): Promise<HomesPropertyDetail[]> {
  if (!matchIds.length) return [];
  const now = new Date().toISOString();
  const rows = new Map((await db.query<PropertyRow>(`${PROPERTY_SELECT} WHERE m.id=ANY($1::text[]) AND m.tenant_id=$2 AND m.seeker_participant_id=$3 AND s.status<>'deleted'`,[matchIds,scope.tenantId,scope.participantId])).map(row=>[row.id,row]));
  const fees = await readHomesCostFees(db,scope.tenantId,[...rows.values()].map(row=>row.listing_id));
  return matchIds.map(id=>{
    const row = rows.get(id);
    if (!row) throw new Error("Property unavailable for this Homes search.");
    return propertyDetail(row,fees,now);
  });
}
function isCurrentProperty(row: PropertyRow, now: string): boolean {
  return ['eligible','interested','introduced'].includes(row.status) && row.listing_status==='published' && row.search_status==='active' && row.listing_version===row.live_listing_version && row.subscription_version===row.live_search_version && (!row.listing_expiry || row.listing_expiry>now) && (!row.search_expiry || row.search_expiry>now);
}
function propertyDetail(row: PropertyRow, fees: Map<string, HomesCostFee[]>, now: string): HomesPropertyDetail {
  const costs = homesCostBreakdown({ rentMinorUnits: row.rent_minor_units===null ? undefined : Number(row.rent_minor_units),rentPeriod: row.rent_period??undefined,rentPeriodsDueUpfront: row.rent_periods_due_upfront??undefined,feesConfirmed:row.fees_confirmed,...(row.rental_costs_json ? {rentalCosts:JSON.parse(row.rental_costs_json)} : {})},fees.get(row.listing_id)??[]);
  const media: HomesPropertyDetail["media"] = [];
  return { id:row.id,listingId:row.listing_id,area:publicHomesAreaLabel(row.area_label)??'Area unknown',apartmentType:row.apartment_type??'Type unknown',source:`Supplier submitted`,observedAt:row.published_at,availableFrom:row.availability_date,reasons:JSON.parse(row.reason_json),current:isCurrentProperty(row,now),saved:row.saved??false,note:row.note??'',costs,media };
}
export async function listHomesProperties(db: AppDatabase, scope: HomesRenterScope, savedOnly = false): Promise<HomesPropertyDetail[]> {
  const ids = await db.query<{ id: string }>(`SELECT m.id FROM homes_matches m JOIN homes_search_subscriptions s ON s.id=m.subscription_id AND s.tenant_id=m.tenant_id LEFT JOIN homes_shortlist q ON q.match_id=m.id AND q.tenant_id=m.tenant_id AND q.participant_id=m.seeker_participant_id WHERE m.tenant_id=$1 AND m.seeker_participant_id=$2 AND s.status<>'deleted' ${savedOnly ? 'AND q.saved=TRUE' : "AND m.status IN ('eligible','interested','introduced')"} ORDER BY m.created_at DESC,m.id LIMIT 30`,[scope.tenantId,scope.participantId]);
  const properties: HomesPropertyDetail[]=[]; for(const item of ids) properties.push(await homesPropertyDetail(db,scope,item.id)); return properties;
}
export async function saveHomesProperty(db: AppDatabase, scope: HomesRenterScope, matchId: string, saved: boolean, note: string|undefined, sourceEventId: string): Promise<void> {
  if (note!==undefined && note.length>2000) throw new Error('Keep private notes under 2,000 characters.');
  await db.transaction(async tx=>{
    await lockRenter(tx,scope);
    if(await replay(tx,scope,matchId,saved?'property_saved':'property_removed',sourceEventId,{saved,note}))return;
    await homesPropertyDetail(tx,scope,matchId,saved);
    await tx.execute(`INSERT INTO homes_shortlist (tenant_id,participant_id,match_id,saved,note,updated_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,participant_id,match_id) DO UPDATE SET saved=$4,note=CASE WHEN $7 THEN $5 ELSE homes_shortlist.note END,updated_at=$6`,[scope.tenantId,scope.participantId,matchId,saved,note??'',new Date().toISOString(),note!==undefined]);
    await journeyEvent(tx,scope,matchId,scope.participantId,saved?'property_saved':'property_removed',sourceEventId,{digest:digest({saved,note})});
  });
}
/**
 * The staff task Neo makes by itself when a photo fails as a person opens a home. They asked for nothing, and alerts tell it
 * apart by this exact sentence. Tasks already saved have it too, so keep the old sentence as well if it ever changes.
 */
export const HOMES_PREVIEW_TASK = 'Approved photo for Home {home} could not be prepared. Staff should obtain a usable permitted replacement.';
export const homesPreviewTask = (listingId: string) => HOMES_PREVIEW_TASK.replace('{home}', listingId.slice(0, 8));
export async function requestHomesOperation(db: AppDatabase, scope: HomesRenterScope, input: { kind: 'support'|'question'|'visit'|'sourcing'; question: string; matchId?: string; sourceEventId: string }): Promise<HomesOperationTask> {
  if (!input.question.trim() || input.question.length>2000) throw new Error('Describe the request in 2,000 characters or fewer.');
  return await db.transaction(async tx=>{
    await lockRenter(tx,scope);
    const old = await tx.queryOne<HomesOperationTask>('SELECT * FROM homes_operations_tasks WHERE tenant_id=$1 AND participant_id=$2 AND source_event_id=$3',[scope.tenantId,scope.participantId,input.sourceEventId]); if(old) {if(old.kind!==input.kind||old.question!==input.question.trim()||old.match_id!==(input.matchId??null))throw new Error('Request event was reused with different details.');return old;}
    if(input.kind==='support'){const open=await tx.queryOne<HomesOperationTask>("SELECT * FROM homes_operations_tasks WHERE tenant_id=$1 AND participant_id=$2 AND match_id IS NOT DISTINCT FROM $3 AND kind='support' AND status IN ('waiting','claimed') ORDER BY created_at LIMIT 1",[scope.tenantId,scope.participantId,input.matchId??null]);if(open)return open;}
    const property = input.matchId ? await homesPropertyDetail(tx,scope,input.matchId,true) : undefined;
    const searches = await tx.query('SELECT id,version,status,hard_requirements,preferences,apartment_type,area_label,max_rent_minor_units,max_rent_period,max_upfront_minor_units,move_in_start,move_in_end FROM homes_search_subscriptions WHERE tenant_id=$1 AND participant_id=$2 AND status IN (\'draft\',\'active\',\'paused\') ORDER BY updated_at DESC LIMIT 5',[scope.tenantId,scope.participantId]);
    const id=randomUUID(); const now=new Date().toISOString();
    await tx.execute("INSERT INTO homes_operations_tasks (id,tenant_id,participant_id,match_id,kind,status,context_json,question,source_event_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'waiting',$6,$7,$8,$9,$9)",[id,scope.tenantId,scope.participantId,input.matchId??null,input.kind,JSON.stringify({ searches,property:property ? {matchId:property.id,area:property.area,unknowns:property.costs.unknowns} : null, outreach:'Manual staff action required; no supplier message sent.' }),input.question.trim(),input.sourceEventId,now]);
    await journeyEvent(tx,scope,id,scope.participantId,'operation_requested',input.sourceEventId,{kind:input.kind});
    return (await tx.queryOne<HomesOperationTask>('SELECT * FROM homes_operations_tasks WHERE id=$1',[id]))!;
  });
}
export async function homesStaffOwnsConversation(db: AppDatabase, scope: HomesRenterScope): Promise<boolean> { return Boolean(await db.queryOne("SELECT id FROM homes_operations_tasks WHERE tenant_id=$1 AND participant_id=$2 AND kind='support' AND status='claimed' AND owner_user_id IS NOT NULL",[scope.tenantId,scope.participantId])); }
export async function homesOperationsForRenter(db: AppDatabase, scope: HomesRenterScope): Promise<HomesOperationTask[]> { return await db.query('SELECT * FROM homes_operations_tasks WHERE tenant_id=$1 AND participant_id=$2 ORDER BY updated_at DESC LIMIT 30',[scope.tenantId,scope.participantId]); }
export async function homesOperationsQueue(db: AppDatabase, tenantId: string, staff: AdminSessionContext): Promise<HomesOperationTask[]> { await assertStaff(db,staff); return await db.query("SELECT t.*,u.name AS owner_name FROM homes_operations_tasks t LEFT JOIN users u ON u.id=t.owner_user_id WHERE t.tenant_id=$1 AND t.status IN ('waiting','claimed') ORDER BY t.created_at,t.id LIMIT 100",[tenantId]); }
export async function updateHomesOperation(db: AppDatabase, tenantId: string, staff: AdminSessionContext, input:{ id:string;version:number;action:'claim'|'reply'|'resolve';reply?:string;sourceEventId:string }):Promise<void> {
 await db.transaction(async tx=>{
  await assertStaff(tx,staff);
  if(await replay(tx,{tenantId,participantId:''},input.id,`operation_${input.action}`,input.sourceEventId,{version:input.version,reply:input.reply}))return;
  const task=await tx.queryOne<HomesOperationTask>('SELECT * FROM homes_operations_tasks WHERE id=$1 AND tenant_id=$2 FOR UPDATE',[input.id,tenantId]);
  if(!task || task.version!==input.version || !['waiting','claimed'].includes(task.status)) throw new Error('Task changed or unavailable. Reload the queue.');
  if(input.action==='claim'){ if(task.owner_user_id && task.owner_user_id!==staff.user.id) throw new Error('Another staff member owns this task.'); }
  else if(task.status!=='claimed' || task.owner_user_id!==staff.user.id) throw new Error('Claim this task before replying or resolving.');
  if(input.action!=='claim' && (!input.reply?.trim() || input.reply.length>2000)) throw new Error('Write the actual reply or resolution.');
  // The renter reads the staff reply: it is cut of every held number in the tenant first.
  const reply=await cutHeldNumbersFromStaffText(tx,tenantId,input.reply?.trim());
  await tx.execute('UPDATE homes_operations_tasks SET status=$1,owner_user_id=$2,reply=$3,version=version+1,updated_at=$4 WHERE id=$5',[input.action==='resolve'?'resolved':'claimed',staff.user.id,reply??task.reply,new Date().toISOString(),task.id]);
  await journeyEvent(tx,{tenantId,participantId:task.participant_id},task.id,staff.user.id,`operation_${input.action}`,input.sourceEventId,{digest:digest({version:input.version,reply:input.reply})});
 });
}
export async function requestHomesSelfVisit(db: AppDatabase, scope: HomesRenterScope, matchId:string, sourceEventId:string,preferredSlots=''):Promise<HomesSelfVisit>{
 return await db.transaction(async tx=>{
  await lockRenter(tx,scope);
  const previous=await tx.queryOne<{subject_id:string;metadata_json:string}>("SELECT subject_id,metadata_json FROM homes_journey_events WHERE tenant_id=$1 AND participant_id=$2 AND event_type='visit_requested' AND source_event_id=$3",[scope.tenantId,scope.participantId,sourceEventId]);
  if(previous){const visit=await tx.queryOne<HomesSelfVisit>('SELECT * FROM homes_self_visits WHERE id=$1',[previous.subject_id]);if(!visit||visit.match_id!==matchId||JSON.parse(previous.metadata_json).digest!==digest({matchId,preferredSlots}))throw new Error('Request event reused.');return visit;}
  await homesPropertyDetail(tx,scope,matchId,true);
  const current=await tx.queryOne<HomesSelfVisit>("SELECT * FROM homes_self_visits WHERE tenant_id=$1 AND participant_id=$2 AND match_id=$3 AND status IN ('requested','proposed','confirmed')",[scope.tenantId,scope.participantId,matchId]); if(current){if(preferredSlots)await requestHomesOperation(tx,scope,{kind:'visit',question:`Preferred slots for my current visit: ${preferredSlots}. No new slot accepted.`,matchId,sourceEventId});await journeyEvent(tx,scope,current.id,scope.participantId,'visit_requested',sourceEventId,{digest:digest({matchId,preferredSlots})});return current;}
  if(preferredSlots.length>1000)throw new Error('Keep preferred slots under 1,000 characters.');
  const id=randomUUID();const now=new Date().toISOString();await tx.execute("INSERT INTO homes_self_visits (id,tenant_id,participant_id,match_id,status,preferred_slots,created_at,updated_at) VALUES ($1,$2,$3,$4,'requested',$6,$5,$5)",[id,scope.tenantId,scope.participantId,matchId,now,preferredSlots]);
  await requestHomesOperation(tx,scope,{kind:'visit',question:`Arrange my own visit. Preferred slots: ${preferredSlots||'not supplied'}. Confirm supplier access and a proposed slot before I accept.`,matchId,sourceEventId:`visit:${id}`});
  await journeyEvent(tx,scope,id,scope.participantId,'visit_requested',sourceEventId,{digest:digest({matchId,preferredSlots})});return (await tx.queryOne<HomesSelfVisit>('SELECT * FROM homes_self_visits WHERE id=$1',[id]))!;
 });
}
export async function homesSelfVisits(db:AppDatabase,scope:HomesRenterScope):Promise<HomesSelfVisit[]>{return await db.query('SELECT * FROM homes_self_visits WHERE tenant_id=$1 AND participant_id=$2 ORDER BY updated_at DESC LIMIT 30',[scope.tenantId,scope.participantId]);}
export async function proposeHomesSelfVisit(db:AppDatabase,tenantId:string,staff:AdminSessionContext,input:{id:string;version:number;slotAt:string;accessEvidence:string;charges?:string;meeting?:string;meetingAuthorized?:boolean;sourceEventId:string}):Promise<void>{
 const slot=Date.parse(input.slotAt);if(!/(?:Z|[+-]\d{2}:\d{2})$/.test(input.slotAt)||!Number.isFinite(slot)||slot<=Date.now()||slot>Date.now()+90*86400_000||!input.accessEvidence.trim()||input.accessEvidence.length>2000||(input.charges?.length??0)>500||(input.meeting?.length??0)>1000||(input.meeting&&!input.meetingAuthorized))throw new Error('A future slot and actual supplier access confirmation are required.');
 await db.transaction(async tx=>{
  await assertStaff(tx,staff);const target=await tx.queryOne<{participant_id:string}>("SELECT participant_id FROM homes_self_visits WHERE id=$1 AND tenant_id=$2",[input.id,tenantId]);if(!target)throw new Error('Visit unavailable.');await lockRenter(tx,{tenantId,participantId:target.participant_id});if(await replay(tx,{tenantId,participantId:''},input.id,'visit_slot_proposed',input.sourceEventId,{version:input.version,slotAt:input.slotAt,accessEvidence:input.accessEvidence,charges:input.charges,meeting:input.meeting,meetingAuthorized:input.meetingAuthorized}))return;const visit=await tx.queryOne<HomesSelfVisit>('SELECT * FROM homes_self_visits WHERE id=$1 AND tenant_id=$2 FOR UPDATE',[input.id,tenantId]);
  if(!visit||visit.version!==input.version||!['requested','proposed','confirmed'].includes(visit.status))throw new Error('Visit changed or unavailable.');
  const task=await tx.queryOne<HomesOperationTask>("SELECT * FROM homes_operations_tasks WHERE tenant_id=$1 AND participant_id=$2 AND match_id=$3 AND kind='visit' AND status='claimed' AND owner_user_id=$4",[tenantId,visit.participant_id,visit.match_id,staff.user.id]);if(!task)throw new Error('Claim the visit task before proposing a slot.');
  await homesPropertyDetail(tx,{tenantId,participantId:visit.participant_id},visit.match_id,true);
  await tx.execute("UPDATE homes_visit_reminders SET status='cancelled',updated_at=$1 WHERE tenant_id=$2 AND visit_id=$3 AND status='waiting'",[new Date().toISOString(),tenantId,visit.id]);
  // The renter reads the access, charges and meeting text staff write: each is cut of every held number first.
  const accessEvidence=await cutHeldNumbersFromStaffText(tx,tenantId,input.accessEvidence.trim());
  const charges=await cutHeldNumbersFromStaffText(tx,tenantId,input.charges?.trim());
  const meeting=await cutHeldNumbersFromStaffText(tx,tenantId,input.meeting?.trim());
  await tx.execute("UPDATE homes_self_visits SET status='proposed',slot_at=$1,access_evidence=$2,charges_text=$5,meeting_details=$6,meeting_authorized=$7,version=version+1,updated_at=$3 WHERE id=$4",[new Date(slot).toISOString(),accessEvidence,new Date().toISOString(),visit.id,charges||'Unknown. Confirm any visit charges before spending.',meeting??'',input.meetingAuthorized??false]);
  await journeyEvent(tx,{tenantId,participantId:visit.participant_id},visit.id,staff.user.id,'visit_slot_proposed',input.sourceEventId,{version:visit.version+1,slotAt:new Date(slot).toISOString(),digest:digest({version:input.version,slotAt:input.slotAt,accessEvidence:input.accessEvidence,charges:input.charges,meeting:input.meeting,meetingAuthorized:input.meetingAuthorized})});
 });
}
export async function changeHomesSelfVisit(db:AppDatabase,scope:HomesRenterScope,input:{id:string;version:number;action:'accept'|'reschedule'|'cancel'|'attended'|'no_show';outcome?:string;sourceEventId:string}):Promise<void>{
 await db.transaction(async tx=>{
  await lockRenter(tx,scope);
  if(await replay(tx,scope,input.id,`visit_${input.action}`,input.sourceEventId,{version:input.version,outcome:input.outcome}))return;
  const visit=await tx.queryOne<HomesSelfVisit>('SELECT * FROM homes_self_visits WHERE id=$1 AND tenant_id=$2 AND participant_id=$3 FOR UPDATE',[input.id,scope.tenantId,scope.participantId]);if(!visit||visit.version!==input.version)throw new Error('Visit changed or unavailable. Reload before confirming.');
  if(!['requested','proposed','confirmed'].includes(visit.status))throw new Error('This visit is already closed.');
  if(input.action==='accept'){if(visit.status!=='proposed'||!visit.slot_at||Date.parse(visit.slot_at)<=Date.now()||!visit.access_evidence)throw new Error('No current supplier-confirmed proposal is available.');await homesPropertyDetail(tx,scope,visit.match_id,true);}
  if(['attended','no_show'].includes(input.action)&&(visit.status!=='confirmed'||!visit.slot_at||Date.parse(visit.slot_at)>Date.now()))throw new Error('Record the outcome after a confirmed visit slot.');
  if(input.outcome && input.outcome.length>2000)throw new Error('Keep the outcome under 2,000 characters.');
  await tx.execute("UPDATE homes_visit_reminders SET status='cancelled',updated_at=$1 WHERE tenant_id=$2 AND visit_id=$3 AND status='waiting'",[new Date().toISOString(),scope.tenantId,visit.id]);
  const status=input.action==='accept'?'confirmed':input.action==='reschedule'?'requested':input.action==='cancel'?'cancelled':input.action;
  await tx.execute('UPDATE homes_self_visits SET status=$1,slot_at=CASE WHEN $2 THEN NULL ELSE slot_at END,access_evidence=CASE WHEN $2 THEN \'\' ELSE access_evidence END,meeting_details=CASE WHEN $2 THEN \'\' ELSE meeting_details END,meeting_authorized=CASE WHEN $2 THEN FALSE ELSE meeting_authorized END,outcome=$3,version=version+1,updated_at=$4 WHERE id=$5',[status,input.action==='reschedule',input.outcome?.trim()??'',new Date().toISOString(),visit.id]);
  if(input.action==='accept'){const route=await tx.queryOne<{source_route_id:string}>("SELECT s.source_route_id FROM homes_search_subscriptions s JOIN homes_matches m ON m.subscription_id=s.id AND m.tenant_id=s.tenant_id WHERE m.id=$1",[visit.match_id]);await tx.execute("INSERT INTO homes_visit_reminders (id,tenant_id,participant_id,visit_id,visit_version,due_at,status,route_id,updated_at) VALUES ($1,$2,$3,$4,$5,$6,'waiting',$7,$8) ON CONFLICT DO NOTHING",[randomUUID(),scope.tenantId,scope.participantId,visit.id,visit.version+1,new Date(Date.parse(visit.slot_at!)-3600_000).toISOString(),route?.source_route_id??'',new Date().toISOString()]);}
  if(input.action==='reschedule')await requestHomesOperation(tx,scope,{kind:'visit',question:'Reschedule my own visit. Obtain a new supplier-confirmed slot for my approval.',matchId:visit.match_id,sourceEventId:input.sourceEventId});
  if(['cancel','attended','no_show'].includes(input.action))await tx.execute("UPDATE homes_operations_tasks SET status='cancelled',version=version+1,updated_at=$1 WHERE tenant_id=$2 AND participant_id=$3 AND match_id=$4 AND kind='visit' AND status IN ('waiting','claimed')",[new Date().toISOString(),scope.tenantId,scope.participantId,visit.match_id]);
  await journeyEvent(tx,scope,visit.id,scope.participantId,`visit_${input.action}`,input.sourceEventId,{version:visit.version+1,status,digest:digest({version:input.version,outcome:input.outcome})});
 });
}
async function lockRenter(db:AppDatabase,scope:HomesRenterScope):Promise<void>{if(!await db.queryOne("SELECT id FROM homes_participants WHERE tenant_id=$1 AND id=$2 AND canonical_phone NOT LIKE 'deleted:%' FOR UPDATE",[scope.tenantId,scope.participantId]))throw new Error('Homes participant unavailable.');}
async function assertStaff(db:AppDatabase,staff:AdminSessionContext):Promise<void>{const row=await db.queryOne<{user_id:string}>('SELECT user_id FROM admin_sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>$3',[staff.session.id,staff.user.id,new Date().toISOString()]);if(!row||!isAdminUser(await getUser(db,row.user_id)))throw new Error('Current staff authentication required.');}
async function journeyEvent(db:AppDatabase,scope:HomesRenterScope,subject:string,actor:string,event:string,source:string,metadata:Record<string,unknown>):Promise<void>{await db.execute('INSERT INTO homes_journey_events (id,tenant_id,participant_id,subject_id,actor_id,event_type,source_event_id,metadata_json,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING',[randomUUID(),scope.tenantId,scope.participantId,subject,actor,event,source,JSON.stringify(metadata),new Date().toISOString()]);}

function digest(value:unknown):string{return createHash('sha256').update(JSON.stringify(value)).digest('hex');}
async function replay(db:AppDatabase,scope:HomesRenterScope,subject:string,event:string,source:string,payload:unknown):Promise<boolean>{if(!source)throw new Error('A source event is required.');const old=await db.queryOne<{metadata_json:string;event_type:string}>('SELECT metadata_json,event_type FROM homes_journey_events WHERE tenant_id=$1 AND subject_id=$2 AND source_event_id=$3',[scope.tenantId,subject,source]);if(!old)return false;if(old.event_type!==event || JSON.parse(old.metadata_json).digest!==digest(payload))throw new Error('Event was reused with changed details.');return true;}
export async function homesManualReminders(db:AppDatabase,tenantId:string,staff:AdminSessionContext):Promise<Record<string,unknown>[]>{await assertStaff(db,staff);return await db.query("SELECT r.id,r.due_at,r.route_id,v.slot_at,v.version,v.status FROM homes_visit_reminders r JOIN homes_self_visits v ON v.id=r.visit_id AND v.tenant_id=r.tenant_id JOIN homes_matches m ON m.id=v.match_id AND m.tenant_id=v.tenant_id JOIN homes_search_subscriptions s ON s.id=m.subscription_id AND s.tenant_id=m.tenant_id JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id WHERE r.tenant_id=$1 AND r.status='waiting' AND v.status='confirmed' AND v.version=r.visit_version AND s.status='active' AND s.version=m.subscription_version AND l.status='published' AND l.version=m.listing_version ORDER BY r.due_at",[tenantId]);}
export async function completeHomesManualReminder(db:AppDatabase,tenantId:string,staff:AdminSessionContext,id:string):Promise<void>{await db.transaction(async tx=>{await assertStaff(tx,staff);const target=await tx.queryOne<{participant_id:string}>("SELECT participant_id FROM homes_visit_reminders WHERE id=$1 AND tenant_id=$2",[id,tenantId]);if(!target)throw new Error('Reminder unavailable.');await lockRenter(tx,{tenantId,participantId:target.participant_id});const reminder=await tx.queryOne<{id:string;participant_id:string;route_id:string}>("SELECT r.* FROM homes_visit_reminders r JOIN homes_self_visits v ON v.id=r.visit_id AND v.tenant_id=r.tenant_id JOIN homes_matches m ON m.id=v.match_id AND m.tenant_id=v.tenant_id JOIN homes_search_subscriptions s ON s.id=m.subscription_id AND s.tenant_id=m.tenant_id JOIN homes_listings l ON l.id=m.listing_id AND l.tenant_id=m.tenant_id WHERE r.id=$1 AND r.tenant_id=$2 AND r.status='waiting' AND v.status='confirmed' AND v.version=r.visit_version AND v.slot_at>$3 AND s.status='active' AND s.notification_consent=TRUE AND s.source_route_id=r.route_id AND s.version=m.subscription_version AND l.version=m.listing_version AND l.status='published' AND (l.expires_at IS NULL OR l.expires_at>$3) AND (s.expires_at IS NULL OR s.expires_at>$3) FOR UPDATE OF r,v,l,s",[id,tenantId,new Date().toISOString()]);if(!reminder)throw new Error('Reminder cancelled, stale or no longer permitted.');await tx.execute("UPDATE homes_visit_reminders SET status='completed',completed_by=$1,updated_at=$2 WHERE id=$3",[staff.user.id,new Date().toISOString(),id]);await journeyEvent(tx,{tenantId,participantId:reminder.participant_id},id,staff.user.id,'manual_reminder_recorded',id,{routeId:reminder.route_id});});}
