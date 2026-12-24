// Loose types for the plain-JavaScript journey calculator, as used by its test.
type Line = { id: string; category: string; capability: string; usd: number | null; ngnPerCustomer: number | null };
type Fleet = { server: string; count: number; slotsPerServer: number | null };
export type JourneyOptions = {
  scenario?: string; strategy?: string; customers?: number; ngnRate?: number; planPriceNgn?: number; economyModel?: string;
};
export type JourneyResult = {
  ngnPerCustomer: number | null; knownSubtotalNgnPerCustomer: number | null; unknownLines: string[];
  ngnPerConfirmedApplication: number | null; contributionMargin: number | null;
  categories: Record<string, number | null>; lines: Line[];
  volume: Record<string, number | boolean | null>; fleet: { browser?: Fleet; app?: Fleet; db?: Fleet };
};
export function validateJourney(model: any): any;
export function loadJourney(filePath?: string): any;
export function calculateJourney(model: any, options?: JourneyOptions): JourneyResult;
export function journeyReport(model: any, options?: JourneyOptions): { fixture: { id: string }; grid: JourneyResult[] };
