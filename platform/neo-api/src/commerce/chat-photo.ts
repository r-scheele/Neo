import { AsyncLocalStorage } from "node:async_hooks";
import type { SalePhoto } from "../../../../whatsapp/neo-commerce/src/private-sale";
import { bindReservedConnection, type AppDatabase } from "../shared/db";
import type { WhatsAppProvider } from "../shared/whatsapp-contracts";
import { readChatDraft } from "./chat-item-draft";
import { addImage, MAX_IMAGE_BYTES, PublicationError } from "./owner-publication";

// Capture the worker context before the conversation transaction begins. Only the cleanup
// reservation commits separately. The draft revision and inbound receipt commit together.
export function chatPhoto(db: AppDatabase, images: Parameters<typeof addImage>[1] | undefined,
  provider: Pick<WhatsAppProvider, "downloadMedia">): SalePhoto | undefined {
  if (!images || !provider.downloadMedia || db.dialect !== "postgres") return;
  const outside = AsyncLocalStorage.snapshot();
  return async (tx, { userId, reference, version, media }) => {
    if (media.kind !== "image" || (await readChatDraft(tx, userId, reference))?.version !== version) return false;
    const file = await provider.downloadMedia!(media, { maxBytes: MAX_IMAGE_BYTES }).catch(() => undefined);
    if (!file) return false;
    try {
      return await addImage(db, images, { userId, reference, revision: version, file }, async work => {
        const locked = await tx.queryOne(`SELECT 1 FROM personal_web_submissions s JOIN neo_personal_items i
          ON s.reference=i.reference WHERE s.reference=$1 AND s.user_id=$2 FOR UPDATE OF i,s`, [reference, userId]);
        if (!locked || (await readChatDraft(tx, userId, reference))?.version !== version) return false;
        await work(tx);
        return true;
      }, reserve => outside(() => bindReservedConnection(reserve)()));
    } catch (error) {
      if (error instanceof PublicationError && ["image", "photo_limit"].includes(error.code)) return false;
      throw error;
    }
  };
}
