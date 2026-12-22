-- NovaWallet — Cloudflare D1 (SQLite) schema
-- REGENERATED 2026-12-22 from the LIVE database (read-only:
-- SELECT sql FROM sqlite_master WHERE sql IS NOT NULL), so this file
-- can rebuild the database exactly as it exists in production,
-- including every column added since the original 2026-11-20 port.
-- _cf_KV is D1-internal and omitted (D1 creates it itself).
-- Seed rows for the reference tables are at the end (INSERT OR
-- IGNORE); all other data comes from an admin backup restore
-- (POST /v1/admin/restore) or the app itself.

CREATE TABLE account_levels (
  level INTEGER PRIMARY KEY CHECK (level BETWEEN 1 AND 4),
  name TEXT NOT NULL, tagline TEXT,
  daily_limit NUMERIC NOT NULL, monthly_limit NUMERIC NOT NULL,
  loan_limit NUMERIC NOT NULL, fee_discount_pct NUMERIC NOT NULL DEFAULT 0,
  requirement TEXT
);

CREATE TABLE currencies (code TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('fiat','crypto')), decimals INTEGER NOT NULL DEFAULT 2, bdt_rate NUMERIC);

CREATE TABLE crypto_assets (symbol TEXT PRIMARY KEY, name TEXT NOT NULL, gecko_id TEXT NOT NULL, is_active INTEGER DEFAULT 1);

CREATE TABLE admin_roles (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL);

CREATE TABLE platform_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL, phone TEXT UNIQUE, username TEXT UNIQUE NOT NULL,
  password_hash TEXT, 
  pin_hash TEXT NOT NULL, 
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','frozen')),
  level INTEGER NOT NULL DEFAULT 1 REFERENCES account_levels(level),
  referral_code TEXT UNIQUE NOT NULL,
  referred_by TEXT REFERENCES users(id),
  two_fa_enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), admin_scope TEXT, pin_hash_v2 TEXT, pin_fail_count INTEGER NOT NULL DEFAULT 0, pin_locked_until TEXT, email_verified INTEGER NOT NULL DEFAULT 0, nova_address TEXT, admin_notes TEXT, admin_tags TEXT, app_bonus_at TEXT, registration_country TEXT,
  CONSTRAINT no_self_referral CHECK (referred_by IS NULL OR referred_by <> id)
);

