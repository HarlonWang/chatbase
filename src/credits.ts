// 计费「账本 + 授予」双层模型。balance 是缓存列，真相 = Σcredit_grants − Σusage_events；本模块是唯一写入方。
// Pro 月度额度（allowance.ts）共用同一套预扣 / 结算 / 回收：allowances.used_micros 也只由本模块写。

import type { ChatContext, Tier } from "./config.js";
import { priceOf, providerOf, type ModelPrice } from "./providers.js";
import type { Usage } from "./usage.js";
import { ensureAllowance, usesAllowance } from "./allowance.js";

// 模型牌价登记在 providers.ts 各厂商的 prices 段（微美元 / 1M tokens）。
// 没登记牌价的模型不提供，正常流量走不到 DEFAULT_PRICE；它只兜「直接拿未知 id 来计价」的调用方，取远高于在售旗舰的价，宁可高估
const DEFAULT_PRICE: ModelPrice = { inPerM: 30_000_000, outPerM: 150_000_000 }; // $30 / $150

/** identities 行 */
export interface Identity {
  id: number;
  install_id: string | null;
  user_sub: string | null;
  balance: number;
  last_grant_day: string | null;
  last_grant_tier: string | null;
}

export type FailReason =
  | "upstream_error"
  | "upstream_timeout"
  | "upstream_region_blocked"
  | "client_abort"
  | "reclaimed"
  | "unknown"
  | (string & {});

export type UsageStatus = "pending" | "ok" | "aborted";

/** runBillingGate 返回：放行带 identity / credits / eventId，拦截带 error / resetAt */
export type BillingGate =
  | { error: "quota_global" | "quota_device"; scope?: "allowance"; resetAt: string; identity?: undefined; credits?: undefined; eventId?: undefined; allowance?: undefined }
  | { error?: undefined; scope?: undefined; resetAt?: undefined; identity: Identity; credits: number; eventId: number | null; allowance: AllowanceHold | null };

/** 本次调用在月度额度里占用的部分，结算时按它换成实际成本 */
export interface AllowanceHold {
  id: number;
  reservedMicros: number;
}

const IDENTITY_COLS = "id, install_id, user_sub, balance, last_grant_day, last_grant_tier";

// 身份解析：登录=用户主体（user_sub 键），匿名=设备主体（install_id 键且 user_sub IS NULL）。
// 登录但仅有设备主体时执行「升级」：写入 user_sub 并清空 last_grant_day——
// 下一次 ensureDailyGrant 会按新档位重授，匿名期余额随之作废（SET 语义）。
export async function resolveIdentity(
  ctx: ChatContext,
  { installId, userSub }: { installId: string; userSub?: string | null },
): Promise<Identity> {
  if (userSub) {
    const byUser = await ctx.db.prepare(
      `SELECT ${IDENTITY_COLS} FROM identities WHERE user_sub = ?`,
    ).bind(userSub).first<Identity>();
    if (byUser) return byUser;

    const byDevice = await ctx.db.prepare(
      `SELECT ${IDENTITY_COLS} FROM identities WHERE install_id = ? AND user_sub IS NULL`,
    ).bind(installId).first<Identity>();
    if (byDevice) {
      // AND user_sub IS NULL 守卫：并发升级只有一个赢家，避免同日双重授予、账本对不上
      const result = await ctx.db.prepare(
        "UPDATE identities SET user_sub = ?, last_grant_day = NULL WHERE id = ? AND user_sub IS NULL",
      ).bind(userSub, byDevice.id).run();
      if ((result?.meta?.changes ?? 0) === 0) {
        // 竞争落败：以库内用户主体行为准
        return (await ctx.db.prepare(
          `SELECT ${IDENTITY_COLS} FROM identities WHERE user_sub = ?`,
        ).bind(userSub).first<Identity>())!;
      }
      return { ...byDevice, user_sub: userSub, last_grant_day: null };
    }

    try {
      return (await ctx.db.prepare(
        `INSERT INTO identities (install_id, user_sub) VALUES (?, ?) RETURNING ${IDENTITY_COLS}`,
      ).bind(installId, userSub).first<Identity>())!;
    } catch {
      // 并发首请求同时建行：落败方撞唯一索引，重读胜者写入的行
      return (await ctx.db.prepare(
        `SELECT ${IDENTITY_COLS} FROM identities WHERE user_sub = ?`,
      ).bind(userSub).first<Identity>())!;
    }
  }

  const byDevice = await ctx.db.prepare(
    `SELECT ${IDENTITY_COLS} FROM identities WHERE install_id = ? AND user_sub IS NULL`,
  ).bind(installId).first<Identity>();
  if (byDevice) return byDevice;

  try {
    return (await ctx.db.prepare(
      `INSERT INTO identities (install_id, user_sub) VALUES (?, NULL) RETURNING ${IDENTITY_COLS}`,
    ).bind(installId).first<Identity>())!;
  } catch {
    // 同上：撞唯一索引则重读胜者写入的行
    return (await ctx.db.prepare(
      `SELECT ${IDENTITY_COLS} FROM identities WHERE install_id = ? AND user_sub IS NULL`,
    ).bind(installId).first<Identity>())!;
  }
}

