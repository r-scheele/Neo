// The list Search opens with, in memory only, so going back shows it while a new one loads.
// It belongs to one signed-in account. The session provider drops it when the account changes.
const MAX_AGE_MS = 10 * 60_000;
export type KeptBrowse<T> = { account: string | undefined; data: T; at: number };
let last: KeptBrowse<unknown> | undefined;

// A negative age means the phone clock went back, so the real age is unknown.
export const recentEnough = (at: number) => { const age = Date.now() - at; return age >= 0 && age < MAX_AGE_MS; };

/** The caller compares `account` before showing the list. */
export function lastBrowse<T>() {
  return last && recentEnough(last.at) ? last as KeptBrowse<T> : undefined;
}

export function keepBrowse(answer: KeptBrowse<unknown>) {
  if (answer.account) last = answer;
}

export function dropBrowse() {
  last = undefined;
}
