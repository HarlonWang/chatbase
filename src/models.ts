// Chat 可选模型目录：每家厂商都从各自的 /models 动态取，准入 / 展示 / 档位是 providers.ts 里各家的策略。
// 目录是给选择器看的；真正的强制在 resolveModel（纯函数，不查目录）。

import type { ProviderContext, ProviderId, Tier } from "./config.js";
import { isRegionBlocked, fetchWithRelayFallback } from "./llm.js";
import {
  PROVIDER_LIST, canonicalModel, capsOf, compareModelIds, minTierOf, providerOwning, hasModelPrice,
  type ModelCaps, type Provider,
} from "./providers.js";

export interface ModelEntry {
  id: string;
  name: string;
  minTier: Tier;
  provider: ProviderId;
  providerName: string;
  caps: ModelCaps;
  /** 消耗等级，仅 /chat/models 在启用月度额度后附带，见 allowance.ts 的 costLevelOf */
  costLevel?: 0 | 1 | 2 | 3;
}

/** 模型裁决所需的上下文：已启用的厂商 + 解析后的免费白名单（ChatContext 满足此形状） */
export interface ModelScope extends ProviderContext {
  /** 免费可用白名单，非空，首个为默认模型（免费默认 & 一切越权/异常的兜底） */
  freeModels: string[];
}

/**
 * 能否提供：形状过厂商准入，且已登记牌价。没有牌价就算不出成本——2026-12 有 6.1～6.3 未登记却自动上架，
 * 按兜底价记账高出约 4 倍，误触发过全局熔断。所以新模型要先登记牌价再上架，漏登记时 logDrift 会报。
 */
const isOfferable = (p: Provider, id: string): boolean => p.catalog.admit(id) && hasModelPrice(id);

const enabled = (providers: ProviderContext["providers"], p: Provider) => !!providers[p.id]?.apiKey;

/**
 * 解析免费白名单：宿主给了用宿主的，否则取「已启用厂商」内置 free 之并。
 * 配置自检在这里——默认模型落在没配 key 的厂商上，会让免费档每条消息都 502，必须解析时就抛。
 */
export function resolveFreeModels(providers: ProviderContext["providers"], free?: string[]): string[] {
  const list = (free ?? PROVIDER_LIST.filter((p) => enabled(providers, p)).flatMap((p) => p.catalog.free)).map(canonicalModel);
  for (const id of list) {
    const p = providerOwning(id);
    if (p == null || !isOfferable(p, id)) throw new Error(`[chatbase] models.free: ${id} is not an offered model`);
    if (!enabled(providers, p)) throw new Error(`[chatbase] models.free: ${id} needs ${p.id} credentials in providers`);
  }
  if (list.length === 0) {
    throw new Error("[chatbase] no free model: none of the enabled providers has a built-in free model, set ChatConfig.models.free");
  }
  return [...new Set(list)];
}

/** 默认模型 = 免费白名单首个 */
export const defaultModel = (scope: ModelScope): string => scope.freeModels[0];

/** 是否为「可提供」的模型：有厂商认领、该厂商已启用、过该厂商的准入规则且已登记牌价（别名先换成正式 id） */
export function isOfferedModel(scope: ProviderContext, id: string): boolean {
  const model = canonicalModel(id);
  const p = providerOwning(model);
  return p != null && enabled(scope.providers, p) && isOfferable(p, model);
}

const tierAllows = (tier: Tier, minTier: Tier) => minTier === "user" || tier === "pro";

/**
 * 按 tier 决定实际模型——服务端强制，绝不只信客户端；越权/非法/已退役/厂商未启用一律降级默认模型。
 * 纯函数无 fetch：形状规则与目录展示同源，不引入拉取失败的分支。返回的是正式 id（别名已换）。
 */
export function resolveModel(scope: ModelScope, tier: Tier, requested: unknown): string {
  const model = canonicalModel(requested as string);
  if (!isOfferedModel(scope, model)) return defaultModel(scope);
  return tierAllows(tier, minTierOf(model, scope.freeModels)) ? model : defaultModel(scope);
}

const CACHE_TTL_MS = 60 * 60 * 1000; // 1h：成功结果缓存久一点，别每请求都打厂商
const FAILURE_TTL_MS = 60 * 1000;    // 任一家拉取失败只缓存 1 分钟，尽快自愈
let modelsCache: { key: string; list: ModelEntry[]; expiresAt: number } | null = null;
let lastGood: Partial<Record<ProviderId, string[]>> = {}; // 上次成功拉到的 id 列表；拉取失败时沿用，避免目录闪没

/** 测试用：清模型缓存 */
export function clearModelsCache(): void {
  modelsCache = null;
  lastGood = {};
}

