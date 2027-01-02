import { createHash } from 'node:crypto';
import type { AppDatabase } from '../shared/db';
import type { RuntimeEnv } from '../shared/env';
import type { UploadStorage } from '../shared/uploads';
import type { WebResponse } from '../entry/web';
import type { WhatsAppInboundWebhookEvent } from '../shared/whatsapp-contracts';
import type { HomesRenterScope } from './homes-renter-journey';
import { homesNativeMediaResponse, type MediaRequest } from './homes-native-media';
import { createDomainConfirmation,findOpenDomainConfirmation,getDomainConfirmation,domainConfirmationToken,claimDomainConfirmation,completeDomainConfirmation,defineDomainConfirmationRegistration } from '../shared/platform/domain-confirmation';

export { safePhoto } from './homes-media-variants';

type PermissionPayload = { listingId: string; participantId: string; version: number };

const permissionCodec = {
 payloadSchemaVersion: 'homes-media-permission-v1' as const,
 validate(p: PermissionPayload) { if (!p.listingId || !p.participantId || !Number.isInteger(p.version)) throw new Error('Exact permission required.'); },
};

export const MEDIA_PERMISSION_CONFIRMATION = defineDomainConfirmationRegistration<'homes', 'permit_matched_media' | 'permit_matched_videos', PermissionPayload>({
 schemaVersion: 'neo-domain-confirmation-registration-v1', domain: 'homes', actionContractVersion: 'homes-media-permission-v1',
 codecs: { permit_matched_media: permissionCodec, permit_matched_videos: permissionCodec },
});

export async function homesPhotoResponse(db:AppDatabase,env:RuntimeEnv,url:URL,storage?:UploadStorage,request?:MediaRequest):Promise<WebResponse>{return await homesNativeMediaResponse(db,env,url,storage,request);}

export async function reviewHomesMatchedMediaPermission(db:AppDatabase, input:{tenantId:string;conversationIdentity:string;sourceEventId:string;routeId?:string;event:WhatsAppInboundWebhookEvent;uploadStorage?:UploadStorage;mediaConfig?:{baseUrl:string;secret:string}}, scope:HomesRenterScope, actionType: 'permit_matched_media' | 'permit_matched_videos', body: string) {
 const listing=await db.queryOne<{id:string;version:number;apartment_type:string;area_label:string}>("SELECT id,version,apartment_type,area_label FROM homes_listings WHERE tenant_id=$1 AND owner_participant_id=$2 AND conversation_identity=$3 AND status='published' ORDER BY updated_at DESC LIMIT 1",[scope.tenantId,scope.participantId,input.conversationIdentity]);
 if (!listing) return undefined;
 if (body.startsWith('confirm:')) {
   await db.transaction(async tx=>{await tx.queryOne("SELECT id FROM homes_participants WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[scope.tenantId,scope.participantId]);const c=await claimDomainConfirmation(tx,MEDIA_PERMISSION_CONFIRMATION,{tenantId:scope.tenantId,actorId:input.event.fromPhoneNumber,subjectId:listing.id,sessionId:input.conversationIdentity,token:body,confirmationEventId:input.sourceEventId});const current=await tx.queryOne<{version:number}>("SELECT version FROM homes_listings WHERE id=$1 AND tenant_id=$2 AND owner_participant_id=$3 AND status='published' FOR UPDATE",[listing.id,scope.tenantId,scope.participantId]);if(!current||current.version!==c.payload.version||c.payload.participantId!==scope.participantId||c.payload.listingId!==listing.id)throw new Error('Changed');if(c.actionType!==actionType)throw new Error('Permission scope changed');await tx.execute(actionType==='permit_matched_videos'?'UPDATE homes_listings SET matched_video_permission=TRUE WHERE id=$1':'UPDATE homes_listings SET matched_media_permission=TRUE WHERE id=$1',[listing.id]);await completeDomainConfirmation(tx,MEDIA_PERMISSION_CONFIRMATION,{tenantId:scope.tenantId,id:c.id,result:{listingId:listing.id,permission:true,mediaKind:actionType==='permit_matched_videos'?'video':'photo'}});});
   return { kind: 'confirmed' as const };
 }
 const c=await db.transaction(async tx=>{await tx.queryOne("SELECT id FROM homes_participants WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[scope.tenantId,scope.participantId]);const current=await tx.queryOne<{version:number}>("SELECT version FROM homes_listings WHERE id=$1 AND tenant_id=$2 AND owner_participant_id=$3 AND status='published' FOR UPDATE",[listing.id,scope.tenantId,scope.participantId]);if(!current||current.version!==listing.version)throw new Error('Changed');const open=await findOpenDomainConfirmation(tx,MEDIA_PERMISSION_CONFIRMATION,{tenantId:scope.tenantId,actorId:input.event.fromPhoneNumber,actionType,subjectId:listing.id,sessionId:input.conversationIdentity});if(open&&Date.parse(open.confirmation.expiresAt)>Date.now()&&open.confirmation.payload.version===listing.version)return open;const key=`homes-media:${actionType}:${listing.id}:v${listing.version}:${createHash('sha256').update(input.sourceEventId).digest('hex')}`;const prior=await tx.queryOne<{id:string}>("SELECT id FROM platform_pending_confirmations WHERE tenant_id=$1 AND domain='homes' AND idempotency_key=$2",[scope.tenantId,key]);if(prior){const confirmation=await getDomainConfirmation(tx,MEDIA_PERMISSION_CONFIRMATION,{tenantId:scope.tenantId,id:prior.id});return {confirmation,token:domainConfirmationToken(confirmation)};}return await createDomainConfirmation(tx,MEDIA_PERMISSION_CONFIRMATION,{tenantId:scope.tenantId,actorId:input.event.fromPhoneNumber,actionType,subjectType:'homes_listing',subjectId:listing.id,sessionId:input.conversationIdentity,payload:{listingId:listing.id,participantId:scope.participantId,version:listing.version},displayedSummary:`Share approved ${actionType==='permit_matched_videos'?'walkthrough videos, including audio':'photos only'} of ${listing.apartment_type} in ${listing.area_label} (Home ${listing.id.slice(0,8)}) privately with current matched renters. Confirm only with permission from all occupants and rights holders. Exact coordinates remain private.`,expiresAt:new Date(Date.now()+15*60_000).toISOString(),idempotencyKey:key});});
 return { kind: 'review' as const, summary: c.confirmation.displayedSummary, token: c.token };
}
