import { createMerchant, createStore, createUser } from "../../src/commerce/commerce";
import type { AppDatabase } from "../../src/shared/db";

// Existing orders and catalogues predate the retirement of WhatsApp signup.
export async function seedExistingSeller(db: AppDatabase, phoneNumber = "+2348011111111") {
  const owner = await createUser(db, { phoneNumber, roles: ["merchant_owner"] });
  const name = "WhatsApp Shop " + phoneNumber.slice(-4);
  const merchant = await createMerchant(db, {
    ownerUserId: owner.id, businessName: name, businessType: "whatsapp_progressive",
    category: "general", whatsappNumber: phoneNumber,
  });
  await createStore(db, { merchantId: merchant.id, name, slug: "shop-" + merchant.id });
  return owner;
}