CREATE TABLE user_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL, avatar_url TEXT, language TEXT NOT NULL DEFAULT 'en',
  theme TEXT NOT NULL DEFAULT 'dark', notification_prefs TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE wallets (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE "wallet_balances" (wallet_id TEXT NOT NULL REFERENCES wallets(id) ON DELETE CASCADE, currency TEXT NOT NULL REFERENCES currencies(code), available NUMERIC NOT NULL DEFAULT 0, locked NUMERIC NOT NULL DEFAULT 0 CHECK (locked >= 0), PRIMARY KEY (wallet_id, currency));

CREATE TABLE admin_users (user_id TEXT PRIMARY KEY REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE admin_permissions (
  role_id TEXT NOT NULL REFERENCES admin_roles(id), permission TEXT NOT NULL,
  PRIMARY KEY (role_id, permission)
);

CREATE TABLE payment_methods (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE, 
  kind TEXT NOT NULL, label TEXT NOT NULL, account_ref TEXT NOT NULL, is_default INTEGER DEFAULT 0
);

CREATE TABLE user_payment_methods (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE user_email_prefs (user_id TEXT PRIMARY KEY, tx_emails INTEGER NOT NULL DEFAULT 1);

CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE card_wishlist (id TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);

CREATE TABLE watchlists (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL REFERENCES crypto_assets(symbol), PRIMARY KEY (user_id, symbol)
);

CREATE TABLE crypto_prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL REFERENCES crypto_assets(symbol),
  price_usd NUMERIC NOT NULL, change_24h NUMERIC, market_cap NUMERIC,
  source TEXT NOT NULL DEFAULT 'coingecko', captured_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE "transactions" (id TEXT PRIMARY KEY, public_id TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), category TEXT NOT NULL CHECK (category IN ('add_money','cash_out','send','receive','referral','loan_disbursement','loan_repayment','crypto_buy','crypto_sell','adjustment','direct_withdraw','swap','earn','stake')), title TEXT NOT NULL, amount NUMERIC NOT NULL CHECK (amount <> 0), fee NUMERIC NOT NULL DEFAULT 0, currency TEXT NOT NULL REFERENCES currencies(code), status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','approved','rejected','active','repaid','held','cancelled')), note TEXT, counterparty TEXT REFERENCES users(id), method TEXT, idempotency_key TEXT UNIQUE, created_at TEXT NOT NULL DEFAULT (datetime('now')), ip TEXT);

CREATE TABLE transaction_ledger (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL, account TEXT NOT NULL,
  debit NUMERIC NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit NUMERIC NOT NULL DEFAULT 0 CHECK (credit >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CONSTRAINT debit_xor_credit CHECK ((debit > 0) <> (credit > 0))
);

CREATE TABLE transfers (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  from_user TEXT NOT NULL REFERENCES users(id), to_user TEXT NOT NULL REFERENCES users(id),
  amount NUMERIC NOT NULL CHECK (amount > 0), fee NUMERIC NOT NULL DEFAULT 0,
  CONSTRAINT no_self_transfer CHECK (from_user <> to_user)
);

CREATE TABLE deposits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id), method TEXT NOT NULL,
  amount NUMERIC NOT NULL CHECK (amount > 0), provider_trx_id TEXT NOT NULL,
  receipt_url TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','approved','rejected','active','repaid')),
  reviewed_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (datetime('now')), method_id TEXT, kind TEXT, verification TEXT, ip TEXT,
  UNIQUE (method, provider_trx_id)
);

CREATE TABLE withdrawals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id), method TEXT NOT NULL,
  amount NUMERIC NOT NULL CHECK (amount > 0), fee NUMERIC NOT NULL DEFAULT 0,
  destination TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','approved','rejected','active','repaid')),
  reviewed_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE referrals (
  id TEXT PRIMARY KEY,
  referrer_id TEXT NOT NULL REFERENCES users(id), referred_id TEXT UNIQUE NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE referral_commissions (
  id TEXT PRIMARY KEY,
  referral_id TEXT NOT NULL REFERENCES referrals(id),
  amount NUMERIC NOT NULL, source_transaction TEXT REFERENCES transactions(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE loan_applications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id), amount NUMERIC NOT NULL,
  months INTEGER NOT NULL CHECK (months BETWEEN 1 AND 36), status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','approved','rejected','active','repaid')),
  reviewed_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE loans (
  id TEXT PRIMARY KEY,
  application_id TEXT REFERENCES loan_applications(id),
  user_id TEXT NOT NULL REFERENCES users(id), principal NUMERIC NOT NULL,
  rate_pct NUMERIC NOT NULL, months INTEGER NOT NULL, emi NUMERIC NOT NULL,
  total_payable NUMERIC NOT NULL, paid NUMERIC NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending','processing','completed','approved','rejected','active','repaid')), created_at TEXT NOT NULL DEFAULT (datetime('now'))
, info TEXT, processing_fee NUMERIC, fee_status TEXT, fee_method TEXT, fee_tx_ref TEXT, ip TEXT, auto_checks TEXT);

CREATE TABLE loan_repayments (
  id TEXT PRIMARY KEY,
  loan_id TEXT NOT NULL REFERENCES loans(id), amount NUMERIC NOT NULL CHECK (amount > 0),
  transaction_id TEXT REFERENCES transactions(id), created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE stakes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), amount NUMERIC NOT NULL, apy NUMERIC NOT NULL, term_days INTEGER NOT NULL DEFAULT 0, start_at TEXT NOT NULL DEFAULT (datetime('now')), status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE kyc_submissions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  doc_type TEXT NOT NULL, doc_number TEXT NOT NULL, doc_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('unverified','pending','verified')), reviewed_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
, face_url TEXT, auto_checks TEXT);

CREATE TABLE support_tickets (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  subject TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
, updated_at TEXT, user_read_at TEXT, admin_read_at TEXT, user_fetched_at TEXT, admin_fetched_at TEXT, verify_code_hash TEXT, verify_expires INTEGER, verify_attempts INTEGER DEFAULT 0, verify_status TEXT, route TEXT, idle_warned_at TEXT, sla_alerted_at TEXT, nudged_at TEXT, rating TEXT, rating_asked INTEGER DEFAULT 0);

CREATE TABLE ticket_messages (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, revealed_at TEXT);

CREATE TABLE level_upgrade_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  from_level INTEGER NOT NULL, to_level INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','approved','rejected','active','repaid')),
  reviewed_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CONSTRAINT next_level_only CHECK (to_level = from_level + 1)
);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, is_read INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
, link TEXT);

CREATE TABLE news (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL,
  excerpt TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL, featured INTEGER DEFAULT 0,
  coin TEXT DEFAULT 'NOVA',
  published_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (datetime('now'))
, gradient TEXT);

