import Anthropic from "@anthropic-ai/sdk";

let client: Anthropic | null = null;

/** Shared client. Credentials come from ANTHROPIC_API_KEY or an `ant auth login` profile. */
export function anthropic(): Anthropic {
  client ??= new Anthropic();
  return client;
}

/**
 * Server-side refusal fallback: if a safety classifier declines a request, the API
 * re-runs it on a fallback model in the same call instead of just stopping.
 */
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
