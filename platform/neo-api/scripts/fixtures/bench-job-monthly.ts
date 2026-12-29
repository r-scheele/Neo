// Synthetic fixture "bench-job-monthly-v1", shared with other cost work. Not customer data.
export const BENCH_ID = "bench-job-monthly-v1";
export const BENCH = {
  days: 30, submittedPerDay: 10, failedPerDay: 2, inboundDays: [1, 8, 15, 22, 29],
  unavailableTemplateDay: 12, retryDay: 20, optOutAfterDay: 15,
} as const;
/** List prices dated 2026-12-24, in USD per message. Not invoices. */
export const LIST_PRICE_USD = { utility: 0.0067, service: 0.0067, marketing: 0.0516 } as const;
export const NGN_PER_USD = [1400, 1500, 1600, 1700, 2000] as const;
export const TARGET_NGN = 600;

export type BenchOperation = {
  correlationId: typeof BENCH_ID; sourceOperationId: string; capability: "notification" | "conversation";
  category: "utility" | "service"; billable: boolean;
};

export function benchOperation(
  day: number, kind: string, n: number, extra: Partial<Pick<BenchOperation, "capability" | "category" | "billable">> = {},
): BenchOperation {
  return {
    correlationId: BENCH_ID, sourceOperationId: `${BENCH_ID}:d${String(day).padStart(2, "0")}:${kind}:${n}`,
    capability: "notification", category: "utility", billable: true, ...extra,
  };
}

/** BEFORE: one message per event and one approval request per application attempt. A count model, not a run. */
export function benchBefore(optOut: boolean): BenchOperation[] {
  const operations: BenchOperation[] = [];
  const lastDay = optOut ? BENCH.optOutAfterDay : BENCH.days;
  for (let day = 1; day <= lastDay; day += 1) {
    const add = (kind: string, count: number) => {
      for (let n = 1; n <= count; n += 1) operations.push(benchOperation(day, kind, n));
    };
    add("approval_request", BENCH.submittedPerDay + BENCH.failedPerDay);
    add("application_submitted", BENCH.submittedPerDay);
    add("application_failed", BENCH.failedPerDay);
    if (day !== BENCH.unavailableTemplateDay) add("daily_report", 1);
  }
  return operations;
}

export function benchCostNgn(operations: readonly BenchOperation[], rate: number) {
  return operations.reduce((total, item) => total + (item.billable ? LIST_PRICE_USD[item.category] : 0), 0) * rate;
}