// 懒授予：当日首次请求时入账。不结转语义 = balance SET 为授予额（昨日余额作废），
// 条件更新（last_grant_day 不等于今日才生效）保证并发下同日只授一次；
// 竞争落败方重读余额为准，不重复落 grant 行。
export async function ensureDailyGrant(ctx: ChatContext, identity: Identity, tier: Tier, day: string): Promise<Identity> {
  // 同日且档位未变才短路——当日升 Pro 要立即按新档重授，否则刚付费即撞墙
  if (identity.last_grant_day === day && identity.last_grant_tier === tier) return identity;

  const amount = ctx.credits.dailyGrant[tier] ?? ctx.credits.dailyGrant.anonymous;
  const result = await ctx.db.prepare(
    "UPDATE identities SET balance = ?, last_grant_day = ?, last_grant_tier = ? " +
    "WHERE id = ? AND (last_grant_day IS NULL OR last_grant_day <> ? OR last_grant_tier IS NOT ?)",
  ).bind(amount, day, tier, identity.id, day, tier).run();

  if ((result?.meta?.changes ?? 0) === 0) {
    // 并发下另一请求已授予：以库内状态为准
    return (await ctx.db.prepare(
      `SELECT ${IDENTITY_COLS} FROM identities WHERE id = ?`,
    ).bind(identity.id).first<Identity>())!;
  }

  await ctx.db.prepare(
    "INSERT INTO credit_grants (identity_id, amount, reason, day) VALUES (?, ?, ?, ?)",
  ).bind(identity.id, amount, `daily_${tier}`, day).run();

  return { ...identity, balance: amount, last_grant_day: day, last_grant_tier: tier };
}

// 原子扣减：检查与扣减在同一条件语句里完成，read-then-write 的并发超发在此根治
export async function chargeCredits(ctx: ChatContext, identityId: number, credits: number): Promise<boolean> {
  const result = await ctx.db.prepare(
    "UPDATE identities SET balance = balance - ? WHERE id = ? AND balance >= ?",
  ).bind(credits, identityId, credits).run();
  return (result?.meta?.changes ?? 0) > 0;
}

// 上游失败时退还预扣（配套 status='aborted' 的事件行，留痕不计费）
export async function refundCredits(ctx: ChatContext, identityId: number, credits: number): Promise<void> {
  await ctx.db.prepare(
    "UPDATE identities SET balance = balance + ? WHERE id = ?",
  ).bind(credits, identityId).run();
}

export interface RecordEventInput {
  identityId: number;
  tier: Tier;
  feature: string;
  model: string | null;
  tokensIn: number;
  tokensOut: number;
  credits: number;
  trueCostMicros: number;
  status: UsageStatus;
  day: string;
  failReason?: FailReason | null;
  allowanceId?: number | null;
}

