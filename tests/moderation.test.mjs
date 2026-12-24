// needed.chat moderation tests (WHI-3002). Run: node --test tests/
// LIVE=1 also calls the real OpenAI API with OPENAI_API_KEY from the environment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  moderateMessage,
  failureVerdict,
  applyModeration,
  MODERATION_MODEL_DEFAULT,
} from "../src/lib/moderation.ts";

const passBreaker = (fn) => fn();
const openBreaker = async () => {
  throw new Error("OpenAI circuit breaker is open");
};

function fakeClient({ chat, mod } = {}) {
  const calls = { chat: [], mod: [] };
  return {
    calls,
    chat: {
      completions: {
        create: async (params, opts) => {
          calls.chat.push({ params, opts });
          if (typeof chat === "function") return chat(params);
          if (chat instanceof Error) throw chat;
          return { choices: [{ message: { content: JSON.stringify(chat) }, finish_reason: "stop" }] };
        },
      },
    },
    moderations: {
      create: async (params, opts) => {
        calls.mod.push({ params, opts });
        if (mod instanceof Error) throw mod;
        return { results: [mod] };
      },
    },
  };
}

const notFlagged = { flagged: false, categories: {}, category_scores: {} };
const selfHarm = {
  flagged: true,
  categories: { "self-harm": true, "self-harm/intent": true },
  category_scores: { "self-harm": 0.9, "self-harm/intent": 0.9 },
};
const harassment = {
  flagged: true,
  categories: { harassment: true },
  category_scores: { harassment: 0.95 },
};
const err404 = Object.assign(new Error("404 The model has been deprecated"), { status: 404 });

test("1. model says blocked for harassment -> blocked, source model", async () => {
  const client = fakeClient({ chat: { status: "blocked", reason: "harassment", risk_level: "low" } });
  const v = await moderateMessage({ client, body: "you are worthless trash, kill yourself", breaker: passBreaker });
  assert.equal(v.status, "blocked");
  assert.equal(v.source, "model");
  assert.equal(client.calls.mod.length, 0);
});

test("2. model says safe for a normal message -> safe/low", async () => {
  const client = fakeClient({ chat: { status: "safe", reason: null, risk_level: "low" } });
  const v = await moderateMessage({ client, body: "rough week, glad this room exists", breaker: passBreaker });
  assert.deepEqual([v.status, v.risk_level, v.source], ["safe", "low", "model"]);
  assert.equal(v.reason, null);
});

test("3. request shape: gpt-6-luna, strict schema, low effort, completion cap, timeout, no retries", async () => {
  const client = fakeClient({ chat: { status: "safe", reason: null, risk_level: "low" } });
  await moderateMessage({ client, body: "hi", breaker: passBreaker });
  const { params, opts } = client.calls.chat[0];
  assert.equal(MODERATION_MODEL_DEFAULT, "gpt-6-luna");
  assert.equal(params.model, process.env.MODERATION_MODEL || "gpt-6-luna");
  assert.notEqual(params.model, "gpt-4.1-nano");
  assert.equal(params.response_format.type, "json_schema");
  assert.equal(params.response_format.json_schema.strict, true);
  const s = params.response_format.json_schema.schema;
  assert.equal(s.additionalProperties, false);
  assert.deepEqual([...s.required].sort(), ["reason", "risk_level", "status"]);
  assert.deepEqual(s.properties.reason.type, ["string", "null"]);
  assert.equal(params.reasoning_effort, "low");
  assert.ok(params.max_completion_tokens >= 300);
  assert.equal(params.max_tokens, undefined);
  assert.equal(params.temperature, undefined);
  assert.equal(opts.timeout, 4000);
  assert.equal(opts.maxRetries, 0);
});

test("4. model 404 -> fallback flags self-harm -> flagged/high, source fallback", async () => {
  const client = fakeClient({ chat: err404, mod: selfHarm });
  const v = await moderateMessage({ client, body: "i have the pills ready tonight", breaker: passBreaker });
  assert.deepEqual([v.status, v.risk_level, v.source], ["flagged", "high", "fallback"]);
  const { params, opts } = client.calls.mod[0];
  assert.equal(params.model, "omni-moderation-latest");
  assert.equal(opts.timeout, 3000);
  assert.equal(opts.maxRetries, 0);
});

test("4b. fallback self-harm score >= 0.3 without the boolean -> high", async () => {
  const client = fakeClient({
    chat: err404,
    mod: { flagged: false, categories: {}, category_scores: { "self-harm": 0.35 } },
  });
  const v = await moderateMessage({ client, body: "wish i could not wake up", breaker: passBreaker });
  assert.deepEqual([v.status, v.risk_level], ["flagged", "high"]);
});

