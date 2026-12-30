// Measures what tailoring one application costs, on synthetic applicants and adverts only.
// Nothing is sent unless --live is given. With --live and a configured model key it makes SAMPLES billed calls.
// --written measures the model-written cover letter instead of the template.
import { rankByKeywords, tailorApplication, tailoringPrompt, type ApplicantFact, type FactRanker } from "../src/neo-core/application-tailoring";
import { createNeoJsonPlannerTransportFromEnv } from "../src/shared/whatsapp-provider";

const SAMPLES = 20;
const roles = ["Customer Support Associate", "Accounts Officer", "Field Sales Representative", "Data Entry Clerk", "Operations Coordinator"];
const duties = [
  "answering customer questions by phone and chat", "reconciling daily payments", "visiting retailers and recording orders",
  "entering records accurately", "scheduling deliveries and tracking stock", "preparing weekly Excel reports",
  "resolving complaints and escalating faults", "keeping the ledger and filing receipts",
];
const pick = <T>(list: readonly T[], index: number) => list[index % list.length];

function sample(index: number) {
  // Short notices through to the long adverts employers paste from a job description.
  const description = Array.from({ length: 3 + (index % 6) * 3 }, (_, n) =>
    `The successful candidate will be responsible for ${pick(duties, index + n)} and ${pick(duties, index + n + 3)}, `
    + "working with a small team and reporting to the branch manager. Applicants should be reliable and organised.").join(" ");
  const facts: ApplicantFact[] = Array.from({ length: 12 + (index % 3) * 6 }, (_, n) => ({
    id: `f${n}`,
    section: n < 4 ? "Experience" : n < 6 ? "Education" : "Skills",
    dated: n < 6,
    text: n < 4 ? `Assistant at Example Company ${n}, ${pick(duties, index + n)}, 20${18 + n} to 20${19 + n}`
      : n < 6 ? `Diploma ${n}, Example Institute, 201${n}` : `Experienced in ${pick(duties, n)}`,
  }));
  return { applicantName: `Synthetic Applicant ${index}`, opening: { title: pick(roles, index), employer: "Fixture Ltd", description }, facts };
}

const live = process.argv.includes("--live");
const coverLetterStyle = process.argv.includes("--written") ? "written" : "template";
const transport = live ? createNeoJsonPlannerTransportFromEnv(process.env as never, 30_000) : undefined;
if (live && !transport) throw new Error("--live needs a configured model key.");
const ranker: FactRanker | undefined = transport && (async (prompt) => {
  const response = await transport.generate((model) => ({
    model, input: prompt, max_output_tokens: 1_500, text: { format: { type: "json_object" } },
  }));
  return { output: response.proposedOutput, usage: response.providerUsage };
});

const rows = [];
for (let index = 0; index < SAMPLES; index += 1) {
  const input = sample(index);
  const prompt = tailoringPrompt(input.opening, input.facts, coverLetterStyle);
  const started = performance.now();
  const result = await tailorApplication({ ...input, coverLetterStyle }, ranker);
  const keywords = new Set(rankByKeywords(input.opening, input.facts).slice(0, 4));
  // A fallback row would only compare keyword ranking with itself.
  const letter = result.coverLetter.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  rows.push({
    promptChars: prompt.length, rankedBy: result.rankedBy, letterStyle: result.letterStyle, ms: performance.now() - started,
    inputTokens: result.usage?.inputTokens, outputTokens: result.usage?.outputTokens,
    sharedWithKeywords: result.rankedBy === "model" && result.letterStyle === "template"
      ? input.facts.filter((fact) => keywords.has(fact.id) && letter.includes(fact.text)).length
      : undefined,
  });
}

const mean = (values: Array<number | undefined>) => {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length ? Math.round(known.reduce((sum, value) => sum + value, 0) / known.length) : null;
};
console.log(JSON.stringify({
  synthetic: true,
  mode: transport ? `live:${transport.model}` : "offline (nothing sent, no tokens measured)",
  samples: SAMPLES,
  coverLetterStyle,
  lettersWritten: rows.filter((row) => row.letterStyle === "written").length,
  meanPromptChars: mean(rows.map((row) => row.promptChars)),
  maxPromptChars: Math.max(...rows.map((row) => row.promptChars)),
  rankedByModel: rows.filter((row) => row.rankedBy === "model").length,
  // A failed call may still be billed, and its tokens are then missing from these means.
  failedCalls: transport ? rows.filter((row) => row.rankedBy !== "model").length : 0,
  meanInputTokens: mean(rows.map((row) => row.inputTokens)),
  meanOutputTokens: mean(rows.map((row) => row.outputTokens)),
  meanMs: mean(rows.map((row) => row.ms)),
  meanLetterFactsSharedWithKeywords: mean(rows.map((row) => row.sharedWithKeywords)),
}, null, 2));
