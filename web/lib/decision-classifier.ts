import { sanitizeError } from "./secrets";

/**
 * Shadow-mode spam & decision classifier (PLAN.md § Shadow-Mode Spam & Decision
 * Routing, ticket K3). Calls Google's Gemini Decisions API
 * (`POST /v1beta/decisions`, model `gemini-decision-1`) with a bounded inbound
 * message context and returns calibrated `noul` probabilities plus a `choice`
 * disposition.
 *
 * Hard contract (shadow mode must NEVER disturb the pipeline):
 * - the API key travels ONLY in the `x-goog-api-key` header (never `?key=`);
 * - ZERO retries — a 400 safety block is terminal, and 429/5xx/timeouts fail
 *   fast into an advisory receipt instead of queueing work;
 * - NEVER throws — every failure mode (missing key, safety block, rate limit,
 *   5xx, timeout, network error, malformed JSON) resolves to a structured
 *   result with a short `errorCode` so the caller can record the receipt
 *   idempotently without failing inbound triage;
 * - thresholds are computed on the calibrated `noul` probabilities
 *   (P(spam)/P(attention), 0..1), NEVER on `confidence` alone.
 */

export const SHADOW_CRITERIA_VERSION = "v1";
export const DECISION_MODEL = "gemini-decision-1";
export const DECISION_TIMEOUT_MS = 5_000;

/** Bounded message context sent as the Decisions API `input` field. */
export const DECISION_MAX_INPUT_CHARS = 2000;

/** noul probability at/above which Gemini "is spam" contradicts a non-spam Stage 2 call. */
const SPAM_DISAGREE_HIGH = 0.8;
/** noul probability at/below which Gemini "not spam" contradicts a Stage 2 spam_noise call. */
const SPAM_DISAGREE_LOW = 0.2;

/** Terminal HTTP-400 safety-block codes — never retried, never surfaced as raw bodies. */
const SAFETY_ERROR_CODES = new Set([
  "safety",
  "prohibited_content",
  "blocklist",
  "image_safety",
  "content_blocked",
]);

export interface ShadowDecisionInput {
  messageId: string;
  conversationId: string;
  /** Inbound message text (quoted snippet may be included); bounded before send. */
  text: string;
  /** Stage 2 category the shadow decision compares against (disagreement flag). */
  stage2Category: string;
  /** Stage 2 urgency (1..5) recorded alongside the shadow receipt. */
  stage2Urgency: number;
}

export interface ShadowDecisionOutcome {
  /** Calibrated P(spam) from `answers.is_spam.noul` (0..1), null on failure. */
  isSpamProb: number | null;
  /** Calibrated P(attention) from `answers.needs_attention.noul` (0..1), null on failure. */
  needsAttentionProb: number | null;
  /** Chosen disposition (`choice`), null on failure. */
  disposition: string | null;
  /** Model `confidence` for the choice, null on failure. */
  dispositionConfidence: number | null;
  /** Gemini disagrees with the Stage 2 spam call (thresholds on noul, not confidence). */
  disagreesWithStage2: boolean;
  /** Short machine-readable failure kind, null on success. */
  errorCode: string | null;
  /** Full parsed response (success) or `{ error }` (failure) for the audit trail. */
  raw: Record<string, unknown>;
}

interface DecisionAnswerBody {
  type?: string;
  noul?: number;
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
}

interface DecisionResponseBody {
  answers?: {
    is_spam?: DecisionAnswerBody;
    needs_attention?: DecisionAnswerBody;
    disposition?: DecisionAnswerBody;
  };
  usage?: { total_input_tokens?: number; total_output_tokens?: number; total_tokens?: number };
}

/** Clamp a parsed noul probability to a sane 0..1 band (null when unusable). */
function clampProb(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : null;
}

/**
 * Gemini disagrees with Stage 2 when its calibrated P(spam) crosses the
 * disagreement band in EITHER direction (0.8+ vs a non-spam Stage 2 call, or
 * 0.2- vs a Stage 2 `spam_noise` call). No probabilities → no disagreement.
 */
export function shadowDisagreesWithStage2(
  isSpamProb: number | null,
  stage2Category: string,
): boolean {
  if (isSpamProb === null) return false;
  return (
    (isSpamProb >= SPAM_DISAGREE_HIGH && stage2Category !== "spam_noise") ||
    (isSpamProb <= SPAM_DISAGREE_LOW && stage2Category === "spam_noise")
  );
}

function failureOutcome(
  errorCode: string,
  detail?: string,
  extraSecrets: string[] = [],
): ShadowDecisionOutcome {
  const safeDetail = detail ? sanitizeError(detail, extraSecrets).slice(0, 300) : undefined;
  return {
    isSpamProb: null,
    needsAttentionProb: null,
    disposition: null,
    dispositionConfidence: null,
    disagreesWithStage2: false,
    errorCode,
    raw: safeDetail ? { error: `${errorCode}: ${safeDetail}` } : { error: errorCode },
  };
}