// 出账明细：审计/对账/成本分析的唯一数据源。failReason 只在 status='aborted' 时有意义，
// 用于分出「上游报错」与「用户主动断流」。
export async function recordEvent(
  ctx: ChatContext,
  { identityId, tier, feature, model, tokensIn, tokensOut, credits, trueCostMicros, status, day, failReason = null, allowanceId = null }: RecordEventInput,
): Promise<void> {
  await ctx.db.prepare(
    `INSERT INTO usage_events (identity_id, tier, feature, model, tokens_in, tokens_out, credits, true_cost_micros, status, day, fail_reason${allowanceId == null ? "" : ", allowance_id"}) ` +
    `VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${allowanceId == null ? "" : ", ?"})`,
  ).bind(
    identityId, tier, feature, model, tokensIn, tokensOut, credits, trueCostMicros, status, day, failReason,
    ...(allowanceId == null ? [] : [allowanceId]),
  ).run();
}

// 搜索与生图的按次费都不在 usage 里，按厂商登记单独补计（每次搜索 searchCallMicros、每张图 imageGenerationCallMicros）
export function computeTrueCostMicros(
  model: string | null | undefined,
  tokensIn: number,
  tokensOut: number,
  searchCalls = 0,
  cachedTokens = 0,
  imageGenerationCalls = 0,
  cacheWriteTokens = 0,
): number {
  const price = priceOf(model as string) ?? DEFAULT_PRICE;
  const cached = Math.min(Math.max(cachedTokens, 0), tokensIn);
  // 上游的 input_tokens 含命中与写入两部分，剩下的才是普通 input
  const written = Math.min(Math.max(cacheWriteTokens, 0), tokensIn - cached);
  const inputMicros = (tokensIn - cached - written) * price.inPerM
    + cached * (price.cachedInPerM ?? price.inPerM)
    + written * (price.cacheWriteInPerM ?? price.inPerM);
  const provider = providerOf(model as string);
  return Math.ceil((inputMicros + tokensOut * price.outPerM) / 1_000_000)
    + searchCalls * provider.searchCallMicros
    + imageGenerationCalls * provider.imageGenerationCallMicros;
}

// 月度额度的预扣估算：按一轮中等长度对话（3k 输入 / 1.5k 输出）加一次工具费。
// 只用来压住并发同时穿过额度线，结算时换成实际成本，估偏不影响账。
const estimateMicros = (model: string | null | undefined, feature: string): number =>
  computeTrueCostMicros(model, 3000, 1500, feature === "chat_search" ? 1 : 0, 0, feature === "chat_image_generation" ? 1 : 0);

// 当前 UTC 日（'YYYY-MM-DD'）
const utcToday = (): string => new Date().toISOString().slice(0, 10);

// 次日 UTC 零点：429 的 resetAt 与 /api/quota 的下次授予时间共用
export function nextGrantAtUTC(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString();
}

export interface BillingGateInput {
  installId: string;
  userSub?: string | null;
  tier: Tier;
  feature: string;
  /** 实际使用的模型；启用月度额度时据此判断是否计入 */
  model?: string | null;
  day: string;
  extraCostMicros?: number;
  request?: Request | null;
  waitUntil?: ((p: Promise<unknown>) => void) | null;
}

