export type LocalUser = {
  /** Canonical Homes participant id (homes_participants.id). */
  id: string;
  participantId: string;
  tenantId: string;
  /** E.164 canonical WhatsApp number of the verified participant. */
  canonicalPhone: string;
  /** "whatsapp:<canonicalPhone>" — the same identity the WhatsApp conversation uses. */
  conversationIdentity: string;
  email: string;
  firstName: string;
  lastName: string;
  fullName: string;
  location: string;
  hasImage: boolean;
  imageUrl: string | null;
  isStaff?: boolean;
  staffRole?: "super_admin" | "ops_admin" | "support_admin" | null;
};
