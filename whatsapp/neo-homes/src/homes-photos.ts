import type { AppDatabase } from '../../../platform/neo-api/src/shared/db';
import type { UploadStorage } from '../../../platform/neo-api/src/shared/uploads';
import type { WhatsAppInboundWebhookEvent } from '../../../platform/neo-api/src/shared/whatsapp-contracts';
import type { HomesSupplyConversationResult } from './homes-conversation';
import type { HomesRenterScope } from '../../../platform/neo-api/src/homes/homes-renter-journey';
import { reviewHomesMatchedMediaPermission } from '../../../platform/neo-api/src/homes/homes-photos';
import { homesNativeMediaConversation } from './homes-native-media';
import { homesReply } from './homes-replies';

export async function homesPhotoConversation(db:AppDatabase,input:{tenantId:string;conversationIdentity:string;sourceEventId:string;routeId?:string;event:WhatsAppInboundWebhookEvent;uploadStorage?:UploadStorage;mediaConfig?:{baseUrl:string;secret:string}},scope:HomesRenterScope,matchId?:string):Promise<HomesSupplyConversationResult|undefined>{
 if(input.event.messageType!=='text'&&input.event.messageType!=='interactive')return undefined;
const body=input.event.body?.trim()??'';
const text=(message:string):HomesSupplyConversationResult=>({outcome:'homes_photos',writes:0,message:{messageType:'text',body:message}});
 if (/^(?:share listing (?:photos|videos) with matched renters|confirm:homes:permit_matched_(?:media|videos):)/i.test(body)) {
  const actionType=body.includes('permit_matched_videos:')||/^share listing videos/i.test(body)?'permit_matched_videos':'permit_matched_media';
  try {
   const permission = await reviewHomesMatchedMediaPermission(db,input,scope,actionType,body);
   if(!permission)return text('No published listing found in this chat.');
   if (permission.kind === 'confirmed') return {outcome:'homes_photos',writes:1,message:homesReply(actionType==='permit_matched_videos'?'Permission recorded for approved walkthrough videos, including their audio, to current matched renters.':'Permission recorded for approved photos only. You can separately allow approved walkthrough videos, including audio.',actionType==='permit_matched_videos'?[]:[{id:'share listing videos with matched renters',title:'Allow videos'}])};
   return {outcome:'homes_media_permission_review',writes:1,message:{messageType:'interactive',body:permission.summary,interactive:{type:'button',body:permission.summary,buttons:[{id:permission.token,title:'Confirm permission'},{id:`homes:connection:not-now:${permission.token.split(':')[3]}`,title:'Not now'}]}}};
  } catch{return text('This permission is stale, expired or not yours. No permission changed.');}
 }
 return await homesNativeMediaConversation(db,input,scope,matchId);
}
