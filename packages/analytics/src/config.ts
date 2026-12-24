import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

type Provider = "openai" | "anthropic" | "google";

const providers: Record<Provider, (model: string) => LanguageModel> = {
  // OpenAI-compatible gateways set by OPENAI_BASE_URL may only serve Chat Completions.
  openai: (model) => createOpenAI({ apiKey: process.env.AI_API_KEY }).chat(model),
  anthropic: (model) => createAnthropic({ apiKey: process.env.AI_API_KEY })(model),
  google: (model) => createGoogleGenerativeAI({ apiKey: process.env.AI_API_KEY })(model),
};

export function isLLMEnabled(): boolean {
  return !!(process.env.AI_PROVIDER && process.env.AI_MODEL && process.env.AI_API_KEY);
}

export function getModel() {
  const provider = process.env.AI_PROVIDER as Provider;
  const model = process.env.AI_MODEL;

  if (!provider || !model) {
    throw new Error("AI_PROVIDER and AI_MODEL must be set");
  }

  if (!providers[provider]) {
    throw new Error(`Unknown AI provider: ${provider}`);
  }

  return providers[provider](model);
}