// 统一计费闸（所有 feature 共用）：全局熔断 → 身份 → 懒授予 → 原子预扣 + pending 留痕。
// 放行返回 { identity, credits, eventId }；拦截返回 { error: 'quota_global'|'quota_device', resetAt }。
// 预扣与留痕在同一个 D1 batch，第二条用 `WHERE changes() > 0` 绑定第一条的结果——扣款失败则
// 整体无副作用；分两次写会留下「钱扣了却无任何记录」的窗口。
// 启用月度额度后，计入额度的 Pro 调用只扣月度额度、不占每日余额；只记不拦阶段则照旧扣每日余额，
// 月度用量跟在同一 batch 里记，不参与放行判断。
export async function runBillingGate(
  ctx: ChatContext,
  { installId, userSub, tier, feature, model = null, day, extraCostMicros = 0, request = null, waitUntil = null }: BillingGateInput,
): Promise<BillingGate> {
  // 拦截理由只有服务端知道，回调给宿主做埋点；quota_global 逐请求打点、
  // 有意不去重/采样——量级可忽略，原始事件保留完整时间分辨率。宿主抛错不能影响计费闸
  const blocked = (reason: "quota_global" | "quota_device" | "allowance") => {
    try {
      ctx.onBlocked?.({ reason, tier, feature, installId, userSub: userSub ?? null, request, waitUntil });
    } catch (e) {
      console.error("[billing] onBlocked threw", e);
    }
  };

  const metered = usesAllowance(ctx, { tier, feature, model });
  if (await checkGlobalBudget(ctx, tier, day, extraCostMicros, metered)) {
    blocked("quota_global");
    return { error: "quota_global", resetAt: nextGrantAtUTC(day) };
  }
  let identity = await resolveIdentity(ctx, { installId, userSub });
  const config = tier === "pro" ? ctx.credits.allowance : undefined;
  // 包含在订阅内的调用也开期：周期从首次以 Pro 使用起算，不是从首次用高阶模型起算
  const allowance = config ? await ensureAllowance(ctx, identity.id, config) : null;
  const enforced = metered && config?.enforce === true;
  const hold: AllowanceHold | null = allowance && metered ? { id: allowance.id, reservedMicros: estimateMicros(model, feature) } : null;
  if (!enforced) identity = await ensureDailyGrant(ctx, identity, tier, day);
  const credits = enforced ? 0 : ctx.credits.rateCard[feature] ?? 1;

  // 月度额度只看「还没用完」就放行、整额预扣：允许最后一次小幅超出，不在回答中途截断
  const charge = hold && enforced
    ? ctx.db.prepare("UPDATE allowances SET used_micros = used_micros + ? WHERE id = ? AND used_micros < granted_micros")
      .bind(hold.reservedMicros, hold.id)
    : ctx.db.prepare("UPDATE identities SET balance = balance - ? WHERE id = ? AND balance >= ?")
      .bind(credits, identity.id, credits);
  const pending = hold
    ? ctx.db.prepare(
      "INSERT INTO usage_events (identity_id, tier, feature, credits, status, day, allowance_id, reserved_micros) " +
      "SELECT ?, ?, ?, ?, 'pending', ?, ?, ? WHERE changes() > 0",
    ).bind(identity.id, tier, feature, credits, day, hold.id, hold.reservedMicros)
    : ctx.db.prepare(
      "INSERT INTO usage_events (identity_id, tier, feature, credits, status, day) " +
      "SELECT ?, ?, ?, ?, 'pending', ? WHERE changes() > 0",
    ).bind(identity.id, tier, feature, credits, day);
  const [charged, logged] = await ctx.db.batch([
    charge,
    pending,
    ...(hold && !enforced ? [adjustAllowance(ctx, hold.id, hold.reservedMicros)] : []),
  ]);
  const chargedChanges = charged.meta?.changes ?? 0;
  const loggedChanges = logged.meta?.changes ?? 0;

  // 不变量守卫（双向）：changes() 跨语句语义仅在本地 workerd 实测过，远程 D1 有差异时
  // 这两条日志当天暴露，而非等故障复盘
  if (chargedChanges === 0) {
    // 反向失衡：没扣款却留下 pending 行——回收时会照常退款，等于凭空造币
    if (loggedChanges > 0) {
      console.error("[billing] pending row created without a charge", { identityId: identity.id, feature });
    }
    if (allowance && enforced) {
      blocked("allowance");
      return { error: "quota_device", scope: "allowance", resetAt: allowance.period_end };
    }
    blocked("quota_device");
    return { error: "quota_device", resetAt: nextGrantAtUTC(day) };
  }
  if (loggedChanges === 0) {
    console.error("[billing] pending row missing after successful charge", { identityId: identity.id, feature });
    // 不能把 last_row_id 当 eventId——未插入时它是此前任意一次 INSERT 的 rowid，
    // 拿去 UPDATE 会改到别人的行；回落 null 走 recordEvent 旧路径至少能留痕
    // 只记不拦时月度预扣跟在留痕之后，留痕没写成它也没生效
    return { identity, credits, eventId: null, allowance: enforced ? hold : null };
  }
  return { identity, credits, eventId: logged.meta.last_row_id, allowance: hold };
}

