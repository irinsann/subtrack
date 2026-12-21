-- subtrack 初始表结构
-- 会员：一个会员（账号 / 服务）可以有多条价格记录
CREATE TABLE IF NOT EXISTS members (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  platform      TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT '',
  owner         TEXT NOT NULL DEFAULT '',
  auto_renew    INTEGER NOT NULL DEFAULT 0,     -- 0/1 是否自动续费
  note          TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_members_name ON members (name);

-- 价格 / 到期记录：一条记录 = 一次购买或续费周期
CREATE TABLE IF NOT EXISTS records (
  id            TEXT PRIMARY KEY,
  member_id     TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
  price         REAL NOT NULL DEFAULT 0,        -- 本期总价
  currency      TEXT NOT NULL DEFAULT 'CNY',
  period        TEXT NOT NULL DEFAULT 'month',  -- day / week / month / quarter / half_year / year / custom
  period_value  INTEGER NOT NULL DEFAULT 1,     -- custom 时的自定义时长（配合 period_unit）
  period_unit   TEXT NOT NULL DEFAULT 'day',    -- custom 时长单位：day / week / month / year
  start_date    TEXT NOT NULL,                  -- YYYY-MM-DD
  expiry_date   TEXT NOT NULL,                  -- YYYY-MM-DD
  auto_renew    INTEGER NOT NULL DEFAULT 0,
  note          TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_records_member    ON records (member_id);
CREATE INDEX IF NOT EXISTS idx_records_expiry    ON records (expiry_date);
CREATE INDEX IF NOT EXISTS idx_records_start     ON records (start_date);
