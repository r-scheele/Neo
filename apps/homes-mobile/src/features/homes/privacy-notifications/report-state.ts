export function canSubmitHomesReport(input: {
  listingId?: string;
  reason: { requiresEvidence: boolean; evidenceKinds: string[] } | null;
  evidenceKind: string | null;
  evidenceNote: string;
}): boolean {
  if (!input.listingId || !input.reason) return false;
  if (!input.evidenceKind) return !input.reason.requiresEvidence;
  return input.reason.evidenceKinds.includes(input.evidenceKind) && input.evidenceNote.trim().length > 0;
}
