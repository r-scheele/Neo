/**
 * Web has no OS-level media permission sheet; the file picker itself is the
 * grant. These helpers keep the same flow on every platform.
 */
export async function requestListingMediaAccess(): Promise<{ granted: boolean; canAskAgain: boolean }> {
  return { granted: true, canAskAgain: true };
}

export async function openListingMediaSettings(): Promise<void> {
  // No Settings page on web.
}