// 目录的档位、排序、启用厂商都随配置变，换了配置不能沿用旧目录
const cacheKey = (scope: ModelScope): string =>
  JSON.stringify([PROVIDER_LIST.filter((p) => enabled(scope.providers, p)).map((p) => p.id), scope.freeModels]);

const entry = (scope: ModelScope, id: string, provider: Provider): ModelEntry => ({
  id, name: provider.catalog.displayName(id), minTier: minTierOf(id, scope.freeModels),
  provider: provider.id, providerName: provider.name, caps: capsOf(id),
});

/**
 * 一家厂商的动态目录：/models 过滤到「可提供」，别名 id 剔除（同一模型不重复展示）。
 * 未配 key 视为该家未启用：一个模型都不列（列了也调不通），不算失败。
 * 已启用但拉取失败：上次成功的列表 > 免费白名单里属于该家的部分（地板）。
 */
async function fetchProviderModels(ctx: ModelScope, p: Provider): Promise<{ ids: string[]; ok: boolean }> {
  const apiKey = ctx.providers[p.id]?.apiKey;
  if (!apiKey) return { ids: [], ok: true };
  const free = ctx.freeModels.filter((id) => providerOwning(id) === p);
  const floor = lastGood[p.id] ?? free;
  try {
    const res = await fetchWithRelayFallback(ctx, "/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
    }, p);
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error(`[models] ${p.id} /models error ${res.status}: ${detail.slice(0, 200)}`);
      // 地区拒绝只降级列表；打同一前缀便于与 chat 失败同源观察
      if (isRegionBlocked(res.status, detail)) console.error("[openai] region_blocked (models)");
      return { ids: floor, ok: false };
    }
    const data: any = await res.json();
    // OpenAI / DeepSeek 是 { data: [{ id }] }；智谱 /api/v1/models 是 { models: [{ slug }] }
    const upstream = new Set<string>(
      (data?.data ?? data?.models ?? []).map((m: any) => m?.id ?? m?.slug).filter((id: unknown) => typeof id === "string"),
    );
    const admitted = [...upstream].filter((id) => p.catalog.admit(id) && !Object.hasOwn(p.aliases, id));
    const ids = [...new Set([...free, ...admitted.filter(hasModelPrice)])];
    logDrift(p, upstream, admitted);
    lastGood[p.id] = ids;
    return { ids, ok: true };
  } catch (e: any) {
    console.error(`[models] ${p.id} fetch failed:`, e?.message || e);
    return { ids: floor, ok: false };
  }
}

// 厂商目录与我方登记的两向漂移，固定前缀便于日志搜索：
//   unpriced —— 厂商新上、我方未登记牌价的模型，暂不上架，要人补价
//   variant withheld —— 名字像专用变体而没上架的新模型，要人看一眼是不是正式档位；已登记牌价的视为看过
//   missing upstream —— 我方牌价 / 覆盖 / 别名目标里仍引用、厂商已不再列出的模型（改名或退役）
function logDrift(p: Provider, upstream: Set<string>, admitted: string[]): void {
  for (const id of admitted) {
    if (!hasModelPrice(id)) console.error(`[models] unpriced model withheld: ${id}`);
  }
  for (const id of upstream) {
    if (p.catalog.variant?.(id) && !hasModelPrice(id)) console.error(`[models] variant withheld: ${id}`);
  }
  const registered = new Set([...Object.keys(p.prices), ...Object.keys(p.overrides), ...Object.values(p.aliases)]);
  for (const id of registered) {
    if (p.catalog.admit(id) && !upstream.has(id)) console.error(`[models] ${p.id} registered model missing upstream: ${id}`);
  }
}

/**
 * 供选择器用的统一目录（缓存 1h）：按注册表顺序逐家追加，每家内部按 compareModelIds 排，默认模型提到所属厂商的首位——
 * 免费用户只能用它，不能让他先翻过一串锁着的新模型。
 * 一家拉取失败只影响它自己那段。
 */
export async function fetchChatModels(ctx: ModelScope, now: number = Date.now()): Promise<ModelEntry[]> {
  const key = cacheKey(ctx);
  if (modelsCache?.key === key && modelsCache.expiresAt > now) return modelsCache.list;

  const results = await Promise.all(PROVIDER_LIST.map((p) => fetchProviderModels(ctx, p)));
  const ok = results.every((r) => r.ok);
  const first = defaultModel(ctx);
  const list = PROVIDER_LIST.flatMap((p, i) =>
    [...results[i].ids]
      .sort((a, b) => Number(b === first) - Number(a === first) || compareModelIds(a, b))
      .map((id) => entry(ctx, id, p)));
  // 失败降级只短缓存，避免一次冷拉失败让 chip 全局隐身 1h
  modelsCache = { key, list, expiresAt: now + (ok ? CACHE_TTL_MS : FAILURE_TTL_MS) };
  return list;
}
