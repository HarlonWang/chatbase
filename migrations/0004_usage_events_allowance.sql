-- 【非幂等】SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，重复执行会报 duplicate column。
-- 恢复：先 `PRAGMA table_info(usage_events)` 看两列是否已在。
--   两列都在 → 只是账本缺记录，手动往 d1_migrations 补插本文件名；
--   只有 allowance_id → 手动执行第二条 ALTER，再补插记录。
-- allowance_id：本次调用计入哪一期月度额度，空 = 不走月度额度；退款按它找行，跨期不会退错。
-- reserved_micros：预扣时占用的估算成本，结算时换成 true_cost_micros。

ALTER TABLE usage_events ADD COLUMN allowance_id INTEGER;
ALTER TABLE usage_events ADD COLUMN reserved_micros INTEGER NOT NULL DEFAULT 0;
