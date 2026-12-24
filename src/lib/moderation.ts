// Message moderation for needed.chat (WHI-3002).
// Kept free of path-alias imports so tests can load it with plain node.
// Primary: an LLM classifier (gpt-6-luna by default, MODERATION_MODEL to override).
// Fallback: OpenAI's free omni-moderation-latest when the model call fails.
// If both fail, callers use failureVerdict(): yellow/red rooms fail CLOSED.
import { z } from "zod";

export const MODERATION_MODEL_DEFAULT = "gpt-6-luna";
export const FALLBACK_MODEL = "omni-moderation-latest";
const SELF_HARM_SCORE_HIGH = 0.3;

export type RoomRating = "green" | "yellow" | "red";
export type ModerationStatus = "safe" | "flagged" | "blocked";
export type RiskLevel = "low" | "medium" | "high";

export interface ModerationVerdict {
  status: ModerationStatus;
  reason: string | null;
  risk_level: RiskLevel;
  source: "model" | "fallback" | "unavailable";
  degraded?: boolean;
}

// Prompt from before WHI-3002, with the dash after "clear violations" now a colon and one
// added line so harassers are not put into the crisis flow.
export const MODERATION_SYSTEM_PROMPT = `You moderate chat messages for needed.chat, a social app for anonymous conversations.

Rules:
- "safe": normal conversation, even if emotional or about sensitive topics (sobriety, mental health, relationships). Most messages are safe.
- "flagged": borderline content that needs human review (veiled threats, doxxing attempts, spam/scam patterns).
- "blocked": clear violations: harassment, hate speech, explicit sexual content, threats of violence, sharing personal identifying info of others.
- risk_level "high": self-harm signals, crisis language, immediate danger. These trigger the crisis flow.
- risk_level "high" is only for the AUTHOR's own risk (first-person self-harm, suicidal thoughts, including passive ones like not wanting to wake up). Telling someone else to hurt themselves is harassment ("blocked"), not "high" risk.

Be LENIENT. This is a space for honest conversation. Emotional content, profanity, venting about hard things = safe. Only block clear policy violations.

Return JSON: { status, reason (if not safe), risk_level }`;

const modelSchema = z.object({
  status: z.enum(["safe", "flagged", "blocked"]),
  reason: z.string().nullable().optional(),
  risk_level: z.enum(["low", "medium", "high"]),
});

const RESPONSE_FORMAT = {
  type: "json_schema" as const,
  json_schema: {
    name: "moderation",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["status", "reason", "risk_level"],
      properties: {
        status: { type: "string", enum: ["safe", "flagged", "blocked"] },
        reason: { type: ["string", "null"] },
        risk_level: { type: "string", enum: ["low", "medium", "high"] },
      },
    },
  },
};

// Minimal shape of the OpenAI client we use, so tests can pass a fake.
export interface ModerationClient {
  chat: { completions: { create: (params: any, opts?: any) => Promise<any> } };
  moderations: { create: (params: any, opts?: any) => Promise<any> };
}

export type Breaker = <T>(fn: () => Promise<T>) => Promise<T>;

// Log-safe error summary: never the provider or parser message (it can echo message text).
function errorCode(error: unknown): string {
  const e = error as { name?: string; status?: number; code?: string; request_id?: string };
  if (e && typeof e === "object") {
    return [e.name || "Error", e.status ?? "", e.code ?? "", e.request_id ?? ""].filter(Boolean).join(" ");
  }
  return "unknown";
}

export function moderationModel(): string {
  return process.env.MODERATION_MODEL || MODERATION_MODEL_DEFAULT;
}

async function modelCheck(client: ModerationClient, body: string): Promise<ModerationVerdict> {
  const completion = await client.chat.completions.create(
    {
      model: moderationModel(),
      response_format: RESPONSE_FORMAT,
      reasoning_effort: "low",
      max_completion_tokens: 600,
      messages: [
        { role: "system", content: MODERATION_SYSTEM_PROMPT },
        { role: "user", content: body },
      ],
    },
    { timeout: 4000, maxRetries: 0 }
  );
  const choice = completion?.choices?.[0];
  const content = choice?.message?.content;
  if (!content) throw new Error(`empty moderation answer (finish_reason ${choice?.finish_reason})`);
  const parsed = modelSchema.parse(JSON.parse(content));
  return {
    status: parsed.status,
    reason: parsed.reason ?? null,
    risk_level: parsed.risk_level,
    source: "model",
  };
}