// 调整月度已用量，绑在同 batch 上一条语句生效之后。退回按行 id，没有「仅限当日」一说：跨期也只会退回原来那一期
const adjustAllowance = (ctx: ChatContext, id: number, deltaMicros: number): D1PreparedStatement =>
  ctx.db.prepare("UPDATE allowances SET used_micros = used_micros + ? WHERE id = ? AND changes() > 0").bind(deltaMicros, id);

export interface SettleUsageInput {
  identity: Pick<Identity, "id">;
  tier: Tier;
  feature: string;
  model: string | null | undefined;
  credits: number;
  usage: Usage | null | undefined;
  ok: boolean;
  day: string;
  eventId?: number | null;
  failReason?: FailReason | null;
  costMicros?: number | null;
  allowance?: AllowanceHold | null;
}

// 结算：把 pending 行推向终态（成功 → ok 回填成本；失败 → aborted + 退还预扣）。
// 两条 UPDATE 都带 `AND status='pending'` 的幂等锁：与回收 cron 竞争同一行只有一方生效；
// 先认领后退款的顺序不可颠倒——反过来并发下会退两次。
// eventId 为空时回落「插行」旧路径（pending 未落的应急回落），正常流量不走。
// failReason：ok=false 时写入，区分上游失败与客户端断流。
// costMicros：按非 token 口径计价的 feature（转写按时长）由调用方算好传入，缺省按 token 牌价
export async function settleUsage(
  ctx: ChatContext,
  { identity, tier, feature, model, credits, usage, ok, day, eventId = null, failReason = null, costMicros = null, allowance = null }: SettleUsageInput,
): Promise<void> {
  const tokensIn = usage?.prompt_tokens ?? 0;
  const tokensOut = usage?.completion_tokens ?? 0;
  const imageGenerationCalls = usage?.image_generation_calls ?? 0;
  let trueCost = costMicros ?? computeTrueCostMicros(
    model, tokensIn, tokensOut, usage?.search_calls ?? 0, usage?.cached_tokens ?? 0, imageGenerationCalls, usage?.cache_write_tokens ?? 0,
  );
  // 成功但上游没给 token 用量：计入月度额度的调用按预扣估算记，不能当成免费
  if (allowance && costMicros == null && tokensIn + tokensOut === 0) trueCost = Math.max(trueCost, allowance.reservedMicros);
  // 失败没给原因统一记 unknown 而非 NULL——NULL 已被历史行占用为「无从得知」
  const reason = ok ? null : (failReason ?? "unknown");
  // 开了生图但模型判断不必出图：只按普通 chat 计，多预扣的部分退还
  const settledCredits = (ok && feature === "chat_image_generation" && imageGenerationCalls === 0) ? Math.min(credits, ctx.credits.rateCard.chat) : credits;
  // 月度额度：预扣换成实际成本，失败则整笔退回
  const allowanceDelta = allowance ? (ok ? trueCost : 0) - allowance.reservedMicros : 0;

  if (eventId == null) {
    // 与 pending 路径同口径：跨 UTC 日不退款（口径必须一致，防日后复用踩坑）
    if (day === utcToday()) {
      if (!ok) await refundCredits(ctx, identity.id, credits);
      else if (settledCredits < credits) await refundCredits(ctx, identity.id, credits - settledCredits);
    }
    if (allowance) {
      await ctx.db.prepare("UPDATE allowances SET used_micros = used_micros + ? WHERE id = ?").bind(allowanceDelta, allowance.id).run();
    }
    await recordEvent(ctx, {
      identityId: identity.id,
      tier,
      feature,
      model: model ?? null,
      tokensIn,
      tokensOut,
      credits: ok ? settledCredits : 0,
      trueCostMicros: ok ? trueCost : 0,
      status: ok ? "ok" : "aborted",
      day,
      failReason: reason,
      allowanceId: allowance?.id,
    });
    return;
  }

  if (ok) {
    const stmts = [
      ctx.db.prepare(
        "UPDATE usage_events SET status = 'ok', model = ?, tokens_in = ?, tokens_out = ?, true_cost_micros = ?, credits = ? " +
        "WHERE id = ? AND status = 'pending'",
      ).bind(model ?? null, tokensIn, tokensOut, trueCost, settledCredits, eventId),
    ];
    // 部分退还与失败退款同口径：仅当日、且绑在认领成功之后
    if (settledCredits < credits && day === utcToday()) {
      stmts.push(ctx.db.prepare(
        "UPDATE identities SET balance = balance + ? WHERE id = ? AND changes() > 0",
      ).bind(credits - settledCredits, identity.id));
    }
    if (allowance) stmts.push(adjustAllowance(ctx, allowance.id, allowanceDelta));
    const [settled] = await ctx.db.batch(stmts);
    // 认领落败 = 回收 cron 已判死（阈值太窄）：请求实际成功但成本再也写不进账本，必须告警
    if ((settled.meta?.changes ?? 0) === 0) {
      console.error("[billing] settle(ok) lost race with reclaim; cost unrecorded",
        { eventId, feature, tokensIn, tokensOut });
    }
    return;
  }

  // 失败：认领 + 退款必须同 batch——分两次写、进程死在中间会永久吞钱（状态已非 pending，
  // 回收 cron 扫不到）。tokens 照写：失败也可能已烧 token，成本归因不能丢。
  const stmts = [
    ctx.db.prepare(
      "UPDATE usage_events SET status = 'aborted', model = ?, tokens_in = ?, tokens_out = ?, credits = 0, fail_reason = ? " +
      "WHERE id = ? AND status = 'pending'",
    ).bind(model ?? null, tokensIn, tokensOut, reason, eventId),
  ];
  // 退款仅限当日：跨 UTC 零点后旧额度按不结转语义已作废，退进新一天等于凭空加额度
  // （与 reclaimOrphanedPending 同口径）
  if (day === utcToday()) {
    stmts.push(ctx.db.prepare(
      "UPDATE identities SET balance = balance + ? WHERE id = ? AND changes() > 0",
    ).bind(credits, identity.id));
  }
  if (allowance) stmts.push(adjustAllowance(ctx, allowance.id, allowanceDelta));
  await ctx.db.batch(stmts);
}

