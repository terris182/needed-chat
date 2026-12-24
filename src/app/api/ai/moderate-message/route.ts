import { NextResponse } from "next/server";
import { z } from "zod";
import { getOpenAI, withCircuitBreaker } from "@/lib/openai";
import { createClient } from "@/lib/supabase/server";
import { applyModeration, moderateMessage } from "@/lib/moderation";

const inputSchema = z.object({
  message_id: z.string().uuid(),
  body: z.string(),
  room_ad_safety_rating: z.enum(["green", "yellow", "red"]),
});

export async function POST(request: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let input: z.infer<typeof inputSchema>;
  try {
    input = inputSchema.parse(await request.json());
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }

  // applyModeration never returns "safe" for a yellow/red room when moderation is
  // unavailable: it marks the row flagged (fail closed). Green rows stay as posted.
  const verdict = await applyModeration({
    db: supabase,
    userId: user.id,
    messageId: input.message_id,
    body: input.body,
    rating: input.room_ad_safety_rating,
    moderate: (body) => moderateMessage({ client: getOpenAI(), body, breaker: withCircuitBreaker }),
  });

  return NextResponse.json({ status: verdict.status, reason: verdict.reason, risk_level: verdict.risk_level });
}
