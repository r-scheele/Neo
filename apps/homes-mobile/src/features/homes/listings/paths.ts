/**
 * The service paths this lane calls. They are kept in one place so the mobile
 * tests can check them against the backend route table without a device.
 */
export const HOMES_LISTINGS_PATH = "/api/homes/listings";

export const listingsPaths = {
  root: () => HOMES_LISTINGS_PATH,
  draft: () => `${HOMES_LISTINGS_PATH}/draft`,
  draftById: (listingId: string) => `${HOMES_LISTINGS_PATH}/draft/${listingId}`,
  role: (listingId: string) => `${HOMES_LISTINGS_PATH}/draft/${listingId}/role`,
  details: (listingId: string) => `${HOMES_LISTINGS_PATH}/draft/${listingId}/details`,
  fees: (listingId: string) => `${HOMES_LISTINGS_PATH}/draft/${listingId}/fees`,
  fee: (listingId: string, feeId: string) => `${HOMES_LISTINGS_PATH}/draft/${listingId}/fees/${feeId}`,
  confirmNoFees: (listingId: string) => `${HOMES_LISTINGS_PATH}/draft/${listingId}/fees/confirm-none`,
  location: (listingId: string) => `${HOMES_LISTINGS_PATH}/draft/${listingId}/location`,
  media: (listingId: string) => `${HOMES_LISTINGS_PATH}/draft/${listingId}/media`,
  mediaItem: (listingId: string, mediaId: string) => `${HOMES_LISTINGS_PATH}/draft/${listingId}/media/${mediaId}`,
  review: (listingId: string) => `${HOMES_LISTINGS_PATH}/${listingId}/review`,
  publish: (listingId: string) => `${HOMES_LISTINGS_PATH}/${listingId}/publish`,
  cancelPublish: (listingId: string) => `${HOMES_LISTINGS_PATH}/${listingId}/publish/cancel`,
  withdraw: (listingId: string) => `${HOMES_LISTINGS_PATH}/${listingId}/withdraw`,
} as const;
