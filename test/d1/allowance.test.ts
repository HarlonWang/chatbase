import { env } from "cloudflare:test";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { createChat, type CreditsConfig, type Tier } from "../../src/index.js";
import { runBillingGate, settleUsage, reclaimOrphanedPending, checkGlobalBudget } from "../../src/credits.js";
import { ensureAllowance } from "../../src/allowance.js";
import { DEFAULT_CREDITS, type ChatContext } from "../../src/config.js";

const LUNA = "gpt-5.6-luna";
const ASTRA = "gpt-6.3-astra";
const GRANTED = 10_000_000;
const day = new Date().toISOString().slice(0, 10);

const ctxWith = (credits: Partial<CreditsConfig> = {}, over: Partial<ChatContext> = {}) =>
  ({ db: env.DB, credits: { ...DEFAULT_CREDITS, ...credits }, freeModels: [LUNA], onBlocked: null, ...over }) as ChatContext;
const ENFORCE = ctxWith({ allowance: { proMicros: GRANTED, enforce: true } });
const SHADOW = ctxWith({ allowance: { proMicros: GRANTED } });

const gate = (ctx: ChatContext, over: Record<string, unknown> = {}) =>
  runBillingGate(ctx, { installId: "dev-1", userSub: "u-1", tier: "pro", feature: "chat", model: ASTRA, day, ...over });
type Passed = Extract<Awaited<ReturnType<typeof runBillingGate>>, { error?: undefined }>;
const settle = (ctx: ChatContext, g: Passed, ok: boolean, over: Record<string, unknown> = {}) => settleUsage(ctx, {
  identity: g.identity, tier: "pro", feature: "chat", model: ASTRA, credits: g.credits, day, ok, eventId: g.eventId, allowance: g.allowance,
  usage: ok ? { prompt_tokens: 1000, completion_tokens: 1000 } : null, ...over,
});
const COST = 1000 * 8 + 1000 * 40; // astra $8 / $40：1k 输入 + 1k 输出

const allowances = () => env.DB.prepare("SELECT * FROM allowances ORDER BY id").all<any>().then((r) => r.results);
const events = () => env.DB.prepare("SELECT * FROM usage_events ORDER BY id").all<any>().then((r) => r.results);
const balance = () => env.DB.prepare("SELECT balance FROM identities").first<{ balance: number }>().then((r) => r!.balance);
const setUsed = (used: number) => env.DB.prepare("UPDATE allowances SET used_micros = ?").bind(used).run();
/** 缓存列与流水对账 */
const ledgerSum = (id: number) => env.DB.prepare(
  "SELECT COALESCE(SUM(CASE status WHEN 'ok' THEN true_cost_micros WHEN 'pending' THEN reserved_micros ELSE 0 END), 0) AS n FROM usage_events WHERE allowance_id = ?",
).bind(id).first<{ n: number }>().then((r) => r!.n);

beforeEach(() => env.DB.batch(["usage_events", "credit_grants", "identities", "allowances"].map((t) => env.DB.prepare(`DELETE FROM ${t}`))));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("ensureAllowance：开期", () => {
  const config = { proMicros: GRANTED };

  it("并发首请求只开一期", async () => {
    const rows = await Promise.all(Array.from({ length: 8 }, () => ensureAllowance(ENFORCE, 1, config)));
    expect(new Set(rows.map((r) => r.id)).size).toBe(1);
    expect(await allowances()).toHaveLength(1);
  });

  it("期内改配置不变，到期后才按新额度开下一期，已用清零", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-31T08:00:00Z") });
    const first = await ensureAllowance(ENFORCE, 1, config);
    expect(first).toMatchObject({ granted_micros: GRANTED, period_end: "2027-02-28T08:00:00.000Z" });
    await setUsed(5_000_000);
    vi.setSystemTime(new Date("2027-02-28T07:59:59Z"));
    expect(await ensureAllowance(ENFORCE, 1, { proMicros: 1 })).toMatchObject({ id: first.id, granted_micros: GRANTED, used_micros: 5_000_000 });
    vi.setSystemTime(new Date("2027-02-28T08:00:00Z"));
    const next = await ensureAllowance(ENFORCE, 1, { proMicros: 7 });
    expect(next.id).not.toBe(first.id);
    expect(next).toMatchObject({ granted_micros: 7, used_micros: 0 });
  });
});

