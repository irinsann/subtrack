-- 通用键值配置表：目前用于保存 USD→CNY 汇率缓存（key = 'fx.usd_cny'）
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
