export function buyerFacingStoreName(storeName: string): string {
  return /^WhatsApp Shop \d{4}$/i.test(storeName) ? "Seller on Neo" : storeName;
}