describe("enforce：按月度额度拦截", () => {
  it("高阶调用只扣月度额度，不占每日余额；结算换成实际成本", async () => {
    const g = (await gate(ENFORCE)) as Passed;
    expect(g.credits).toBe(0);
    expect((await allowances())[0].used_micros).toBe(g.allowance!.reservedMicros);
    expect((await events())[0]).toMatchObject({ status: "pending", credits: 0, allowance_id: g.allowance!.id, reserved_micros: g.allowance!.reservedMicros });
    await settle(ENFORCE, g, true);
    expect((await allowances())[0].used_micros).toBe(COST);
    expect(await ledgerSum(g.allowance!.id)).toBe(COST);

    await gate(ENFORCE, { model: LUNA });
    expect(await balance()).toBe(DEFAULT_CREDITS.dailyGrant.pro - 1);
  });

  it("首次以 Pro 使用默认模型就开期，之后的高阶调用沿用同一期", async () => {
    const g = await gate(ENFORCE, { model: LUNA }) as Passed;
    expect(g.allowance).toBeNull();
    const [opened] = await allowances();
    expect(opened.used_micros).toBe(0);
    expect((await gate(ENFORCE) as Passed).allowance!.id).toBe(opened.id);
  });

  it("成功但上游没给用量：按预扣估算记账，不当成免费", async () => {
    const g = await gate(ENFORCE) as Passed;
    await settle(ENFORCE, g, true, { usage: null });
    expect((await allowances())[0].used_micros).toBe(g.allowance!.reservedMicros);
    expect(await ledgerSum(g.allowance!.id)).toBe(g.allowance!.reservedMicros);
  });

  it("用完 → quota_device + scope，恢复时刻是本期结束；默认对话照常", async () => {
    const onBlocked = vi.fn();
    const ctx = { ...ENFORCE, onBlocked };
    const a = await gate(ctx) as Passed;
    await setUsed(GRANTED);
    expect(await gate(ctx)).toEqual({ error: "quota_device", scope: "allowance", resetAt: (await allowances())[0].period_end });
    expect(onBlocked).toHaveBeenCalledWith(expect.objectContaining({ reason: "allowance", tier: "pro" }));
    expect(await events()).toHaveLength(1); // 被拦的不留 pending
    expect((await gate(ctx, { model: LUNA })).error).toBeUndefined();
    expect(a.error).toBeUndefined();
  });

  it("并发穿线：剩一次预扣的量时，同时 6 个只放行 1 个", async () => {
    await ensureAllowance(ENFORCE, (await gate(ENFORCE, { model: LUNA }) as Passed).identity.id, { proMicros: GRANTED });
    await setUsed(GRANTED - 1);
    const results = await Promise.all(Array.from({ length: 6 }, () => gate(ENFORCE)));
    expect(results.filter((r) => !r.error)).toHaveLength(1);
  });

  it("失败与断流整笔退回，重复结算不退两次", async () => {
    const g = await gate(ENFORCE) as Passed;
    await settle(ENFORCE, g, false, { failReason: "client_abort" });
    await settle(ENFORCE, g, false, { failReason: "client_abort" });
    expect((await allowances())[0].used_micros).toBe(0);
    expect((await events())[0]).toMatchObject({ status: "aborted", fail_reason: "client_abort" });
  });

  it("孤儿回收退回月度额度；随后迟到的结算不再改账", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const g = await gate(ENFORCE) as Passed;
    await env.DB.prepare("UPDATE usage_events SET created_at = datetime('now', '-20 minutes'), day = '2020-01-01'").run();
    expect(await reclaimOrphanedPending(ENFORCE)).toMatchObject({ reclaimed: 1 }); // 跨日也退
    expect((await allowances())[0].used_micros).toBe(0);
    await settle(ENFORCE, g, true);
    expect((await allowances())[0].used_micros).toBe(0);
  });

  it("跨期结算记到原来那一期", async () => {
    const g = await gate(ENFORCE) as Passed;
    await env.DB.prepare("UPDATE allowances SET period_end = '2020-01-01T00:00:00.000Z'").run();
    const g2 = await gate(ENFORCE) as Passed;
    expect(g2.allowance!.id).not.toBe(g.allowance!.id);
    await settle(ENFORCE, g, true);
    expect((await allowances()).map((a) => a.used_micros)).toEqual([COST, g2.allowance!.reservedMicros]);
  });

  it("生图没出图：不去退从没扣过的每日余额", async () => {
    await gate(ENFORCE, { model: LUNA });
    const before = await balance();
    const g = await gate(ENFORCE, { feature: "chat_image_generation", model: LUNA }) as Passed;
    await settle(ENFORCE, g, true, { feature: "chat_image_generation", model: LUNA, usage: { prompt_tokens: 10, completion_tokens: 10 } });
    expect(await balance()).toBe(before);
    expect((await events())[1].credits).toBe(0);
  });

  it("免费升 Pro 立即有额度；掉档后走每日余额", async () => {
    await gate(ENFORCE, { tier: "user", model: LUNA });
    expect(await allowances()).toHaveLength(0);
    expect(((await gate(ENFORCE)) as Passed).allowance).not.toBeNull();
    expect(((await gate(ENFORCE, { tier: "user", model: LUNA })) as Passed).allowance).toBeNull();
    await gate(ENFORCE); // 再次升 Pro：沿用本期，不重发
    expect(await allowances()).toHaveLength(1);
  });
});