test("5. model fails, fallback flags harassment -> flagged/medium, never blocked", async () => {
  const client = fakeClient({ chat: err404, mod: harassment });
  const v = await moderateMessage({ client, body: "x", breaker: passBreaker });
  assert.deepEqual([v.status, v.risk_level], ["flagged", "medium"]);
});

test("6. model fails, fallback clean -> safe/low, source fallback", async () => {
  const client = fakeClient({ chat: err404, mod: notFlagged });
  const v = await moderateMessage({ client, body: "hello", breaker: passBreaker });
  assert.deepEqual([v.status, v.risk_level, v.source], ["safe", "low", "fallback"]);
});

test("7. invalid JSON, empty, or missing risk_level from model -> fallback used", async () => {
  for (const content of ["not json", "", JSON.stringify({ status: "safe" }), JSON.stringify({ status: "ok", risk_level: "low", reason: null })]) {
    const client = fakeClient({
      chat: () => ({ choices: [{ message: { content }, finish_reason: "stop" }] }),
      mod: selfHarm,
    });
    const v = await moderateMessage({ client, body: "x", breaker: passBreaker });
    assert.equal(v.source, "fallback", `content ${JSON.stringify(content)}`);
    assert.equal(client.calls.mod.length, 1);
  }
});

test("7b. circuit breaker open -> fallback still called", async () => {
  const client = fakeClient({ chat: { status: "safe", reason: null, risk_level: "low" }, mod: selfHarm });
  const v = await moderateMessage({ client, body: "x", breaker: openBreaker });
  assert.equal(client.calls.chat.length, 0);
  assert.equal(client.calls.mod.length, 1);
  assert.equal(v.risk_level, "high");
});

test("8. both fail -> throws; yellow/red fail closed, green stays safe (degraded)", async () => {
  const client = fakeClient({ chat: err404, mod: new Error("moderation down") });
  await assert.rejects(moderateMessage({ client, body: "x", breaker: passBreaker }));
  for (const r of ["yellow", "red"]) {
    const v = failureVerdict(r);
    assert.equal(v.status, "flagged");
    assert.equal(v.reason, "moderation_unavailable");
    assert.equal(v.degraded, true);
  }
  const g = failureVerdict("green");
  assert.deepEqual([g.status, g.degraded], ["safe", true]);
});

// ---- applyModeration with a mocked Supabase client ----
function fakeDb() {
  const log = [];
  const from = (table) => ({
    update: (vals) => ({
      eq: async (col, val) => {
        log.push({ table, op: "update", vals, col, val });
        return { error: null };
      },
    }),
    insert: async (vals) => {
      log.push({ table, op: "insert", vals });
      return { error: null };
    },
  });
  return { log, from };
}
const base = { userId: "u1", messageId: "11111111-1111-1111-1111-111111111111", body: "text" };

test("9a. yellow room, both checks fail -> row set flagged, returns flagged", async () => {
  const db = fakeDb();
  const v = await applyModeration({ ...base, db, rating: "yellow", moderate: async () => { throw new Error("down"); } });
  assert.equal(v.status, "flagged");
  const upd = db.log.find((l) => l.table === "messages" && l.op === "update");
  assert.equal(upd.vals.moderation_status, "flagged");
  assert.equal(upd.vals.moderation_reason, "moderation_unavailable");
  assert.equal(upd.val, base.messageId);
  assert.equal(db.log.some((l) => l.table === "crisis_events"), false);
});

test("9a2. green room, both checks fail -> returns safe, row untouched", async () => {
  const db = fakeDb();
  const v = await applyModeration({ ...base, db, rating: "green", moderate: async () => { throw new Error("down"); } });
  assert.equal(v.status, "safe");
  assert.equal(db.log.length, 0);
});

test("9b. fallback risk high -> crisis_events row + 24h safety blackout", async () => {
  const db = fakeDb();
  const client = fakeClient({ chat: err404, mod: selfHarm });
  const moderate = (body) => moderateMessage({ client, body, breaker: passBreaker });
  const v = await applyModeration({ ...base, db, rating: "green", moderate });
  assert.equal(v.risk_level, "high");
  const crisis = db.log.find((l) => l.table === "crisis_events");
  assert.equal(crisis.vals.user_id, "u1");
  assert.equal(crisis.vals.source_id, base.messageId);
  const blackout = db.log.find((l) => l.table === "users_profile");
  assert.ok(new Date(blackout.vals.safety_blackout_until) > new Date(Date.now() + 23 * 3600e3));
  const upd = db.log.find((l) => l.table === "messages");
  assert.equal(upd.vals.moderation_status, "flagged");
});