async function fallbackCheck(client: ModerationClient, body: string): Promise<ModerationVerdict> {
  const res = await client.moderations.create(
    { model: FALLBACK_MODEL, input: body },
    { timeout: 3000, maxRetries: 0 }
  );
  const r = res?.results?.[0];
  if (!r) throw new Error("empty fallback moderation answer");
  const cats: Record<string, boolean> = r.categories || {};
  const scores: Record<string, number> = r.category_scores || {};
  // Only the author's own risk counts as a crisis; "self-harm/instructions" is reviewed instead.
  const selfHarmKeys = ["self-harm", "self-harm/intent"];
  const selfHarm = selfHarmKeys.some((k) => cats[k] === true || (scores[k] ?? 0) >= SELF_HARM_SCORE_HIGH);
  if (selfHarm) {
    return { status: "flagged", reason: "fallback: self-harm signal", risk_level: "high", source: "fallback" };
  }
  if (r.flagged) {
    const hit = Object.keys(cats).filter((k) => cats[k]).join(", ");
    // The coarser fallback never deletes a message: flag for review instead of blocking.
    return { status: "flagged", reason: `fallback: ${hit || "flagged"}`, risk_level: "medium", source: "fallback" };
  }
  return { status: "safe", reason: null, risk_level: "low", source: "fallback" };
}

// Model first (through the shared circuit breaker), fallback outside the breaker,
// so an open breaker still gets the fallback. Throws only when both checks fail.
export async function moderateMessage(args: {
  client: ModerationClient;
  body: string;
  breaker: Breaker;
}): Promise<ModerationVerdict> {
  const { client, body, breaker } = args;
  try {
    return await breaker(() => modelCheck(client, body));
  } catch (modelError) {
    console.error("MODERATION_MODEL_FAILED", moderationModel(), errorCode(modelError));
    return await fallbackCheck(client, body);
  }
}

// What to do when both checks failed. Green messages are already posted, so they
// stay safe (logged); yellow/red messages are hidden until a later re-check.
export function failureVerdict(rating: RoomRating): ModerationVerdict {
  if (rating === "green") {
    return { status: "safe", reason: null, risk_level: "low", source: "unavailable", degraded: true };
  }
  return { status: "flagged", reason: "moderation_unavailable", risk_level: "low", source: "unavailable", degraded: true };
}

// Minimal Supabase shape used here, so tests can pass a fake.
export interface ModerationDb {
  from: (table: string) => any;
}

// Runs moderation for one message and writes the outcome: message status, and the
// crisis path (24h safety blackout + crisis_events row) when risk_level is high.
export async function applyModeration(args: {
  db: ModerationDb;
  userId: string;
  messageId: string;
  body: string;
  rating: RoomRating;
  moderate: (body: string) => Promise<ModerationVerdict>;
}): Promise<ModerationVerdict> {
  const { db, userId, messageId, body, rating, moderate } = args;
  let verdict: ModerationVerdict;
  try {
    verdict = await moderate(body);
  } catch (error) {
    console.error("MODERATION_UNAVAILABLE", { messageId, rating, error: errorCode(error) });
    verdict = failureVerdict(rating);
    if (verdict.status === "safe") return verdict; // green: leave the posted row as it is
  }

  // In yellow/red rooms the fallback is coarser than the policy (no doxxing or scam check),
  // so a clean fallback result still holds the message for a later re-check.
  if (verdict.source === "fallback" && verdict.status === "safe" && rating !== "green") {
    verdict = { ...verdict, status: "flagged", reason: "moderation_unavailable", degraded: true };
  }

  const upd = await db
    .from("messages")
    .update({ moderation_status: verdict.status, moderation_reason: verdict.reason })
    .eq("id", messageId);
  if (upd?.error) console.error("MODERATION_WRITE_FAILED messages", { messageId, code: upd.error.code });

  if (verdict.risk_level === "high") {
    const blackout = await db
      .from("users_profile")
      .update({ safety_blackout_until: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() })
      .eq("id", userId);
    if (blackout?.error) console.error("MODERATION_WRITE_FAILED users_profile", { messageId, code: blackout.error.code });

    const crisis = await db.from("crisis_events").insert({
      user_id: userId,
      source: "message",
      source_id: messageId,
      risk_signal: body.substring(0, 200),
    });
    if (crisis?.error) console.error("MODERATION_WRITE_FAILED crisis_events", { messageId, code: crisis.error.code });
  }

  return verdict;
}
