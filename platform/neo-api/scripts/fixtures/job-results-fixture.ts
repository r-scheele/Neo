// FIXTURE ONLY. No job application engine exists. Nothing here searches or applies for a job.
import type { JobApplicationRecord, JobResultsSource } from "../../src/neo-core/job-daily-reports";

export function fixtureApplications(
  counts: Partial<Record<JobApplicationRecord["state"], number>>, prefix = "fixture",
): JobApplicationRecord[] {
  return Object.entries(counts).flatMap(([state, count]) => Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${state}-${index + 1}`, state: state as JobApplicationRecord["state"],
    ...(state === "submitted" && { receiptRef: `fixture-receipt-${prefix}-${index + 1}` }),
  })));
}

/** 10 found: 8 submitted, 2 waiting for the customer. */
export const usualDay = () => fixtureApplications({ submitted: 8, needs_input: 2 });

export function fixtureJobResults(
  results: (taskId: string, reportDate: string) => readonly JobApplicationRecord[] | "unavailable",
): JobResultsSource {
  return {
    provenance: "fixture",
    async collect({ taskId, reportDate }) {
      const found = results(taskId, reportDate);
      return found === "unavailable" ? { status: "discovery_unavailable" } : { status: "verified", applications: found };
    },
  };
}
