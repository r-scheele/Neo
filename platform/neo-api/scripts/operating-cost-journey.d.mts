// Loose types for the plain-JavaScript journey calculator, as used by its test.
type Line = { id: string; category: string; capability: string; usd: number | null; ngnPerCustomer: number | null };
type Fleet = { server: string; count: number; slotsPerServer: number | null };
export type JourneyOptions = {
  scenario?: string; strategy?: string; customers?: number; ngnRate?: number; planPriceNgn?: number; economyModel?: string;
  fleetCase?: string; overrides?: Record<string, number | null>;
};
export type JourneyResult = {
  ngnPerCustomer: number | null; knownSubtotalNgnPerCustomer: number | null; unknownLines: string[];
  ngnPerConfirmedApplication: number | null; contributionMargin: number | null;
  categories: Record<string, number | null>; lines: Line[];
  outsideMargin: { marginAfterRangedItems: { low: number; high: number } | null; unknownItems: string[] };
  volume: Record<string, number | boolean | null>; fleet: { browser?: Fleet; app?: Fleet; db?: Fleet };
};
export function validateJourney(model: any): any;
export function loadJourney(filePath?: string): any;
export function calculateJourney(model: any, options?: JourneyOptions): JourneyResult;
type Sweep = { targetNgn: number; firstBelow: number | null; lastAtOrAbove: number | null };
export function ceilingSweep(model: any, scenario?: string, strategy?: string): Sweep[];
export function sweepStatement(entry: Sweep, maxCustomers: number): string;
export function journeyReport(model: any, options?: JourneyOptions): { fixture: { id: string }; grid: JourneyResult[];
  routes: { id: string; at40: number | null; at1000: number | null }[];
  fleetCases: { fleetCase: string; at40: number | null; at1000: number | null }[];
  sensitivities: { id: string; ngnDeltaAt40: number | null }[];
  sweep: { scenario: string; targetNgn: number; firstBelow: number | null; lastAtOrAbove: number | null }[];
};
