PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS proxies (
  id TEXT PRIMARY KEY,                          -- UUIDv7
  label TEXT NOT NULL DEFAULT '',
  protocol TEXT NOT NULL CHECK (protocol IN ('http', 'https', 'socks5')),
  host TEXT NOT NULL,
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  username_enc TEXT,                            -- AES-256-GCM encrypted (AAD: proxy:<id>)
  password_enc TEXT,                            -- AES-256-GCM encrypted (AAD: proxy:<id>)
  pool_tag TEXT NOT NULL DEFAULT 'default',     -- e.g. 'id-residential', 'sg-isp'
  status TEXT NOT NULL DEFAULT 'healthy'
    CHECK (status IN ('healthy', 'degraded', 'unhealthy', 'disabled')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER,                      -- Unix epoch seconds
  last_exit_ip TEXT,
  last_latency_ms INTEGER,
  cooldown_until INTEGER,                       -- Unix epoch seconds
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proxies_pool_status ON proxies (pool_tag, status);

CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,                          -- UUIDv7
  external_key TEXT UNIQUE,                     -- Optional ID from the calling system
  label TEXT NOT NULL DEFAULT '',
  proxy_id TEXT REFERENCES proxies(id) ON DELETE SET NULL,
  proxy_pool_tag TEXT NOT NULL DEFAULT 'default',
  require_proxy INTEGER NOT NULL DEFAULT 1,     -- 1 = fail-closed (proxy mandatory), 0 = direct IP allowed
  status TEXT NOT NULL DEFAULT 'idle'
    CHECK (status IN ('idle', 'leased', 'cooldown', 'needs_reauth', 'disabled')),
  -- Deterministic per-profile environment (JSON validated with Zod)
  context_config_json TEXT NOT NULL,            -- { userAgent, viewport, locale, timezoneId, deviceScaleFactor, colorScheme }
  leased_by TEXT,                               -- Owner token of the running session
  lease_expires_at INTEGER,                     -- Unix epoch seconds
  cooldown_until INTEGER,                       -- Unix epoch seconds
  last_run_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_profiles_status ON profiles (status, cooldown_until);
CREATE INDEX IF NOT EXISTS idx_profiles_proxy ON profiles (proxy_id);

CREATE TABLE IF NOT EXISTS profile_states (
  profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  state_enc TEXT NOT NULL,                      -- AES-256-GCM encrypted Playwright storageState JSON (AAD: profile:<profile_id>)
  state_sha256 TEXT NOT NULL,                   -- Hash of the plaintext JSON, used to skip redundant writes
  state_version INTEGER NOT NULL DEFAULT 1,
  cookies_count INTEGER NOT NULL DEFAULT 0,
  origins_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_runs (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  proxy_id TEXT REFERENCES proxies(id) ON DELETE SET NULL,
  job_id TEXT,
  job_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'expired_session', 'proxy_error', 'aborted')),
  error_code TEXT,
  error_message TEXT,                           -- Always passed through redactSecrets() first
  duration_ms INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_runs_profile_time ON session_runs (profile_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_started_at ON session_runs (started_at DESC);
