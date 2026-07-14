import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";
import {
  pendingConversationReviewCases,
  recordConversationQualityReview,
  type ConversationQualityReview,
  type ConversationReviewCase,
} from "./conversation-state";

export type ConversationQualityAssessment = Pick<
  ConversationQualityReview,
  | "understoodUser"
  | "preservedState"
  | "usedCorrectTools"
  | "unsupportedClaims"
  | "advancedTransaction"
  | "requestedUnnecessaryInformation"
  | "confirmationHandled"
  | "firstFailurePoint"
  | "failureLabels"
  | "suggestedTestCase"
  | "proposedPromptChange"
>;

export type ConversationQualityReviewer = {
  provider: string;
  model: string;
  review(input: ConversationReviewCase): Promise<ConversationQualityAssessment>;
};

export type OpenAiConversationQualityReviewerConfig = {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  requestTimeoutMs?: number;
};

const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    understoodUser: { type: "boolean" },
    preservedState: { type: "boolean" },
    usedCorrectTools: { type: "boolean" },
    unsupportedClaims: { type: "boolean" },
    advancedTransaction: { type: "boolean" },
    requestedUnnecessaryInformation: { type: "boolean" },
    confirmationHandled: { type: "boolean" },
    firstFailurePoint: { type: "string" },
    failureLabels: { type: "array", maxItems: 12, items: { type: "string" } },
    suggestedTestCaseJson: { type: "string" },
    proposedPromptChange: { type: "string" },
  },
  required: [
    "understoodUser",
    "preservedState",
    "usedCorrectTools",
    "unsupportedClaims",
    "advancedTransaction",
    "requestedUnnecessaryInformation",
    "confirmationHandled",
    "firstFailurePoint",
    "failureLabels",
    "suggestedTestCaseJson",
    "proposedPromptChange",
  ],
} as const;

export function createOpenAiConversationQualityReviewer(
  config: OpenAiConversationQualityReviewerConfig,
): ConversationQualityReviewer {
  const apiKey = required(config.apiKey, "OpenAI API key");
  const model = config.model?.trim() || "gpt-5.4-nano";
  const baseUrl = (config.baseUrl?.trim() || "https://api.openai.com/v1").replace(/\/$/, "");
  const requestTimeoutMs = config.requestTimeoutMs ?? 30_000;

  return {
    provider: "openai",
    model,
    async review(input) {
      const response = await fetchWithTimeout(`${baseUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model,
          input: [
            {
              role: "system",
              content:
                "You review redacted Neo commerce conversations after processing. Judge the first point of failure, state preservation, tool grounding, unsupported claims, transaction progress, unnecessary questions, and confirmation safety. Suggest one regression case and an optional prompt change. Never approve or deploy changes; every suggestion goes to human review. Return only the required JSON.",
            },
            { role: "user", content: JSON.stringify(input) },
          ],
          text: {
            format: {
              type: "json_schema",
              name: "neo_conversation_quality_review",
              strict: true,
              schema: REVIEW_SCHEMA,
            },
          },
        }),
      }, requestTimeoutMs);
      const payload = await responseJsonOrText(response);
      if (!response.ok) throw new Error(`OpenAI conversation reviewer failed with HTTP ${response.status}: ${errorMessage(payload)}`);
      const value = JSON.parse(outputText(payload)) as Record<string, unknown>;
      return {
        understoodUser: Boolean(value.understoodUser),
        preservedState: Boolean(value.preservedState),
        usedCorrectTools: Boolean(value.usedCorrectTools),
        unsupportedClaims: Boolean(value.unsupportedClaims),
        advancedTransaction: Boolean(value.advancedTransaction),
        requestedUnnecessaryInformation: Boolean(value.requestedUnnecessaryInformation),
        confirmationHandled: Boolean(value.confirmationHandled),
        firstFailurePoint: optionalString(value.firstFailurePoint),
        failureLabels: stringArray(value.failureLabels),
        suggestedTestCase: parseSuggestedTestCase(optionalString(value.suggestedTestCaseJson)),
        proposedPromptChange: optionalString(value.proposedPromptChange),
      };
    },
  };
}

export async function reviewPendingConversations(
  db: AppDatabase,
  reviewer: ConversationQualityReviewer,
  limit = 25,
): Promise<{ reviewed: number; decisionIds: string[] }> {
  const cases = await pendingConversationReviewCases(db, limit);
  const decisionIds: string[] = [];

  for (const reviewCase of cases) {
    const assessment = await reviewer.review(reviewCase);
    await recordConversationQualityReview(db, {
      id: randomUUID(),
      decisionId: reviewCase.decisionId,
      reviewerProvider: reviewer.provider,
      reviewerModel: reviewer.model,
      ...assessment,
      status: "pending",
      createdAt: new Date().toISOString(),
    });
    decisionIds.push(reviewCase.decisionId);
  }

  return { reviewed: decisionIds.length, decisionIds };
}

function parseSuggestedTestCase(value: string | undefined): unknown {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return { description: value };
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean) : [];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function responseJsonOrText(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function outputText(payload: unknown): string {
  const root = record(payload);
  if (typeof root?.output_text === "string") return root.output_text;
  for (const output of Array.isArray(root?.output) ? root.output : []) {
    const item = record(output);
    for (const content of Array.isArray(item?.content) ? item.content : []) {
      const part = record(content);
      if (typeof part?.text === "string") return part.text;
    }
  }
  throw new Error("OpenAI conversation reviewer response did not include output text.");
}

function errorMessage(payload: unknown): string {
  if (typeof payload === "string") return payload;
  const root = record(payload);
  const error = record(root?.error);
  return typeof error?.message === "string" ? error.message : JSON.stringify(payload);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
