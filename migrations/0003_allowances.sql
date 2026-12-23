-- Pro 月度额度。一行 = 一个主体的一期；到期后由下次访问懒开下一期，不结转。
-- used_micros 是缓存列，真相 = 关联 usage_events 的 Σ(ok 行 true_cost_micros) + Σ(pending 行 reserved_micros)。
-- period_start / period_end 是 ISO 8601 UTC 串（toISOString），可直接按字符串比较。

CREATE TABLE IF NOT EXISTS allowances (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id    INTEGER NOT NULL,
    kind           TEXT NOT NULL,            -- 目前只有 'subscription'
    period_start   TEXT NOT NULL,
    period_end     TEXT NOT NULL,
    granted_micros INTEGER NOT NULL,         -- 开期时写死，改配置只影响下一期
    used_micros    INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS ix_allowances_identity ON allowances(identity_id, kind, period_end);