/** Build the fixed shadow question set (noul spam/attention + choice disposition). */
function buildQuestions(): Record<string, unknown> {
  return {
    is_spam: {
      type: "noul",
      instructions:
        "Classify whether this inbound WhatsApp message is unsolicited spam, promotion, or noise.",
      criteria: {
        true_description:
          "Unsolicited promotion, bulk broadcast, scam, or irrelevant noise the recipient did not ask for.",
        false_description: "A genuine participant with a real question, request, or reply.",
      },
    },
    needs_attention: {
      type: "noul",
      instructions: "Classify whether this message needs a human reply or action soon.",
      criteria: {
        true_description:
          "Contains a real request, question, or commitment that deserves a reply.",
        false_description: "Pure noise, greeting-only, or broadcast content that needs no reply.",
      },
    },
    disposition: {
      type: "choice",
      instructions: "Pick the single best disposition for this message.",
      criteria: {
        action_needed: "A real request the operator should act on.",
        ack_no_reply: "Worth acknowledging or noting, but no immediate reply is required.",
        spam_noise: "Spam, promotion, or noise — dismiss without replying.",
        other: "Anything that does not fit the other three dispositions.",
      },
    },
  };
}

/** Classify one inbound message in shadow mode. Resolves; never throws. */
export async function classifyShadowDecision(
  input: ShadowDecisionInput,
): Promise<ShadowDecisionOutcome> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return failureOutcome("missing_api_key");
  }
  const baseUrl = (
    process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta"
  ).replace(/\/+$/, "");

  const payload = {
    model: DECISION_MODEL,
    input: input.text.slice(0, DECISION_MAX_INPUT_CHARS),
    questions: buildQuestions(),
  };

  let res: Response;
  try {
    res = await fetch(`${baseUrl}/decisions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // Header instead of ?key= — the key can never surface in an echoed URL.
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
    });
  } catch (error) {
    // Timeout (AbortSignal) or network failure — zero retries by design.
    const detail = sanitizeError(error, [apiKey]);
    const timedOut =
      (error instanceof Error && error.name === "TimeoutError") || /timeout|abort/i.test(detail);
    return failureOutcome(timedOut ? "timeout" : "network_error", detail, [apiKey]);
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    const safeBody = sanitizeError(bodyText, [apiKey]);
    let detail = safeBody.slice(0, 300);
    let code = `http_${res.status}`;
    try {
      const parsed = JSON.parse(bodyText) as { error?: { code?: unknown; message?: unknown } };
      const errCode = typeof parsed?.error?.code === "string" ? parsed.error.code : null;
      if (errCode && SAFETY_ERROR_CODES.has(errCode)) {
        // Terminal safety block — NEVER retried (and there are no retries).
        code = errCode;
        detail = sanitizeError(parsed?.error?.message ?? safeBody, [apiKey]);
      } else if (parsed?.error?.message) {
        detail = sanitizeError(parsed.error.message, [apiKey]);
      }
    } catch {
      detail = safeBody || `HTTP ${res.status}`;
    }
    return failureOutcome(code, detail, [apiKey]);
  }

  let body: DecisionResponseBody;
  try {
    const parsed = (await res.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return failureOutcome("malformed_response", "Decisions API returned non-object JSON", [apiKey]);
    }
    body = parsed as DecisionResponseBody;
  } catch (error) {
    return failureOutcome("malformed_response", sanitizeError(error, [apiKey]), [apiKey]);
  }

  const isSpam = body.answers?.is_spam;
  const needsAttention = body.answers?.needs_attention;
  const disposition = body.answers?.disposition;
  // Threshold on the calibrated noul output (P(spam)), NEVER on confidence.
  const isSpamProb = clampProb(isSpam?.noul);
  const needsAttentionProb = clampProb(needsAttention?.noul);
  const dispositionValue =
    typeof disposition?.choice === "string" && disposition.choice.trim()
      ? disposition.choice.trim()
      : null;

  if (isSpamProb === null && needsAttentionProb === null && !dispositionValue) {
    return failureOutcome("malformed_response", "answers carried no usable noul/choice", [apiKey]);
  }

  return {
    isSpamProb,
    needsAttentionProb,
    disposition: dispositionValue,
    dispositionConfidence: clampProb(disposition?.confidence),
    disagreesWithStage2: shadowDisagreesWithStage2(isSpamProb, input.stage2Category),
    errorCode: null,
    raw: body as unknown as Record<string, unknown>,
  };
}