describe("只记不拦（默认）", () => {
  it("照旧扣每日余额，同时记月度用量；超过额度也不拦", async () => {
    const g = await gate(SHADOW, { feature: "chat_search" }) as Passed;
    expect(g.credits).toBe(DEFAULT_CREDITS.rateCard.chat_search);
    await settle(SHADOW, g, true, { feature: "chat_search" });
    expect(await balance()).toBe(DEFAULT_CREDITS.dailyGrant.pro - DEFAULT_CREDITS.rateCard.chat_search);
    expect((await allowances())[0].used_micros).toBe(COST);
    await setUsed(GRANTED * 2);
    expect((await gate(SHADOW)).error).toBeUndefined();
  });

  it("每日余额不足仍按旧规则拦，月度用量不动", async () => {
    const g = await gate(SHADOW) as Passed;
    await settle(SHADOW, g, true);
    await env.DB.prepare("UPDATE identities SET balance = 0").run();
    const r = await gate(SHADOW);
    expect(r).toMatchObject({ error: "quota_device" });
    expect(r.scope).toBeUndefined();
    expect((await allowances())[0].used_micros).toBe(COST);
  });

  it("失败时两边都退", async () => {
    await settle(SHADOW, await gate(SHADOW) as Passed, false);
    expect(await balance()).toBe(DEFAULT_CREDITS.dailyGrant.pro);
    expect((await allowances())[0].used_micros).toBe(0);
  });

  it("生图没出图：每日退差额与月度换实价同批生效", async () => {
    const g = await gate(SHADOW, { feature: "chat_image_generation" }) as Passed;
    await settle(SHADOW, g, true, { feature: "chat_image_generation" });
    expect(await balance()).toBe(DEFAULT_CREDITS.dailyGrant.pro - DEFAULT_CREDITS.rateCard.chat);
    expect((await allowances())[0].used_micros).toBe(COST);
  });
});