// pending 超时阈值（毫秒）：必须大于该 feature 正常最长耗时，宁宽勿窄——设窄会把活着的请求
// 误判成孤儿，退款后真结算被幂等锁挡掉，用户白嫖一次且账本多一条假 aborted。
export const PENDING_TIMEOUT_MS: Record<string, number> = {
  chat: 5 * 60 * 1000,
  chat_search: 10 * 60 * 1000, // hosted web_search 会显著拉长单次耗时
  chat_image_generation: 10 * 60 * 1000, // 生图官方上限约 2 min，再加正文
  chat_voice: 5 * 60 * 1000,
};
const DEFAULT_PENDING_TIMEOUT_MS = 10 * 60 * 1000;

interface PendingRow {
  id: number;
  identity_id: number;
  feature: string;
  credits: number;
  day: string;
  created_at: string;
  allowance_id: number | null;
  reserved_micros: number;
}

export interface ReclaimResult {
  scanned: number;
  reclaimed: number;
  refunded: number;
}

// 回收孤儿 pending——pending 状态机的唯一兜底出口：进程死在预扣与结算之间时那行永远停在 pending。
// 顺序纪律与 settleUsage 一致：先条件更新认领，changes>0 才退款；每日余额的退款仅限当日，月度额度总是退回原期。
export async function reclaimOrphanedPending(ctx: ChatContext, { limit = 200 }: { limit?: number } = {}): Promise<ReclaimResult> {
  // 只捞**真正超时**的行——长寿 feature 的 pending 会把 5 分钟就该回收的 chat 孤儿挤出 LIMIT 窗口。
  // 阈值从 PENDING_TIMEOUT_MS 生成避免漂移；feature 名是内部常量，无注入面。
  const known = Object.keys(PENDING_TIMEOUT_MS);
  const overdue = [
    ...known.map((f) =>
      `(feature = '${f}' AND created_at < datetime('now', '-${Math.round(PENDING_TIMEOUT_MS[f] / 60000)} minutes'))`),
    `(feature NOT IN (${known.map((f) => `'${f}'`).join(", ")}) ` +
      `AND created_at < datetime('now', '-${Math.round(DEFAULT_PENDING_TIMEOUT_MS / 60000)} minutes'))`,
  ].join(" OR ");

  const { results } = await ctx.db.prepare(
    "SELECT id, identity_id, feature, credits, day, created_at, allowance_id, reserved_micros FROM usage_events " +
    `WHERE status = 'pending' AND (${overdue}) ORDER BY created_at LIMIT ?`,
  ).bind(limit).all<PendingRow>();

  const now = Date.now();
  const today = utcToday();
  let reclaimed = 0;
  let refunded = 0;

  for (const row of results ?? []) {
    const timeout = PENDING_TIMEOUT_MS[row.feature] ?? DEFAULT_PENDING_TIMEOUT_MS;
    // created_at 是 D1 datetime('now') 的 UTC 串，无时区后缀
    const createdMs = Date.parse(`${String(row.created_at).replace(" ", "T")}Z`);
    if (!Number.isFinite(createdMs) || now - createdMs < timeout) continue;

    // 认领 + 退款同批：分两次写、死在中间即本函数要根治的那种永久吞钱
    const sameDay = row.day === today;
    const stmts = [
      ctx.db.prepare(
        "UPDATE usage_events SET status = 'aborted', credits = 0, fail_reason = 'reclaimed' " +
        "WHERE id = ? AND status = 'pending'",
      ).bind(row.id),
    ];
    if (sameDay) {
      stmts.push(ctx.db.prepare(
        "UPDATE identities SET balance = balance + ? WHERE id = ? AND changes() > 0",
      ).bind(row.credits, row.identity_id));
    }
    if (row.allowance_id != null) stmts.push(adjustAllowance(ctx, row.allowance_id, -row.reserved_micros));
    const [claimed] = await ctx.db.batch(stmts);
    if ((claimed.meta?.changes ?? 0) === 0) continue; // 被 settle 抢先认领，属正常竞争
    reclaimed++;
    if (sameDay) refunded++;
  }
  if (reclaimed) console.log("[billing] reclaimed orphaned pending", { reclaimed, refunded });
  return { scanned: results?.length ?? 0, reclaimed, refunded };
}