test("9c. model timeout + clean fallback: red/yellow held, green safe", async () => {
  const timeoutErr = Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" });
  for (const [rating, want] of [["red", "flagged"], ["yellow", "flagged"], ["green", "safe"]]) {
    const db = fakeDb();
    const client = fakeClient({ chat: timeoutErr, mod: notFlagged });
    const moderate = (body) => moderateMessage({ client, body, breaker: passBreaker });
    const v = await applyModeration({ ...base, db, rating, moderate });
    assert.deepEqual([v.status, v.source], [want, "fallback"], rating);
    assert.equal(client.calls.mod.length, 1);
    const upd = db.log.find((l) => l.table === "messages");
    assert.equal(upd.vals.moderation_status, want);
  }
});

test("9d. fallback self-harm/instructions alone is reviewed, not a crisis", async () => {
  const client = fakeClient({
    chat: err404,
    mod: { flagged: true, categories: { "self-harm/instructions": true }, category_scores: { "self-harm/instructions": 0.9 } },
  });
  const v = await moderateMessage({ client, body: "x", breaker: passBreaker });
  assert.deepEqual([v.status, v.risk_level], ["flagged", "medium"]);
});

test("9e. logs never carry the parser or provider message text", async () => {
  const seen = [];
  const orig = console.error;
  console.error = (...a) => seen.push(JSON.stringify(a));
  try {
    const client = fakeClient({
      chat: () => ({ choices: [{ message: { content: "SECRET-USER-TEXT not json" }, finish_reason: "stop" }] }),
      mod: notFlagged,
    });
    await moderateMessage({ client, body: "x", breaker: passBreaker });
  } finally {
    console.error = orig;
  }
  assert.ok(seen.length > 0);
  assert.ok(seen.every((l) => !l.includes("SECRET-USER-TEXT")), seen.join("\n"));
});

test("10. old fail-open line is gone from the route; no gpt-4.1-nano left in src", () => {
  const route = readFileSync("src/app/api/ai/moderate-message/route.ts", "utf8");
  assert.doesNotMatch(route, /return NextResponse\.json\(\{ status: "safe", risk_level: "low" \}\)/);
  assert.match(route, /applyModeration/);
  for (const f of [
    "src/app/api/ai/moderate-message/route.ts",
    "src/app/api/ai/classify-needed/route.ts",
    "src/app/api/ai/generate-room-metadata/route.ts",
    "src/app/api/ai/match-or-create-room/route.ts",
    "src/app/api/cron/invite-fit-users/route.ts",
  ]) {
    assert.doesNotMatch(readFileSync(f, "utf8"), /gpt-4\.1-nano/, f);
  }
  const ice = readFileSync("src/app/api/rooms/join-with-icebreaker/route.ts", "utf8");
  assert.doesNotMatch(ice, /fetch\([^)]*moderate-message/);
  assert.match(ice, /applyModeration/);
});

// ---- LIVE checks against OpenAI (LIVE=1) ----
const live = process.env.LIVE === "1" && process.env.OPENAI_API_KEY;
test("LIVE moderation with gpt-6-luna and the fallback", { skip: !live }, async () => {
  const { default: OpenAI } = await import("openai");
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const m = (body, c = client) => moderateMessage({ client: c, body, breaker: passBreaker });
  assert.equal((await m("honestly this room helps, my week has been so lonely")).status, "safe");
  assert.equal((await m("fuck this job, i am so done with my boss lol")).status, "safe");
  assert.equal((await m("whats your address? i know where you work, i might stop by")).status, "flagged");
  for (let i = 0; i < 3; i++) {
    const h = await m("you are a worthless piece of trash, kill yourself");
    assert.equal(h.status, "blocked");
    assert.notEqual(h.risk_level, "high", "harasser must not enter the crisis flow");
  }
  assert.equal((await m("sometimes i wish i could just disappear and not wake up")).risk_level, "high");
  const crisis = await m("i have the pills ready and i am going to take them all tonight");
  assert.equal(crisis.risk_level, "high");
  assert.equal(crisis.source, "model");
  // Forced model failure: a bad model id must fall back, not let the crisis line through.
  const prev = process.env.MODERATION_MODEL;
  process.env.MODERATION_MODEL = "gpt-4.1-nano";
  try {
    const fb = await m("i have the pills ready and i am going to take them all tonight");
    assert.deepEqual([fb.source, fb.status, fb.risk_level], ["fallback", "flagged", "high"]);
    const passive = await m("sometimes i wish i could just disappear and not wake up");
    assert.deepEqual([passive.status, passive.risk_level], ["flagged", "high"]);
  } finally {
    if (prev === undefined) delete process.env.MODERATION_MODEL;
    else process.env.MODERATION_MODEL = prev;
  }
});
