// Pro 月度额度（权益层）：哪些调用计入、周期怎么开、点数怎么换算。
// 预扣与结算的 SQL 在 credits.ts，与每日余额同一套 pending 状态机。

import type { ChatContext, CreditsConfig, Tier } from "./config.js";
import { priceOf } from "./providers.js";

/** 1 点 = $0.01 官方牌价 */
export const MICROS_PER_POINT = 10_000;

const KIND = "subscription";

/** allowances 行 */
export interface Allowance {
  id: number;
  period_start: string;
  period_end: string;
  granted_micros: number;
  used_micros: number;
}

/**
 * 计费路由的唯一判据：这次调用计入月度额度，还是包含在订阅内（只受每日上限约束）。
 * 包含在内的是默认模型普通对话与语音；高阶模型、联网搜索、生图计入。
 */
export function usesAllowance(
  ctx: Pick<ChatContext, "credits" | "freeModels">,
  { tier, feature, model }: { tier: Tier; feature: string; model?: string | null },
): boolean {
  if (tier !== "pro" || !ctx.credits.allowance) return false;
  if (feature === "chat_search" || feature === "chat_image_generation") return true;
  return feature === "chat" && model != null && !ctx.freeModels.includes(model);
}

/** 加一个日历月，短月取月末（1 月 31 日 → 2 月 28 日）；SQLite 的 '+1 month' 会溢出到 3 月，故不用 */
export function addMonthUTC(iso: string): string {
  const d = new Date(iso);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.toISOString();
}

/**
 * 取当前一期，没有则从此刻开一期。不看订阅账期：本库不认识订阅，退款重买、多来源订阅也因此不会重复发放。
 * 开期是单条 INSERT … WHERE NOT EXISTS，并发下只会成功一个，落败方重读。
 */
export async function ensureAllowance(
  ctx: ChatContext,
  identityId: number,
  { proMicros }: NonNullable<CreditsConfig["allowance"]>,
): Promise<Allowance> {
  const now = new Date().toISOString();
  const current = () => ctx.db.prepare(
    "SELECT id, period_start, period_end, granted_micros, used_micros FROM allowances " +
    "WHERE identity_id = ? AND kind = ? AND period_end > ? ORDER BY period_end DESC LIMIT 1",
  ).bind(identityId, KIND, now).first<Allowance>();

  const existing = await current();
  if (existing) return existing;
  await ctx.db.prepare(
    "INSERT INTO allowances (identity_id, kind, period_start, period_end, granted_micros) " +
    "SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS " +
    "(SELECT 1 FROM allowances WHERE identity_id = ? AND kind = ? AND period_end > ?)",
  ).bind(identityId, KIND, now, addMonthUTC(now), proMicros, identityId, KIND, now).run();
  return (await current())!;
}

/** 下发给客户端的点数。已用向下取整并封顶：显示用完当且仅当真的会被拦 */
export function toPoints(a: Allowance): { granted: number; used: number; resetAt: string } {
  const points = (micros: number) => Math.floor(micros / MICROS_PER_POINT);
  return { granted: points(a.granted_micros), used: points(Math.min(a.used_micros, a.granted_micros)), resetAt: a.period_end };
}

/** 模型的消耗等级：0 = 包含在订阅内，1～3 按 output 牌价分档（$6 / $15 每百万 token） */
export function costLevelOf(freeModels: string[], model: string): 0 | 1 | 2 | 3 {
  if (freeModels.includes(model)) return 0;
  const out = priceOf(model)?.outPerM ?? Infinity;
  return out <= 6_000_000 ? 1 : out <= 15_000_000 ? 2 : 3;
}