// 全局熔断：池内当日真实成本达预算即熔断；只统计 status='ok'——aborted 不计费也不该吃预算。
// 不配 pro 预算时分两池（匿名 vs 登录），配了则 Pro 单独成池。Pro 池里计入月度额度的调用看全池成本，
// 包含在订阅内的只看它们自己的成本：高阶用量烧穿预算时默认对话照常，默认对话自己失控时也仍有闸。
export async function checkGlobalBudget(ctx: ChatContext, tier: Tier, day: string, extraMicros = 0, metered = false): Promise<boolean> {
  const budgets = ctx.credits.globalBudgetMicros;
  const [poolFilter, budget] =
    tier === "anonymous" ? ["tier = 'anonymous'", budgets.anonymous]
    : budgets.pro == null ? ["tier <> 'anonymous'", budgets.user]
    : tier === "user" ? ["tier = 'user'", budgets.user]
    : [metered ? "tier = 'pro'" : "tier = 'pro' AND allowance_id IS NULL", budgets.pro];
  const row = await ctx.db.prepare(
    `SELECT COALESCE(SUM(true_cost_micros), 0) AS total FROM usage_events WHERE day = ? AND status = 'ok' AND ${poolFilter}`,
  ).bind(day).first<{ total: number }>();
  // extraMicros：已知会发生但尚未结算的在途成本（如生图按次费），让熔断提前看见
  return ((row?.total ?? 0) + extraMicros) >= budget;
}
