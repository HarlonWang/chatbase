import { describe, it, expect } from "vitest";
import { addMonthUTC, costLevelOf, toPoints, usesAllowance } from "../src/allowance.js";
import { DEFAULT_CREDITS, resolveContext, type CreditsConfig, type Tier } from "../src/config.js";

const LUNA = "gpt-5.6-luna";
const ctx = (allowance?: CreditsConfig["allowance"]) => ({ credits: { ...DEFAULT_CREDITS, allowance }, freeModels: [LUNA] });

describe("usesAllowance：计费路由", () => {
  const on = ctx({ proMicros: 1 });
  it.each<[Tier, string, string | null, boolean]>([
    ["pro", "chat", LUNA, false],
    ["pro", "chat_voice", "gpt-transcribe", false],
    ["pro", "chat_voice", null, false],
    ["pro", "chat", "gpt-6.3-astra", true],
    ["pro", "chat_search", LUNA, true],
    ["pro", "chat_image_generation", LUNA, true],
    ["user", "chat", LUNA, false],
    ["user", "chat_search", LUNA, false],
    ["anonymous", "chat", LUNA, false],
  ])("%s / %s / %s → %s", (tier, feature, model, expected) => {
    expect(usesAllowance(on, { tier, feature, model })).toBe(expected);
  });

  it("没配 allowance → 一律不计入", () => {
    expect(usesAllowance(ctx(), { tier: "pro", feature: "chat_search", model: "gpt-6.3-astra" })).toBe(false);
  });
});

describe("addMonthUTC", () => {
  it.each([
    ["2026-12-23T07:03:00.000Z", "2027-01-23T07:03:00.000Z"],
    ["2027-01-31T10:00:00.000Z", "2027-02-28T10:00:00.000Z"],
    ["2028-01-31T10:00:00.000Z", "2028-02-29T10:00:00.000Z"],
    ["2027-03-31T23:59:59.999Z", "2027-04-30T23:59:59.999Z"],
    ["2026-12-31T00:00:00.000Z", "2027-01-31T00:00:00.000Z"],
  ])("%s → %s", (from, to) => expect(addMonthUTC(from)).toBe(to));
});

describe("toPoints", () => {
  const row = (used: number) => ({ id: 1, period_start: "a", period_end: "b", granted_micros: 10_000_000, used_micros: used });
  it("差一点没用完时不显示用完，超出时封顶", () => {
    expect(toPoints(row(9_995_000))).toEqual({ granted: 1000, used: 999, resetAt: "b" });
    expect(toPoints(row(10_000_000)).used).toBe(1000);
    expect(toPoints(row(10_420_000)).used).toBe(1000);
  });
});

describe("costLevelOf", () => {
  it.each([[LUNA, 0], ["gpt-6.1-terra", 1], ["gpt-6.2-sol", 2], ["gpt-6.3-astra", 3]])("%s → %d", (model, level) => {
    expect(costLevelOf([LUNA], model as string)).toBe(level);
  });
});

describe("credits.allowance 配置自检", () => {
  const build = (proMicros: number) => () => resolveContext({
    db: {} as D1Database, providers: { openai: { apiKey: "k" } }, resolveTier: () => ({ tier: "anonymous" }),
    prompt: { brand: "x" }, credits: { allowance: { proMicros } },
  });
  it("非正数或非整点直接抛错，不留到运行时把人全拦住", () => {
    for (const bad of [0, -10_000, 1.5, 9_999, NaN, "10000"]) expect(build(bad as number)).toThrow(/proMicros/);
    expect(build(10_000_000)).not.toThrow();
  });
});