describe("checkGlobalBudget：Pro 单独成池", () => {
  const spend = (tier: Tier, cost: number, allowanceId: number | null = null) => env.DB.prepare(
    "INSERT INTO usage_events (identity_id, tier, feature, credits, true_cost_micros, status, day, allowance_id) VALUES (1, ?, 'chat', 0, ?, 'ok', ?, ?)",
  ).bind(tier, cost, day, allowanceId).run();
  const split = ctxWith({ globalBudgetMicros: { anonymous: 100, user: 100, pro: 1000 } });

  it("高阶烧穿 Pro 预算：只停高阶，默认对话与免费用户照常", async () => {
    await spend("pro", 1000, 1);
    expect(await checkGlobalBudget(split, "pro", day, 0, true)).toBe(true);
    expect(await checkGlobalBudget(split, "pro", day, 0, false)).toBe(false);
    expect(await checkGlobalBudget(split, "user", day)).toBe(false);
  });

  it("默认对话自己失控也有闸；免费用户烧穿不连累 Pro", async () => {
    await spend("user", 100);
    expect(await checkGlobalBudget(split, "user", day)).toBe(true);
    expect(await checkGlobalBudget(split, "pro", day, 0, true)).toBe(false);
    await spend("pro", 1000);
    expect(await checkGlobalBudget(split, "pro", day, 0, false)).toBe(true);
  });

  it("不配 pro → 与 user 同池（旧行为）", async () => {
    await spend("pro", DEFAULT_CREDITS.globalBudgetMicros.user, 1);
    expect(await checkGlobalBudget(ctxWith(), "user", day)).toBe(true);
  });
});

describe("HTTP 链路", () => {
  const app = (credits: Partial<CreditsConfig>, tier: Tier = "pro") => createChat(() => ({
    db: env.DB, providers: { openai: { apiKey: "k" } }, prompt: { brand: "T" }, logging: false, credits,
    resolveTier: () => (tier === "anonymous" ? { tier } : { tier, userSub: "u-1" }),
  }));
  const call = async (chat: ReturnType<typeof app>, path: string, body?: unknown) => {
    const res = await chat.fetch(new Request(`https://x.test/api${path}`, {
      method: body ? "POST" : "GET", headers: { "X-Install-Id": "dev-1" }, ...(body ? { body: JSON.stringify(body) } : {}),
    }), {});
    return { status: res.status, body: await res.json<any>() };
  };
  const ask = (model: string) => ({ model, messages: [{ role: "user", content: "hi" }] });
  const stubUpstream = () => vi.stubGlobal("fetch", vi.fn(async (url: unknown) => String(url).includes("/models")
    ? Response.json({ data: [{ id: ASTRA }, { id: LUNA }] })
    : Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1000, output_tokens: 1000 } })));

  it("enforce：对话 → 额度变化 → 用完 429 → 默认模型仍可用", async () => {
    stubUpstream();
    const chat = app({ allowance: { proMicros: 40_000, enforce: true } });
    const before = await call(chat, "/quota");
    expect(before.body.allowance).toMatchObject({ granted: 4, used: 0 });
    expect(before.body.dailyGrant).toBe(100);

    expect((await call(chat, "/chat", ask(ASTRA))).status).toBe(200);
    expect((await call(chat, "/quota")).body.allowance.used).toBe(4); // 实际 4.8 点，封顶

    const blocked = await call(chat, "/chat", ask(ASTRA));
    expect(blocked).toMatchObject({ status: 429, body: { code: "quota_device", scope: "allowance", tier: "pro", resetAt: before.body.allowance.resetAt } });
    expect((await call(chat, "/chat", ask(LUNA))).status).toBe(200);
  });

  it("enforce：目录带 costLevel", async () => {
    stubUpstream();
    const { body } = await call(app({ allowance: { proMicros: 10_000, enforce: true } }), "/chat/models");
    expect(Object.fromEntries(body.models.map((m: any) => [m.id, m.costLevel]))).toEqual({ [LUNA]: 0, [ASTRA]: 3 });
  });

  it("只记不拦：对外接口与未启用时一致，但 /quota 已开期", async () => {
    stubUpstream();
    const shadow = app({ allowance: { proMicros: 10_000 } });
    const off = app({});
    expect((await call(shadow, "/quota")).body).toEqual((await call(off, "/quota")).body);
    expect((await call(shadow, "/chat/models")).body).toEqual((await call(off, "/chat/models")).body);
    expect(await allowances()).toHaveLength(1);
  });

  it("免费档不开期、不下发", async () => {
    const { body } = await call(app({ allowance: { proMicros: 10_000, enforce: true } }, "user"), "/quota");
    expect(body.allowance).toBeUndefined();
    expect(await allowances()).toHaveLength(0);
  });
});