CREATE TABLE banners (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, subtitle TEXT,
  gradient TEXT, is_active INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY, actor TEXT REFERENCES users(id),
  action TEXT NOT NULL, detail TEXT, ip TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE email_log (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, to_email TEXT, kind TEXT, subject TEXT, status TEXT, error TEXT, ip TEXT, created_at INTEGER);

CREATE TABLE client_errors (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, message TEXT, stack TEXT, url TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device TEXT, ip TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
, last_seen_at TEXT);

CREATE TABLE email_changes (user_id TEXT PRIMARY KEY, new_email TEXT, code_hash TEXT, expires_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, last_sent_at INTEGER, stage INTEGER NOT NULL DEFAULT 1, stage_expires INTEGER, prev_code_hash TEXT, prev_expires_at INTEGER);

CREATE TABLE email_verifications (email TEXT PRIMARY KEY, code_hash TEXT, expires_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, grant_hash TEXT, grant_expires INTEGER, last_sent_at INTEGER, prev_code_hash TEXT, prev_expires_at INTEGER);

CREATE TABLE password_otps (email TEXT PRIMARY KEY, user_id TEXT, code_hash TEXT, expires_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, grant_hash TEXT, grant_expires INTEGER, last_sent_at INTEGER, prev_code_hash TEXT, prev_expires_at INTEGER);

CREATE TABLE step_up_grants (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE INDEX idx_tx_user_time ON transactions(user_id, created_at DESC);

CREATE UNIQUE INDEX idx_users_nova_addr ON users(nova_address);

CREATE UNIQUE INDEX idx_users_username ON users(username);

CREATE UNIQUE INDEX one_pending_upgrade_per_user
  ON level_upgrade_requests(user_id) WHERE status = 'pending';

-- Reference seed data (idempotent).
INSERT OR IGNORE INTO account_levels VALUES
  (1,'Level 1','Start your wallet journey',25000,200000,10000,0,'Default for every new account'),
  (2,'Level 2','For verified everyday users',50000,500000,30000,5,'KYC verified'),
  (3,'Level 3','Higher limits, lower fees',100000,1000000,60000,10,'KYC verified + 20 completed transactions'),
  (4,'Level 4','Maximum limits, priority support',250000,2500000,100000,20,'KYC verified + 50 transactions + admin review');
INSERT OR IGNORE INTO currencies VALUES
 ('BDT','Bangladeshi Taka','fiat',2,1),('USD','US Dollar','fiat',2,121),
 ('BTC','Bitcoin','crypto',8,NULL),('ETH','Ethereum','crypto',8,NULL),
 ('USDT','Tether','crypto',6,NULL),('BNB','BNB','crypto',8,NULL),
 ('SOL','Solana','crypto',9,NULL),('XRP','XRP','crypto',6,NULL);
INSERT OR IGNORE INTO crypto_assets VALUES ('BTC','Bitcoin','bitcoin',1),('ETH','Ethereum','ethereum',1),('USDT','Tether','tether',1),('BNB','BNB','binancecoin',1),('SOL','Solana','solana',1),('XRP','XRP','ripple',1);
INSERT OR IGNORE INTO admin_roles (id, name) VALUES
 ('role-super-admin','super_admin'),('role-finance','finance'),('role-content','content'),('role-support','support');

-- Earn overhaul (2026-12-22): points ledger, daily pool, ad sessions, draw.
-- Created lazily by ensureEarnSchema() in worker.js; mirrored here.
CREATE TABLE IF NOT EXISTS earn_points (
  user_id TEXT PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  total_earned INTEGER NOT NULL DEFAULT 0, total_converted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS earn_ledger (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, delta_pts INTEGER NOT NULL,
  reason TEXT NOT NULL, kind TEXT NOT NULL, claim_key TEXT UNIQUE,
  idempotency_key TEXT UNIQUE, balance_after INTEGER, ip TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_earn_ledger_user ON earn_ledger(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_earn_ledger_ip ON earn_ledger(ip, created_at DESC);
CREATE TABLE IF NOT EXISTS earn_pool (
  day TEXT PRIMARY KEY, budget_pts INTEGER NOT NULL, spent_pts INTEGER NOT NULL DEFAULT 0,
  fee_income_bdt INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS earn_sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT,
  rendered_at TEXT, last_beat_at TEXT, beats INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS earn_quiz_sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, day TEXT NOT NULL,
  seed TEXT NOT NULL, lang TEXT NOT NULL DEFAULT 'en',
  questions TEXT NOT NULL, idx INTEGER NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0, wrong INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active', points INTEGER,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  UNIQUE(user_id, day));
CREATE INDEX IF NOT EXISTS idx_earn_quiz_user ON earn_quiz_sessions(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS earn_draws (
  week_key TEXT PRIMARY KEY, winner_id TEXT, prize_pts INTEGER NOT NULL DEFAULT 0,
  eligible_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'drawn',
  drawn_at TEXT NOT NULL DEFAULT (datetime('now')));
