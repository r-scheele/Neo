/**
 * The shared phone fixture table of ENG-PLAN-0088 section 6.1. Each row is run through
 * the SQL `canonical_participant_phone_key` and the TypeScript `canonicalParticipantPhoneKeyOf`
 * (test/canonical-participant.test.ts). `homesEligible` is the Homes numbering rule.
 */
export const CANONICAL_PARTICIPANT_PHONE_CASES: ReadonlyArray<{ input: string; canonical: string | undefined; homesEligible: boolean }> = [
  { input: "+2348012345678", canonical: "+2348012345678", homesEligible: true },
  { input: "08012345678", canonical: "+2348012345678", homesEligible: true },
  { input: "2348012345678", canonical: "+2348012345678", homesEligible: true },
  { input: "8012345678", canonical: "+2348012345678", homesEligible: true },
  { input: "+234 (801) 234-5678", canonical: "+2348012345678", homesEligible: true },
  { input: "0801 234 5678", canonical: "+2348012345678", homesEligible: true },
  { input: "+2347012345678", canonical: "+2347012345678", homesEligible: true },
  { input: "+2349012345678", canonical: "+2349012345678", homesEligible: true },
  { input: "+447700900123", canonical: "+447700900123", homesEligible: false },
  { input: "+2346012345678", canonical: "+2346012345678", homesEligible: false },
  { input: "06012345678", canonical: undefined, homesEligible: false },
  { input: "+2348012345678 ext 1", canonical: undefined, homesEligible: false },
  { input: "+234801234567a", canonical: undefined, homesEligible: false },
  { input: "+234.801.234.5678", canonical: undefined, homesEligible: false },
  { input: "deleted:participant:abc", canonical: undefined, homesEligible: false },
  { input: "deleted:0f3a", canonical: undefined, homesEligible: false },
  { input: "", canonical: undefined, homesEligible: false },
  { input: "+0123456789", canonical: undefined, homesEligible: false },
  { input: "080123456789", canonical: undefined, homesEligible: false },
];
