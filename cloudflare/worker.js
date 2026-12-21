import { connect } from "cloudflare:sockets";

// NovaWallet API — Cloudflare Worker (v2, 2026-11-21)
//
// Architecture: Firebase Auth owns identity; this Worker is the only door
// to the D1 database. Every /v1/* request must carry a Firebase ID token
// (Authorization: Bearer <token>); the Worker verifies it against Google's
// securetoken JWKS and uses the token's uid as the D1 users.id.
//
// v2 makes the server the source of truth for BALANCES and TRANSACTIONS:
// wallet balances, holdings, transactions, deposits, withdrawals, loans and
// stakes live in D1 and every money action below validates (PIN, balance,
// role, status) and settles server-side, mirroring the app's fee/rounding
// rules exactly. The frontend hydrates its state from GET /v1/state.
// PIN verification replicates the app's hashSecret so the pin_hash written
// at bootstrap can be checked here; a stronger KDF comes with the dedicated
// server-side PIN phase (never trust a client-computed hash as final).

const PROJECT_ID = "novawallet-4596c";
const JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const ALLOWED_ORIGINS = new Set([
  "https://novawallet.pp.ua",
  "https://www.novawallet.pp.ua",
  "https://nova-wallet-wine.vercel.app",
  "https://solutionhomebd-oss.github.io",
  "https://shamimahmedrobin.github.io",
  "http://localhost:5173",
]);

let jwksCache = { keys: null, fetchedAt: 0 };

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  // Echo back whatever headers the browser asks to preflight (the client
  // sends Authorization, Content-Type and X-Session-Id). A fixed list that
  // misses one makes the browser cancel the real request as a network
  // error ("Failed to fetch") — that broke every API call once a device
  // session id was stored.
  const requested = request.headers.get("Access-Control-Request-Headers");
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
    "Access-Control-Allow-Headers": requested || "Authorization, Content-Type, X-Session-Id",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin, Access-Control-Request-Headers",
  };
  if (ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function json(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request) },
  });
}

function b64urlToBytes(s) {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function getJwks() {
  const now = Date.now();
  if (jwksCache.keys && now - jwksCache.fetchedAt < 3600_000) return jwksCache.keys;
  const res = await fetch(JWKS_URL);
  if (!res.ok) throw new Error("jwks_fetch_failed");
  const data = await res.json();
  jwksCache = { keys: data.keys, fetchedAt: now };
  return data.keys;
}

// Returns { uid, email } for a valid Firebase ID token, or null.
async function verifyFirebaseToken(token) {
  try {
    const [h, p, sig] = token.split(".");
    if (!h || !p || !sig) return null;
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h)));
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
    const keys = await getJwks();
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64urlToBytes(sig),
      new TextEncoder().encode(`${h}.${p}`)
    );
    if (!ok) return null;
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp <= now) return null;
    if (payload.iss !== `https://securetoken.google.com/${PROJECT_ID}`) return null;
    if (payload.aud !== PROJECT_ID) return null;
    if (!payload.sub) return null;
    return { uid: payload.sub, email: payload.email || null };
  } catch {
    return null;
  }
}

async function requireAuth(request) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  return verifyFirebaseToken(auth.slice(7));
}

// ---- App-compatible helpers -------------------------------------------------

// Exact replica of the app's hashSecret (src/lib/utils.ts) so PIN hashes
// written by the client at bootstrap verify identically here.
function hashSecret(s) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  const str = "nova::" + s;
  for (let i = 0; i < str.length; i++) {
    h1 ^= str.charCodeAt(i); h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ str.charCodeAt(i), 0x811c9dc5);
  }
  return "h$" + (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16);
}

const NW_FIREBASE_API_KEY = "AIzaSyCURYE7tb3y917eZm2kTlY2IflgpM7zECY";

function b64uEnc(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64uDec(str) {
  const s = atob(String(str).replace(/-/g, "+").replace(/_/g, "/"));
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
function concatBytes(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hmacSha256(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

// ---- Strong PIN verifier (PBKDF2 over the legacy FNV hash) -----------------
const PBK_ITER = 100000; // Workers WebCrypto caps PBKDF2 at 100k iterations
async function pbkdf2Hash(fnv) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(fnv), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: PBK_ITER, hash: "SHA-256" }, key, 256));
  return "pbk$" + PBK_ITER + "$" + b64uEnc(salt) + "$" + b64uEnc(bits);
}
async function pbkdf2Verify(fnv, stored) {
  try {
    const parts = String(stored).split("$");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(fnv), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: b64uDec(parts[2]), iterations: Number(parts[1]) || PBK_ITER, hash: "SHA-256" }, key, 256));
    const want = b64uDec(parts[3]);
    if (bits.length !== want.length) return false;
    let diff = 0; for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ want[i];
    return diff === 0;
  } catch { return false; }
}

// ---- Step-up verification (password re-entry for large transfers) ----------
async function getSecurity(db) {
  return await getSettingKey(db, "security", { stepUpThresholdBdt: 25000 });
}

// ---- Promotions -------------------------------------------------------------
async function getPromo(db) {
  const p = await getSettingKey(db, "promo", {});
  return {
    firstDepositBonusPct: p.firstDepositBonusPct == null ? 100 : Math.max(0, Number(p.firstDepositBonusPct) || 0),
    // Cap on the first-deposit bonus, in USDT equivalent (audit fix
    // 2026-12-21). Default 100; admin can change via promo settings
    // (firstDepositBonusCapUsdt), 0 means uncapped.
    firstDepositBonusCapUsdt: p.firstDepositBonusCapUsdt == null ? 100 : Math.max(0, Number(p.firstDepositBonusCapUsdt) || 0),
  };
}
async function stepUpGate(db, uid, amount) {
  const sec = await getSecurity(db);
  const th = Number(sec.stepUpThresholdBdt) || 0;
  if (!th || Number(amount) <= th) return null;
  const g = await db.prepare("SELECT * FROM step_up_grants WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1").bind(uid, new Date().toISOString()).first();
  if (!g) return { error: "step_up_required", stepUpRequired: true, threshold: th };
  await db.prepare("DELETE FROM step_up_grants WHERE id = ?").bind(g.id).run();
  return null;
}

// ---- Web Push (RFC 8291 aes128gcm + VAPID) ---------------------------------
async function deliverPush(jwk, vapidPublic, sub, payload) {
  const endpoint = sub.endpoint;
  const aud = new URL(endpoint).origin;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d, alg: "ES256", ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = b64uEnc(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64uEnc(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 43200, sub: "mailto:support@novawallet.pp.ua" })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(header + "." + claims)));
  const jwt = header + "." + claims + "." + b64uEnc(sig);
  const receiverPub = b64uDec(sub.p256dh);
  const authSecret = b64uDec(sub.auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const ephPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const receiverKey = await crypto.subtle.importKey("raw", receiverPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: receiverKey }, eph.privateKey, 256));
  const prk = await hmacSha256(authSecret, shared);
  const len16 = (n) => new Uint8Array([(n >> 8) & 255, n & 255]);
  const keyInfo = concatBytes([enc.encode("Content-Encoding: auth"), new Uint8Array([0]), enc.encode("P-256"), new Uint8Array([0]), len16(receiverPub.length), receiverPub, len16(ephPub.length), ephPub]);
  const ikm = await hmacSha256(prk, concatBytes([keyInfo, new Uint8Array([1])]));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk2 = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(prk2, concatBytes([enc.encode("Content-Encoding: aes128gcm"), new Uint8Array([0]), new Uint8Array([1])]))).slice(0, 16);
  const nonce = (await hmacSha256(prk2, concatBytes([enc.encode("Content-Encoding: nonce"), new Uint8Array([0]), new Uint8Array([1])]))).slice(0, 12);
  const plain = concatBytes([enc.encode(JSON.stringify(payload)), new Uint8Array([2])]);
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, plain));
  const rs = new Uint8Array(4); new DataView(rs.buffer).setUint32(0, 4096);
  const bodyBytes = concatBytes([salt, rs, new Uint8Array([ephPub.length]), ephPub, cipher]);
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 4000);
  try {
    const res = await fetch(endpoint, { method: "POST", signal: ctl.signal, headers: { "Content-Type": "application/octet-stream", "Content-Encoding": "aes128gcm", TTL: "86400", Authorization: "vapid t=" + jwt + ", k=" + vapidPublic }, body: bodyBytes });
    return res.status;
  } finally { clearTimeout(to); }
}
async function sendPushToUser(db, userId, title, body, link) {
  try {
    const privRow = await db.prepare("SELECT value FROM platform_settings WHERE key = 'push_private'").first();
    const pubRow = await db.prepare("SELECT value FROM platform_settings WHERE key = 'push'").first();
    if (!privRow || !pubRow) return;
    const jwk = JSON.parse(privRow.value);
    const vapidPublic = JSON.parse(pubRow.value).vapidPublic;
    if (!vapidPublic) return;
    const subs = await db.prepare("SELECT * FROM push_subscriptions WHERE user_id = ?").bind(userId).all();
    for (const sub of subs.results) {
      try {
        const status = await deliverPush(jwk, vapidPublic, sub, { title, body, link: link || "/" });
        if (status === 404 || status === 410) await db.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(sub.id).run();
      } catch { /* one bad subscription must not affect the others */ }
    }
  } catch { /* push never blocks the money path */ }
}

const nowISO = () => new Date().toISOString();
const rand = (n) => {
  const c = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let s = "";
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  for (let i = 0; i < n; i++) s += c[a[i] % c.length];
  return s;
};
const pubId = (prefix) => prefix + "-" + rand(8);
const badAmount = (n) => !(typeof n === "number" && isFinite(n) && n > 0);

// Duplicate-transaction guard (his rule): the same user cannot repeat the
// same type of transaction with the same amount within 10 minutes — an
// accidental double-submit lands here even if it slips past the client.
// A different amount always goes through. Timestamps are parsed in JS
// because rows mix ISO strings and SQLite CURRENT_TIMESTAMP values.
const DUP_ERR = "You already made this same transaction (same type and amount) within the last 10 minutes. Please wait 10 minutes, or use a different amount.";
async function recentDup(db, sql, binds) {
  try {
    const rows = await db.prepare(sql).bind(...binds).all();
    const now = Date.now();
    for (const r of rows.results) {
      const raw = String(r.created_at || "");
      const t = Date.parse(raw.includes("T") ? raw : raw.replace(" ", "T") + "Z");
      if (!isNaN(t) && now - t >= -60000 && now - t < 10 * 60000) return true;
    }
  } catch { /* the guard never blocks a transaction on its own failure */ }
  return false;
}
const dupTx = (db, uid, category, amount) => recentDup(db, "SELECT created_at FROM transactions WHERE user_id = ? AND category = ? AND ABS(amount) = ? AND status NOT IN ('cancelled', 'rejected') ORDER BY created_at DESC LIMIT 5", [uid, category, amount]);
const round2 = (n) => Math.round(n * 100) / 100;
const wholeTaka = (n) => typeof n === "number" && isFinite(n) && Number.isInteger(n) && n > 0;

// ---- Server-side crypto prices (audit fix 2026-12-21) ----------------------
// Trade/swap prices are NEVER taken from the client. The Worker fetches
// CoinGecko prices itself (same coin list as the app market) with a short
// in-memory cache; on fetch failure it serves a <10min-old cache or rejects
// the trade with a clean error.
const COIN_GECKO = {
  BTC: "bitcoin", ETH: "ethereum", USDT: "tether", USDC: "usd-coin", BNB: "binancecoin",
  SOL: "solana", XRP: "ripple", DOGE: "dogecoin", TRX: "tron", ADA: "cardano",
  LINK: "chainlink", AVAX: "avalanche-2", DOT: "polkadot", LTC: "litecoin",
  BCH: "bitcoin-cash", NEAR: "near", XLM: "stellar", UNI: "uniswap",
  ETC: "ethereum-classic", ATOM: "cosmos", HBAR: "hedera-hashgraph", APT: "aptos",
  SUI: "sui", ARB: "arbitrum", OP: "optimism", POL: "polygon-ecosystem-token",
  INJ: "injective-protocol", FIL: "filecoin", ICP: "internet-computer",
  TON: "the-open-network", PEPE: "pepe", SHIB: "shiba-inu",
};
let priceCache = { at: 0, prices: {} };
async function serverPrices() {
  if (Date.now() - priceCache.at < 60000 && Object.keys(priceCache.prices).length) return priceCache.prices;
  try {
    const ids = Object.values(COIN_GECKO).join(",");
    const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=" + ids + "&vs_currencies=usd");
    if (!res.ok) throw new Error("price http " + res.status);
    const j = await res.json();
    const prices = { USDT: 1 };
    for (const [sym, gid] of Object.entries(COIN_GECKO)) {
      const v = Number(j?.[gid]?.usd);
      if (v > 0) prices[sym] = v;
    }
    if (Object.keys(prices).length < 5) throw new Error("price payload empty");
    priceCache = { at: Date.now(), prices };
    return prices;
  } catch {
    if (Date.now() - priceCache.at < 10 * 60000 && Object.keys(priceCache.prices).length) return priceCache.prices;
    return null;
  }
}
const PRICE_ERR = "Live price unavailable right now — please try again in a moment.";

// Dhaka calendar day bounds (UTC ISO strings) for daily-limit accounting.
function dhakaDayBounds(offsetDays = 0) {
  const day = new Date(Date.now() + 6 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);
  const start = new Date(day + "T00:00:00+06:00").toISOString();
  return { day, start, end: new Date(Date.parse(start) + 86400e3).toISOString() };
}

// Level definitions (settings override defaults) for limit enforcement.
async function levelDef(db, level) {
  const defs = await getSettingKey(db, "levels", null);
  const list = Array.isArray(defs) && defs.length ? defs : LEVEL_DEFAULTS;
  return list.find((x) => Number(x.level) === Number(level)) || LEVEL_DEFAULTS[0];
}

// Daily/monthly outflow limit (send + cash out + payment), per level def.
async function outflowLimitError(db, uid, level, amount) {
  const def = await levelDef(db, level);
  const daily = Number(def?.dailyLimit) || 0;
  const monthly = Number(def?.monthlyLimit) || 0;
  if (!daily && !monthly) return null;
  const cats = "category IN ('send', 'cash_out', 'direct_withdraw') AND status IN ('completed', 'pending')";
  if (daily) {
    const b = dhakaDayBounds();
    const r = await db.prepare("SELECT COALESCE(SUM(ABS(amount)), 0) AS t FROM transactions WHERE user_id = ? AND " + cats + " AND created_at >= ? AND created_at < ?").bind(uid, b.start, b.end).first();
    if (Number(r?.t || 0) + amount > daily) return "Daily limit reached: Level " + level + " can send/cash out up to \u09F3" + daily.toLocaleString("en-US") + " per day (already used \u09F3" + Math.round(Number(r?.t || 0)).toLocaleString("en-US") + ").";
  }
  if (monthly) {
    const b = dhakaDayBounds();
    const mStart = new Date(b.day.slice(0, 8) + "01T00:00:00+06:00").toISOString();
    const r = await db.prepare("SELECT COALESCE(SUM(ABS(amount)), 0) AS t FROM transactions WHERE user_id = ? AND " + cats + " AND created_at >= ?").bind(uid, mStart).first();
    if (Number(r?.t || 0) + amount > monthly) return "Monthly limit reached: Level " + level + " can send/cash out up to \u09F3" + monthly.toLocaleString("en-US") + " per month.";
  }
  return null;
}

function emiCalc(principal, annualRatePct, months) {
  const r = annualRatePct / 100 / 12;
  if (r === 0) return { emi: principal / months, total: principal };
  const emi = (principal * r * Math.pow(1 + r, months)) / (Math.pow(1 + r, months) - 1);
  return { emi, total: emi * months };
}

async function getSettings(db) {
  const rows = await db.prepare("SELECT key, value FROM platform_settings").all();
  const m = {};
  for (const r of rows.results) { try { m[r.key] = JSON.parse(r.value); } catch { m[r.key] = {}; } }
  const out = {
    sendPct: m.fees?.send_pct ?? 0.5,
    cashoutPct: m.fees?.cashout_pct ?? 1.5,
    referralPct: m.referral?.commission_pct ?? 5,
    loanRatePct: m.loan?.rate_pct ?? 12,
    minLoan: m.loan?.min ?? 1000,
    maxLoan: m.loan?.max ?? 100000,
    loanLimit: m.loan?.limit ?? 100000,
    bdtPerUsd: m.rates?.bdt_per_usd ?? 121,
  };
  emailRateBdtPerUsd = out.bdtPerUsd;
  return out;
}

async function feeDiscount(db, level) {
  const row = await db.prepare("SELECT fee_discount_pct FROM account_levels WHERE level = ?").bind(level).first();
  return row ? Number(row.fee_discount_pct) : 0;
}

async function getUserRow(db, uid) {
  return db.prepare(
    `SELECT u.*, p.full_name, p.avatar_url FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.id = ?`
  ).bind(uid).first();
}

async function getWallet(db, uid) {
  return db.prepare("SELECT * FROM wallets WHERE user_id = ?").bind(uid).first();
}

// Returns a Map: currency -> { available, locked }
async function getBalances(db, walletId) {
  const rows = await db.prepare("SELECT currency, available, locked FROM wallet_balances WHERE wallet_id = ?").bind(walletId).all();
  const map = new Map();
  for (const r of rows.results) map.set(r.currency, { available: Number(r.available), locked: Number(r.locked) });
  return map;
}

const balOf = (map, cur) => map.get(cur)?.available ?? 0;
const lockedOf = (map, cur) => map.get(cur)?.locked ?? 0;

// Balance delta statement (upsert). The INSERT values are clamped at 0
// because D1/SQLite checks the proposed INSERT row against the CHECK
// constraints BEFORE taking the ON CONFLICT path — a raw negative delta
// fails even when the existing balance covers it. The UPDATE applies the
// real delta, and its result is still CHECK-enforced, so an overdraft
// aborts the whole batch. (Every debit path pre-checks the balance, so a
// negative delta never legitimately meets a missing row.)
function adjStmtRaw(db, walletId, currency, dAvail, dLocked = 0) {
  return db.prepare(
    `INSERT INTO wallet_balances (wallet_id, currency, available, locked) VALUES (?, ?, ?, ?)
     ON CONFLICT(wallet_id, currency) DO UPDATE SET available = available + ?, locked = locked + ?`
  ).bind(walletId, currency, dAvail, Math.max(dLocked, 0), dAvail, dLocked);
}

function adjStmt(db, walletId, currency, dAvail, dLocked = 0) {
  return db.prepare(
    `INSERT INTO wallet_balances (wallet_id, currency, available, locked) VALUES (?, ?, ?, ?)
     ON CONFLICT(wallet_id, currency) DO UPDATE SET available = available + ?, locked = locked + ?`
  ).bind(walletId, currency, Math.max(dAvail, 0), Math.max(dLocked, 0), dAvail, dLocked);
}

function ensureCurrencyStmt(db, symbol) {
  return db.prepare(
    "INSERT OR IGNORE INTO currencies (code, name, kind, decimals) VALUES (?, ?, 'crypto', 8)"
  ).bind(symbol, symbol);
}

// Builds a transaction insert statement; returns { stmt, pub } where pub is
// the public TXN id the app uses for display and deep links.
// The IP that made the request (Cloudflare sets CF-Connecting-IP).
function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() || "";
}

// Country of the request that created the account. Cloudflare supplies this
// from the connecting IP; it is captured once at bootstrap/registration and
// never overwritten by later sign-ins, which may happen from another country.
function requestCountry(request) {
  const raw = request.cf?.country || request.headers.get("CF-IPCountry") || "";
  const code = String(raw).trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || ["XX", "T1", "A1", "A2", "EU", "AP"].includes(code)) return null;
  return code;
}

function txStmt(db, t) {
  const pub = pubId("TXN");
  const id = crypto.randomUUID();
  const stmt = db.prepare(
    `INSERT INTO transactions (id, public_id, user_id, category, title, amount, fee, currency, status, note, counterparty, method, created_at, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, pub, t.userId, t.category, t.title, t.amount, t.fee ?? 0, t.currency ?? "BDT",
    t.status ?? "completed", t.note ?? null, t.counterparty ?? null, t.method ?? null, nowISO(), t.ip || null);
  return { stmt, pub, id };
}

const isoOf = (s) => (s && s.includes("T") ? s : (s || "").replace(" ", "T") + "Z");

// Maps D1 rows into the app's client shapes.
async function loadState(db, uid, lite = false) {
  const me = await getUserRow(db, uid);
  if (!me) return null;
  if (!me.nova_address) { try { me.nova_address = await genNovaAddress(db); await db.prepare("UPDATE users SET nova_address = ? WHERE id = ?").bind(me.nova_address, uid).run(); } catch { /* best effort */ } }
  const wallet = await getWallet(db, uid);
  const bals = wallet ? await getBalances(db, wallet.id) : new Map();
  const holdings = {};
  for (const [cur, b] of bals) {
    if (cur !== "BDT" && b.available > 0) holdings[cur] = b.available;
  }
  const names = new Map();
  const allUsers = await db.prepare("SELECT u.id AS id, p.full_name AS full_name FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id").all();
  for (const r of allUsers.results) names.set(r.id, r.full_name || "");
  const mapTx = (t) => ({
    id: t.public_id, userId: t.user_id, category: t.category, title: t.title,
    amount: Number(t.amount), fee: Number(t.fee), currency: t.currency, status: t.status,
    note: t.note && (t.note.startsWith("earn:") || t.note === "first_deposit_bonus" || t.note.startsWith("referral_bonus_")) ? undefined : (t.note || undefined), counterparty: t.counterparty ? (names.get(t.counterparty) || undefined) : undefined,
    method: t.method || undefined, ip: t.ip || undefined, createdAt: isoOf(t.created_at),
  });
  const txRows = await db.prepare("SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 200").bind(uid).all();
  const depRows = await db.prepare("SELECT * FROM deposits WHERE user_id = ? ORDER BY created_at DESC").bind(uid).all();
  const wdrRows = await db.prepare("SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC").bind(uid).all();
  const loanRows = await db.prepare("SELECT * FROM loans WHERE user_id = ? ORDER BY created_at DESC").bind(uid).all();
  const stkRows = await db.prepare("SELECT * FROM stakes WHERE user_id = ? ORDER BY created_at DESC").bind(uid).all();
  const kycRow = await db.prepare("SELECT status, doc_type, doc_number, created_at FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(uid).first();
  const wlRow = await db.prepare("SELECT id FROM card_wishlist WHERE user_id = ?").bind(uid).first();
  const prefRow = await db.prepare("SELECT tx_emails FROM user_email_prefs WHERE user_id = ?").bind(uid).first();
  const pmRows = await db.prepare("SELECT * FROM user_payment_methods WHERE user_id = ? ORDER BY created_at").bind(uid).all();
  let refStats = null;
  if (!lite) {
    const rcRow = await db.prepare("SELECT COUNT(*) AS c FROM referrals r JOIN users u ON u.id = r.referred_id WHERE r.referrer_id = ? AND u.status = 'active'").bind(uid).first();
    const rtRow = await db.prepare("SELECT COUNT(*) AS c FROM referrals WHERE referrer_id = ?").bind(uid).first();
    const reRow = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND category = 'referral' AND status = 'completed'").bind(uid).first();
    const hdRow = await db.prepare("SELECT id FROM deposits WHERE user_id = ? AND status = 'approved' LIMIT 1").bind(uid).first();
    const dtRow = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM deposits WHERE user_id = ? AND status = 'approved'").bind(uid).first();
    const rlRows = await db.prepare("SELECT r.referred_id AS rid, r.created_at AS cat, p.full_name AS name, us.username AS username FROM referrals r JOIN users us ON us.id = r.referred_id LEFT JOIN user_profiles p ON p.user_id = us.id WHERE r.referrer_id = ? ORDER BY r.created_at DESC LIMIT 50").bind(uid).all();
    const ldRows = await db.prepare("SELECT u.id AS uid, p.full_name AS name, u.username AS username, COUNT(r.id) AS cnt, COALESCE((SELECT SUM(t.amount) FROM transactions t WHERE t.user_id = u.id AND t.category = 'referral' AND t.status = 'completed'), 0) AS earned FROM users u JOIN referrals r ON r.referrer_id = u.id LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.role = 'user' GROUP BY u.id ORDER BY earned DESC, cnt DESC LIMIT 5").all();
    refStats = {
      count: Number(rcRow?.c || 0),
      total: Number(rtRow?.c || 0),
      earned: Number(reRow?.total || 0),
      hasDeposited: !!hdRow,
      depositTotal: Number(dtRow?.t || 0),
      list: rlRows.results.map((r) => ({ id: r.rid, name: r.name || "", username: r.username, createdAt: isoOf(r.cat) })),
      leaders: ldRows.results.map((r) => ({ id: r.uid, name: r.name || r.username || "", count: Number(r.cnt || 0), earnedBdt: Number(r.earned || 0) })),
    };
  }
  const state = {
    profile: {
      id: me.id, email: me.email, username: me.username, name: me.full_name || "",
      phone: me.phone || "", ...(me.avatar_url ? { photo: me.avatar_url } : {}),
      role: me.role, status: me.status, level: Number(me.level), referralCode: me.referral_code, emailVerified: Number(me.email_verified) === 1,
      novaAddress: me.nova_address || "",
      ...(me.registration_country ? { registrationCountry: me.registration_country } : {}),
      ...(me.app_bonus_at ? { appBonusAt: isoOf(me.app_bonus_at) } : {}),
      ...(me.admin_scope ? { adminScope: me.admin_scope } : {}),
      ...((await getSettingKey(db, "user_loan_limits", {}))[uid] != null ? { loanLimitOverride: Number((await getSettingKey(db, "user_loan_limits", {}))[uid]) } : {}),
      ...(refStats ? { referralCount: refStats.count, referralTotal: refStats.total, referralEarningsBdt: refStats.earned, hasDeposited: refStats.hasDeposited, depositTotalBdt: refStats.depositTotal } : {}),
      kyc: kycRow?.status ?? "unverified",
      cardWishlistJoined: !!wlRow,
      ...(kycRow ? { kycDocType: kycRow.doc_type, kycDocNumber: kycRow.doc_number, kycSubmittedAt: isoOf(kycRow.created_at) } : {}),
    },
    ...(refStats ? { myReferrals: refStats.list, referralLeaders: refStats.leaders } : {}),
    emailPrefs: { txEmails: !prefRow || Number(prefRow.tx_emails) !== 0 },
    payMethods: pmRows.results.map((m) => ({ id: m.id, type: m.type, label: m.label, detail: m.detail })),
    wallet: {
      userId: uid,
      available: balOf(bals, "BDT"),
      locked: lockedOf(bals, "BDT"),
      holdings,
    },
    transactions: txRows.results.map(mapTx),
    deposits: depRows.results.map((d) => ({
      id: d.id, userId: d.user_id, method: d.method, amount: Number(d.amount), trxId: d.provider_trx_id,
      receipt: d.receipt_url || undefined, status: d.status, createdAt: isoOf(d.created_at),
      methodId: d.method_id || undefined, kind: d.kind || undefined, verification: d.verification || undefined,
    })),
    withdrawals: wdrRows.results.map((w) => ({
      id: w.id, userId: w.user_id, method: w.method, amount: Number(w.amount), fee: Number(w.fee),
      destination: w.destination, status: w.status, createdAt: isoOf(w.created_at),
    })),
    loans: loanRows.results.map((l) => ({
      id: l.id, userId: l.user_id, amount: Number(l.principal), months: Number(l.months),
      ratePct: Number(l.rate_pct), emi: Number(l.emi), totalPayable: Number(l.total_payable),
      paid: Number(l.paid), status: l.status, createdAt: isoOf(l.created_at),
      ...(l.info ? JSON.parse(l.info) : {}),
      ...(l.processing_fee != null ? { processingFee: Number(l.processing_fee) } : {}),
      ...(l.fee_status ? { feeStatus: l.fee_status } : {}),
      ...(l.fee_method ? { feeMethod: l.fee_method } : {}),
      ...(l.fee_tx_ref ? { feeTxRef: l.fee_tx_ref } : {}),
      ...(l.auto_checks ? { autoChecks: parseAiJson(l.auto_checks) } : {}),
    })),
    stakes: stkRows.results.map((s) => ({
      id: s.id, userId: s.user_id, amount: Number(s.amount), apy: Number(s.apy),
      termDays: Number(s.term_days), startAt: isoOf(s.start_at), status: s.status,
    })),
  };
  if (!lite) {
    // Phase 3 slices: platform content, own support tickets, own level
    // requests and server-side notifications (broadcasts, admin alerts,
    // decision notices) — merged by the client store on every pull.
    state.content = await loadContent(db);
    state.tickets = await loadTickets(db, uid, "user");
    const sesRows = await db.prepare("SELECT * FROM user_sessions WHERE user_id = ? AND revoked = 0 ORDER BY created_at DESC LIMIT 10").bind(uid).all();
    state.sessions = sesRows.results.map((x) => ({ id: x.id, device: x.device || "", ip: x.ip || "", createdAt: isoOf(x.created_at), lastSeenAt: x.last_seen_at ? isoOf(x.last_seen_at) : null }));
    state.levelRequests = await loadLevelRequests(db, uid);
    state.notifications = await loadServerNotifications(db, uid);
  }
  return state;
}

async function loadDirectory(db, adminView = false) {
  const rows = await db.prepare(
    `SELECT u.id, u.email, u.username, u.phone, u.role, u.status, u.level, u.referral_code, u.nova_address, u.registration_country, u.admin_scope, u.created_at, u.pin_fail_count, u.pin_locked_until, p.full_name,
       (SELECT status FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_status,
       (SELECT doc_type FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_doc_type,
       (SELECT doc_number FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_doc_number,
       (SELECT created_at FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_created_at,
       (SELECT auto_checks FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_auto_checks
       FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id ORDER BY u.created_at ASC`
  ).all();
  // Non-admin directory is a public-ish roster only (audit fix): no email,
  // phone, referral code, KYC document data, PIN lock state or admin scope
  // of other users. Admins keep the full record for the panel.
  const loanLimits = adminView ? await getSettingKey(db, "user_loan_limits", {}) : {};
  return rows.results.map((u) => adminView ? ({
    id: u.id, email: u.email, username: u.username, name: u.full_name || "",
    phone: u.phone || "",
    role: u.role, status: u.status, level: Number(u.level), referralCode: u.referral_code, novaAddress: u.nova_address || "",
    ...(u.registration_country ? { registrationCountry: u.registration_country } : {}),
    ...(u.admin_scope ? { adminScope: u.admin_scope } : {}),
    ...(loanLimits[u.id] != null ? { loanLimitOverride: Number(loanLimits[u.id]) } : {}),
    pinFailCount: Number(u.pin_fail_count || 0), ...(u.pin_locked_until ? { pinLockedUntil: u.pin_locked_until } : {}),
    createdAt: isoOf(u.created_at),
    kyc: u.kyc_status || "unverified",
    ...(u.kyc_status ? { kycDocType: u.kyc_doc_type, kycDocNumber: u.kyc_doc_number, kycSubmittedAt: isoOf(u.kyc_created_at), ...(u.kyc_auto_checks ? { kycAutoChecks: parseAiJson(u.kyc_auto_checks) } : {}) } : {}),
  }) : ({
    id: u.id, username: u.username, name: u.full_name || "",
    role: u.role, status: u.status, level: Number(u.level), novaAddress: u.nova_address || "",
    createdAt: isoOf(u.created_at),
    kyc: u.kyc_status || "unverified",
  }));
}

async function loadOverview(db, lite = false, auth = null) {
  const users = await loadDirectory(db, true);
  const wallets = {}, transactions = [], deposits = [], withdrawals = [], loans = [], stakes = [];
  for (const u of users) {
    const st = await loadState(db, u.id, true);
    if (!st) continue;
    wallets[u.id] = st.wallet;
    transactions.push(...st.transactions);
    deposits.push(...st.deposits);
    withdrawals.push(...st.withdrawals);
    loans.push(...st.loans);
    stakes.push(...st.stakes);
  }
  if (lite) {
    // Loan applications embed the applicant's photo as a base64 data URL
    // (one real application is ~300 KB) — far too heavy for an action
    // response. The client keeps the copy it already has on screen (see
    // applyOverviewInto), so dropping it here loses nothing.
    for (const l of loans) for (const k of Object.keys(l)) { const v = l[k]; if (typeof v === "string" && v.length > 20000 && v.startsWith("data:")) delete l[k]; }
  }
  const byDate = (a, b) => (a.createdAt < b.createdAt ? 1 : -1);
  transactions.sort(byDate); deposits.sort(byDate); withdrawals.sort(byDate); loans.sort(byDate); stakes.sort(byDate);
  // Lite mode (action responses — approve/reject, adjust, trade, tx actions):
  // the panel only needs the money/user slices refreshed, so the heavy
  // extras (all ticket threads, content, crash list, email bodies) are left
  // out and transactions/audit are capped. The full GET overview keeps
  // everything. Absent keys are dropped by JSON and the client applies
  // overview slices only when present.
  const errRows = lite ? { results: [] } : await db.prepare("SELECT * FROM client_errors ORDER BY created_at DESC LIMIT 50").all();
  const auditRows = await db.prepare("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT " + (lite ? 30 : 100)).all();
  const emailRows = lite ? { results: [] } : await db.prepare("SELECT * FROM email_log ORDER BY id DESC LIMIT 50").all();
  return {
    users, wallets, transactions: lite ? transactions.slice(0, 200) : transactions, deposits, withdrawals, loans, stakes,
    tickets: lite ? undefined : await loadTickets(db, null, "admin", auth),
    levelRequests: await loadLevelRequests(db, null),
    content: lite ? undefined : await loadContent(db),
    errors: lite ? undefined : errRows.results.map((e) => ({ id: e.id, userId: e.user_id, message: e.message, url: e.url, createdAt: isoOf(e.created_at) })),
    audit: auditRows.results.map((a) => ({ id: String(a.id), actor: a.actor, action: a.action, detail: a.detail, createdAt: isoOf(a.created_at) })),
    emailLog: lite ? undefined : emailRows.results.map((e) => ({ id: e.id, to: e.to_email, kind: e.kind, subject: e.subject, status: e.status, error: e.error || undefined, createdAt: new Date(Number(e.created_at)).toISOString() })),
    wishlist: (await db.prepare("SELECT w.id AS id, w.user_id AS user_id, w.created_at AS created_at, u.email AS email, u.username AS username, p.full_name AS full_name FROM card_wishlist w JOIN users u ON u.id = w.user_id LEFT JOIN user_profiles p ON p.user_id = u.id ORDER BY w.created_at DESC LIMIT 200").all()).results.map((r) => ({ id: r.id, userId: r.user_id, name: r.full_name || "", email: r.email, username: r.username, createdAt: isoOf(r.created_at) })),
    cannedReplies: (await getSettingKey(db, "canned_replies", null)) || DEFAULT_CANNED,
  };
}

// ---- Identity endpoints -----------------------------------------------------

async function ensureSession(db, request, auth, body) {
  const sid = body.sessionId ? String(body.sessionId) : "";
  if (sid) {
    const row = await db.prepare("SELECT * FROM user_sessions WHERE id = ? AND user_id = ?").bind(sid, auth.uid).first();
    if (row && !row.revoked) {
      try { await db.prepare("UPDATE user_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?").bind(sid).run(); } catch { /* ignore */ }
      return sid;
    }
  }
  const id = pubId("SES");
  const device = String(body.deviceLabel || request.headers.get("User-Agent") || "").slice(0, 120);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  try { await db.prepare("INSERT INTO user_sessions (id, user_id, device, ip, last_seen_at, expires_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, ?)").bind(id, auth.uid, device, ip, new Date(Date.now() + 30 * 86400000).toISOString()).run(); } catch { /* ignore */ }
  return id;
}

const NOVA_ADDR_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
async function genNovaAddress(db) {
  for (let i = 0; i < 8; i++) {
    const bytes = new Uint8Array(24); crypto.getRandomValues(bytes);
    let a = "NW"; for (const b of bytes) a += NOVA_ADDR_CHARS[b % NOVA_ADDR_CHARS.length];
    const taken = await db.prepare("SELECT id FROM users WHERE nova_address = ?").bind(a).first();
    if (!taken) return a;
  }
  return "NW" + crypto.randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 24).toUpperCase();
}
// Public: is a username free? Used by the registration form for live feedback.
async function handleUsernameCheck(request, env, body) {
  const u = String(body.username || "").trim().toLowerCase();
  if (!/^[a-z0-9_]{3,24}$/.test(u)) return json(request, { ok: true, available: false, valid: false });
  const row = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(u).first();
  return json(request, { ok: true, available: !row, valid: true });
}

async function handleBootstrap(request, env, auth) {
  const db = env.DB;
  let body = {};
  try { body = await request.json(); } catch { /* empty body */ }
  const existing = await getUserRow(db, auth.uid);
  if (existing) {
    // Self-heal: a phone supplied at registration / sign-in that never
    // landed in D1 (or changed on this device) is written through, so the
    // profile and the admin's user list show the real number.
    const ph = body.phone ? String(body.phone).trim() : "";
    if (ph && ph !== (existing.phone || "")) {
      try { await db.prepare("UPDATE users SET phone = ? WHERE id = ?").bind(ph, auth.uid).run(); } catch { /* best effort */ }
    }
    if (!existing.pin_hash_v2 && body.pinHash) {
      try { await db.prepare("UPDATE users SET pin_hash_v2 = ? WHERE id = ?").bind(await pbkdf2Hash(String(body.pinHash)), auth.uid).run(); } catch { /* best effort */ }
    }
    if (!existing.nova_address) {
      try { await db.prepare("UPDATE users SET nova_address = ? WHERE id = ?").bind(await genNovaAddress(db), auth.uid).run(); } catch { /* best effort */ }
    }
    // New-sign-in alert: a fresh session for an account that already has
    // sessions means a new device/browser — email the owner (max once/day).
    try {
      const sid = body.sessionId ? String(body.sessionId) : "";
      let fresh = true;
      if (sid) { const sr = await db.prepare("SELECT revoked FROM user_sessions WHERE id = ? AND user_id = ?").bind(sid, auth.uid).first(); if (sr && !sr.revoked) fresh = false; }
      if (fresh) {
        const prior = await db.prepare("SELECT COUNT(*) AS c FROM user_sessions WHERE user_id = ?").bind(auth.uid).first();
        if (prior && Number(prior.c) > 0) {
          const last = await db.prepare("SELECT created_at FROM email_log WHERE user_id = ? AND kind = 'security' AND subject LIKE 'New sign-in%' ORDER BY created_at DESC LIMIT 1").bind(auth.uid).first();
          if (!last || Date.now() - Number(last.created_at) > 86400000) {
            const device = String(body.deviceLabel || request.headers.get("User-Agent") || "Unknown device").slice(0, 120);
            await sendUserEmail(env, db, auth.uid, "security", "New sign-in to your NovaWallet account", "New sign-in alert", ["Your NovaWallet account was just signed in on a new session.", "Device: " + device, "IP address: " + (clientIp(request) || "unknown"), "Time: " + new Date().toUTCString(), "If this was not you, change your password immediately and contact support@novawallet.pp.ua."]);
          }
        }
      }
    } catch { /* alert is best effort */ }
    const sessionId = await ensureSession(db, request, auth, body);
    return json(request, {
      ok: true,
      created: false,
      sessionId,
      user: { id: existing.id, email: existing.email, username: existing.username, role: existing.role },
    });
  }
  if (await featureOff(db, "registration")) {
    return json(request, { error: "New registrations are temporarily closed. Please try again later." }, 403);
  }
  // Bot check — active only once a Turnstile secret is configured.
  if (env.TURNSTILE_SECRET) {
    const tok = String(body.turnstileToken || "");
    let passed = false;
    if (tok) {
      try {
        const vr = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ secret: env.TURNSTILE_SECRET, response: tok }) });
        const vj = await vr.json();
        passed = !!vj.success;
      } catch { passed = false; }
    }
    if (!passed) return json(request, { error: "Bot check failed. Please retry." }, 403);
  }
  const username = String(body.username || "").trim().toLowerCase();
  const fullName = String(body.fullName || "").trim();
  const pinHash = String(body.pinHash || "");
  const phone = body.phone ? String(body.phone).trim() : null;
  if (!username || !fullName || !pinHash) {
    return json(request, { error: "username, fullName and pinHash are required" }, 400);
  }
  const nameTaken = await db.prepare("SELECT id FROM users WHERE username = ?").bind(username).first();
  if (nameTaken) return json(request, { error: "That username is already taken \u2014 please choose another." }, 400);
  const novaAddress = await genNovaAddress(db);
  const email = auth.email || String(body.email || "");
  const referralCode = "NW" + auth.uid.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase();
  let referrerId = null;
  if (body.referralCode) {
    const ref = await db.prepare("SELECT id FROM users WHERE referral_code = ?").bind(String(body.referralCode).trim().toUpperCase()).first();
    if (ref && ref.id !== auth.uid) referrerId = ref.id;
  }
  // RULE (2026-11-24, owner's order): account creation REQUIRES a valid
  // email-verification grant from the /v1/verify-email OTP flow. A bare
  // Firebase sign-up can never mint a NovaWallet account. Roles are never
  // set here either — role lives only in D1 (default 'user') and changes
  // only through a full-scope admin (handleAdminSetRole).
  let grantOk = false;
  if (body.verifyGrant) {
    try {
      const vr = await db.prepare("SELECT grant_hash, grant_expires FROM email_verifications WHERE email = ?").bind(email).first();
      if (vr?.grant_hash && Number(vr.grant_expires) > Date.now() && (await sha256Hex(String(body.verifyGrant))) === vr.grant_hash) grantOk = true;
    } catch { grantOk = false; }
  }
  if (!grantOk) return json(request, { error: "email_verification_required", detail: "Verify your email with the code we sent before creating your account." }, 403);
  const emailVerified = 1;
  try { await db.prepare("DELETE FROM email_verifications WHERE email = ?").bind(email).run(); } catch { /* grant consumed */ }
  const registrationCountry = requestCountry(request);
  const walletId = crypto.randomUUID();
  const stmts = [
    db.prepare(
      "INSERT INTO users (id, email, phone, username, pin_hash, pin_hash_v2, referral_code, referred_by, email_verified, nova_address, registration_country) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(auth.uid, email, phone, username, pinHash, await pbkdf2Hash(pinHash), referralCode, referrerId, emailVerified, novaAddress, registrationCountry),
    db.prepare("INSERT INTO user_profiles (user_id, full_name) VALUES (?, ?)").bind(auth.uid, fullName),
    db.prepare("INSERT INTO wallets (id, user_id) VALUES (?, ?)").bind(walletId, auth.uid),
    db.prepare("INSERT INTO wallet_balances (wallet_id, currency, available, locked) VALUES (?, 'BDT', 0, 0)").bind(walletId),
  ];
  if (referrerId) {
    stmts.push(db.prepare("INSERT OR IGNORE INTO referrals (id, referrer_id, referred_id) VALUES (?, ?, ?)").bind(crypto.randomUUID(), referrerId, auth.uid));
  }
  try {
    await db.batch(stmts);
  } catch (e) {
    return json(request, { error: "bootstrap_failed", detail: String(e?.message || e) }, 500);
  }
  if (referrerId) {
    const cnt = await countActiveReferrals(db, referrerId);
    await notifyServer(db, referrerId, "referral", "\u{1F389} New referral", fullName + " joined NovaWallet with your referral code. You now have " + cnt + " active referral" + (cnt === 1 ? "" : "s") + ".", "/level");
    if (cnt >= 50) await maybeAutoLevel2(db, env, referrerId, "referrals");
  }
  const sessionId = await ensureSession(db, request, auth, body);
  await sendUserEmail(env, db, auth.uid, "account", "Welcome to NovaWallet", "Welcome to NovaWallet", ["Hello " + fullName + ", your NovaWallet account is ready.", "You can add money, send and receive payments, trade crypto and more — all from the app. If you ever need help, write to support@novawallet.pp.ua."]);
  return json(request, { ok: true, created: true, sessionId, user: { id: auth.uid, email, username, role: "user" } });
}

async function handleMe(request, env, auth) {
  const db = env.DB;
  const row = await getUserRow(db, auth.uid);
  if (!row) return json(request, { error: "profile_not_bootstrapped" }, 404);
  const wallet = await getWallet(db, auth.uid);
  return json(request, {
    user: {
      id: row.id, email: row.email, username: row.username, fullName: row.full_name,
      phone: row.phone, role: row.role, status: row.status, level: row.level,
      referralCode: row.referral_code, novaAddress: row.nova_address || "", registrationCountry: row.registration_country || "", emailVerified: Number(row.email_verified) === 1,
      walletId: wallet ? wallet.id : null,
    },
  });
}

// ---- Shared money logic (returns { error } or { stmts, ... }) ---------------

async function checkPin(db, uid, pin) {
  const row = await db.prepare("SELECT pin_hash, pin_hash_v2, pin_fail_count, pin_locked_until FROM users WHERE id = ?").bind(uid).first();
  if (!row) return "Account not found.";
  if (row.pin_locked_until && new Date(row.pin_locked_until).getTime() > Date.now()) {
    const mins = Math.max(1, Math.ceil((new Date(row.pin_locked_until).getTime() - Date.now()) / 60000));
    return "Too many wrong PIN attempts. PIN entry is locked for " + mins + " more minute" + (mins === 1 ? "" : "s") + ".";
  }
  const fnv = hashSecret(String(pin || ""));
  let ok;
  if (row.pin_hash_v2) ok = await pbkdf2Verify(fnv, row.pin_hash_v2);
  else ok = row.pin_hash === fnv;
  if (ok) {
    const fix = [];
    if (Number(row.pin_fail_count) > 0 || row.pin_locked_until) fix.push(db.prepare("UPDATE users SET pin_fail_count = 0, pin_locked_until = NULL WHERE id = ?").bind(uid));
    if (!row.pin_hash_v2) { try { fix.push(db.prepare("UPDATE users SET pin_hash_v2 = ? WHERE id = ?").bind(await pbkdf2Hash(fnv), uid)); } catch { /* ignore */ } }
    if (fix.length) { try { await db.batch(fix); } catch { /* best effort */ } }
    return null;
  }
  const fails = Number(row.pin_fail_count || 0) + 1;
  if (fails >= 5) {
    try { await db.prepare("UPDATE users SET pin_fail_count = 0, pin_locked_until = ? WHERE id = ?").bind(new Date(Date.now() + 5 * 60000).toISOString(), uid).run(); } catch { /* ignore */ }
    return "Too many wrong PIN attempts. PIN entry is locked for 5 minutes.";
  }
  try { await db.prepare("UPDATE users SET pin_fail_count = ? WHERE id = ?").bind(fails, uid).run(); } catch { /* ignore */ }
  return "Incorrect transaction PIN.";
}

async function buyLogic(db, uid, symbol, amount, priceUsd, ip) {
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  const wallet = await getWallet(db, uid);
  if (!wallet) return { error: "Wallet not found." };
  const bals = await getBalances(db, wallet.id);
  const avail = balOf(bals, "BDT");
  const stmts = [ensureCurrencyStmt(db, symbol)];
  if (symbol === "USDT") {
    if (amount > avail) return { error: "Insufficient BDT balance." };
    const coins = amount / rate;
    stmts.push(adjStmt(db, wallet.id, "BDT", -amount));
    stmts.push(adjStmt(db, wallet.id, "USDT", coins));
    const t = txStmt(db, { userId: uid, category: "crypto_buy", title: "Bought USDT", amount, currency: "USDT", note: coins.toFixed(2) + " USDT @ 1.00 USDT", ip });
    stmts.push(t.stmt);
    return { stmts };
  }
  const heldUsdt = balOf(bals, "USDT");
  const shortfall = Math.max(0, amount - heldUsdt);
  if (shortfall * rate > avail) return { error: "Insufficient balance. Add money first." };
  const coins = amount / priceUsd;
  stmts.push(adjStmt(db, wallet.id, "USDT", -Math.min(amount, heldUsdt)));
  if (shortfall > 0) stmts.push(adjStmt(db, wallet.id, "BDT", -Math.round(shortfall * rate)));
  stmts.push(adjStmt(db, wallet.id, symbol, coins));
  const t = txStmt(db, { userId: uid, category: "crypto_buy", title: "Bought " + symbol, amount: Math.round(amount * rate), currency: symbol, note: coins.toFixed(6) + " " + symbol + " @ " + priceUsd + " USDT", ip });
  stmts.push(t.stmt);
  return { stmts };
}

async function sellLogic(db, uid, symbol, coinAmount, priceUsd, ip) {
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  const wallet = await getWallet(db, uid);
  if (!wallet) return { error: "Wallet not found." };
  const bals = await getBalances(db, wallet.id);
  if (coinAmount > balOf(bals, symbol)) return { error: "Insufficient " + symbol + " balance." };
  const stmts = [ensureCurrencyStmt(db, symbol)];
  if (symbol === "USDT") {
    const bdt = coinAmount * rate;
    stmts.push(adjStmt(db, wallet.id, "USDT", -coinAmount));
    stmts.push(adjStmt(db, wallet.id, "BDT", bdt));
    const t = txStmt(db, { userId: uid, category: "crypto_sell", title: "Sold USDT", amount: Math.round(bdt), currency: "USDT", note: coinAmount + " USDT @ 1.00 USDT", ip });
    stmts.push(t.stmt);
    return { stmts };
  }
  const usdt = coinAmount * priceUsd;
  stmts.push(adjStmt(db, wallet.id, symbol, -coinAmount));
  stmts.push(adjStmt(db, wallet.id, "USDT", usdt));
  const t = txStmt(db, { userId: uid, category: "crypto_sell", title: "Sold " + symbol, amount: Math.round(usdt * rate), currency: symbol, note: coinAmount + " " + symbol + " @ " + priceUsd + " USDT", ip });
  stmts.push(t.stmt);
  return { stmts };
}

// ---- Money endpoints ----------------------------------------------------------

// Account-status gate: a frozen wallet cannot move or commit money; a
// suspended account cannot transact at all (money-in included).
async function statusGate(db, uid, opts = {}) {
  const u = await getUserRow(db, uid);
  if (!u) return "Account not found.";
  if (u.status === "suspended") return "Your account is suspended. Contact support.";
  if (u.status === "frozen" && !opts.moneyIn) return "Your wallet is frozen. Contact support.";
  return null;
}

async function handleSend(request, env, auth, body) {
  const db = env.DB;
  const { toUserId, amount, note } = body;
  if (!wholeTaka(amount)) return json(request, { error: "Enter a valid amount in whole taka." }, 400);
  if (amount < 10) return json(request, { error: "Minimum send amount is \u09F310." }, 400);
  if (!toUserId || toUserId === auth.uid) return json(request, { error: "You cannot send money to yourself." }, 400);
  if (await dupTx(db, auth.uid, "send", amount)) return json(request, { error: DUP_ERR, code: "duplicate_recent" }, 400);
  const sender = await getUserRow(db, auth.uid);
  if (!sender) return json(request, { error: "Account not found." }, 404);
  if (sender.status === "frozen") return json(request, { error: "Your wallet is frozen." }, 400);
  if (sender.status === "suspended") return json(request, { error: "Your account is suspended." }, 400);
  const recipient = await getUserRow(db, toUserId);
  if (!recipient) return json(request, { error: "Recipient not found." }, 404);
  if (Number(recipient.level) < 2) return json(request, { error: "This account can't receive money yet \u2014 the receiving account must be Level 2 or higher." }, 400);
  const limitErr = await outflowLimitError(db, auth.uid, Number(sender.level), amount);
  if (limitErr) return json(request, { error: limitErr }, 400);
  const settings = await getSettings(db);
  const disc = await feeDiscount(db, Number(sender.level));
  const fee = Math.max(1, round2(amount * (settings.sendPct * (1 - disc / 100)) / 100));
  const sw = await getWallet(db, auth.uid);
  const rw = await getWallet(db, toUserId);
  if (!sw || !rw) return json(request, { error: "Wallet not found." }, 404);
  const sBals = await getBalances(db, sw.id);
  if (amount + fee > balOf(sBals, "BDT")) return json(request, { error: "Insufficient balance (amount + fee exceeds available balance)." }, 400);
  const sendTx = txStmt(db, { userId: auth.uid, category: "send", title: "Sent to " + (recipient.full_name || recipient.username), amount, fee, note: note || undefined, counterparty: toUserId, ip: clientIp(request) });
  const recvTx = txStmt(db, { userId: toUserId, category: "receive", title: "Received from " + (sender.full_name || sender.username), amount, fee: 0, counterparty: auth.uid, ip: clientIp(request) });
  try {
    await db.batch([
      adjStmt(db, sw.id, "BDT", -(amount + fee)),
      adjStmt(db, rw.id, "BDT", amount),
      sendTx.stmt, recvTx.stmt,
      db.prepare("INSERT INTO transfers (id, transaction_id, from_user, to_user, amount, fee) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), sendTx.id, auth.uid, toUserId, amount, fee),
    ]);
  } catch (e) {
    return json(request, { error: "Send failed: " + String(e?.message || e) }, 500);
  }
  const state = await loadState(db, auth.uid);
  await notifyServer(db, toUserId, "tx", "💰 Money received", (sender.full_name || sender.username) + " sent you ৳" + Number(amount).toLocaleString("en-US") + (note ? " — " + note : ""), "/transactions?tx=" + recvTx.pub);
  await sendUserEmail(env, db, toUserId, "tx", "You received " + fmtTk(amount) + " from " + (sender.full_name || sender.username), "Money received", [(sender.full_name || sender.username) + " sent you " + fmtTk(amount) + (note ? " — \u201C" + note + "\u201D" : "") + ". The amount is available in your wallet now."], fmtTk(amount));
  await sendUserEmail(env, db, auth.uid, "tx", "You sent " + fmtTk(amount) + " to " + (recipient.full_name || recipient.username), "Money sent", ["You sent " + fmtTk(amount) + " to " + (recipient.full_name || recipient.username) + ". Fee: " + fmtTk(fee) + ". Transaction ID: " + sendTx.pub + "."], fmtTk(amount));
  return json(request, {
    ok: true, state,
    tx: { id: sendTx.pub, userId: auth.uid, category: "send", title: "Sent to " + (recipient.full_name || recipient.username), amount, fee, currency: "BDT", status: "completed", note: note || undefined, counterparty: recipient.full_name || recipient.username, createdAt: nowISO() },
  });
}

async function handleDeposit(request, env, auth, body) {
  const db = env.DB;
  if (await featureOff(db, "deposits")) return json(request, { error: "Deposits are temporarily unavailable. Please try again later." }, 403);
  const sgd = await statusGate(db, auth.uid, { moneyIn: true });
  if (sgd) return json(request, { error: sgd }, 400);
  const amount = body.amount;
  // Method/TrxID are canonicalized server-side so the same payment cannot
  // be resubmitted with different casing/spacing to dodge the UNIQUE guard.
  const method = String(body.method || "").trim().replace(/\s+/g, " ").slice(0, 60);
  const trxId = String(body.trxId || "").trim().toUpperCase().replace(/\s+/g, "").slice(0, 64);
  if (!wholeTaka(amount)) return json(request, { error: "Enter a valid amount in whole taka." }, 400);
  const depSettings = await getSettings(db);
  if (amount < Math.round(10 * depSettings.bdtPerUsd)) return json(request, { error: "Minimum deposit is 10.00 USDT." }, 400);
  if (amount > 10000 * depSettings.bdtPerUsd) return json(request, { error: "Maximum deposit is 10,000 USDT per transaction." }, 400);
  if (!method || !trxId) return json(request, { error: "Method and transaction ID are required." }, 400);
  const receipt = typeof body.receipt === "string" && body.receipt.startsWith("data:image/") && body.receipt.length <= 900000 ? body.receipt : null;
  if (await recentDup(db, "SELECT created_at FROM deposits WHERE user_id = ? AND amount = ? AND status IN ('pending', 'approved') ORDER BY created_at DESC LIMIT 5", [auth.uid, amount])) return json(request, { error: DUP_ERR, code: "duplicate_recent" }, 400);
  const id = pubId("DEP");
  const t = txStmt(db, { userId: auth.uid, category: "add_money", title: "Add Money via " + method, amount, status: "pending", method, ip: clientIp(request) });
  try {
    await db.batch([
      db.prepare("INSERT INTO deposits (id, user_id, method, amount, provider_trx_id, receipt_url, status, method_id, kind, verification, created_at, ip) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)")
        .bind(id, auth.uid, method, amount, trxId, receipt, body.methodId ? String(body.methodId).slice(0, 40) : null, ["binance", "crypto", "bank", "mfs"].includes(body.kind) ? body.kind : null, null, nowISO(), clientIp(request)),
      t.stmt,
    ]);
  } catch (e) {
    if (String(e?.message || e).includes("UNIQUE")) return json(request, { error: "This transaction ID has already been submitted." }, 400);
    return json(request, { error: "Deposit failed: " + String(e?.message || e) }, 500);
  }
  await notifyAdminsServer(db, "deposit", "💰 New deposit request", "A deposit of " + amount + " via " + method + " is waiting for review.", "/admin?tab=deposits");
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleWithdraw(request, env, auth, body) {
  const db = env.DB;
  if (await featureOff(db, "withdrawals")) return json(request, { error: "Withdrawals are temporarily unavailable. Please try again later." }, 403);
  const { method, amount, destination, pin } = body;
  if (!wholeTaka(amount)) return json(request, { error: "Enter a valid amount in whole taka." }, 400);
  if (amount < 50) return json(request, { error: "Minimum cash out amount is \u09F350." }, 400);
  const pinErr = await checkPin(db, auth.uid, pin);
  if (pinErr) return json(request, { error: pinErr }, 400);
  const suErr = await stepUpGate(db, auth.uid, amount);
  if (suErr) return json(request, suErr, 403);
  if (await dupTx(db, auth.uid, "cash_out", amount)) return json(request, { error: DUP_ERR, code: "duplicate_recent" }, 400);
  const me = await getUserRow(db, auth.uid);
  if (!me) return json(request, { error: "Account not found." }, 404);
  if (me.status === "frozen") return json(request, { error: "Your wallet is frozen. Contact support." }, 400);
  if (me.status === "suspended") return json(request, { error: "Your account is suspended. Contact support." }, 400);
  if (Number(me.level) < 2) return json(request, { error: "Cash out needs a Level 2 account. Reach 82.64 USDT in total deposits or refer 50 friends to unlock Level 2.", code: "level_required" }, 400);
  const limitErr = await outflowLimitError(db, auth.uid, Number(me.level), amount);
  if (limitErr) return json(request, { error: limitErr }, 400);
  const settings = await getSettings(db);
  const disc = await feeDiscount(db, Number(me.level));
  const fee = Math.max(1, Math.round(amount * (settings.cashoutPct * (1 - disc / 100)) / 100));
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const bals = await getBalances(db, wallet.id);
  if (amount > balOf(bals, "BDT")) return json(request, { error: "Insufficient available balance." }, 400);
  const id = pubId("WDR");
  const t = txStmt(db, { userId: auth.uid, category: "cash_out", title: "Cash Out to " + method, amount, fee, status: "pending", method, ip: clientIp(request) });
  try {
    await db.batch([
      adjStmt(db, wallet.id, "BDT", -amount, amount),
      db.prepare("INSERT INTO withdrawals (id, user_id, method, amount, fee, destination, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)").bind(id, auth.uid, method, amount, fee, destination, nowISO()),
      t.stmt,
    ]);
  } catch (e) {
    return json(request, { error: "Cash out failed: " + String(e?.message || e) }, 500);
  }
  await notifyAdminsServer(db, "withdraw", "🏧 New cash out request", "A cash out of " + amount + " to " + method + " is waiting for review.", "/admin?tab=withdrawals");
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleDirectWithdraw(request, env, auth, body) {
  const db = env.DB;
  if (await featureOff(db, "withdrawals")) return json(request, { error: "Withdrawals are temporarily unavailable. Please try again later." }, 403);
  const { method, amount, destination } = body;
  if (!wholeTaka(amount)) return json(request, { error: "Enter a valid amount in whole taka." }, 400);
  if (amount < 50) return json(request, { error: "Minimum payment amount is \u09F350." }, 400);
  const me = await getUserRow(db, auth.uid);
  if (!me) return json(request, { error: "Account not found." }, 404);
  if (Number(me.level) < 2) return json(request, { error: "Payment needs a Level 2 account. Reach 82.64 USDT in total deposits or refer 50 friends to unlock Level 2.", code: "level_required" }, 400);
  if (me.status === "frozen") return json(request, { error: "Your wallet is frozen. Contact support." }, 400);
  if (me.status === "suspended") return json(request, { error: "Your account is suspended. Contact support." }, 400);
  const suErr = await stepUpGate(db, auth.uid, amount);
  if (suErr) return json(request, suErr, 403);
  if (await dupTx(db, auth.uid, "direct_withdraw", amount)) return json(request, { error: DUP_ERR, code: "duplicate_recent" }, 400);
  const limitErr = await outflowLimitError(db, auth.uid, Number(me.level), amount);
  if (limitErr) return json(request, { error: limitErr }, 400);
  const settings = await getSettings(db);
  const disc = await feeDiscount(db, Number(me.level));
  const fee = Math.max(1, Math.round(amount * (settings.cashoutPct * (1 - disc / 100)) / 100));
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const bals = await getBalances(db, wallet.id);
  if (amount > balOf(bals, "BDT")) return json(request, { error: "Insufficient available balance." }, 400);
  const id = pubId("WDR");
  const t = txStmt(db, { userId: auth.uid, category: "direct_withdraw", title: "Payment to " + method, amount, fee, status: "completed", method, note: "Instant payment — no admin review", ip: clientIp(request) });
  try {
    await db.batch([
      adjStmt(db, wallet.id, "BDT", -amount),
      db.prepare("INSERT INTO withdrawals (id, user_id, method, amount, fee, destination, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'completed', ?)").bind(id, auth.uid, method, amount, fee, destination, nowISO()),
      t.stmt,
    ]);
  } catch (e) {
    return json(request, { error: "Direct withdraw failed: " + String(e?.message || e) }, 500);
  }
  await sendUserEmail(env, db, auth.uid, "tx", "Withdrawal completed — " + fmtTk(amount), "Withdrawal completed", ["Your direct withdrawal of " + fmtTk(amount) + " to " + destination + " has been completed. Fee: " + fmtTk(fee) + "."], fmtTk(amount));
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleTrade(request, env, auth, body, side) {
  const db = env.DB;
  if (auth.role !== "admin" && await featureOff(db, "trading")) return json(request, { error: "Trading is temporarily unavailable. Please try again later." }, 403);
  const symbol = String(body.symbol || "").trim().toUpperCase();
  if (!COIN_GECKO[symbol]) return json(request, { error: "This coin is not available for trading." }, 400);
  // Price comes from the server's own market fetch, never from the client.
  const prices = await serverPrices();
  const priceUsd = symbol === "USDT" ? 1 : prices?.[symbol];
  if (!(priceUsd > 0)) return json(request, { error: PRICE_ERR }, 503);
  const forUser = body.forUserId && body.forUserId !== auth.uid ? String(body.forUserId) : null;
  if (forUser && !scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const target = forUser || auth.uid;
  if (forUser) {
    const tu = await getUserRow(db, target);
    if (!tu) return json(request, { error: "User not found." }, 404);
    if (tu.status === "suspended" || tu.status === "frozen") return json(request, { error: "This account is " + tu.status + " — trading is blocked." }, 400);
  }
  if (target === auth.uid) {
    // Duplicate guard, compared on the BDT value the trade will record.
    if (side === "buy" && !badAmount(body.amount)) {
      const rate = (await getSettings(db)).bdtPerUsd;
      const exp = symbol === "USDT" ? body.amount : Math.round(body.amount * rate);
      if (await dupTx(db, auth.uid, "crypto_buy", exp)) return json(request, { error: DUP_ERR, code: "duplicate_recent" }, 400);
    }
    if (side === "sell" && !badAmount(body.coinAmount)) {
      const rate = (await getSettings(db)).bdtPerUsd;
      const exp = symbol === "USDT" ? Math.round(body.coinAmount * rate) : Math.round(body.coinAmount * priceUsd * rate);
      if (await dupTx(db, auth.uid, "crypto_sell", exp)) return json(request, { error: DUP_ERR, code: "duplicate_recent" }, 400);
    }
  }
  if (target === auth.uid) { const sg = await statusGate(db, auth.uid); if (sg) return json(request, { error: sg }, 400); }
  let r;
  if (side === "buy") {
    if (badAmount(body.amount)) return json(request, { error: "Enter a valid amount." }, 400);
    r = await buyLogic(db, target, symbol, body.amount, priceUsd, clientIp(request));
  } else {
    if (badAmount(body.coinAmount)) return json(request, { error: "Enter a valid amount." }, 400);
    r = await sellLogic(db, target, symbol, body.coinAmount, priceUsd, clientIp(request));
  }
  if (r.error) return json(request, { error: r.error }, 400);
  try { await db.batch(r.stmts); } catch (e) { return json(request, { error: "Trade failed: " + String(e?.message || e) }, 500); }
  if (target !== auth.uid) {
    await auditLog(db, auth, "trade.for_user", target + " · " + side + " " + symbol + " @ " + priceUsd + " · " + (side === "buy" ? body.amount : body.coinAmount));
    return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
  }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleSwap(request, env, auth, body) {
  const db = env.DB;
  if (await featureOff(db, "trading")) return json(request, { error: "Trading is temporarily unavailable. Please try again later." }, 403);
  const sgs = await statusGate(db, auth.uid);
  if (sgs) return json(request, { error: sgs }, 400);
  const fromSym = String(body.fromSym || "").trim().toUpperCase();
  const toSym = String(body.toSym || "").trim().toUpperCase();
  const amountFrom = body.amountFrom;
  if (fromSym === toSym) return json(request, { error: "Choose two different assets." }, 400);
  if ((fromSym !== "BDT" && !COIN_GECKO[fromSym]) || (toSym !== "BDT" && !COIN_GECKO[toSym])) return json(request, { error: "This pair is not available for swapping." }, 400);
  if (badAmount(amountFrom)) return json(request, { error: "Enter a valid amount." }, 400);
  if (fromSym === "BDT" && !wholeTaka(amountFrom)) return json(request, { error: "Enter a valid amount in whole taka." }, 400);
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  const prices = await serverPrices();
  const priceOf = (sym) => sym === "BDT" ? 1 / rate : sym === "USDT" ? 1 : (prices?.[sym] ?? 0);
  if (!priceOf(fromSym) || !priceOf(toSym)) return json(request, { error: PRICE_ERR }, 503);
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const bals = await getBalances(db, wallet.id);
  const avail = balOf(bals, "BDT");
  const heldFrom = balOf(bals, fromSym);
  const spendableFrom = fromSym === "BDT" ? avail : fromSym === "USDT" ? heldFrom + avail / rate : heldFrom;
  if (amountFrom > spendableFrom) return json(request, { error: "Insufficient " + fromSym + " balance." }, 400);
  const usdGross = amountFrom * priceOf(fromSym);
  const feeUsd = usdGross * 0.005;
  const toAmt = (usdGross - feeUsd) / priceOf(toSym);
  const stmts = [ensureCurrencyStmt(db, fromSym), ensureCurrencyStmt(db, toSym)];
  if (fromSym === "BDT") stmts.push(adjStmt(db, wallet.id, "BDT", -amountFrom));
  else if (fromSym === "USDT") {
    const fromHeld = Math.min(amountFrom, heldFrom);
    stmts.push(adjStmt(db, wallet.id, "USDT", -fromHeld));
    const rest = amountFrom - fromHeld;
    if (rest > 0) stmts.push(adjStmt(db, wallet.id, "BDT", -Math.round(rest * rate)));
  } else stmts.push(adjStmt(db, wallet.id, fromSym, -amountFrom));
  if (toSym === "BDT") stmts.push(adjStmt(db, wallet.id, "BDT", toAmt));
  else stmts.push(adjStmt(db, wallet.id, toSym, toAmt));
  const note = amountFrom + " " + fromSym + " → " + (toSym === "BDT" ? Math.round(toAmt) : toSym === "USDT" ? toAmt.toFixed(2) : toAmt.toFixed(6)) + " " + toSym;
  const t = txStmt(db, { userId: auth.uid, category: "swap", title: "Swap " + fromSym + " → " + toSym, amount: Math.round(usdGross * rate), fee: Math.round(feeUsd * rate), note, ip: clientIp(request) });
  stmts.push(t.stmt);
  if (await recentDup(db, "SELECT created_at FROM transactions WHERE user_id = ? AND category = 'swap' AND title = ? AND ABS(amount) = ? AND status NOT IN ('cancelled', 'rejected') ORDER BY created_at DESC LIMIT 5", [auth.uid, "Swap " + fromSym + " → " + toSym, Math.round(usdGross * rate)])) return json(request, { error: DUP_ERR, code: "duplicate_recent" }, 400);
  try { await db.batch(stmts); } catch (e) { return json(request, { error: "Swap failed: " + String(e?.message || e) }, 500); }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleStake(request, env, auth, body) {
  const db = env.DB;
  const sgk = await statusGate(db, auth.uid);
  if (sgk) return json(request, { error: sgk }, 400);
  const { amount } = body;
  // Plans are fixed server-side (mirrors the app): APY/term from the
  // client are never trusted.
  const STAKE_PLANS = [{ days: 0, apy: 5 }, { days: 30, apy: 8 }, { days: 90, apy: 12 }, { days: 180, apy: 16 }];
  const plan = STAKE_PLANS.find((x) => x.days === Number(body.termDays) && x.apy === Number(body.apy));
  if (!plan) return json(request, { error: "Please choose one of the available staking plans." }, 400);
  const apy = plan.apy, termDays = plan.days;
  if (!wholeTaka(amount)) return json(request, { error: "Enter a valid amount in whole taka." }, 400);
  if (await recentDup(db, "SELECT start_at AS created_at FROM stakes WHERE user_id = ? AND amount = ? ORDER BY start_at DESC LIMIT 5", [auth.uid, amount])) return json(request, { error: DUP_ERR, code: "duplicate_recent" }, 400);
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  if (amount < Math.round(rate)) return json(request, { error: "Minimum stake is 1.00 USDT." }, 400);
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const bals = await getBalances(db, wallet.id);
  const heldUsdt = balOf(bals, "USDT");
  const usdtPart = Math.min(heldUsdt, amount / rate);
  const cashPart = amount - Math.round(usdtPart * rate);
  if (cashPart > balOf(bals, "BDT")) return json(request, { error: "Insufficient balance. Add money first." }, 400);
  const id = pubId("STK");
  const t = txStmt(db, { userId: auth.uid, category: "stake", title: "Staked in Earn (" + apy + "% APY)", amount, ip: clientIp(request) });
  const stmts = [];
  if (usdtPart > 0) stmts.push(adjStmt(db, wallet.id, "USDT", -usdtPart));
  stmts.push(adjStmt(db, wallet.id, "BDT", -cashPart, amount));
  stmts.push(db.prepare("INSERT INTO stakes (id, user_id, amount, apy, term_days, start_at, status) VALUES (?, ?, ?, ?, ?, ?, 'active')").bind(id, auth.uid, amount, apy, termDays ?? 0, nowISO()));
  stmts.push(t.stmt);
  try { await db.batch(stmts); } catch (e) { return json(request, { error: "Stake failed: " + String(e?.message || e) }, 500); }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function unstakeCore(db, uid, stakeId, ignoreTerm, request) {
  const st = await db.prepare("SELECT * FROM stakes WHERE id = ? AND user_id = ?").bind(stakeId, uid).first();
  if (!st || st.status !== "active") return { error: "Stake not found." };
  const startMs = new Date(st.start_at).getTime();
  if (!ignoreTerm && Number(st.term_days) > 0) {
    const unlockAt = startMs + Number(st.term_days) * 86_400_000;
    if (Date.now() < unlockAt) {
      return { error: "This " + st.term_days + "-day plan is locked until " + new Date(unlockAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) + ". For an early release, please message Support." };
    }
  }
  const days = Math.max(0, (Date.now() - startMs) / 86_400_000);
  const amount = Number(st.amount);
  // APY is clamped to the plan range as a belt-and-braces guard for any
  // legacy rows created before server-side plans.
  const apy = Math.min(Math.max(Number(st.apy) || 0, 0), 16);
  const interest = Math.round(amount * apy / 100 * days / 365);
  const wallet = await getWallet(db, uid);
  if (!wallet) return { error: "Wallet not found." };
  const t = txStmt(db, { userId: uid, category: "earn", title: "Earn unstaked + interest", amount: amount + interest, note: "Interest earned: " + interest + " BDT over " + days.toFixed(2) + " days", ip: clientIp(request) });
  const stmts = [
    adjStmt(db, wallet.id, "BDT", amount + interest, -amount),
    t.stmt,
  ];
  return { stmts, amount, interest };
}

// Atomic unstake: the stake row is claimed with a guarded UPDATE first, so
// parallel unstake calls can never both credit. If the credit batch fails,
// the stake is reopened.
async function execUnstake(db, uid, stakeId, ignoreTerm, request) {
  const r = await unstakeCore(db, uid, stakeId, ignoreTerm, request);
  if (r.error) return r;
  const claim = await db.prepare("UPDATE stakes SET status = 'closed' WHERE id = ? AND user_id = ? AND status = 'active'").bind(stakeId, uid).run();
  if (!claim?.meta?.changes) return { error: "Stake not found." };
  try {
    await db.batch(r.stmts);
  } catch (e) {
    await db.prepare("UPDATE stakes SET status = 'active' WHERE id = ?").bind(stakeId).run().catch(() => {});
    return { error: "Unstake failed: " + String(e?.message || e) };
  }
  return { ok: true, amount: r.amount, interest: r.interest };
}

async function handleUnstake(request, env, auth, body) {
  const db = env.DB;
  const sgu = await statusGate(db, auth.uid);
  if (sgu) return json(request, { error: sgu }, 400);
  const r = await execUnstake(db, auth.uid, body.stakeId, false, request);
  if (r.error) return json(request, { error: r.error }, 400);
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleLoanApply(request, env, auth, body) {
  const db = env.DB;
  if (await featureOff(db, "loans")) return json(request, { error: "Loan applications are temporarily unavailable. Please try again later." }, 403);
  const sgl = await statusGate(db, auth.uid);
  if (sgl) return json(request, { error: sgl }, 400);
  const lvlRow = await db.prepare("SELECT level FROM users WHERE id = ?").bind(auth.uid).first();
  if (!lvlRow || Number(lvlRow.level) < 2) return json(request, { error: "Loans need a Level 2 account. Reach 82.64 USDT in total deposits or refer 50 friends to unlock Level 2.", code: "level_required" }, 400);
  const { amount, months, info } = body;
  if (!wholeTaka(amount)) return json(request, { error: "Enter a valid amount in whole taka." }, 400);
  const settings = await getSettings(db);
  if (amount < settings.minLoan || amount > settings.maxLoan) return json(request, { error: "Loan amount must be between ৳" + settings.minLoan.toLocaleString() + " and ৳" + settings.maxLoan.toLocaleString() + "." }, 400);
  // Per-level loan limit (admin override wins), enforced server-side.
  const def = await levelDef(db, Number(lvlRow.level));
  const overrides = await getSettingKey(db, "user_loan_limits", {});
  const limit = overrides[auth.uid] != null ? Number(overrides[auth.uid]) : Number(def?.loanLimit ?? settings.loanLimit);
  if (!(limit > 0)) return json(request, { error: "Loans are not available for your account level yet.", code: "level_required" }, 400);
  const open = await db.prepare("SELECT status, principal FROM loans WHERE user_id = ? AND status IN ('pending', 'active')").bind(auth.uid).all();
  if (open.results.some((l) => l.status === "pending")) return json(request, { error: "You already have a loan application under review. Please wait for its decision first." }, 400);
  const outstanding = open.results.reduce((sum, l) => sum + Number(l.principal || 0), 0);
  if (outstanding + amount > limit) return json(request, { error: "Your loan limit is BDT " + limit.toLocaleString("en-US") + (outstanding ? " and BDT " + outstanding.toLocaleString("en-US") + " is already in use" : "") + ". Please apply for a smaller amount." }, 400);
  if (!(months >= 1 && months <= 36)) return json(request, { error: "Choose a term between 1 and 36 months." }, 400);
  if (await recentDup(db, "SELECT created_at FROM loans WHERE user_id = ? AND principal = ? AND status != 'rejected' ORDER BY created_at DESC LIMIT 5", [auth.uid, amount])) return json(request, { error: DUP_ERR, code: "duplicate_recent" }, 400);
  const { emi, total } = emiCalc(amount, settings.loanRatePct, months);
  const id = pubId("LOAN");
  try {
    await db.prepare("INSERT INTO loans (id, user_id, principal, rate_pct, months, emi, total_payable, paid, status, info, created_at, ip) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?)")
      .bind(id, auth.uid, amount, settings.loanRatePct, months, Math.round(emi), Math.round(total), info ? JSON.stringify(info) : null, nowISO(), clientIp(request)).run();
  } catch (e) {
    return json(request, { error: "Loan application failed: " + String(e?.message || e) }, 500);
  }
  deferBg(runLoanAutoChecks(env, db, id));
  await notifyAdminsServer(db, "loan", "🏦 New loan application", "A loan application of " + amount + " is waiting for review.", "/admin?tab=loans");
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleLoanRepay(request, env, auth, body) {
  const db = env.DB;
  const { loanId, amount } = body;
  if (!wholeTaka(amount)) return json(request, { error: "Enter a valid amount in whole taka." }, 400);
  const loan = await db.prepare("SELECT * FROM loans WHERE id = ? AND user_id = ?").bind(loanId, auth.uid).first();
  if (!loan || loan.status !== "active") return json(request, { error: "Active loan not found." }, 404);
  const remaining = Number(loan.total_payable) - Number(loan.paid);
  if (amount > remaining) return json(request, { error: "Amount exceeds outstanding balance of ৳" + remaining.toLocaleString() + "." }, 400);
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const bals = await getBalances(db, wallet.id);
  if (amount > balOf(bals, "BDT")) return json(request, { error: "Insufficient balance." }, 400);
  // Atomic paid increment: parallel repayments cannot overpay or lose an
  // update; the debit batch rolls the increment back if it fails.
  const claim = await db.prepare("UPDATE loans SET paid = paid + ?, status = CASE WHEN paid + ? >= total_payable THEN 'repaid' ELSE status END WHERE id = ? AND user_id = ? AND status = 'active' AND paid + ? <= total_payable")
    .bind(amount, amount, loanId, auth.uid, amount).run();
  if (!claim?.meta?.changes) return json(request, { error: "This loan was just updated — please refresh and try again." }, 409);
  const t = txStmt(db, { userId: auth.uid, category: "loan_repayment", title: "Loan repayment", amount, ip: clientIp(request) });
  try {
    await db.batch([
      adjStmt(db, wallet.id, "BDT", -amount),
      db.prepare("INSERT INTO loan_repayments (id, loan_id, amount) VALUES (?, ?, ?)").bind(crypto.randomUUID(), loanId, amount),
      t.stmt,
    ]);
  } catch (e) {
    await db.prepare("UPDATE loans SET paid = paid - ?, status = 'active' WHERE id = ?").bind(amount, loanId).run().catch(() => {});
    return json(request, { error: "Repayment failed: " + String(e?.message || e) }, 500);
  }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleLoanFee(request, env, auth, body) {
  const db = env.DB;
  const { loanId, action } = body;
  const loan = await db.prepare("SELECT * FROM loans WHERE id = ?").bind(loanId).first();
  if (!loan) return json(request, { error: "Loan not found." }, 404);
  if (action === "set") {
    if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
    if (!wholeTaka(body.amount)) return json(request, { error: "Enter a valid fee amount in whole taka." }, 400);
    await db.prepare("UPDATE loans SET processing_fee = ?, fee_status = 'unpaid' WHERE id = ?").bind(body.amount, loanId).run();
    await auditLog(db, auth, "loan.fee_set", loanId + " · fee " + body.amount);
    return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
  }
  if (action === "submit") {
    if (loan.user_id !== auth.uid) return json(request, { error: "Not your loan." }, 403);
    await db.prepare("UPDATE loans SET fee_status = 'submitted', fee_method = ?, fee_tx_ref = ? WHERE id = ?").bind(body.method || null, body.ref || null, loanId).run();
    return json(request, { ok: true, state: await loadState(db, auth.uid) });
  }
  if (action === "confirm") {
    if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
    await db.prepare("UPDATE loans SET fee_status = 'paid' WHERE id = ?").bind(loanId).run();
    await auditLog(db, auth, "loan.fee_confirm", loanId);
    return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
  }
  return json(request, { error: "Unknown fee action." }, 400);
}

const EARN_CAPS = {
  checkin: { perDay: 1, max: 100 }, ad: { perDay: 10, max: 50 },
  spin: { perDay: 5, max: 150 }, scratch: { perDay: 3, max: 150 },
  task: { perDay: 20, max: 250 }, quiz: { perDay: 1, max: 250 },
};

async function handleAppBonus(request, env, auth) {
  const db = env.DB;
  const me = await getUserRow(db, auth.uid);
  if (!me) return json(request, { error: "Account not found." }, 404);
  if (me.app_bonus_at) return json(request, { ok: true, already: true, state: await loadState(db, auth.uid) });
  const claim = await db.prepare("UPDATE users SET app_bonus_at = ? WHERE id = ? AND app_bonus_at IS NULL").bind(nowISO(), auth.uid).run();
  if (!claim?.meta?.changes) return json(request, { ok: true, already: true, state: await loadState(db, auth.uid) });
  const settings = await getSettings(db);
  const amount = Math.round(2 * (Number(settings.bdtPerUsd) || 121));
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const t = txStmt(db, { userId: auth.uid, category: "earn", title: "App install bonus", amount, note: "app_bonus", ip: clientIp(request) });
  try {
    await db.batch([adjStmt(db, wallet.id, "BDT", amount), t.stmt]);
  } catch (e) {
    await db.prepare("UPDATE users SET app_bonus_at = NULL WHERE id = ?").bind(auth.uid).run().catch(() => {});
    return json(request, { error: "Bonus failed — please try again." }, 500);
  }
  await notifyServer(db, auth.uid, "earn", "\u{1F389} $2 app bonus added", "Thanks for installing the NovaWallet app — your $2 install bonus is in your balance.", "/transactions");
  await sendUserEmail(env, db, auth.uid, "account", "Your $2 app install bonus \u{1F389}", "You got the $2 app bonus!", ["Thanks for installing the NovaWallet app.", "Your $2 install bonus has been added to your available balance."], fmtTk(amount));
  return json(request, { ok: true, credited: true, amount, state: await loadState(db, auth.uid) });
}

// Earn rewards are decided ENTIRELY server-side (audit fix 2026-12-21):
// the client only says which activity it did. Amounts mirror the app's
// earn config (src/lib/earn.ts). Every claim — including zero-prize
// spin/scratch/quiz attempts — writes an earn transaction so the daily
// caps are enforceable; the insert itself is guarded by the cap count so
// parallel claims cannot exceed it.
const EARN_TASKS_SERVER = {
  first_deposit: { reward: 25, title: "Task reward: Make your first deposit" },
  install_app: { reward: 15, title: "Task reward: Install the NovaWallet app" },
  yt: { reward: 15, title: "Task reward: Subscribe on YouTube" },
  tg: { reward: 10, title: "Task reward: Join Telegram community" },
  fb: { reward: 10, title: "Task reward: Follow on Facebook" },
  tutorial: { reward: 20, title: "Task reward: Watch the app tutorial" },
  share: { reward: 12, title: "Task reward: Share NovaWallet" },
  rate: { reward: 25, title: "Task reward: Rate us 5 stars" },
};
const CHECKIN_REWARDS_SERVER = [10, 15, 20, 25, 30, 40, 50];
const WHEEL_PRIZES_SERVER = [5, 20, 2, 50, 10, 0, 15, 5];
const SCRATCH_PRIZES_SERVER = [0, 5, 10, 5, 25, 5, 50, 10];
const QUIZ_ANSWERS_SERVER = [0, 2, 1, 2, 1];
const QUIZ_PER_CORRECT_SERVER = 4;

async function handleEarnClaim(request, env, auth, body) {
  const db = env.DB;
  const sge = await statusGate(db, auth.uid, { moneyIn: true });
  if (sge) return json(request, { error: sge }, 400);
  const kind = String(body.kind || "");
  const cap = EARN_CAPS[kind];
  if (!cap) return json(request, { error: "Unknown reward kind." }, 400);
  const b = dhakaDayBounds();
  let amount = 0, title = "Earn reward";
  const extra = {};
  if (kind === "checkin") {
    // Streak from claim history: consecutive Dhaka days ending yesterday.
    const rows = await db.prepare("SELECT created_at FROM transactions WHERE user_id = ? AND category = 'earn' AND note = 'earn:checkin' ORDER BY created_at DESC LIMIT 14").bind(auth.uid).all();
    const days = new Set(rows.results.map((r) => new Date(Date.parse(isoOf(r.created_at)) + 6 * 3600e3).toISOString().slice(0, 10)));
    if (days.has(b.day)) return json(request, { error: "Already claimed today — come back tomorrow." }, 400);
    let streak = 1;
    for (let i = 1; i <= 13; i++) {
      if (days.has(dhakaDayBounds(-i).day)) streak++;
      else break;
    }
    amount = CHECKIN_REWARDS_SERVER[(streak - 1) % CHECKIN_REWARDS_SERVER.length];
    title = "Daily check-in reward (day " + streak + ")";
    extra.streak = streak;
  } else if (kind === "ad") {
    // One watch takes 10s, so two ad claims can never legitimately land
    // seconds apart — this stops a stuck/double-firing claim button (or an
    // old cached build) from draining several rewards for a single watch.
    const lastAd = await db.prepare("SELECT MAX(created_at) AS last FROM transactions WHERE user_id = ? AND category = 'earn' AND note = 'earn:ad'").bind(auth.uid).first();
    if (lastAd?.last && Date.now() - Date.parse(isoOf(lastAd.last)) < 8000) return json(request, { error: "Please watch the ad fully before claiming again." }, 400);
    amount = 2 + Math.floor(Math.random() * 7);
    title = "Watched ad reward";
  } else if (kind === "spin") {
    const index = Math.floor(Math.random() * WHEEL_PRIZES_SERVER.length);
    amount = WHEEL_PRIZES_SERVER[index];
    title = "Spin Wheel reward";
    extra.index = index; extra.prize = amount;
  } else if (kind === "scratch") {
    amount = SCRATCH_PRIZES_SERVER[Math.floor(Math.random() * SCRATCH_PRIZES_SERVER.length)];
    title = "Scratch card reward";
    extra.prize = amount;
  } else if (kind === "quiz") {
    const answers = Array.isArray(body.answers) ? body.answers : null;
    if (!answers || answers.length !== QUIZ_ANSWERS_SERVER.length) return json(request, { error: "Please answer all quiz questions." }, 400);
    const correct = QUIZ_ANSWERS_SERVER.reduce((n, a, i) => n + (Number(answers[i]) === a ? 1 : 0), 0);
    amount = correct * QUIZ_PER_CORRECT_SERVER;
    title = "Daily quiz reward (" + correct + "/" + QUIZ_ANSWERS_SERVER.length + " correct)";
    extra.correct = correct;
  } else if (kind === "task") {
    const task = EARN_TASKS_SERVER[String(body.taskId || "")];
    if (!task) return json(request, { error: "Unknown task." }, 400);
    const dupT = await db.prepare("SELECT COUNT(*) AS c FROM transactions WHERE user_id = ? AND category = 'earn' AND title = ?").bind(auth.uid, task.title).first();
    if (Number(dupT?.c ?? 0) > 0) return json(request, { error: "Task already completed." }, 400);
    if (body.taskId === "first_deposit") {
      const dep = await db.prepare("SELECT id FROM deposits WHERE user_id = ? AND status = 'approved' LIMIT 1").bind(auth.uid).first();
      if (!dep) return json(request, { error: "Make your first deposit first — this task unlocks once a deposit is approved." }, 400);
    } else if (body.taskId === "install_app") {
      const uu = await db.prepare("SELECT app_bonus_at AS ab FROM users WHERE id = ?").bind(auth.uid).first();
      if (!uu?.ab) return json(request, { error: "Install the app and claim your $2 bonus first." }, 400);
    }
    amount = task.reward;
    title = task.title;
  }
  if (amount > cap.max) amount = cap.max;
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  // Guarded claim insert: the row is written only if today's count for this
  // kind is still under the cap — the check and the write are one atomic
  // statement, so parallel claims cannot both slip through.
  const pub = pubId("TXN");
  const txId = crypto.randomUUID();
  const ins = await db.prepare(
    `INSERT INTO transactions (id, public_id, user_id, category, title, amount, fee, currency, status, note, counterparty, method, created_at, ip)
     SELECT ?, ?, ?, 'earn', ?, ?, 0, 'BDT', 'completed', ?, NULL, NULL, ?, ?
     WHERE (SELECT COUNT(*) FROM transactions WHERE user_id = ? AND category = 'earn' AND note = ? AND created_at >= ? AND created_at < ?) < ?
       AND (? = '' OR NOT EXISTS (SELECT 1 FROM transactions WHERE user_id = ? AND category = 'earn' AND title = ?))`
  ).bind(txId, pub, auth.uid, title, amount, "earn:" + kind, nowISO(), clientIp(request) || null,
    auth.uid, "earn:" + kind, b.start, b.end, cap.perDay,
    kind === "task" ? title : "", auth.uid, title).run();
  if (!ins?.meta?.changes) return json(request, { error: kind === "task" ? "Task already completed." : "Daily limit reached for this reward." }, 400);
  if (amount > 0) {
    try {
      await db.prepare(
        `INSERT INTO wallet_balances (wallet_id, currency, available, locked) VALUES (?, 'BDT', ?, 0)
         ON CONFLICT(wallet_id, currency) DO UPDATE SET available = available + ?`
      ).bind(wallet.id, amount, amount).run();
    } catch (e) {
      await db.prepare("DELETE FROM transactions WHERE id = ?").bind(txId).run().catch(() => {});
      return json(request, { error: "Claim failed: " + String(e?.message || e) }, 500);
    }
  }
  // Lite state on purpose: the full state (content, tickets, notifications)
  // made the reward toast arrive seconds late on mobile connections.
  return json(request, { ok: true, amount, ...extra, state: await loadState(db, auth.uid, true) });
}

// ---- Phase 3: content, tickets, levels, notifications, RBAC --------------------

async function getSettingKey(db, key, fallback) {
  const row = await db.prepare("SELECT value FROM platform_settings WHERE key = ?").bind(key).first();
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}
async function setSettingKey(db, key, value) {
  await db.prepare("INSERT INTO platform_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, JSON.stringify(value)).run();
}

const FEATURE_DEFAULTS = { deposits: true, withdrawals: true, trading: true, loans: true, registration: true };
async function getFeatures(db) {
  return { ...FEATURE_DEFAULTS, ...(await getSettingKey(db, "features", {})) };
}
async function featureOff(db, name) {
  const f = await getFeatures(db);
  return f[name] === false;
}

async function loadContent(db) {
  const s = await getSettings(db);
  const maint = await getSettingKey(db, "maintenance", { enabled: false });
  const plat = await getSettingKey(db, "platform", { name: "NovaWallet" });
  const payMethods = await getSettingKey(db, "paymethods", []);
  const newsRows = await db.prepare("SELECT * FROM news ORDER BY created_at DESC LIMIT 50").all();
  const bannerRows = await db.prepare("SELECT * FROM banners ORDER BY sort_order ASC").all();
  return {
    settings: {
      sendFeePct: s.sendPct, cashoutFeePct: s.cashoutPct, referralPct: s.referralPct,
      loanRatePct: s.loanRatePct, minLoan: s.minLoan, maxLoan: s.maxLoan, loanLimit: s.loanLimit,
      bdtPerUsd: s.bdtPerUsd, maintenance: !!maint.enabled, platformName: plat.name || "NovaWallet",
      features: await getFeatures(db), payMethods,
      stepUpThresholdBdt: Number((await getSecurity(db)).stepUpThresholdBdt) || 0,
      firstDepositBonusPct: (await getPromo(db)).firstDepositBonusPct,
      vapidPublic: (await getSettingKey(db, "push", {})).vapidPublic || "",
      turnstileSiteKey: (await getSettingKey(db, "turnstile", {})).sitekey || "",
    },
    news: newsRows.results.map((n) => ({
      id: n.id, title: n.title, category: n.category, excerpt: n.excerpt, body: n.body,
      source: n.source, date: isoOf(n.created_at), featured: !!n.featured,
      gradient: n.gradient || "from-violet-600 via-purple-600 to-indigo-600",
      ...(n.coin ? { coin: n.coin } : {}),
    })),
    banners: bannerRows.results.map((b) => ({
      id: b.id, title: b.title, subtitle: b.subtitle, gradient: b.gradient, active: !!b.is_active,
    })),
    levels: await getSettingKey(db, "levels", null),
  };
}

async function loadTickets(db, uid, stampSide, auth = null) {
  // WhatsApp-style delivery receipts: serving the thread list to one side
  // stamps that side's fetched_at (only when a newer message exists, so
  // the 10s hydration does not write every time). The other side then sees
  // its messages as "delivered"; opening the thread sets read_at = "seen".
  try {
    if (stampSide === "user" && uid) {
      await db.prepare("UPDATE support_tickets SET user_fetched_at = CURRENT_TIMESTAMP WHERE user_id = ? AND (user_fetched_at IS NULL OR user_fetched_at < COALESCE(updated_at, created_at))").bind(uid).run();
    } else if (stampSide === "admin") {
      await db.prepare("UPDATE support_tickets SET admin_fetched_at = CURRENT_TIMESTAMP WHERE admin_fetched_at IS NULL OR admin_fetched_at < COALESCE(updated_at, created_at)").run();
    }
  } catch { /* fetched columns are best-effort */ }
  let rows = uid
    ? await db.prepare("SELECT * FROM support_tickets WHERE user_id = ? ORDER BY COALESCE(updated_at, created_at) DESC").bind(uid).all()
    : await db.prepare("SELECT * FROM support_tickets ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 100").all();
  if (!uid && auth && auth.scope !== "full") {
    rows = { results: rows.results.filter((t) => ticketRouteAllowed(auth, t.route || routeForSubject(t.subject))) };
  }
  const out = [];
  for (const t of rows.results) {
    const msgs = await db.prepare("SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY created_at ASC").bind(t.id).all();
    out.push({
      id: t.id, userId: t.user_id, subject: t.subject, status: t.status, verifyStatus: t.verify_status || null, route: t.route || routeForSubject(t.subject), rating: t.rating || null, ratingAsked: !!t.rating_asked,
      createdAt: isoOf(t.created_at), updatedAt: isoOf(t.updated_at || t.created_at),
      userReadAt: t.user_read_at ? isoOf(t.user_read_at) : null, adminReadAt: t.admin_read_at ? isoOf(t.admin_read_at) : null,
      userFetchedAt: t.user_fetched_at ? isoOf(t.user_fetched_at) : null, adminFetchedAt: t.admin_fetched_at ? isoOf(t.admin_fetched_at) : null,
      messages: msgs.results.map((m) => typeof m.text === "string" && m.text.startsWith("PINSECURE::")
        ? { id: m.id, from: m.sender, text: "PINSECURE::****", pinAvailable: !m.revealed_at, at: isoOf(m.created_at) }
        : { id: m.id, from: m.sender, text: m.text, at: isoOf(m.created_at) }),
    });
  }
  return out;
}

async function loadLevelRequests(db, uid) {
  const rows = uid
    ? await db.prepare("SELECT * FROM level_upgrade_requests WHERE user_id = ? ORDER BY created_at DESC").bind(uid).all()
    : await db.prepare("SELECT * FROM level_upgrade_requests ORDER BY created_at DESC LIMIT 100").all();
  return rows.results.map((r) => ({
    id: r.id, userId: r.user_id, fromLevel: Number(r.from_level), toLevel: Number(r.to_level),
    status: r.status, createdAt: isoOf(r.created_at),
  }));
}

async function loadServerNotifications(db, uid) {
  const rows = await db.prepare("SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(uid).all();
  return rows.results.map((n) => ({
    id: n.id, userId: n.user_id, title: n.title, body: n.body, kind: n.kind,
    read: !!n.is_read, createdAt: isoOf(n.created_at), ...(n.link ? { link: n.link } : {}),
  }));
}

// AUTO LEVEL 2 (owner rule, 2026-11-25): Level 2 unlocks automatically the
// moment a user gets a first approved deposit OR reaches 50 active
// referrals. Levels 3-4 stay admin-reviewed. Suspended/frozen referred
// accounts stop counting, so fake-account farming does not hold.
async function countActiveReferrals(db, userId) {
  const r = await db.prepare("SELECT COUNT(*) AS c FROM referrals r JOIN users u ON u.id = r.referred_id WHERE r.referrer_id = ? AND u.status = 'active'").bind(userId).first();
  return Number(r?.c || 0);
}
async function maybeAutoLevel2(db, env, userId, reason) {
  try {
    const u = await getUserRow(db, userId);
    if (!u || u.role === "admin" || Number(u.level) >= 2) return false;
    await db.prepare("UPDATE users SET level = 2 WHERE id = ?").bind(userId).run();
    await auditLog(db, { uid: userId }, "level.auto_upgrade", "AUTO: " + userId + " -> Level 2 (" + reason + ")");
    await notifyServer(db, userId, "level", "\u{1F389} You reached Level 2!", reason === "deposit" ? "Your approved deposits reached 82.64 USDT (10,000 BDT) \u2014 your account is now Level 2. Cash Out, Payment and higher limits are active right away." : "You completed 50 referrals \u2014 your account is now Level 2. Cash Out, Payment and higher limits are active right away.", "/level");
    await sendUserEmail(env, db, userId, "account", "Your NovaWallet level was upgraded \u2014 you are now Level 2 \u{1F389}", "Level upgraded", [reason === "deposit" ? "Great news \u2014 your approved deposits reached 82.64 USDT (10,000 BDT), so your account has been upgraded to Level 2." : "Great news \u2014 you completed 50 referrals, so your account has been upgraded to Level 2.", "Your higher limits and benefits are active right away."], "Level 2");
    return true;
  } catch { return false; }
}
async function notifyServer(db, userId, kind, title, body, link) {
  try {
    await db.prepare("INSERT INTO notifications (id, user_id, kind, title, body, link) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(pubId("NTF"), userId, kind, title, body, link || null).run();
  } catch { /* notifications never block the money path */ }
  await sendPushToUser(db, userId, title, body, link || "/");
}
async function notifyAdminsServer(db, kind, title, body, link, routeScope) {
  const rows = await db.prepare("SELECT id, admin_scope FROM users WHERE role = 'admin'").all();
  for (const r of rows.results) {
    // Subject routing: full admins always get it; scoped admins only get
    // tickets routed to their scope (security tickets go to full admins).
    if (routeScope && r.admin_scope) {
      if (routeScope === "finance" && r.admin_scope !== "finance") continue;
      if ((routeScope === "support" || routeScope === "general") && r.admin_scope !== "support") continue;
      if (routeScope === "security") continue;
    }
    await notifyServer(db, r.id, kind, title, body, link);
  }
}
async function auditLog(db, auth, action, detail) {
  try {
    await db.prepare("INSERT INTO audit_logs (id, actor, action, detail) VALUES (?, ?, ?, ?)")
      .bind(pubId("AUD"), auth.uid, action, String(detail || "").slice(0, 300)).run();
  } catch { /* best effort */ }
}
function scopeAllowed(auth, scopes) {
  return auth.role === "admin" && (auth.scope === "full" || scopes.includes(auth.scope));
}
// The full admin overview (every user's money, KYC meta, IPs, logs) is
// finance/full only (audit fix). Other scopes get no overview payload —
// the client applies overview slices only when present.
async function overviewFor(db, auth, lite = false) {
  if (!scopeAllowed(auth, ["finance"])) return undefined;
  return loadOverview(db, lite, auth);
}
// Ticket route scoping: finance tickets -> finance admins, support/general
// -> support admins, security -> full admin only.
function ticketRouteAllowed(auth, route) {
  if (auth.role !== "admin") return false;
  if (auth.scope === "full") return true;
  if (route === "finance") return auth.scope === "finance";
  if (route === "support" || route === "general" || !route) return auth.scope === "support";
  return false;
}

// ---- Phase 3 handlers -----------------------------------------------------------

// The customer's OWN linked payment methods (their bank account / crypto
// wallet) — full CRUD, synced via loadState.
async function handlePayMethodSave(request, env, auth, body) {
  const db = env.DB;
  const type = body.type === "crypto" ? "crypto" : body.type === "bank" ? "bank" : null;
  const label = String(body.label || "").trim().slice(0, 80);
  const detail = String(body.detail || "").trim().slice(0, 200);
  if (!type || !label || !detail) return json(request, { error: "Name and account details are required." }, 400);
  const id = String(body.id || "");
  if (id) {
    const r = await db.prepare("UPDATE user_payment_methods SET type = ?, label = ?, detail = ? WHERE id = ? AND user_id = ?").bind(type, label, detail, id, auth.uid).run();
    if (!r.meta?.changes) return json(request, { error: "Payment method not found." }, 404);
  } else {
    await db.prepare("INSERT INTO user_payment_methods (id, user_id, type, label, detail) VALUES (?, ?, ?, ?, ?)").bind(pubId("PM"), auth.uid, type, label, detail).run();
  }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handlePayMethodDelete(request, env, auth, body) {
  const db = env.DB;
  await db.prepare("DELETE FROM user_payment_methods WHERE id = ? AND user_id = ?").bind(String(body.id || ""), auth.uid).run();
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

// Profile edits (name / phone / photo) persist server-side — they used to
// be local-only, so a refresh or another device silently lost them and the
// admin never saw the phone number.
async function handleProfilePin(request, env, auth, body) {
  const db = env.DB;
  const err = await checkPin(db, auth.uid, body.oldPin);
  if (err) return json(request, { error: err }, 400);
  const newPin = String(body.newPin || "");
  if (!/^\d{4,6}$/.test(newPin)) return json(request, { error: "New PIN must be 4-6 digits." }, 400);
  const fnv = hashSecret(newPin);
  await db.prepare("UPDATE users SET pin_hash = ?, pin_hash_v2 = ?, pin_fail_count = 0, pin_locked_until = NULL WHERE id = ?")
    .bind(fnv, await pbkdf2Hash(fnv), auth.uid).run();
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleNotificationsRead(request, env, auth, body) {
  const db = env.DB;
  if (body.id) await db.prepare("UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?").bind(String(body.id), auth.uid).run();
  else await db.prepare("UPDATE notifications SET is_read = 1 WHERE user_id = ?").bind(auth.uid).run();
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleTicketRead(request, env, auth, body) {
  const db = env.DB;
  const tk = await db.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(String(body.ticketId || "")).first();
  if (!tk) return json(request, { error: "Ticket not found." }, 404);
  const asAdmin = auth.role === "admin" && body.asAdmin === true;
  if (asAdmin) {
    if (!ticketRouteAllowed(auth, tk.route || routeForSubject(tk.subject))) return json(request, { error: "scope_denied" }, 403);
    await db.prepare("UPDATE support_tickets SET admin_read_at = CURRENT_TIMESTAMP WHERE id = ?").bind(tk.id).run();
    return json(request, { ok: true, tickets: await loadTickets(db, null, null, auth) });
  }
  if (tk.user_id !== auth.uid) return json(request, { error: "Not your ticket." }, 403);
  await db.prepare("UPDATE support_tickets SET user_read_at = CURRENT_TIMESTAMP WHERE id = ?").bind(tk.id).run();
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleStepUp(request, env, auth, body) {
  const db = env.DB;
  const password = String(body.password || "");
  if (!password) return json(request, { error: "Enter your account password." }, 400);
  let localId = null;
  try {
    const res = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + NW_FIREBASE_API_KEY, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: auth.email, password, returnSecureToken: true }),
    });
    const data = await res.json();
    if (res.ok) localId = data.localId;
  } catch { /* network error treated as failure */ }
  if (localId !== auth.uid) return json(request, { error: "Incorrect password." }, 400);
  const id = pubId("STP");
  const expiresAt = new Date(Date.now() + 5 * 60000).toISOString();
  await db.prepare("INSERT INTO step_up_grants (id, user_id, expires_at) VALUES (?, ?, ?)").bind(id, auth.uid, expiresAt).run();
  return json(request, { ok: true, expiresAt });
}

async function handlePushSubscribe(request, env, auth, body) {
  const db = env.DB;
  const endpoint = String(body.endpoint || "");
  const p256dh = String(body.keys?.p256dh || "");
  const authKey = String(body.keys?.auth || "");
  if (!endpoint.startsWith("https://") || !p256dh || !authKey) return json(request, { error: "Invalid subscription." }, 400);
  await db.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth WHERE push_subscriptions.user_id = excluded.user_id")
    .bind(pubId("PSB"), auth.uid, endpoint.slice(0, 500), p256dh, authKey).run();
  return json(request, { ok: true });
}

async function handlePushUnsubscribe(request, env, auth, body) {
  const db = env.DB;
  await db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?").bind(String(body.endpoint || ""), auth.uid).run();
  return json(request, { ok: true });
}

async function handleSessionRevoke(request, env, auth, body) {
  const db = env.DB;
  await db.prepare("UPDATE user_sessions SET revoked = 1 WHERE id = ? AND user_id = ?").bind(String(body.id || ""), auth.uid).run();
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleProfileUpdate(request, env, auth, body) {
  const db = env.DB;
  const me = await getUserRow(db, auth.uid);
  if (!me) return json(request, { error: "Account not found." }, 404);
  const stmts = [];
  if (typeof body.phone === "string") {
    const ph = body.phone.trim().slice(0, 32);
    stmts.push(db.prepare("UPDATE users SET phone = ? WHERE id = ?").bind(ph || null, auth.uid));
  }
  if (typeof body.fullName === "string" && body.fullName.trim()) {
    stmts.push(db.prepare("UPDATE user_profiles SET full_name = ? WHERE user_id = ?").bind(body.fullName.trim().slice(0, 80), auth.uid));
  }
  if (body.photo === null || (typeof body.photo === "string" && body.photo.startsWith("data:image/") && body.photo.length <= 900000)) {
    stmts.push(db.prepare("UPDATE user_profiles SET avatar_url = ? WHERE user_id = ?").bind(body.photo, auth.uid));
  }
  if (stmts.length) {
    try { await db.batch(stmts); } catch (e) { return json(request, { error: "Profile save failed: " + String(e?.message || e) }, 500); }
  }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

const ROUTE_BY_SUBJECT = {
  "Deposit / Add Money": "finance", "Withdrawal / Cash Out": "finance", "Send Money / Transfer": "finance",
  "Transaction Problem": "finance", "Fees & Limits": "finance", "Crypto Buy, Sell & Swap": "finance", "Loan": "finance",
  "Security Concern": "security",
  "KYC & Verification": "support", "Account & Login": "support", "Level Upgrade": "support",
};
function routeForSubject(subject) { return ROUTE_BY_SUBJECT[subject] || "general"; }

const DEFAULT_CANNED = [
  { id: "cr-txn", title: "Ask for TXN ID", text: "Please share the transaction ID (it starts with TXN-) so I can check it for you right away." },
  { id: "cr-kyc", title: "Ask for KYC", text: "Please complete your KYC verification first (Profile → KYC verification) — after that we can proceed with your request." },
  { id: "cr-review", title: "Under review", text: "Your request is under review. Please allow up to 24 hours — we will update you here as soon as it is done." },
  { id: "cr-more", title: "Ask for details", text: "Could you tell me a bit more about the problem? When did it happen, and what exactly did you see on screen?" },
  { id: "cr-fixed", title: "Fixed — retry", text: "This should be fixed now. Please fully close and reopen the app, then try again — and let me know if it works." },
  { id: "cr-thanks", title: "Thank you", text: "Thank you for your patience 🙏 Is there anything else I can help you with?" },
  { id: "cr-checking", title: "Checking now", text: "Thanks for reaching out — I'm checking this for you now." },
  { id: "cr-pin", title: "PIN sent", text: "I've sent your current PIN in this chat — it's visible only to you. Please keep it private and never share it with anyone." },
  { id: "cr-code", title: "Verification code sent", text: "For your security, I've sent a verification code to your email — please send it here in the chat." },
  { id: "cr-deposit", title: "Deposit details", text: "Please share your deposit details: the amount, the payment method, and the transaction ID." },
  { id: "cr-withdraw", title: "Withdrawal status", text: "Please share the withdrawal amount and the TXN ID so I can check its status for you." },
  { id: "cr-loan", title: "Loan help", text: "Please share your loan details and tell me what you need help with — application, repayment or closing." },
  { id: "cr-kyc-help", title: "KYC help", text: "You can complete KYC from Profile → KYC verification. If it was rejected, please re-upload a clear photo of your document." },
];

async function handleTicketCreate(request, env, auth, body) {
  const db = env.DB;
  const subject = String(body.subject || "").trim().slice(0, 120);
  const message = String(body.message || "").trim().slice(0, 2000);
  if (!subject || !message) return json(request, { error: "Subject and message are required." }, 400);
  // Spam guards: no links in the first message, max 3 open chats, max 5
  // new chats per day per user.
  if (/https?:\/\/|www\./i.test(message)) return json(request, { error: "Please don't include links in your first message — describe the problem in words and our team will help." }, 400);
  const openCount = await db.prepare("SELECT COUNT(*) AS n FROM support_tickets WHERE user_id = ? AND status != 'resolved'").bind(auth.uid).first();
  if (Number(openCount?.n || 0) >= 3) return json(request, { error: "You already have 3 open support chats. Please continue in one of those, or wait until one is resolved." }, 400);
  const todayCount = await db.prepare("SELECT COUNT(*) AS n FROM support_tickets WHERE user_id = ? AND created_at >= datetime('now', '-1 day')").bind(auth.uid).first();
  if (Number(todayCount?.n || 0) >= 5) return json(request, { error: "You've opened several chats today — please give our team time to reply in your existing chats." }, 400);
  const route = routeForSubject(subject);
  const id = pubId("TKT");
  await db.prepare("INSERT INTO support_tickets (id, user_id, subject, message, status, route, updated_at, user_read_at, user_fetched_at) VALUES (?, ?, ?, ?, 'pending', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)")
    .bind(id, auth.uid, subject, message, route).run();
  await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'user', ?)")
    .bind(pubId("MSG"), id, message).run();
  await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'system', ?)")
    .bind(pubId("MSG"), id, "👋 Thanks for contacting NovaWallet Support! We've received your message — our team usually replies within 1 hour. For your safety: our team will never ask for your password.").run();
  const me = await getUserRow(db, auth.uid);
  await notifyAdminsServer(db, "support", "New support chat", (me?.username || "A user") + " opened a support chat: " + subject, "/admin?tab=support", route);
  if (route === "security") {
    deferBg(sendAndLog(env, db, { userId: auth.uid, to: "solution.home.bd@gmail.com", kind: "alert", subject: "🚨 New SECURITY support ticket — " + subject, text: "A user opened a security support chat.\n\nUser: " + (me?.username || "") + " (" + (me?.email || "") + ")\nSubject: " + subject + "\nMessage: " + message + "\n\nOpen the admin panel → Support to reply.", ip: null }));
  }
  return json(request, { ok: true, ticketId: id, state: await loadState(db, auth.uid) });
}

async function handleTicketReply(request, env, auth, body) {
  const db = env.DB;
  const ticketId = String(body.ticketId || "");
  const text = String(body.text || "").trim().slice(0, 2000);
  if (!text) return json(request, { error: "Message is empty." }, 400);
  const tk = await db.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(ticketId).first();
  if (!tk) return json(request, { error: "Ticket not found." }, 404);
  // A reply sent from the admin panel counts as a support reply even on
  // the admin's OWN ticket (the client passes asAdmin); from the user app
  // the same person replies as the customer.
  const asAdmin = auth.role === "admin" && (tk.user_id !== auth.uid || body.asAdmin === true);
  if (!asAdmin && tk.user_id !== auth.uid) return json(request, { error: "Not your ticket." }, 403);
  if (asAdmin && !ticketRouteAllowed(auth, tk.route || routeForSubject(tk.subject))) return json(request, { error: "scope_denied" }, 403);
  // Rating capture: on a resolved chat that asked for a rating, a 👍/👎
  // reply from the user is stored as the rating instead of an error.
  if (tk.status === "resolved") {
    const ratingVal = text === "👍" || /^good$/i.test(text) ? "good" : text === "👎" || /^bad$/i.test(text) ? "bad" : null;
    if (!asAdmin && tk.rating_asked && !tk.rating && ratingVal) {
      await db.prepare("INSERT OR IGNORE INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'user', ?)").bind(/^MSG-[A-Za-z0-9-]{4,40}$/.test(String(body.clientId || "")) ? String(body.clientId) : pubId("MSG"), ticketId, text).run();
      await db.prepare("UPDATE support_tickets SET rating = ? WHERE id = ?").bind(ratingVal, ticketId).run();
      await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'system', '🙏 Thank you for your feedback!')").bind(pubId("MSG"), ticketId).run();
      return json(request, { ok: true, tickets: await loadTickets(db, auth.uid) });
    }
    return json(request, { error: "This chat is resolved and closed." }, 400);
  }
  // Burst + duplicate guards for user messages.
  if (!asAdmin) {
    const burst = await db.prepare("SELECT COUNT(*) AS n FROM ticket_messages WHERE ticket_id = ? AND sender = 'user' AND created_at >= datetime('now', '-10 minutes')").bind(ticketId).first();
    if (Number(burst?.n || 0) >= 30) return json(request, { error: "You're sending messages too quickly — please wait a moment." }, 400);
    const lastTwo = await db.prepare("SELECT text FROM ticket_messages WHERE ticket_id = ? AND sender = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 2").bind(ticketId).all();
    if (lastTwo.results.length === 2 && lastTwo.results.every((r) => r.text === text)) return json(request, { error: "You already sent that message." }, 400);
  }
  // Idempotent send: the client generates the message id and reuses it on
  // retries / double-fires, so the same message can never be stored twice.
  const cid = String(body.clientId || "");
  let msgId = /^MSG-[A-Za-z0-9-]{4,40}$/.test(cid) ? cid : pubId("MSG");
  if (msgId === cid) {
    const clash = await db.prepare("SELECT ticket_id FROM ticket_messages WHERE id = ?").bind(cid).first();
    if (clash && clash.ticket_id !== ticketId) msgId = pubId("MSG");
  }
  const ins = await db.prepare("INSERT OR IGNORE INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, ?, ?)")
    .bind(msgId, ticketId, asAdmin ? "admin" : "user", text).run();
  const isDup = !ins.meta || ins.meta.changes === 0;
  if (!isDup) {
    await db.prepare("UPDATE support_tickets SET updated_at = CURRENT_TIMESTAMP, status = ?, " + (asAdmin ? "admin_read_at" : "user_read_at") + " = CURRENT_TIMESTAMP, " + (asAdmin ? "admin_fetched_at" : "user_fetched_at") + " = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(asAdmin && tk.status === "pending" ? "processing" : tk.status, ticketId).run();
    if (asAdmin && tk.user_id !== auth.uid) await notifyServer(db, tk.user_id, "support", "Support replied", "The support team replied to your chat: " + tk.subject, "/support");
    if (!asAdmin) await notifyAdminsServer(db, "support", "Support chat reply", "New reply in: " + tk.subject, "/admin?tab=support", tk.route || undefined);
    // TXN auto-lookup: when the user mentions one of their transaction
    // ids, post a system summary of that transaction into the chat.
    if (!asAdmin) {
      const mTx = text.match(/TXN-[A-Z0-9]{6,12}/i);
      if (mTx) {
        const txRow = await db.prepare("SELECT * FROM transactions WHERE public_id = ? AND (user_id = ? OR counterparty = ?)").bind(mTx[0].toUpperCase(), tk.user_id, tk.user_id).first();
        if (txRow) {
          const when = new Date(isoOf(txRow.created_at)).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
          await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'system', ?)").bind(pubId("MSG"), ticketId, "🧾 " + txRow.public_id + " · " + txRow.category + " · ৳" + Math.abs(Number(txRow.amount)).toLocaleString("en-US") + " · " + txRow.status + " · " + when).run();
        }
      }
    }
  }
  // Identity verification: while a verification is pending on this
  // ticket, a 6-digit message from the user is treated as their code
  // attempt. Correct → verified + a centred system message; expired or
  // 5 wrong attempts → cancelled with a system message.
  if (!isDup && !asAdmin && tk.verify_status === "pending") {
    if (/^\d{6}$/.test(text)) {
      const sysMsg = async (msgText) => { await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'system', ?)").bind(pubId("MSG"), ticketId, msgText).run(); };
      if (Date.now() > Number(tk.verify_expires || 0)) {
        await db.prepare("UPDATE support_tickets SET verify_status = NULL, verify_code_hash = NULL, verify_expires = NULL, verify_attempts = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(ticketId).run();
        await sysMsg("⌛ That verification code expired — ask support to send a new one.");
      } else if ((await sha256Hex(ticketId + ":" + text)) === tk.verify_code_hash) {
        await db.prepare("UPDATE support_tickets SET verify_status = 'verified', verify_code_hash = NULL, verify_expires = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(ticketId).run();
        await sysMsg("✅ Verified successfully");
      } else {
        const attempts = Number(tk.verify_attempts || 0) + 1;
        if (attempts >= 5) {
          await db.prepare("UPDATE support_tickets SET verify_status = NULL, verify_code_hash = NULL, verify_expires = NULL, verify_attempts = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(ticketId).run();
          await sysMsg("❌ Verification cancelled — too many incorrect codes. Ask support to start again.");
        } else {
          await db.prepare("UPDATE support_tickets SET verify_attempts = ? WHERE id = ?").bind(attempts, ticketId).run();
        }
      }
    }
  }
  // Light payload: a chat reply returns just the ticket list, not the
  // whole state/overview — the heavy response made the send button spin
  // long after the message itself had already landed.
  if (asAdmin) return json(request, { ok: true, tickets: await loadTickets(db, null, null, auth) });
  return json(request, { ok: true, tickets: await loadTickets(db, auth.uid) });
}

async function supportSweep(db, env) {
  const last = Number(await getSettingKey(db, "support_sweep_at", 0)) || 0;
  if (Date.now() - last < 10 * 60000) return;
  await setSettingKey(db, "support_sweep_at", Date.now());
  const sysMsg = async (tid, msgText) => { await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'system', ?)").bind(pubId("MSG"), tid, msgText).run(); };
  // Idle warning at 3 days without any activity.
  const warn = await db.prepare("SELECT id FROM support_tickets WHERE status IN ('pending', 'processing') AND idle_warned_at IS NULL AND COALESCE(updated_at, created_at) < datetime('now', '-3 days') LIMIT 20").all();
  for (const r of warn.results) {
    await sysMsg(r.id, "⏰ This chat has been inactive for 3 days. If there's no reply within 24 hours it will be closed automatically — just send a message to keep it open.");
    await db.prepare("UPDATE support_tickets SET idle_warned_at = CURRENT_TIMESTAMP WHERE id = ?").bind(r.id).run();
  }
  // Auto-close 24h after the warning if still inactive.
  const close = await db.prepare("SELECT id, user_id, subject FROM support_tickets WHERE status IN ('pending', 'processing') AND idle_warned_at IS NOT NULL AND idle_warned_at < datetime('now', '-1 day') AND COALESCE(updated_at, created_at) <= idle_warned_at LIMIT 20").all();
  for (const r of close.results) {
    await db.prepare("UPDATE support_tickets SET status = 'resolved', rating_asked = 1 WHERE id = ?").bind(r.id).run();
    await sysMsg(r.id, "This chat was closed automatically after 4 days without a reply. If you still need help, please start a new chat.");
    await notifyServer(db, r.user_id, "support", "Support chat closed", "Your support chat \"" + r.subject + "\" was closed automatically after 4 days without a reply.", "/support");
  }
  // Last-message checks: SLA alert (user waiting 2h+) and follow-up
  // nudge (admin replied, user silent for 24h).
  const open = await db.prepare("SELECT id, user_id, subject, status, updated_at, sla_alerted_at, nudged_at FROM support_tickets WHERE status != 'resolved' LIMIT 100").all();
  for (const t of open.results) {
    const lastMsg = await db.prepare("SELECT sender, created_at FROM ticket_messages WHERE ticket_id = ? AND sender != 'system' ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(t.id).first();
    if (!lastMsg) continue;
    const lastAt = new Date(String(lastMsg.created_at).replace(" ", "T") + "Z").getTime();
    const updatedAt = new Date(String(t.updated_at || "").replace(" ", "T") + "Z").getTime();
    if (lastMsg.sender === "user" && Date.now() - lastAt > 2 * 3600000 && (!t.sla_alerted_at || new Date(String(t.sla_alerted_at).replace(" ", "T") + "Z").getTime() < updatedAt)) {
      const u = await getUserRow(db, t.user_id);
      deferBg(sendAndLog(env, db, { userId: t.user_id, to: "solution.home.bd@gmail.com", kind: "alert", subject: "⏰ Support chat waiting over 2 hours — " + t.subject, text: "A support chat has been waiting for a reply for over 2 hours.\n\nUser: " + (u?.username || "") + " (" + (u?.email || "") + ")\nSubject: " + t.subject + "\n\nOpen the admin panel → Support to reply.", ip: null }));
      await db.prepare("UPDATE support_tickets SET sla_alerted_at = CURRENT_TIMESTAMP WHERE id = ?").bind(t.id).run();
    }
    if (lastMsg.sender === "admin" && t.status === "processing" && Date.now() - lastAt > 24 * 3600000 && (!t.nudged_at || new Date(String(t.nudged_at).replace(" ", "T") + "Z").getTime() < updatedAt)) {
      await sysMsg(t.id, "👋 Just checking in — do you still need help with this? Reply here and we'll continue right where we left off.");
      await db.prepare("UPDATE support_tickets SET nudged_at = CURRENT_TIMESTAMP WHERE id = ?").bind(t.id).run();
    }
  }
}

async function handleAdminCannedSave(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["support"])) return json(request, { error: "scope_denied" }, 403);
  const item = body.item || {};
  const title = String(item.title || "").trim().slice(0, 60);
  const text = String(item.text || "").trim().slice(0, 1000);
  if (!title || !text) return json(request, { error: "A title and the reply text are required." }, 400);
  const list = (await getSettingKey(db, "canned_replies", null)) || DEFAULT_CANNED.slice();
  if (item.id && list.some((x) => x.id === item.id)) {
    const ix = list.findIndex((x) => x.id === item.id);
    list[ix] = { id: item.id, title, text };
  } else {
    list.push({ id: pubId("CR"), title, text });
  }
  await setSettingKey(db, "canned_replies", list);
  return json(request, { ok: true, cannedReplies: list });
}

async function handleAdminCannedDelete(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["support"])) return json(request, { error: "scope_denied" }, 403);
  const list = ((await getSettingKey(db, "canned_replies", null)) || DEFAULT_CANNED.slice()).filter((x) => x.id !== String(body.id || ""));
  await setSettingKey(db, "canned_replies", list);
  return json(request, { ok: true, cannedReplies: list });
}

async function handleTicketVerifyStart(request, env, auth, body) {
  const db = env.DB;
  const ticketId = String(body.ticketId || "");
  const tk = await db.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(ticketId).first();
  if (!tk) return json(request, { error: "Ticket not found." }, 404);
  if (!ticketRouteAllowed(auth, tk.route || routeForSubject(tk.subject))) return json(request, { error: "scope_denied" }, 403);
  if (tk.status === "resolved") return json(request, { error: "This chat is resolved and closed." }, 400);
  const code = String(100000 + Math.floor(Math.random() * 900000));
  await db.prepare("UPDATE support_tickets SET verify_code_hash = ?, verify_expires = ?, verify_attempts = 0, verify_status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .bind(await sha256Hex(ticketId + ":" + code), Date.now() + 10 * 60000, ticketId).run();
  await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'system', ?)")
    .bind(pubId("MSG"), ticketId, "🔐 For verify it's you: a 6-digit code was sent to the account email address. Please send that code here in this chat.").run();
  await sendUserEmail(env, db, tk.user_id, "security", "Support verification code — NovaWallet", "Verify it's you", ["Our support team asked to verify your identity during a support chat.", "Send this code in the chat — it expires in 10 minutes. Never share it anywhere else."], code);
  await auditLog(db, auth, "ticket.verify_start", ticketId + " · user " + tk.user_id);
  return json(request, { ok: true, tickets: await loadTickets(db, null, null, auth) });
}

async function handleTicketVerifySet(request, env, auth, body) {
  const db = env.DB;
  const ticketId = String(body.ticketId || "");
  const tk = await db.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(ticketId).first();
  if (!tk) return json(request, { error: "Ticket not found." }, 404);
  if (!ticketRouteAllowed(auth, tk.route || routeForSubject(tk.subject))) return json(request, { error: "scope_denied" }, 403);
  const verified = !!body.verified;
  await db.prepare("UPDATE support_tickets SET verify_status = ?, verify_code_hash = NULL, verify_expires = NULL, verify_attempts = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
    .bind(verified ? "verified" : null, ticketId).run();
  await auditLog(db, auth, verified ? "ticket.verify_manual" : "ticket.unverify_manual", ticketId + " · user " + tk.user_id);
  return json(request, { ok: true, tickets: await loadTickets(db, null, null, auth) });
}

async function handleTicketSendPin(request, env, auth, body) {
  const db = env.DB;
  const ticketId = String(body.ticketId || "");
  const tk = await db.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(ticketId).first();
  if (!tk) return json(request, { error: "Ticket not found." }, 404);
  if (!ticketRouteAllowed(auth, tk.route || routeForSubject(tk.subject))) return json(request, { error: "scope_denied" }, 403);
  if (tk.status === "resolved") return json(request, { error: "This chat is resolved and closed." }, 400);
  const u = await getUserRow(db, tk.user_id);
  if (!u || !u.pin_hash) return json(request, { error: "This account has no PIN on record." }, 400);
  if (u.role === "admin") return json(request, { error: "PINs of admin accounts cannot be sent in chat." }, 403);
  // The PIN is 4 digits and the stored legacy hash is a fast FNV hash, so
  // the current PIN is recovered by trying the whole 0000-9999 space.
  let pin = null;
  for (let i = 0; i <= 9999; i++) {
    const cand = String(i).padStart(4, "0");
    if (hashSecret(cand) === u.pin_hash) { pin = cand; break; }
  }
  if (!pin) return json(request, { error: "Could not recover this account's PIN." }, 400);
  // Only a marker is stored — the plaintext PIN is never persisted. The
  // one-time reveal recomputes it from the stored hash at view time.
  await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'system', ?)")
    .bind(pubId("MSG"), ticketId, "PINSECURE::v2").run();
  await db.prepare("UPDATE support_tickets SET updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(ticketId).run();
  await auditLog(db, auth, "ticket.send_pin", ticketId + " · user " + tk.user_id);
  await notifyServer(db, tk.user_id, "support", "Support sent your PIN", "The support team sent your transaction PIN in your support chat.", "/support");
  return json(request, { ok: true, tickets: await loadTickets(db, null, null, auth) });
}

async function handleTicketDelete(request, env, auth, body) {
  const db = env.DB;
  const ticketId = String(body.ticketId || "");
  const tk = await db.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(ticketId).first();
  if (!tk) return json(request, { error: "Ticket not found." }, 404);
  if (!ticketRouteAllowed(auth, tk.route || routeForSubject(tk.subject))) return json(request, { error: "scope_denied" }, 403);
  await db.batch([
    db.prepare("DELETE FROM ticket_messages WHERE ticket_id = ?").bind(ticketId),
    db.prepare("DELETE FROM support_tickets WHERE id = ?").bind(ticketId),
  ]);
  await auditLog(db, auth, "ticket.delete", ticketId + " · " + tk.subject + " · user " + tk.user_id);
  return json(request, { ok: true, tickets: await loadTickets(db, null, null, auth) });
}

async function handleCardWishlistJoin(request, env, auth, body) {
  const db = env.DB;
  const uid = auth.uid;
  // KYC gate (owner's rule, 2026-11-23): only verified accounts may join.
  const kycRow = await db.prepare("SELECT status FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(uid).first();
  if (kycRow?.status !== "verified") return json(request, { error: "kyc_required" }, 403);
  const existing = await db.prepare("SELECT id FROM card_wishlist WHERE user_id = ?").bind(uid).first();
  if (existing) return json(request, { ok: true, already: true });
  await db.prepare("INSERT INTO card_wishlist (id, user_id, created_at) VALUES (?, ?, ?)").bind(pubId("CWL"), uid, new Date().toISOString()).run();
  const me = await getUserRow(db, uid);
  const first = (me?.full_name || "").split(" ")[0] || "there";
  await sendUserEmail(env, db, uid, "account", "You're on the NovaWallet card wishlist \u{1F4B3}", "You're on the list! \u{1F4B3}", [
    "Hi " + first + ", good news \u2014 your request for a NovaWallet virtual card has been received, and your name is now on the priority Cards wishlist.",
    "Virtual cards are in development. As a wishlist member, you will be among the very first to get access when they launch \u2014 pay online anywhere, straight from your NovaWallet balance.",
    "Thanks for being an early supporter of NovaWallet.",
  ], "\u{1F4B3} Virtual Card Wishlist \u2014 Joined");
  await notifyServer(db, uid, "info", "\u{1F4B3} You're on the Cards wishlist", "Your virtual card request was received. We'll notify you the moment Cards launch.", "/cards");
  return json(request, { ok: true, joined: true });
}

async function handleTicketPinReveal(request, env, auth, body) {
  const db = env.DB;
  const ticketId = String(body.ticketId || "");
  const messageId = String(body.messageId || "");
  const tk = await db.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(ticketId).first();
  if (!tk) return json(request, { error: "Ticket not found." }, 404);
  if (tk.user_id !== auth.uid) return json(request, { error: "not_your_ticket" }, 403);
  const msg = await db.prepare("SELECT * FROM ticket_messages WHERE id = ? AND ticket_id = ?").bind(messageId, ticketId).first();
  if (!msg || msg.sender !== "system" || typeof msg.text !== "string" || !msg.text.startsWith("PINSECURE::")) return json(request, { error: "PIN message not found." }, 404);
  // Atomic one-time claim: only the first reveal marks the row, and only
  // that caller receives the PIN. Every later attempt gets nothing.
  const upd = await db.prepare("UPDATE ticket_messages SET revealed_at = CURRENT_TIMESTAMP, text = 'PINSECURE::v2' WHERE id = ? AND revealed_at IS NULL").bind(messageId).run();
  if (!upd.meta || Number(upd.meta.changes || 0) === 0) return json(request, { error: "This PIN was already viewed \u2014 it can't be shown again." }, 409);
  // Legacy rows stored the PIN itself; new rows store only the marker and
  // the PIN is recomputed from the account's hash here, once.
  let pin = msg.text.slice("PINSECURE::".length);
  if (pin === "v2" || !/^\d{4}$/.test(pin)) {
    const u = await getUserRow(db, tk.user_id);
    pin = null;
    if (u?.pin_hash) for (let i = 0; i <= 9999; i++) { const cand = String(i).padStart(4, "0"); if (hashSecret(cand) === u.pin_hash) { pin = cand; break; } }
    if (!pin) return json(request, { error: "Could not recover this account's PIN." }, 400);
  }
  return json(request, { ok: true, pin });
}

async function handleAdminUserExtras(request, env, auth, targetUid) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["support", "finance"])) return json(request, { error: "scope_denied" }, 403);
  const u = await db.prepare("SELECT admin_notes, admin_tags FROM users WHERE id = ?").bind(targetUid).first();
  if (!u) return json(request, { error: "user_not_found" }, 404);
  const ses = await db.prepare("SELECT * FROM user_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 15").bind(targetUid).all();
  const eml = await db.prepare("SELECT * FROM email_log WHERE user_id = ? ORDER BY created_at DESC LIMIT 30").bind(targetUid).all();
  const aud = await db.prepare("SELECT * FROM audit_logs WHERE actor = ? OR detail LIKE ? ORDER BY created_at DESC LIMIT 40").bind(targetUid, "%" + targetUid + "%").all();
  const refBy = await db.prepare("SELECT r.referrer_id AS rid, p.full_name AS name, us.username AS username FROM referrals r JOIN users us ON us.id = r.referrer_id LEFT JOIN user_profiles p ON p.user_id = us.id WHERE r.referred_id = ?").bind(targetUid).first();
  const refs = await db.prepare("SELECT r.referred_id AS rid, r.created_at AS cat, p.full_name AS name, us.username AS username FROM referrals r JOIN users us ON us.id = r.referred_id LEFT JOIN user_profiles p ON p.user_id = us.id WHERE r.referrer_id = ? ORDER BY r.created_at DESC LIMIT 50").bind(targetUid).all();
  const earn = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND category = 'referral' AND status = 'completed'").bind(targetUid).first();
  const sameIp = await db.prepare("SELECT DISTINCT s2.user_id AS uid2, s2.ip AS ip, p.full_name AS name, us.username AS username FROM user_sessions s1 JOIN user_sessions s2 ON s2.ip = s1.ip AND s2.user_id != s1.user_id JOIN users us ON us.id = s2.user_id LEFT JOIN user_profiles p ON p.user_id = us.id WHERE s1.user_id = ? AND s1.ip != '' LIMIT 10").bind(targetUid).all();
  const otp = await db.prepare("SELECT COUNT(*) AS n FROM email_log WHERE user_id = ? AND kind IN ('otp', 'verify') AND created_at >= ?").bind(targetUid, Date.now() - 7 * 86400000).first();
  return json(request, { ok: true, extras: {
    notes: u.admin_notes || "", tags: u.admin_tags ? String(u.admin_tags).split(",").map(x => x.trim()).filter(Boolean) : [],
    sessions: ses.results.map(x => ({ id: x.id, device: x.device || "", ip: x.ip || "", createdAt: isoOf(x.created_at), lastSeenAt: x.last_seen_at ? isoOf(x.last_seen_at) : null, revoked: !!x.revoked })),
    emails: eml.results.map(e => ({ id: e.id, kind: e.kind, subject: e.subject, status: e.status, createdAt: new Date(Number(e.created_at)).toISOString() })),
    audit: aud.results.map(a => ({ id: String(a.id), actor: a.actor, action: a.action, detail: a.detail, createdAt: isoOf(a.created_at) })),
    referredBy: refBy ? { id: refBy.rid, name: refBy.name || "", username: refBy.username } : null,
    referrals: refs.results.map(r => ({ id: r.rid, name: r.name || "", username: r.username, createdAt: isoOf(r.cat) })),
    referralEarningsBdt: Number(earn?.total || 0),
    sameIpUsers: sameIp.results.map(r => ({ id: r.uid2, name: r.name || "", username: r.username, ip: r.ip })),
    otpCount7d: Number(otp?.n || 0),
  } });
}

async function handleAdminUserNotes(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["support", "finance"])) return json(request, { error: "scope_denied" }, 403);
  const targetUid = String(body.userId || "");
  const notes = String(body.notes || "").slice(0, 2000);
  const tags = Array.isArray(body.tags) ? body.tags.map(x => String(x).slice(0, 24)).filter(Boolean).slice(0, 8).join(",") : "";
  const upd = await db.prepare("UPDATE users SET admin_notes = ?, admin_tags = ? WHERE id = ?").bind(notes, tags, targetUid).run();
  if (!upd.meta || Number(upd.meta.changes || 0) === 0) return json(request, { error: "user_not_found" }, 404);
  await auditLog(db, auth, "user.notes", targetUid + " tags=" + (tags || "-"));
  return json(request, { ok: true });
}

// DELETE USER (full admin only): removes the Firebase login FIRST (if that
// fails, nothing is deleted), then every D1 trace of the account — profile,
// wallet, money history, chats, KYC, referrals, sessions, logs — children
// before parents so the foreign keys hold.
async function handleAdminDeleteUser(request, env, auth, body) {
  if (auth.scope !== "full") return json(request, { error: "scope_denied" }, 403);
  const db = env.DB;
  const targetId = String(body.userId || "");
  if (!targetId) return json(request, { error: "userId required" }, 400);
  if (targetId === auth.uid) return json(request, { error: "You cannot delete your own account." }, 400);
  const t = await db.prepare("SELECT id, email, username, role FROM users WHERE id = ?").bind(targetId).first();
  if (!t) return json(request, { error: "User not found." }, 404);
  if (t.role === "admin") return json(request, { error: "Admin accounts cannot be deleted." }, 400);
  if (env.FIREBASE_SA) {
    try {
      const tok = await firebaseAdminToken(env);
      const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:delete", { method: "POST", headers: { "Authorization": "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ localId: targetId }) });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        const msg = String(j?.error?.message || ("http_" + r.status));
        if (!msg.includes("USER_NOT_FOUND")) return json(request, { error: "Could not delete the login (" + msg + "). Nothing was deleted." }, 502);
      }
    } catch (e) {
      return json(request, { error: "Could not delete the login (" + String(e?.message || e) + "). Nothing was deleted." }, 502);
    }
  }
  const U = targetId, E = t.email;
  const d = (sql, ...b) => db.prepare(sql).bind(...b);
  await db.batch([
    d("DELETE FROM ticket_messages WHERE ticket_id IN (SELECT id FROM support_tickets WHERE user_id = ?)", U),
    d("DELETE FROM referral_commissions WHERE referral_id IN (SELECT id FROM referrals WHERE referrer_id = ? OR referred_id = ?) OR source_transaction IN (SELECT id FROM transactions WHERE user_id = ?)", U, U, U),
    d("DELETE FROM loan_repayments WHERE loan_id IN (SELECT id FROM loans WHERE user_id = ?) OR transaction_id IN (SELECT id FROM transactions WHERE user_id = ?)", U, U),
    d("DELETE FROM transaction_ledger WHERE transaction_id IN (SELECT id FROM transactions WHERE user_id = ?) OR transaction_id IN (SELECT public_id FROM transactions WHERE user_id = ?)", U, U),
    d("DELETE FROM transfers WHERE from_user = ? OR to_user = ?", U, U),
    d("DELETE FROM support_tickets WHERE user_id = ?", U),
    d("DELETE FROM notifications WHERE user_id = ?", U),
    d("DELETE FROM deposits WHERE user_id = ?", U),
    d("DELETE FROM withdrawals WHERE user_id = ?", U),
    d("DELETE FROM stakes WHERE user_id = ?", U),
    d("DELETE FROM kyc_submissions WHERE user_id = ?", U),
    d("DELETE FROM level_upgrade_requests WHERE user_id = ?", U),
    d("DELETE FROM card_wishlist WHERE user_id = ?", U),
    d("DELETE FROM watchlists WHERE user_id = ?", U),
    d("DELETE FROM payment_methods WHERE user_id = ?", U),
    d("DELETE FROM user_payment_methods WHERE user_id = ?", U),
    d("DELETE FROM push_subscriptions WHERE user_id = ?", U),
    d("DELETE FROM step_up_grants WHERE user_id = ?", U),
    d("DELETE FROM user_sessions WHERE user_id = ?", U),
    d("DELETE FROM user_email_prefs WHERE user_id = ?", U),
    d("DELETE FROM email_changes WHERE user_id = ?", U),
    d("DELETE FROM client_errors WHERE user_id = ?", U),
    d("DELETE FROM loans WHERE user_id = ?", U),
    d("DELETE FROM loan_applications WHERE user_id = ?", U),
  ]);
  await db.batch([
    d("DELETE FROM referrals WHERE referrer_id = ? OR referred_id = ?", U, U),
    d("DELETE FROM audit_logs WHERE actor = ?", U),
    d("DELETE FROM admin_users WHERE user_id = ?", U),
    d("DELETE FROM email_log WHERE user_id = ? OR to_email = ?", U, E),
    d("DELETE FROM password_otps WHERE user_id = ? OR email = ?", U, E),
    d("DELETE FROM email_verifications WHERE email = ?", E),
    d("DELETE FROM transactions WHERE user_id = ?", U),
    d("DELETE FROM wallet_balances WHERE wallet_id IN (SELECT id FROM wallets WHERE user_id = ?)", U),
    d("DELETE FROM wallets WHERE user_id = ?", U),
    d("DELETE FROM user_profiles WHERE user_id = ?", U),
    d("DELETE FROM users WHERE id = ?", U),
  ]);
  await auditLog(db, auth, "user.delete", "Deleted user " + t.username + " (" + E + ") — login + all data removed");
  return json(request, { ok: true });
}
async function handleAdminUserMessage(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["support", "finance"])) return json(request, { error: "scope_denied" }, 403);
  const targetUid = String(body.userId || "");
  const title = String(body.title || "").trim().slice(0, 120);
  const text = String(body.body || "").trim().slice(0, 1000);
  if (!title || !text) return json(request, { error: "Title and message are required." }, 400);
  const u = await db.prepare("SELECT id FROM users WHERE id = ?").bind(targetUid).first();
  if (!u) return json(request, { error: "user_not_found" }, 404);
  await notifyServer(db, targetUid, "account", title, text, "/");
  if (body.email) { try { await sendUserEmail(env, db, targetUid, "account", title, title, [text]); } catch { /* best effort */ } }
  await auditLog(db, auth, "user.message", targetUid + " " + title);
  return json(request, { ok: true });
}

async function handleAdminSessionRevoke(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["support", "finance"])) return json(request, { error: "scope_denied" }, 403);
  const sid = String(body.sessionId || "");
  const row = await db.prepare("SELECT user_id FROM user_sessions WHERE id = ?").bind(sid).first();
  if (!row) return json(request, { error: "session_not_found" }, 404);
  if (row.user_id !== auth.uid) {
    const target = await getUserRow(db, row.user_id);
    if (target?.role === "admin" && auth.scope !== "full") return json(request, { error: "Only the full admin can revoke another admin's session." }, 403);
  }
  await db.prepare("UPDATE user_sessions SET revoked = 1 WHERE id = ?").bind(sid).run();
  await auditLog(db, auth, "user.session_revoke", row.user_id + " " + sid);
  return json(request, { ok: true });
}

async function handleTicketResolve(request, env, auth, body) {
  const db = env.DB;
  const ticketId = String(body.ticketId || "");
  const tk = await db.prepare("SELECT * FROM support_tickets WHERE id = ?").bind(ticketId).first();
  if (!tk) return json(request, { error: "Ticket not found." }, 404);
  if (!ticketRouteAllowed(auth, tk.route || routeForSubject(tk.subject))) return json(request, { error: "scope_denied" }, 403);
  await db.prepare("UPDATE support_tickets SET status = 'resolved', rating_asked = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(ticketId).run();
  await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'system', '⭐ This chat was resolved. How was your support experience? Send 👍 or 👎 to rate it.')").bind(pubId("MSG"), ticketId).run();
  await notifyServer(db, tk.user_id, "support", "Support chat resolved", "Your support chat \"" + tk.subject + "\" was marked resolved and closed.", "/support");
  return json(request, { ok: true, tickets: await loadTickets(db, null, null, auth) });
}

async function handleLevelRequest(request, env, auth, body) {
  const db = env.DB;
  const toLevel = Number(body.toLevel);
  const me = await getUserRow(db, auth.uid);
  if (!me) return json(request, { error: "profile_not_bootstrapped" }, 404);
  const cur = Number(me.level);
  if (toLevel !== cur + 1 || toLevel > 4) return json(request, { error: "You can only request the next level." }, 400);
  if (toLevel === 2) {
    const kycRow = await db.prepare("SELECT status FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(auth.uid).first();
    if (kycRow?.status !== "verified") return json(request, { error: "KYC required: submit your ID first (Profile → KYC verification)." }, 400);
  }
  const pending = await db.prepare("SELECT id FROM level_upgrade_requests WHERE user_id = ? AND status = 'pending'").bind(auth.uid).first();
  if (pending) return json(request, { error: "You already have a pending upgrade request." }, 400);
  const id = pubId("LVR");
  await db.prepare("INSERT INTO level_upgrade_requests (id, user_id, from_level, to_level, status) VALUES (?, ?, ?, ?, 'pending')")
    .bind(id, auth.uid, cur, toLevel).run();
  await notifyAdminsServer(db, "upgrade", "⬆️ Level upgrade request", (me.username || "A user") + " requested Level " + toLevel + " — review it in Levels.", "/admin?tab=levels");
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

// Level definitions live in platform_settings ('levels') so admin edits
// persist server-side and reach every device; mirrors the app seed.
const LEVEL_DEFAULTS = [
  { level: 1, name: 'Level 1', tagline: 'Start your wallet journey', dailyLimit: 25000, monthlyLimit: 200000, loanLimit: 0, depositRequired: 0, feeDiscountPct: 0, requirement: 'Default for every new account', gradient: 'from-slate-500 to-slate-700' },
  { level: 2, name: 'Level 2', tagline: 'For verified everyday users', dailyLimit: 50000, monthlyLimit: 500000, loanLimit: 30000, depositRequired: 10000, feeDiscountPct: 5, requirement: 'Total deposits 82.64 USDT OR 50 referrals', gradient: 'from-slate-400 to-slate-600' },
  { level: 3, name: 'Level 3', tagline: 'Higher limits, lower fees', dailyLimit: 100000, monthlyLimit: 1000000, loanLimit: 60000, depositRequired: 50000, feeDiscountPct: 10, requirement: 'KYC verified + 20 completed transactions', gradient: 'from-amber-500 to-yellow-600' },
  { level: 4, name: 'Level 4', tagline: 'Maximum limits, priority support', dailyLimit: 250000, monthlyLimit: 2500000, loanLimit: 100000, depositRequired: 200000, feeDiscountPct: 20, requirement: 'KYC verified + 50 transactions + admin review', gradient: 'from-violet-600 to-indigo-700' },
];

async function handleAdminSetStatus(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const target = String(body.userId || "");
  const status = String(body.status || "");
  if (!["active", "frozen", "suspended"].includes(status)) return json(request, { error: "Invalid status." }, 400);
  const u = await getUserRow(db, target);
  if (!u) return json(request, { error: "User not found." }, 404);
  if (target === auth.uid && status !== "active") return json(request, { error: "You cannot freeze or suspend your own account." }, 400);
  await db.prepare("UPDATE users SET status = ? WHERE id = ?").bind(status, target).run();
  await auditLog(db, auth, "user." + status, target);
  await notifyServer(db, target, "security",
    status === "frozen" ? "❄️ Wallet frozen" : status === "suspended" ? "⛔ Account suspended" : "✅ Account reactivated",
    status === "frozen" ? "Your wallet has been frozen by an admin. You cannot send, withdraw or trade until it is unfrozen. Contact support if this is unexpected."
      : status === "suspended" ? "Your account has been suspended by an admin. All transactions are blocked. Contact support for help."
      : "Your account is active again. All features are available.", null);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminSetLevel(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const target = String(body.userId || "");
  const level = Math.round(Number(body.level));
  if (!(level >= 1 && level <= 4)) return json(request, { error: "Level must be between 1 and 4." }, 400);
  const u = await getUserRow(db, target);
  if (!u) return json(request, { error: "User not found." }, 404);
  const prevLevel = Number(u.level);
  await db.prepare("UPDATE users SET level = ? WHERE id = ?").bind(level, target).run();
  await auditLog(db, auth, "level.set", target + " → Level " + level);
  await notifyServer(db, target, "security", "Account level changed", "An admin set your account to Level " + level + ".", null);
  await sendUserEmail(env, db, target, "account", level > prevLevel ? "Your NovaWallet level was upgraded — you are now Level " + level + " 🎉" : "Your NovaWallet level was updated to Level " + level, level > prevLevel ? "Level upgraded" : "Level updated", ["Your account level was changed from Level " + prevLevel + " to Level " + level + " by our team.", level > prevLevel ? "Your new limits and benefits are active right away." : "If you have questions about this change, reply to this email or open a support chat."], "Level " + level);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminLevelDef(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const level = Math.round(Number(body.level));
  const patch = body.patch || {};
  const defs = await getSettingKey(db, "levels", null) || LEVEL_DEFAULTS.slice();
  const def = defs.find((x) => x.level === level);
  if (!def) return json(request, { error: "Level not found." }, 404);
  for (const k of ["name", "tagline", "requirement", "gradient"]) if (typeof patch[k] === "string") def[k] = patch[k].slice(0, 200);
  for (const k of ["dailyLimit", "monthlyLimit", "loanLimit", "depositRequired", "feeDiscountPct"]) if (typeof patch[k] === "number" && isFinite(patch[k])) def[k] = Math.max(0, Math.round(patch[k]));
  await setSettingKey(db, "levels", defs);
  if (typeof patch.feeDiscountPct === "number") {
    await db.prepare("UPDATE account_levels SET fee_discount_pct = ? WHERE level = ?").bind(def.feeDiscountPct, level).run();
  }
  await auditLog(db, auth, "level.update", "Level " + level + " definition updated");
  return json(request, { ok: true, overview: await overviewFor(db, auth) });
}

async function handleAdminLevelDecide(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const row = await db.prepare("SELECT * FROM level_upgrade_requests WHERE id = ?").bind(String(body.id || "")).first();
  if (!row || row.status !== "pending") return json(request, { error: "Request not found or already decided." }, 404);
  const ok = !!body.ok;
  await db.prepare("UPDATE level_upgrade_requests SET status = ?, reviewed_by = ? WHERE id = ?")
    .bind(ok ? "approved" : "rejected", auth.uid, row.id).run();
  if (ok) await db.prepare("UPDATE users SET level = ? WHERE id = ?").bind(Number(row.to_level), row.user_id).run();
  await auditLog(db, auth, ok ? "level.approve" : "level.reject", row.user_id + " → Level " + row.to_level);
  await notifyServer(db, row.user_id, "security", ok ? "🎉 Level upgraded" : "Upgrade request rejected",
    ok ? "Your account is now Level " + row.to_level + ". Higher limits are active." : "Your upgrade request was not approved. Check the level requirements and try again.", null);
  await sendUserEmail(env, db, row.user_id, "account", ok ? "Your NovaWallet level was upgraded — you are now Level " + row.to_level + " 🎉" : "Your NovaWallet level upgrade request was not approved", ok ? "Level upgraded" : "Upgrade request update", [ok ? "Great news — your upgrade request was approved and your account is now Level " + row.to_level + ". Your higher limits and benefits are active right away." : "Your request to upgrade to Level " + row.to_level + " was not approved this time. Please check the level requirements in the app and try again when you meet them."], ok ? "Level " + row.to_level : undefined);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminNewsSave(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["content"])) return json(request, { error: "scope_denied" }, 403);
  const n = body.item || {};
  const title = String(n.title || "").trim().slice(0, 200);
  if (!title) return json(request, { error: "A headline is required." }, 400);
  const fields = [title, String(n.category || "Market").slice(0, 40), String(n.excerpt || "").slice(0, 300),
    String(n.body || "").slice(0, 8000), String(n.source || "NovaWallet").slice(0, 60),
    n.featured ? 1 : 0, n.coin ? String(n.coin).slice(0, 10) : null, String(n.gradient || "from-violet-600 via-purple-600 to-indigo-600").slice(0, 80)];
  if (n.id) {
    await db.prepare("UPDATE news SET title = ?, category = ?, excerpt = ?, body = ?, source = ?, featured = ?, coin = ?, gradient = ? WHERE id = ?")
      .bind(...fields, String(n.id)).run();
  } else {
    await db.prepare("INSERT INTO news (id, title, category, excerpt, body, source, featured, coin, published_by, gradient) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(pubId("NEWS"), ...fields.slice(0, 6), fields[6], auth.uid, fields[7]).run();
  }
  await auditLog(db, auth, "news.publish", title);
  return json(request, { ok: true, overview: await overviewFor(db, auth) });
}

async function handleAdminNewsDelete(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["content"])) return json(request, { error: "scope_denied" }, 403);
  await db.prepare("DELETE FROM news WHERE id = ?").bind(String(body.id || "")).run();
  await auditLog(db, auth, "news.delete", String(body.id || ""));
  return json(request, { ok: true, overview: await overviewFor(db, auth) });
}

async function handleAdminBannerToggle(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["content"])) return json(request, { error: "scope_denied" }, 403);
  await db.prepare("UPDATE banners SET is_active = 1 - is_active WHERE id = ?").bind(String(body.id || "")).run();
  return json(request, { ok: true, overview: await overviewFor(db, auth) });
}

async function handleAdminBannerSave(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["content"])) return json(request, { error: "scope_denied" }, 403);
  const title = String(body.title || "").trim().slice(0, 120);
  if (!title) return json(request, { error: "A banner title is required." }, 400);
  const subtitle = String(body.subtitle || "").trim().slice(0, 200);
  const gradient = String(body.gradient || "from-violet-600 via-purple-600 to-indigo-600").slice(0, 80);
  const active = body.active === false ? 0 : 1;
  if (body.id) {
    await db.prepare("UPDATE banners SET title = ?, subtitle = ?, gradient = ?, is_active = ? WHERE id = ?").bind(title, subtitle, gradient, active, String(body.id)).run();
    await auditLog(db, auth, "banner.update", String(body.id) + " · " + title);
  } else {
    const mx = await db.prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM banners").first();
    const id = pubId("BNR");
    await db.prepare("INSERT INTO banners (id, title, subtitle, gradient, is_active, sort_order) VALUES (?, ?, ?, ?, ?, ?)").bind(id, title, subtitle, gradient, active, Number(mx?.m || 0) + 1).run();
    await auditLog(db, auth, "banner.create", id + " · " + title);
  }
  return json(request, { ok: true, overview: await overviewFor(db, auth) });
}

async function handleAdminBannerDelete(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["content"])) return json(request, { error: "scope_denied" }, 403);
  await db.prepare("DELETE FROM banners WHERE id = ?").bind(String(body.id || "")).run();
  await auditLog(db, auth, "banner.delete", String(body.id || ""));
  return json(request, { ok: true, overview: await overviewFor(db, auth) });
}

async function handleAdminBannerMove(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["content"])) return json(request, { error: "scope_denied" }, 403);
  const rows = await db.prepare("SELECT id, sort_order FROM banners ORDER BY sort_order ASC").all();
  const list = rows.results;
  const i = list.findIndex((b) => b.id === String(body.id || ""));
  const j = body.dir === "up" ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= list.length) return json(request, { ok: true, overview: await overviewFor(db, auth) });
  const a = list[i], b = list[j];
  await db.batch([
    db.prepare("UPDATE banners SET sort_order = ? WHERE id = ?").bind(b.sort_order, a.id),
    db.prepare("UPDATE banners SET sort_order = ? WHERE id = ?").bind(a.sort_order, b.id),
  ]);
  await auditLog(db, auth, "banner.move", a.id + (body.dir === "up" ? " moved up" : " moved down"));
  return json(request, { ok: true, overview: await overviewFor(db, auth) });
}

async function handleAdminSettings(request, env, auth, body) {
  const db = env.DB;
  if (auth.scope !== "full") return json(request, { error: "scope_denied" }, 403);
  const s = body.settings || {};
  if (s.sendFeePct != null || s.cashoutFeePct != null) {
    const cur = await getSettingKey(db, "fees", {});
    await setSettingKey(db, "fees", { send_pct: s.sendFeePct ?? cur.send_pct ?? 0.5, cashout_pct: s.cashoutFeePct ?? cur.cashout_pct ?? 1.5 });
  }
  if (s.referralPct != null) await setSettingKey(db, "referral", { commission_pct: s.referralPct });
  if (s.loanRatePct != null || s.minLoan != null || s.maxLoan != null || s.loanLimit != null) {
    const cur = await getSettingKey(db, "loan", {});
    await setSettingKey(db, "loan", { rate_pct: s.loanRatePct ?? cur.rate_pct ?? 12, min: s.minLoan ?? cur.min ?? 1000, max: s.maxLoan ?? cur.max ?? 100000, limit: s.loanLimit ?? cur.limit ?? 100000 });
  }
  if (s.bdtPerUsd != null) await setSettingKey(db, "rates", { bdt_per_usd: s.bdtPerUsd });
  if (s.maintenance != null) await setSettingKey(db, "maintenance", { enabled: !!s.maintenance });
  if (s.platformName != null) await setSettingKey(db, "platform", { name: String(s.platformName).slice(0, 40) });
  if (s.features != null) await setSettingKey(db, "features", { ...FEATURE_DEFAULTS, ...s.features });
  if (s.stepUpThresholdBdt != null) await setSettingKey(db, "security", { stepUpThresholdBdt: Math.max(0, Number(s.stepUpThresholdBdt) || 0) });
  if (s.firstDepositBonusPct != null || s.firstDepositBonusCapUsdt != null) {
    const curPromo = await getSettingKey(db, "promo", {});
    await setSettingKey(db, "promo", {
      firstDepositBonusPct: s.firstDepositBonusPct != null ? Math.max(0, Math.min(200, Number(s.firstDepositBonusPct) || 0)) : (curPromo.firstDepositBonusPct ?? 100),
      firstDepositBonusCapUsdt: s.firstDepositBonusCapUsdt != null ? Math.max(0, Number(s.firstDepositBonusCapUsdt) || 0) : (curPromo.firstDepositBonusCapUsdt ?? 100),
    });
  }
  if (Array.isArray(s.payMethods)) await setSettingKey(db, "paymethods", s.payMethods);
  await auditLog(db, auth, "settings.update", Object.keys(s).join(","));
  return json(request, { ok: true, overview: await overviewFor(db, auth), state: await loadState(db, auth.uid) });
}

async function handleAdminBroadcast(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["content"])) return json(request, { error: "scope_denied" }, 403);
  const title = String(body.title || "").trim().slice(0, 120);
  const text = String(body.body || "").trim().slice(0, 500);
  if (!title || !text) return json(request, { error: "Title and message are required." }, 400);
  const users = await db.prepare("SELECT id FROM users").all();
  const stmts = users.results.map((u) => db.prepare("INSERT INTO notifications (id, user_id, kind, title, body, link) VALUES (?, ?, 'announcement', ?, ?, NULL)")
    .bind(pubId("NTF"), u.id, title, text));
  if (stmts.length) await db.batch(stmts);
  await auditLog(db, auth, "broadcast", title + " → " + users.results.length + " users");
  return json(request, { ok: true, sent: users.results.length, overview: await overviewFor(db, auth) });
}

async function handleAdminSetScope(request, env, auth, body) {
  const db = env.DB;
  if (auth.scope !== "full") return json(request, { error: "scope_denied" }, 403);
  const target = String(body.userId || "");
  const scope = ["full", "finance", "content", "support"].includes(body.scope) ? body.scope : null;
  if (!scope) return json(request, { error: "Invalid scope." }, 400);
  const row = await getUserRow(db, target);
  if (!row || row.role !== "admin") return json(request, { error: "Target is not an admin." }, 400);
  await db.prepare("UPDATE users SET admin_scope = ? WHERE id = ?").bind(scope === "full" ? null : scope, target).run();
  await auditLog(db, auth, "admin.scope", target + " → " + scope);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminSetRole(request, env, auth, body) {
  const db = env.DB;
  if (auth.scope !== "full") return json(request, { error: "scope_denied" }, 403);
  const target = String(body.userId || "");
  if (target === auth.uid) return json(request, { error: "You cannot change your own role." }, 400);
  const role = body.role === "admin" ? "admin" : "user";
  const row = await getUserRow(db, target);
  if (!row) return json(request, { error: "User not found." }, 404);
  await db.prepare("UPDATE users SET role = ?, admin_scope = ? WHERE id = ?")
    .bind(role, role === "admin" ? (row.admin_scope || "support") : null, target).run();
  await auditLog(db, auth, "admin.role", target + " → " + role);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminBackup(request, env, auth) {
  const db = env.DB;
  if (auth.scope !== "full") return json(request, { error: "scope_denied" }, 403);
  const tables = ["users", "user_profiles", "wallets", "wallet_balances", "transactions", "deposits", "withdrawals", "loans", "stakes", "kyc_submissions", "support_tickets", "ticket_messages", "level_upgrade_requests", "notifications", "news", "banners", "platform_settings"];
  const dump = { exportedAt: new Date().toISOString(), service: "novawallet-backup", tables: {} };
  for (const t of tables) {
    const rows = await db.prepare(`SELECT * FROM ${t}`).all();
    dump.tables[t] = rows.results;
  }
  // Returned as JSON; the admin client turns it into a file download so
  // the normal CORS/JSON path applies.
  return json(request, { ok: true, backup: dump });
}

// ---- KYC ----------------------------------------------------------------------
// Submissions live in kyc_submissions (photos as data URLs in doc_url /
// face_url). The latest row's status IS the user's KYC status — state and
// directory expose the status + document meta, photos are served only by
// the admin review endpoint so state pulls stay light.
// ---- AI auto-checks (flag-only) ----------------------------------------------
// After a KYC submission or a loan application lands, a vision model reads
// the document photo (name + number + is it really an ID), compares the
// document face with the selfie, and stores verdicts on the row. FLAG-ONLY:
// nothing is approved or rejected by AI — the admin decides, with the flags
// in front of them. Any AI failure records {error:"unavailable"} and the
// normal manual flow continues untouched.
const AI_VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const EXTRACT_PROMPT = "This is a photo of an identity document. Extract: (1) the person's full name exactly as printed, (2) the document number exactly as printed, (3) whether the image really shows an identity document (national ID card, passport or driving licence) as opposed to a screenshot, a random photo or something else. Reply with JSON only, no other text: {\"name\": \"...\", \"number\": \"...\", \"is_id_document\": true}";
const FACE_DESC_PROMPT = "Describe the person's face in this image. Reply with JSON only, no other text: {\"gender\": \"male or female\", \"age\": \"teens/20s/30s/40s/50+\", \"beard\": \"none/light/full\", \"glasses\": true, \"hair\": \"short/long/bald\"}. If there is no clear human face, reply {\"no_face\": true}.";
// Face checking is attribute-based: the vision runtime takes ONE image per
// call and the face printed on a document is too small for a reliable
// side-by-side match, so each photo is described separately (single-image
// calls are accurate) and the attributes are compared in code. This catches
// the common fraud — somebody else's document with your selfie — while
// staying honest: it is a flag for the admin, not biometrics.
async function describeFace(env, dataUrl) {
  const j = await aiVision(env, [
    { type: "text", text: FACE_DESC_PROMPT },
    { type: "image_url", image_url: { url: dataUrl } },
  ]);
  if (!j) return null;
  if (j.no_face) return { noFace: true };
  const beardRaw = String(j.beard || "").toLowerCase();
  const ageRaw = String(j.age || "").toLowerCase();
  const hairRaw = String(j.hair || "").toLowerCase();
  const gRaw = String(j.gender || "").toLowerCase();
  return {
    gender: gRaw.includes("female") ? "female" : gRaw.includes("male") ? "male" : "",
    ageBand: ageRaw.includes("teen") ? 0 : ageRaw.includes("20") ? 1 : ageRaw.includes("30") ? 2 : ageRaw.includes("40") ? 3 : ageRaw.includes("50") || ageRaw.includes("60") ? 4 : -1,
    beard: beardRaw.includes("full") || beardRaw.includes("long") || beardRaw.includes("heavy") ? 2 : beardRaw.includes("none") || beardRaw.includes("clean") || beardRaw.includes("no") ? 0 : 1,
    glasses: j.glasses === true,
    hair: hairRaw.includes("bald") ? "bald" : hairRaw.includes("long") ? "long" : "short",
  };
}
function faceSummary(a) {
  if (!a) return "";
  if (a.noFace) return "no face seen";
  const age = ["teens", "20s", "30s", "40s", "50+"][a.ageBand] || "?";
  return [a.gender || "?", age, a.beard === 2 ? "full beard" : a.beard === 1 ? "light beard" : "no beard", a.glasses ? "glasses" : "no glasses", a.hair + " hair"].join(", ");
}
function faceVerdictFromAttrs(doc, selfie) {
  if (!doc || !selfie) return null;
  if (doc.noFace || selfie.noFace) return { verdict: "no_face", note: doc.noFace ? "No clear face on the document photo" : "No clear face in the selfie" };
  if (doc.gender && selfie.gender && doc.gender !== selfie.gender) return { verdict: "mismatch", note: "Gender differs between document and selfie" };
  let strong = 0, weak = 0; const notes = [];
  const beardDelta = Math.abs(doc.beard - selfie.beard);
  if (beardDelta === 2) { strong++; notes.push("beard differs (document: " + (doc.beard === 2 ? "full" : "none") + ", selfie: " + (selfie.beard === 2 ? "full" : "none") + ")"); }
  else if (beardDelta === 1) weak++;
  if (doc.ageBand >= 0 && selfie.ageBand >= 0 && Math.abs(doc.ageBand - selfie.ageBand) >= 2) { strong++; notes.push("age looks very different"); }
  if (doc.glasses !== selfie.glasses) { weak++; notes.push("glasses differ"); }
  if (doc.hair !== selfie.hair) weak++;
  if (strong >= 1 && strong + weak >= 2) return { verdict: "mismatch", note: notes.join("; ") };
  if (strong === 1 || weak >= 2) return { verdict: "uncertain", note: notes.join("; ") || "Some features differ" };
  return { verdict: "match", note: "" };
}
function parseAiJson(v) {
  if (v && typeof v === "object") return v;
  if (typeof v !== "string") return null;
  const m = v.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}
async function aiVision(env, parts) {
  if (!env.AI) return null;
  try {
    const r = await env.AI.run(AI_VISION_MODEL, { messages: [{ role: "user", content: parts }] });
    return parseAiJson(r?.response);
  } catch { return null; }
}
const nameTokens = (x) => String(x || "").toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean)
  .map(t => (t === "md" || t === "mohammed" || t === "mohamed" || t === "muhammad") ? "mohammad" : t)
  .filter(t => !["mr", "mrs", "mst", "miss"].includes(t));
function nameVerdict(extracted, expected) {
  const a = nameTokens(extracted), b = nameTokens(expected);
  if (!a.length || !b.length) return "unknown";
  const setB = new Set(b);
  const hit = a.filter(t => setB.has(t)).length;
  const score = hit / Math.max(a.length, b.length);
  return score >= 0.99 ? "match" : score >= 0.5 ? "partial" : "mismatch";
}
async function extractFromDoc(env, docDataUrl) {
  const j = await aiVision(env, [
    { type: "text", text: EXTRACT_PROMPT },
    { type: "image_url", image_url: { url: docDataUrl } },
  ]);
  if (!j) return null;
  return {
    extractedName: String(j.name || "").slice(0, 80),
    extractedNumber: String(j.number || "").slice(0, 60),
    docGenuine: j.is_id_document === true ? "yes" : j.is_id_document === false ? "no" : "unknown",
  };
}
async function runKycAutoChecks(env, db, subId) {
  const checks = { ranAt: new Date().toISOString() };
  try {
    const sub = await db.prepare("SELECT * FROM kyc_submissions WHERE id = ?").bind(subId).first();
    if (!sub) return;
    const prof = await db.prepare("SELECT full_name FROM user_profiles WHERE user_id = ?").bind(sub.user_id).first();
    let any = false;
    if (sub.doc_url) {
      let ext = await extractFromDoc(env, sub.doc_url);
      if (!ext) ext = await extractFromDoc(env, sub.doc_url);
      if (ext) {
        any = true;
        Object.assign(checks, ext);
        checks.numberMatch = ext.extractedNumber ? (normDocNumber(ext.extractedNumber) === normDocNumber(sub.doc_number) ? "match" : "mismatch") : "unknown";
        checks.nameMatch = nameVerdict(ext.extractedName, prof?.full_name || "");
      }
    }
    if (sub.doc_url && sub.face_url) {
      let fv = null, docFace = null, selfieFace = null;
      for (let attempt = 0; attempt < 2 && !fv; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, 2500)); // burst throttling made back-to-back retries fail together
        docFace = await describeFace(env, sub.doc_url);
        selfieFace = await describeFace(env, sub.face_url);
        fv = faceVerdictFromAttrs(docFace, selfieFace);
      }
      if (fv) {
        any = true;
        checks.faceMatch = fv.verdict;
        if (fv.note) checks.faceNote = fv.note;
        checks.faceDoc = faceSummary(docFace);
        checks.faceSelfie = faceSummary(selfieFace);
      } else {
        checks.faceMatch = "uncertain";
        checks.faceNote = "Face check could not be completed — compare the photos manually";
      }
    }
    if (!any) checks.error = "unavailable";
  } catch { checks.error = "unavailable"; }
  try { await db.prepare("UPDATE kyc_submissions SET auto_checks = ? WHERE id = ?").bind(JSON.stringify(checks), subId).run(); } catch { /* column may lag on old deploys */ }
}
async function runLoanAutoChecks(env, db, loanId) {
  const checks = { ranAt: new Date().toISOString() };
  try {
    const loan = await db.prepare("SELECT * FROM loans WHERE id = ?").bind(loanId).first();
    if (!loan) return;
    let info = {};
    try { info = JSON.parse(loan.info || "{}"); } catch { /* ignore */ }
    const kyc = await db.prepare("SELECT doc_number FROM kyc_submissions WHERE user_id = ? AND status = 'verified' ORDER BY created_at DESC LIMIT 1").bind(loan.user_id).first();
    checks.kycVerified = !!kyc;
    if (kyc && info.nid) checks.kycNumberMatch = normDocNumber(info.nid) === normDocNumber(kyc.doc_number) ? "match" : "mismatch";
    let any = false;
    if (info.idPhoto) {
      let ext = await extractFromDoc(env, info.idPhoto);
      if (!ext) ext = await extractFromDoc(env, info.idPhoto);
      if (ext) {
        any = true;
        Object.assign(checks, ext);
        checks.numberMatch = ext.extractedNumber && info.nid ? (normDocNumber(ext.extractedNumber) === normDocNumber(info.nid) ? "match" : "mismatch") : "unknown";
        checks.nameMatch = nameVerdict(ext.extractedName, info.applicantName || "");
      }
    }
    if (info.idPhoto && info.photo) {
      let fv = null, docFace = null, selfieFace = null;
      for (let attempt = 0; attempt < 2 && !fv; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, 2500)); // burst throttling made back-to-back retries fail together
        docFace = await describeFace(env, info.idPhoto);
        selfieFace = await describeFace(env, info.photo);
        fv = faceVerdictFromAttrs(docFace, selfieFace);
      }
      if (fv) {
        any = true;
        checks.faceMatch = fv.verdict;
        if (fv.note) checks.faceNote = fv.note;
        checks.faceDoc = faceSummary(docFace);
        checks.faceSelfie = faceSummary(selfieFace);
      } else {
        checks.faceMatch = "uncertain";
        checks.faceNote = "Face check could not be completed — compare the photos manually";
      }
    }
    if (!any && !kyc) checks.error = "unavailable";
  } catch { checks.error = "unavailable"; }
  try { await db.prepare("UPDATE loans SET auto_checks = ? WHERE id = ?").bind(JSON.stringify(checks), loanId).run(); } catch { /* ignore */ }
}

// ---- KYC hardening (Tier 1) -------------------------------------------------
// Document numbers are compared normalized (case/space/dash-insensitive), so
// the same document cannot slip onto a second account with different spacing.
const normDocNumber = (s) => String(s || "").toUpperCase().replace(/[\s-]+/g, "");
function docNumberError(docType, docNumber) {
  const n = normDocNumber(docNumber);
  if (docType === "nid") return /^\d{10}$|^\d{13}$|^\d{17}$/.test(n) ? null : "Enter a valid NID number (10, 13 or 17 digits).";
  if (docType === "passport") return /^[A-Z]{1,2}\d{7,8}$/.test(n) ? null : "Enter a valid passport number (for example A01234567).";
  if (docType === "driving") return /^[A-Z0-9]{6,24}$/.test(n) ? null : "Enter a valid driving licence number.";
  return n.length >= 5 ? null : "Enter a valid document number.";
}
// Another account already VERIFIED with this document? Returns its uid.
async function verifiedDocOwner(db, docType, docNumber, exceptUid) {
  const n = normDocNumber(docNumber);
  if (!n) return null;
  const rows = await db.prepare("SELECT user_id, doc_number FROM kyc_submissions WHERE doc_type = ? AND status = 'verified' AND user_id != ?").bind(docType, exceptUid).all();
  for (const r of rows.results) if (normDocNumber(r.doc_number) === n) return r.user_id;
  return null;
}
// Uploaded photos arrive as base64 data URLs and keep whatever metadata the
// camera wrote into them (EXIF carries GPS coordinates). The image bytes are
// validated against their declared type and every metadata segment/chunk is
// stripped before storage: JPEG APP1-APP15 + COM, PNG text/EXIF/time chunks,
// WebP EXIF/XMP. A file whose bytes do not match its declared type is refused.
function b64ToBytes(b64) { const bin = atob(b64); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
function bytesToB64(bytes) { let bin = ""; const CH = 0x8000; for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH)); return btoa(bin); }
function joinBytes(parts) { let total = 0; for (const x of parts) total += x.length; const out = new Uint8Array(total); let o = 0; for (const x of parts) { out.set(x, o); o += x.length; } return out; }
function stripJpegMetadata(b) {
  if (b.length < 4 || b[0] !== 0xFF || b[1] !== 0xD8) return null;
  const parts = [b.subarray(0, 2)];
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xFF) return null;
    const marker = b[i + 1];
    if (marker === 0xDA) { parts.push(b.subarray(i)); return joinBytes(parts); }
    if (marker === 0xD9 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) return null;
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2 || i + 2 + len > b.length) return null;
    const isMetadata = (marker >= 0xE1 && marker <= 0xEF) || marker === 0xFE;
    if (!isMetadata) parts.push(b.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  return null;
}
function stripPngMetadata(b) {
  const SIG = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
  if (b.length < 8 || !SIG.every((v, i) => b[i] === v)) return null;
  const KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "hIST", "pHYs", "sPLT"]);
  const parts = [b.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= b.length) {
    const len = (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3];
    const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
    const total = 12 + len;
    if (len < 0 || i + total > b.length) return null;
    const critical = type[0] >= "A" && type[0] <= "Z";
    if (critical || KEEP.has(type)) parts.push(b.subarray(i, i + total));
    i += total;
    if (type === "IEND") return joinBytes(parts);
  }
  return null;
}
function stripWebpMetadata(b) {
  if (b.length < 20 || !(b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50)) return null;
  const parts = [b.subarray(0, 12)];
  let i = 12;
  while (i + 8 <= b.length) {
    const type = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    const len = b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24);
    const total = 8 + len + (len % 2);
    if (len < 0 || i + total > b.length) return null;
    if (type !== "EXIF" && type !== "XMP ") parts.push(b.subarray(i, i + total));
    i += total;
  }
  if (i !== b.length) return null;
  const out = joinBytes(parts);
  const size = out.length - 8;
  out[4] = size & 0xFF; out[5] = (size >> 8) & 0xFF; out[6] = (size >> 16) & 0xFF; out[7] = (size >> 24) & 0xFF;
  return out;
}
function sanitizeImageDataUrl(dataUrl) {
  const str = String(dataUrl || "");
  if (str.length > 1200000) return null;
  const m = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(str);
  if (!m) return null;
  let bytes;
  try { bytes = b64ToBytes(m[2].replace(/\s/g, "")); } catch { return null; }
  if (!bytes.length || bytes.length > 700000) return null;
  let out = null, mime = m[1];
  if (mime === "image/png") out = stripPngMetadata(bytes);
  else if (mime === "image/webp") out = stripWebpMetadata(bytes);
  else { out = stripJpegMetadata(bytes); mime = "image/jpeg"; }
  if (!out) return null;
  return "data:" + mime + ";base64," + bytesToB64(out);
}

async function handleKycSubmit(request, env, auth, body) {
  const db = env.DB;
  const docType = String(body.docType || "").slice(0, 30);
  const docNumber = String(body.docNumber || "").trim().slice(0, 60);
  if (!docType || !docNumber) return json(request, { error: "Document type and number are required." }, 400);
  const fmtErr = docNumberError(docType, docNumber);
  if (fmtErr) return json(request, { error: fmtErr }, 400);
  const latest = await db.prepare("SELECT status FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(auth.uid).first();
  if (latest?.status === "pending") return json(request, { error: "Your previous KYC submission is still under review — please wait for the result before submitting again." }, 400);
  if (latest?.status === "verified") return json(request, { error: "Your identity is already verified." }, 400);
  if (await verifiedDocOwner(db, docType, docNumber, auth.uid)) return json(request, { error: "This document is already verified on another NovaWallet account." }, 400);
  let docPhoto = null, facePhoto = null;
  if (body.docPhoto) { docPhoto = sanitizeImageDataUrl(body.docPhoto); if (!docPhoto) return json(request, { error: "The document photo could not be read — please retake it as a JPG or PNG photo." }, 400); }
  if (body.facePhoto) { facePhoto = sanitizeImageDataUrl(body.facePhoto); if (!facePhoto) return json(request, { error: "The face photo could not be read — please retake it." }, 400); }
  const id = pubId("KYC");
  await db.prepare("INSERT INTO kyc_submissions (id, user_id, doc_type, doc_number, doc_url, face_url, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')")
    .bind(id, auth.uid, docType, docNumber, docPhoto, facePhoto).run();
  deferBg(runKycAutoChecks(env, db, id));
  await notifyAdminsServer(db, "security", "🪪 New KYC submission", "A user submitted KYC documents (" + docType + ") for review.", "/admin?tab=kyc");
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleAdminKycGet(request, env, auth, targetUid) {
  // Step-up: identity documents open only within 5 minutes of a fresh
  // password check (POST /v1/stepup). The grant is not consumed — a review
  // session normally opens several documents — but every view is audited.
  const grant = await env.DB.prepare("SELECT id FROM step_up_grants WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1").bind(auth.uid, new Date().toISOString()).first();
  if (!grant) return json(request, { error: "step_up_required", stepUpRequired: true }, 403);
  await auditLog(env.DB, auth, "kyc.view", targetUid);
  const row = await env.DB.prepare("SELECT * FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(targetUid).first();
  if (!row) return json(request, { ok: true, kyc: null });
  return json(request, {
    ok: true,
    kyc: {
      status: row.status, docType: row.doc_type, docNumber: row.doc_number,
      docPhoto: row.doc_url, facePhoto: row.face_url, submittedAt: isoOf(row.created_at),
      ...(row.auto_checks ? { autoChecks: parseAiJson(row.auto_checks) } : {}),
    },
  });
}

// Referral welcome bonuses (owner's rule, 2026-12-21): as soon as a
// referred user completes KYC verification, they automatically get $5 and
// their referrer gets $10. KYC-triggered so disposable accounts cannot
// farm it (the same document cannot be verified twice).
async function maybeReferralBonus(env, db, auth, userId) {
  try {
    const u = await getUserRow(db, userId);
    if (!u?.referred_by) return;
    const already = await db.prepare("SELECT id FROM transactions WHERE user_id = ? AND note = 'referral_bonus_referee'").bind(userId).first();
    if (already) return;
    const settings = await getSettings(db);
    const refereeBonus = Math.round(5 * settings.bdtPerUsd);
    const referrerBonus = Math.round(10 * settings.bdtPerUsd);
    const wallet = await getWallet(db, userId);
    if (!wallet) return;
    // Guarded inserts make the bonus once-only even under parallel KYC
    // decisions; credits are applied only for rows that actually landed.
    const stmts = [];
    const bt = txStmt(db, { userId, category: "referral", title: "Referral welcome bonus ($5)", amount: refereeBonus, note: "referral_bonus_referee" });
    const insReferee = await db.prepare(
      `INSERT INTO transactions (id, public_id, user_id, category, title, amount, fee, currency, status, note, counterparty, method, created_at, ip)
       SELECT ?, ?, ?, 'referral', ?, ?, 0, 'BDT', 'completed', 'referral_bonus_referee', NULL, NULL, ?, NULL
       WHERE NOT EXISTS (SELECT 1 FROM transactions WHERE user_id = ? AND note = 'referral_bonus_referee')`
    ).bind(bt.id, bt.pub, userId, "Referral welcome bonus ($5)", refereeBonus, nowISO(), userId).run();
    if (!insReferee?.meta?.changes) return;
    stmts.push(adjStmt(db, wallet.id, "BDT", refereeBonus));
    const refWallet = await getWallet(db, u.referred_by);
    if (refWallet) {
      const refNote = "referral_bonus_referrer:" + userId;
      const rt = txStmt(db, { userId: u.referred_by, category: "referral", title: "Referral bonus ($10)", amount: referrerBonus, note: refNote });
      const insReferrer = await db.prepare(
        `INSERT INTO transactions (id, public_id, user_id, category, title, amount, fee, currency, status, note, counterparty, method, created_at, ip)
         SELECT ?, ?, ?, 'referral', ?, ?, 0, 'BDT', 'completed', ?, NULL, NULL, ?, NULL
         WHERE NOT EXISTS (SELECT 1 FROM transactions WHERE user_id = ? AND note = ?)`
      ).bind(rt.id, rt.pub, u.referred_by, "Referral bonus ($10)", referrerBonus, refNote, nowISO(), u.referred_by, refNote).run();
      if (insReferrer?.meta?.changes) stmts.push(adjStmt(db, refWallet.id, "BDT", referrerBonus));
    }
    await db.batch(stmts);
    await auditLog(db, auth, "referral.bonus", userId + " · referee +" + refereeBonus + " · referrer " + u.referred_by + " +" + referrerBonus);
    await notifyServer(db, userId, "referral", "\u{1F389} $5 referral bonus added", "Thanks for joining NovaWallet with a referral code \u2014 your $5 welcome bonus is now in your balance.", "/transactions");
    await sendUserEmail(env, db, userId, "account", "Your $5 referral bonus \u{1F389}", "You got the $5 referral bonus!", ["You joined NovaWallet with a referral code and completed KYC verification \u2014 your $5 welcome bonus has been added to your available balance."], fmtTk(refereeBonus));
    await notifyServer(db, u.referred_by, "referral", "\u{1F389} $10 referral bonus added", "Someone you referred completed KYC verification \u2014 your $10 referral bonus is now in your balance. Keep sharing your link!", "/referral");
    await sendUserEmail(env, db, u.referred_by, "account", "Your $10 referral bonus \u{1F389}", "You earned a $10 referral bonus!", ["A user you referred to NovaWallet just completed KYC verification, so your $10 referral bonus has been added to your available balance."], fmtTk(referrerBonus));
  } catch { /* a bonus failure must never break the KYC decision */ }
}

async function handleAdminKycDecide(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["support"])) return json(request, { error: "scope_denied" }, 403);
  const target = String(body.userId || "");
  if (target === auth.uid && auth.scope !== "full") return json(request, { error: "You cannot decide your own KYC — another admin must review it." }, 403);
  const row = await db.prepare("SELECT id FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(target).first();
  if (!row) {
    // Manual verification: verify a user who never submitted documents.
    // Recorded as a 'manual' submission so the profile can show "Verified
    // by NovaWallet" instead of document details. Restricted to the FULL
    // admin (a scoped support admin must review real documents), and every
    // manual verification is written to the audit log with its reason.
    if (!body.ok) return json(request, { error: "No KYC submission found for this user." }, 404);
    if (!(auth.role === "admin" && auth.scope === "full")) return json(request, { error: "Manual verification is restricted to the full admin." }, 403);
    if (!String(body.reason || "").trim()) return json(request, { error: "A reason is required for manual verification — it is written to the audit log." }, 400);
    await db.prepare("INSERT INTO kyc_submissions (id, user_id, doc_type, doc_number, status, reviewed_by) VALUES (?, ?, 'manual', '', 'verified', ?)")
      .bind(pubId("KYC"), target, auth.uid).run();
    await auditLog(db, auth, "kyc.verify_manual", target + (body.reason ? " · " + String(body.reason).slice(0, 200) : ""));
    await notifyServer(db, target, "security", "✅ Verified by NovaWallet", "Your identity was verified by the NovaWallet team. All limits and features are unlocked.", null);
  await sendUserEmail(env, db, target, "account", "Your NovaWallet identity is verified", "Identity verified", ["Your identity was verified by the NovaWallet team. All limits and features are now unlocked."]);
    await maybeReferralBonus(env, db, auth, target);
    return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
  }
  if (body.ok) {
    const sub = await db.prepare("SELECT doc_type, doc_number FROM kyc_submissions WHERE id = ?").bind(row.id).first();
    if (sub && await verifiedDocOwner(db, sub.doc_type, sub.doc_number, target)) {
      return json(request, { error: "This document has since been verified on another account — it cannot be verified twice." }, 400);
    }
  }
  await db.prepare("UPDATE kyc_submissions SET status = ?, reviewed_by = ? WHERE id = ?")
    .bind(body.ok ? "verified" : "unverified", auth.uid, row.id).run();
  await auditLog(db, auth, body.ok ? "kyc.verify" : "kyc.reject", target);
  await notifyServer(db, target, "security", body.ok ? "✅ KYC verified" : "KYC not approved", body.ok ? "Your identity is verified. All limits and features are unlocked." : "Your KYC submission was not approved. Please check your documents and submit again.", null);
  await sendUserEmail(env, db, target, "account", body.ok ? "Your NovaWallet identity is verified" : "KYC not approved — action needed", body.ok ? "Identity verified" : "KYC not approved", [body.ok ? "Your identity verification is complete. All limits and features are now unlocked." : "Your KYC submission was not approved. Please check your documents and submit again from the app."]);
  if (body.ok) await maybeReferralBonus(env, db, auth, target);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

// ---- Admin endpoints ----------------------------------------------------------

async function handleDecideDeposit(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const dep = await db.prepare("SELECT * FROM deposits WHERE id = ?").bind(body.id).first();
  if (!dep || dep.status !== "pending") return json(request, { error: "Deposit not pending." }, 400);
  if (dep.user_id === auth.uid && auth.scope !== "full") return json(request, { error: "You cannot decide your own deposit — another admin must review it." }, 403);
  const ok = !!body.ok;
  const wallet = await getWallet(db, dep.user_id);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  // Atomic claim: only one decision (even in parallel) flips pending ->
  // approved/rejected; the loser stops before any money moves. On batch
  // failure the deposit returns to pending.
  const claim = await db.prepare("UPDATE deposits SET status = ?, reviewed_by = ? WHERE id = ? AND status = 'pending'")
    .bind(ok ? "approved" : "rejected", auth.uid, dep.id).run();
  if (!claim?.meta?.changes) return json(request, { error: "Deposit not pending." }, 400);
  let bonusGranted = 0;
  try {
    // Flip exactly ONE matching pending tx (the oldest), never every
    // same-amount pending deposit the user has.
    const stmts = [
      db.prepare("UPDATE transactions SET status = ? WHERE rowid = (SELECT rowid FROM transactions WHERE user_id = ? AND category = 'add_money' AND status = 'pending' AND amount = ? ORDER BY created_at ASC, rowid ASC LIMIT 1)")
        .bind(ok ? "completed" : "rejected", dep.user_id, dep.amount),
    ];
    if (ok) {
      stmts.push(adjStmt(db, wallet.id, "BDT", Number(dep.amount)));
      // First-deposit bonus: matched percentage of the first APPROVED
      // deposit, capped (promo.firstDepositBonusCapUsdt, default 100 USDT
      // equivalent). The bonus tx insert is guarded by "no prior bonus"
      // inside the statement, and the credit is applied only if the
      // guarded insert landed — parallel first approvals cannot both pay.
      const promo = await getPromo(db);
      if (promo.firstDepositBonusPct > 0) {
        const prior = await db.prepare("SELECT COUNT(*) AS c FROM deposits WHERE user_id = ? AND status = 'approved' AND id != ?").bind(dep.user_id, dep.id).first();
        if (!prior || Number(prior.c) === 0) {
          const settings0 = await getSettings(db);
          let bonus = Math.round(Number(dep.amount) * promo.firstDepositBonusPct / 100);
          if (promo.firstDepositBonusCapUsdt > 0) bonus = Math.min(bonus, Math.round(promo.firstDepositBonusCapUsdt * settings0.bdtPerUsd));
          if (bonus > 0) {
            const bt = txStmt(db, { userId: dep.user_id, category: "earn", title: "First deposit bonus (" + promo.firstDepositBonusPct + "% match)", amount: bonus, note: "first_deposit_bonus", ip: dep.ip || undefined });
            const ins = await db.prepare(
              `INSERT INTO transactions (id, public_id, user_id, category, title, amount, fee, currency, status, note, counterparty, method, created_at, ip)
               SELECT ?, ?, ?, 'earn', ?, ?, 0, 'BDT', 'completed', 'first_deposit_bonus', NULL, NULL, ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM transactions WHERE user_id = ? AND note = 'first_deposit_bonus')`
            ).bind(bt.id, bt.pub, dep.user_id, "First deposit bonus (" + promo.firstDepositBonusPct + "% match)", bonus, nowISO(), dep.ip || null, dep.user_id).run();
            if (ins?.meta?.changes) {
              stmts.push(adjStmt(db, wallet.id, "BDT", bonus));
              bonusGranted = bonus;
            }
          }
        }
      }
      // Referral commission on approved deposits (10% of the referral
      // percentage of the deposit amount, rounded).
      const depUser = await getUserRow(db, dep.user_id);
      if (depUser?.referred_by) {
        const settings = await getSettings(db);
        const commission = Math.round(Number(dep.amount) * settings.referralPct / 100 * 0.1);
        const refWallet = await getWallet(db, depUser.referred_by);
        if (commission > 0 && refWallet) {
          const rt = txStmt(db, { userId: depUser.referred_by, category: "referral", title: "Referral commission", amount: commission });
          stmts.push(adjStmt(db, refWallet.id, "BDT", commission));
          stmts.push(rt.stmt);
          const refRow = await db.prepare("SELECT id FROM referrals WHERE referred_id = ?").bind(dep.user_id).first();
          if (refRow) {
            stmts.push(db.prepare("INSERT INTO referral_commissions (id, referral_id, amount, source_transaction) VALUES (?, ?, ?, ?)").bind(crypto.randomUUID(), refRow.id, commission, rt.pub));
          }
        }
      }
    }
    await db.batch(stmts);
  } catch (e) {
    await db.prepare("UPDATE deposits SET status = 'pending', reviewed_by = NULL WHERE id = ?").bind(dep.id).run().catch(() => {});
    if (bonusGranted > 0) await db.prepare("DELETE FROM transactions WHERE user_id = ? AND note = 'first_deposit_bonus'").bind(dep.user_id).run().catch(() => {});
    return json(request, { error: "Decision failed: " + String(e?.message || e) }, 500);
  }
  await auditLog(db, auth, ok ? "deposit.approve" : "deposit.reject", dep.id + " · user " + dep.user_id + " · " + dep.amount + (bonusGranted > 0 ? " · bonus +" + bonusGranted : ""));
  if (ok) {
    const tot = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM deposits WHERE user_id = ? AND status = 'approved'").bind(dep.user_id).first();
    if (Number(tot?.t || 0) >= 10000) await maybeAutoLevel2(db, env, dep.user_id, "deposit");
  }
  await notifyServer(db, dep.user_id, "deposit", ok ? "Deposit approved" : "Deposit rejected", ok ? "Your deposit of " + dep.amount + " was approved and credited." + (bonusGranted > 0 ? " \u{1F381} First-deposit bonus: +" + bonusGranted + " credited!" : "") : "Your deposit of " + dep.amount + " was rejected. Please check the details and try again.", null);
  await sendUserEmail(env, db, dep.user_id, "tx", ok ? "Deposit approved — " + fmtTk(dep.amount) + " credited" : "Deposit not approved", ok ? "Deposit approved" : "Deposit not approved", [ok ? "Your deposit of " + fmtTk(dep.amount) + " via " + dep.method + " has been approved and credited to your wallet." + (bonusGranted > 0 ? " You also received a first-deposit bonus of " + fmtTk(bonusGranted) + "." : "") : "Your deposit of " + fmtTk(dep.amount) + " via " + dep.method + " was not approved, so nothing was credited. Please check the details and try again, or contact support."], ok ? fmtTk(Number(dep.amount) + bonusGranted) + " credited" : undefined);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleDecideWithdraw(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const wd = await db.prepare("SELECT * FROM withdrawals WHERE id = ?").bind(body.id).first();
  if (!wd || wd.status !== "pending") return json(request, { error: "Withdrawal not pending." }, 400);
  if (wd.user_id === auth.uid && auth.scope !== "full") return json(request, { error: "You cannot decide your own cash out — another admin must review it." }, 403);
  const ok = !!body.ok;
  const wallet = await getWallet(db, wd.user_id);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const claim = await db.prepare("UPDATE withdrawals SET status = ?, reviewed_by = ? WHERE id = ? AND status = 'pending'")
    .bind(ok ? "completed" : "rejected", auth.uid, wd.id).run();
  if (!claim?.meta?.changes) return json(request, { error: "Withdrawal not pending." }, 400);
  try {
    await db.batch([
      adjStmt(db, wallet.id, "BDT", ok ? 0 : Number(wd.amount), -Number(wd.amount)),
      db.prepare("UPDATE transactions SET status = ? WHERE rowid = (SELECT rowid FROM transactions WHERE user_id = ? AND category = 'cash_out' AND status = 'pending' AND amount = ? ORDER BY created_at ASC, rowid ASC LIMIT 1)")
        .bind(ok ? "completed" : "rejected", wd.user_id, wd.amount),
    ]);
  } catch (e) {
    await db.prepare("UPDATE withdrawals SET status = 'pending', reviewed_by = NULL WHERE id = ?").bind(wd.id).run().catch(() => {});
    return json(request, { error: "Decision failed: " + String(e?.message || e) }, 500);
  }
  await auditLog(db, auth, ok ? "withdraw.approve" : "withdraw.reject", wd.id + " · user " + wd.user_id + " · " + wd.amount);
  await notifyServer(db, wd.user_id, "withdraw", ok ? "Cash out completed" : "Cash out rejected", ok ? "Your cash out of " + wd.amount + " has been sent." : "Your cash out of " + wd.amount + " was rejected and the amount returned to your balance.", null);
  await sendUserEmail(env, db, wd.user_id, "tx", ok ? "Cash out completed — " + fmtTk(wd.amount) : "Cash out not approved", ok ? "Cash out completed" : "Cash out not approved", [ok ? "Your cash out of " + fmtTk(wd.amount) + " to " + wd.destination + " has been completed." : "Your cash out of " + fmtTk(wd.amount) + " was not approved. The full amount has been returned to your wallet balance."]);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleDecideLoan(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const loan = await db.prepare("SELECT * FROM loans WHERE id = ?").bind(body.id).first();
  if (!loan || loan.status !== "pending") return json(request, { error: "Loan not pending." }, 400);
  if (loan.user_id === auth.uid && auth.scope !== "full") return json(request, { error: "You cannot decide your own loan — another admin must review it." }, 403);
  const ok = !!body.ok;
  const claim = await db.prepare("UPDATE loans SET status = ? WHERE id = ? AND status = 'pending'")
    .bind(ok ? "active" : "rejected", loan.id).run();
  if (!claim?.meta?.changes) return json(request, { error: "Loan not pending." }, 400);
  try {
    if (ok) {
      const wallet = await getWallet(db, loan.user_id);
      if (!wallet) throw new Error("Wallet not found.");
      const t = txStmt(db, { userId: loan.user_id, category: "loan_disbursement", title: "Loan disbursed", amount: Number(loan.principal), ip: loan.ip || undefined });
      await db.batch([adjStmt(db, wallet.id, "BDT", Number(loan.principal)), t.stmt]);
    }
  } catch (e) {
    await db.prepare("UPDATE loans SET status = 'pending' WHERE id = ?").bind(loan.id).run().catch(() => {});
    return json(request, { error: "Decision failed: " + String(e?.message || e) }, 500);
  }
  await auditLog(db, auth, ok ? "loan.approve" : "loan.reject", loan.id + " · user " + loan.user_id + " · " + loan.principal);
  await notifyServer(db, loan.user_id, "loan", ok ? "Loan approved" : "Loan rejected", ok ? "Your loan of " + loan.principal + " was approved and credited to your wallet." : "Your loan application of " + loan.principal + " was not approved.", null);
  await sendUserEmail(env, db, loan.user_id, "tx", ok ? "Loan approved — " + fmtTk(loan.principal) + " disbursed" : "Loan application not approved", ok ? "Loan approved" : "Loan application update", [ok ? "Your loan of " + fmtTk(loan.principal) + " has been approved and credited to your wallet. Your monthly payment is " + fmtTk(loan.emi) + " over " + loan.months + " months." : "Your loan application of " + fmtTk(loan.principal) + " was not approved this time. You can apply again from the app."]);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminAdjust(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const { userId, amount, title, note } = body;
  if (!userId || !amount || !Number.isInteger(amount)) return json(request, { error: "Enter a valid amount in whole taka." }, 400);
  if (!title) return json(request, { error: "A title is required." }, 400);
  const wallet = await getWallet(db, userId);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const bals = await getBalances(db, wallet.id);
  if (amount < 0 && Math.abs(amount) > balOf(bals, "BDT")) return json(request, { error: "Deduction exceeds the available balance." }, 400);
  const t = txStmt(db, { userId, category: "adjustment", title: String(title).slice(0, 80), amount, note: note || undefined, ip: clientIp(request) });
  try {
    await db.batch([adjStmt(db, wallet.id, "BDT", amount), t.stmt]);
  } catch (e) {
    return json(request, { error: "Adjustment failed: " + String(e?.message || e) }, 500);
  }
  await auditLog(db, auth, "balance.adjust", userId + " · " + (amount > 0 ? "+" : "") + amount + " · " + String(title).slice(0, 80));
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

// ---- Transaction hold / unhold / cancel (admin ecosystem) -------------------
// Hold freezes the transaction amount in the owner's Locked balance (it
// shows in the wallet's Locked figure everywhere). Unhold releases it.
// Cancel reverses the transaction's balance effect entirely — for a send /
// receive pair BOTH sides are reversed and marked cancelled together.
const TX_IN_CATS = ["add_money", "receive", "referral", "loan_disbursement", "crypto_sell", "earn"];
const TX_OUT_CATS = ["cash_out", "send", "loan_repayment", "crypto_buy", "direct_withdraw", "stake"];
const TX_CANCELLABLE = ["send", "receive", "referral", "adjustment", "direct_withdraw", "earn"];
function txDirOf(tx) {
  if (tx.category === "adjustment") return Number(tx.amount) < 0 ? "out" : "in";
  if (TX_IN_CATS.includes(tx.category)) return "in";
  if (TX_OUT_CATS.includes(tx.category)) return "out";
  return "neutral";
}
async function loadTxByPublic(db, pub) {
  if (!pub) return null;
  return await db.prepare("SELECT * FROM transactions WHERE public_id = ?").bind(String(pub)).first();
}

// The other half of a send/receive pair, if this transfer has one.
async function findPairTx(db, tx) {
  if (tx.category === "send") {
    const tr = await db.prepare("SELECT * FROM transfers WHERE transaction_id = ?").bind(tx.id).first();
    if (!tr) return null;
    return await db.prepare("SELECT * FROM transactions WHERE user_id = ? AND counterparty = ? AND category = 'receive' AND amount = ? AND status IN ('completed','held') ORDER BY created_at ASC LIMIT 1").bind(tr.to_user, tr.from_user, Number(tx.amount)).first();
  }
  if (tx.category === "receive" && tx.counterparty) {
    return await db.prepare("SELECT * FROM transactions WHERE user_id = ? AND counterparty = ? AND category = 'send' AND amount = ? AND status IN ('completed','held') ORDER BY created_at ASC LIMIT 1").bind(tx.counterparty, tx.user_id, Number(tx.amount)).first();
  }
  return null;
}

async function handleAdminTxHold(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const tx = await loadTxByPublic(db, body.txId);
  if (!tx) return json(request, { error: "Transaction not found." }, 404);
  if (tx.status !== "completed") return json(request, { error: "Only a completed transaction can be held (this one is " + tx.status + ")." }, 400);
  const pair = await findPairTx(db, tx);
  // A sent transfer's money now sits in the RECIPIENT's account, so the
  // hold locks the receive side — never the sender's remaining balance.
  const target = pair && tx.category === "send" ? pair : tx;
  if (target.status !== "completed") return json(request, { error: "This transfer is already on hold." }, 400);
  const wallet = await getWallet(db, target.user_id);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const amt = Math.abs(Number(tx.amount));
  // The hold always lands, even if the money was already spent — the
  // recipient's available simply goes negative (a debt to the platform)
  // while the full amount sits locked until the hold is released.
  const stmts = [adjStmtRaw(db, wallet.id, tx.currency, -amt, amt)];
  const ids = new Set([target.id, tx.id]); if (pair) ids.add(pair.id);
  for (const id of ids) stmts.push(db.prepare("UPDATE transactions SET status = 'held' WHERE id = ?").bind(id));
  try { await db.batch(stmts); } catch (e) { return json(request, { error: "Hold failed: " + String(e?.message || e) }, 500); }
  await auditLog(db, auth, "tx.hold", tx.public_id + " · " + tx.title + " · " + amt + " " + tx.currency + (pair ? " · funds held at recipient · pair " + pair.public_id : ""));
  await notifyServer(db, target.user_id, "tx", "\u{1F512} Transaction held", "Your transaction \"" + target.title + "\" (" + target.public_id + ") has been placed on hold. The amount is locked and cannot be spent until it is released.", "/transactions?tx=" + target.public_id);
  if (pair && tx.user_id !== target.user_id) await notifyServer(db, tx.user_id, "tx", "\u{1F512} Transfer held", "The transfer \"" + tx.title + "\" (" + tx.public_id + ") has been placed on hold — the amount is locked in the recipient's account until it is released.", "/transactions?tx=" + tx.public_id);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminTxUnhold(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const tx = await loadTxByPublic(db, body.txId);
  if (!tx) return json(request, { error: "Transaction not found." }, 404);
  if (tx.status !== "held") return json(request, { error: "This transaction is not on hold." }, 400);
  const pair = await findPairTx(db, tx);
  const amt = Math.abs(Number(tx.amount));
  // Where do the held funds actually sit? New-model pair hold: the
  // RECEIVE side is 'held' too and the money is locked at the recipient.
  // Legacy pair hold (placed before this fix): only the send side is
  // 'held' and the money sits in the SENDER's locked balance.
  const receiveSide = tx.category === "receive" ? tx : (pair && pair.category === "receive" ? pair : null);
  const fundsTx = receiveSide && receiveSide.status === "held" ? receiveSide : tx;
  const wallet = await getWallet(db, fundsTx.user_id);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const bals = await getBalances(db, wallet.id);
  if (lockedOf(bals, tx.currency) < amt) return json(request, { error: "This hold was already released (for example via Clear all locked)." }, 400);
  const stmts = [adjStmt(db, wallet.id, tx.currency, amt, -amt)];
  const ids = new Set([tx.id]); if (pair) ids.add(pair.id);
  for (const id of ids) stmts.push(db.prepare("UPDATE transactions SET status = 'completed' WHERE id = ? AND status = 'held'").bind(id));
  try { await db.batch(stmts); } catch (e) { return json(request, { error: "Unhold failed: " + String(e?.message || e) }, 500); }
  await auditLog(db, auth, "tx.unhold", tx.public_id + " · " + tx.title + " · " + amt + " " + tx.currency + (pair ? " · pair " + pair.public_id : ""));
  await notifyServer(db, fundsTx.user_id, "tx", "\u{1F513} Hold released", "The hold on your transaction \"" + fundsTx.title + "\" (" + fundsTx.public_id + ") has been released. The amount is available again.", "/transactions?tx=" + fundsTx.public_id);
  if (pair && tx.user_id !== fundsTx.user_id) await notifyServer(db, tx.user_id, "tx", "\u{1F513} Hold released", "The hold on the transfer \"" + tx.title + "\" (" + tx.public_id + ") has been released.", "/transactions?tx=" + tx.public_id);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminTxCancel(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const tx = await loadTxByPublic(db, body.txId);
  if (!tx) return json(request, { error: "Transaction not found." }, 404);
  if (tx.status === "cancelled") return json(request, { error: "This transaction was already cancelled." }, 400);
  if (tx.status !== "completed" && tx.status !== "held") return json(request, { error: "Only a completed or held transaction can be cancelled (this one is " + tx.status + ")." }, 400);
  if (!TX_CANCELLABLE.includes(tx.category)) return json(request, { error: "A " + tx.category + " transaction cannot be cancelled here — it is tied to its own record (deposit / withdrawal / loan / stake / trade). You can still place it on Hold." }, 400);
  const amt = Math.abs(Number(tx.amount));
  const fee = Number(tx.fee) || 0;
  const dir = txDirOf(tx);
  if (dir === "neutral") return json(request, { error: "This transaction has no reversible balance effect." }, 400);
  const wallet = await getWallet(db, tx.user_id);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const pair = await findPairTx(db, tx);
  // For a pair, the hold funds sit on the RECEIVE side (new model) — or on
  // the sender for a legacy hold where the receive side was never marked.
  const receiveSide = tx.category === "receive" ? tx : (pair && pair.category === "receive" ? pair : null);
  const fundsAt = receiveSide && receiveSide.status === "held" ? receiveSide : tx;
  const bals = await getBalances(db, wallet.id);
  const stmts = [];
  // The held portion of this side's amount sits in its Locked balance and
  // reverses straight out of Locked. Only the un-held remainder goes
  // through the available-balance ("already spent") check — a recipient
  // who spent OTHER money and sits at a negative available balance must
  // not block reversing money that is provably still locked.
  const heldHere = tx.status === "held" && fundsAt.id === tx.id ? Math.min(amt, lockedOf(bals, tx.currency)) : 0;
  if (dir === "in") {
    if (heldHere > 0) stmts.push(adjStmt(db, wallet.id, tx.currency, 0, -heldHere));
    const rest = amt - heldHere;
    if (rest > 0) {
      if (balOf(bals, tx.currency) < rest) return json(request, { error: "Cannot cancel: the money from this transaction has already been spent." }, 400);
      stmts.push(adjStmt(db, wallet.id, tx.currency, -rest));
    }
  } else {
    if (heldHere > 0) stmts.push(adjStmt(db, wallet.id, tx.currency, heldHere, -heldHere));
    stmts.push(adjStmt(db, wallet.id, tx.currency, amt + fee));
  }
  // A send / receive pair reverses together.
  if (pair) {
    const pWallet = await getWallet(db, pair.user_id);
    if (!pWallet) return json(request, { error: "Counterparty wallet not found." }, 404);
    const pBals = await getBalances(db, pWallet.id);
    const pDir = txDirOf(pair);
    // Same rule as the tx side: the held portion reverses out of Locked
    // directly, never blocked by a negative available balance.
    const pHeldHere = pair.status === "held" && fundsAt.id === pair.id ? Math.min(amt, lockedOf(pBals, pair.currency)) : 0;
    if (pDir === "in") {
      if (pHeldHere > 0) stmts.push(adjStmt(db, pWallet.id, pair.currency, 0, -pHeldHere));
      const pRest = amt - pHeldHere;
      if (pRest > 0) {
        if (balOf(pBals, pair.currency) < pRest) return json(request, { error: "Cannot cancel: the recipient has already spent this money." }, 400);
        stmts.push(adjStmt(db, pWallet.id, pair.currency, -pRest));
      }
    } else if (pDir === "out") {
      if (pHeldHere > 0) stmts.push(adjStmt(db, pWallet.id, pair.currency, pHeldHere, -pHeldHere));
      stmts.push(adjStmt(db, pWallet.id, pair.currency, amt + (Number(pair.fee) || 0)));
    }
    stmts.push(db.prepare("UPDATE transactions SET status = 'cancelled', note = ? WHERE id = ?").bind(((pair.note ? pair.note + " · " : "") + "Cancelled by admin — reversed").slice(0, 300), pair.id));
  }
  stmts.push(db.prepare("UPDATE transactions SET status = 'cancelled', note = ? WHERE id = ?").bind(((tx.note ? tx.note + " · " : "") + "Cancelled by admin — reversed").slice(0, 300), tx.id));
  try { await db.batch(stmts); } catch (e) { return json(request, { error: "Cancel failed: " + String(e?.message || e) }, 500); }
  await auditLog(db, auth, "tx.cancel", tx.public_id + " · " + tx.title + " · " + amt + " " + tx.currency + (pair ? " · pair " + pair.public_id : ""));
  await notifyServer(db, tx.user_id, "tx", "\u21A9\uFE0F Transaction cancelled", "Your transaction \"" + tx.title + "\" (" + tx.public_id + ") was cancelled by the NovaWallet team and its amount has been reversed.", "/transactions?tx=" + tx.public_id);
  if (pair) await notifyServer(db, pair.user_id, "tx", "\u21A9\uFE0F Transaction cancelled", "A transaction involving you (" + pair.public_id + ") was cancelled by the NovaWallet team and its amount has been reversed.", "/transactions?tx=" + pair.public_id);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminReleaseStake(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const r = await execUnstake(db, body.userId, body.stakeId, true, request);
  if (r.error) return json(request, { error: r.error }, 400);
  await auditLog(db, auth, "stake.release", body.userId + " · " + body.stakeId + " · principal " + r.amount + " + interest " + r.interest);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminClearLocked(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const uid = body.userId;
  const wallet = await getWallet(db, uid);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const bals = await getBalances(db, wallet.id);
  const locked = lockedOf(bals, "BDT");
  const stmts = [];
  // Close active stakes with accrued interest.
  const stk = await db.prepare("SELECT * FROM stakes WHERE user_id = ? AND status = 'active'").bind(uid).all();
  let interestTotal = 0, principalTotal = 0;
  for (const s of stk.results) {
    const days = Math.max(0, (Date.now() - new Date(s.start_at).getTime()) / 86_400_000);
    interestTotal += Math.round(Number(s.amount) * Math.min(Math.max(Number(s.apy) || 0, 0), 16) / 100 * days / 365);
    principalTotal += Number(s.amount);
    stmts.push(db.prepare("UPDATE stakes SET status = 'closed' WHERE id = ?").bind(s.id));
  }
  if (principalTotal > 0) {
    const t = txStmt(db, { userId: uid, category: "earn", title: "Stakes released by support", amount: principalTotal + interestTotal, note: "Principal + accrued interest released early by support.", ip: clientIp(request) });
    stmts.push(t.stmt);
  }
  // Cancel pending cash outs (their locked amounts return via the release below).
  const wds = await db.prepare("SELECT * FROM withdrawals WHERE user_id = ? AND status = 'pending'").bind(uid).all();
  for (const w of wds.results) {
    stmts.push(db.prepare("UPDATE withdrawals SET status = 'rejected' WHERE id = ?").bind(w.id));
    stmts.push(db.prepare("UPDATE transactions SET status = 'rejected' WHERE user_id = ? AND category = 'cash_out' AND status = 'pending' AND amount = ?").bind(uid, w.amount));
  }
  // Held transactions in BDT release with the rest of the locked balance.
  // A held SEND whose receive side is also held keeps its funds in the
  // RECIPIENT's locked balance — clearing THIS user's locked must not
  // release it; a held RECEIVE flips its paired send along with it.
  const heldRows = await db.prepare("SELECT * FROM transactions WHERE user_id = ? AND status = 'held' AND currency = 'BDT'").bind(uid).all();
  for (const h of heldRows.results) {
    const hPair = await findPairTx(db, h);
    if (h.category === "send" && hPair && hPair.status === "held") continue;
    stmts.push(db.prepare("UPDATE transactions SET status = 'completed' WHERE id = ?").bind(h.id));
    if (hPair && hPair.status === "held") stmts.push(db.prepare("UPDATE transactions SET status = 'completed' WHERE id = ?").bind(hPair.id));
  }
  if (locked > 0 || interestTotal > 0) {
    stmts.push(adjStmt(db, wallet.id, "BDT", locked + interestTotal, -locked));
  }
  try { await db.batch(stmts); } catch (e) { return json(request, { error: "Clear locked failed: " + String(e?.message || e) }, 500); }
  await auditLog(db, auth, "wallet.clear_locked", uid + " · locked " + locked + " + interest " + interestTotal);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

// ---- Router -------------------------------------------------------------------

// ---------- Email delivery (Gmail SMTP) + email-OTP password reset ----------
// Secrets (Worker dashboard → Settings → Variables and Secrets):
//   SMTP_USER  the Gmail address that sends (e.g. solution.home.bd@gmail.com)
//   SMTP_PASS  a Gmail App Password for that account (needs 2-Step Verification)
//   FIREBASE_SA  the Firebase service-account JSON (lets the reset step set
//              the user's real Firebase password after the OTP verifies)
// Until SMTP_USER/SMTP_PASS exist, request-otp reports emailed:false and the
// app keeps its on-screen demo flow — nothing breaks during setup.
function b64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function smtpReplies(socket) {
  const reader = socket.readable.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const fill = async (timeoutMs) => {
    let timer;
    try {
      const res = await Promise.race([reader.read(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("smtp_timeout")), timeoutMs); })]);
      if (res.done) throw new Error("smtp_closed");
      buf += dec.decode(res.value, { stream: true });
    } finally { clearTimeout(timer); }
  };
  const reply = async (timeoutMs = 15000) => {
    const lines = [];
    for (;;) {
      let idx = buf.indexOf("\r\n");
      while (idx === -1) { await fill(timeoutMs); idx = buf.indexOf("\r\n"); }
      const line = buf.slice(0, idx); buf = buf.slice(idx + 2); lines.push(line);
      if (/^\d{3}( |$)/.test(line)) return { code: Number(line.slice(0, 3)), text: lines.join(" ") };
    }
  };
  return { reply };
}
async function sendEmail(env, { to, subject, text, html }) {
  const user = env.SMTP_USER, pass = env.SMTP_PASS;
  if (!user || !pass) return { sent: false, reason: "not_configured" };
  let socket;
  try {
    socket = connect({ hostname: "smtp.gmail.com", port: 465 }, { secureTransport: "on", allowHalfOpen: false });
    await socket.opened;
    const writer = socket.writable.getWriter();
    const enc = new TextEncoder();
    const { reply } = smtpReplies(socket);
    const send = (line) => writer.write(enc.encode(line + "\r\n"));
    const expect = async (codes) => { const r = await reply(); if (!codes.includes(r.code)) throw new Error("SMTP " + r.code + " " + r.text.slice(0, 120)); };
    await expect([220]);
    await send("EHLO novawallet.pp.ua"); await expect([250]);
    await send("AUTH LOGIN"); await expect([334]);
    await send(btoa(user)); await expect([334]);
    await send(btoa(pass)); await expect([235]);
    await send("MAIL FROM:<" + user + ">"); await expect([250]);
    await send("RCPT TO:<" + to + ">"); await expect([250, 251]);
    await send("DATA"); await expect([354]);
    let contentHeaders, payload;
    if (html) {
      const boundary = "----=_NovaPart_" + crypto.randomUUID().replace(/-/g, "");
      const part = (ct, content) => "--" + boundary + "\r\nContent-Type: " + ct + "; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" + b64Utf8(content).replace(/(.{76})/g, "$1\r\n");
      contentHeaders = ["MIME-Version: 1.0", "Content-Type: multipart/alternative; boundary=\"" + boundary + "\""];
      payload = part("text/plain", text) + "\r\n" + part("text/html", html) + "\r\n--" + boundary + "--";
    } else {
      contentHeaders = ["MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64"];
      payload = b64Utf8(text).replace(/(.{76})/g, "$1\r\n");
    }
    const msg = [
      "From: \"NovaWallet\" <" + user + ">",
      "To: " + to,
      "Reply-To: support@novawallet.pp.ua",
      "Subject: " + subject,
      "Date: " + new Date().toUTCString(),
      "Message-ID: <" + crypto.randomUUID() + "@novawallet.pp.ua>",
      ...contentHeaders,
      "",
      payload,
    ].join("\r\n");
    await writer.write(enc.encode(msg + "\r\n.\r\n")); await expect([250]);
    try { await send("QUIT"); } catch { /* closing anyway */ }
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: String(e?.message || e) };
  } finally {
    try { socket?.close(); } catch { /* ignore */ }
  }
}
let saTokenCache = { token: null, exp: 0 };
function pemToDer(pem) {
  const b64 = String(pem).replace(/-----BEGIN PRIVATE KEY-----/, "").replace(/-----END PRIVATE KEY-----/, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
async function firebaseAdminToken(env) {
  if (saTokenCache.token && Date.now() < saTokenCache.exp - 60000) return saTokenCache.token;
  const sa = JSON.parse(env.FIREBASE_SA);
  const now = Math.floor(Date.now() / 1000);
  const te = new TextEncoder();
  const head = b64uEnc(te.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claim = b64uEnc(te.encode(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/identitytoolkit", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })));
  const key = await crypto.subtle.importKey("pkcs8", pemToDer(sa.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, te.encode(head + "." + claim));
  const jwt = head + "." + claim + "." + b64uEnc(new Uint8Array(sig));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + encodeURIComponent(jwt) });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error("service_account_token_failed");
  saTokenCache = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}
const OTP_ERR = {
  none: "No code was requested for this email yet. Tap \u201CSend code\u201D first.",
  expired: "That code has expired. Please request a new one.",
  attempts: "Too many incorrect attempts. Please request a new code.",
  wrong: "Incorrect code \u2014 please check and try again.",
};
const OTP_PURPOSE = {
  reset: { heading: "Password reset verification", intro: "Use the verification code below to reset your NovaWallet password:", ignore: "If you didn't request a password reset, please ignore this email. Your password will stay unchanged." },
  verify: { heading: "Verify your email address", intro: "Use the verification code below to complete your NovaWallet registration:", ignore: "If you didn't create a NovaWallet account, please ignore this email." },
  change: { heading: "Confirm your new email address", intro: "Use the verification code below to confirm this email address for your NovaWallet account:", ignore: "If you didn't request an email change, please ignore this email and contact support." },
  changecurrent: { heading: "Verify it's you", intro: "Use the verification code below to confirm it's you before changing your NovaWallet account email:", ignore: "If you didn't request an email change, please ignore this email — your email will stay unchanged." },
};
function otpEmailText(code, purpose = "reset") {
  const p = OTP_PURPOSE[purpose] || OTP_PURPOSE.reset;
  return "Hello,\n\n" + p.intro + "\n\n" + code + "\n\nThis code expires in 2 minutes. Do not share it with anyone \u2014 NovaWallet will never ask you for this code.\n\n" + p.ignore + "\n\nThank you,\nThe NovaWallet Team\nhttps://novawallet.pp.ua \u00B7 Support: support@novawallet.pp.ua\n\nThis is an automated message from NovaWallet. Please do not reply to this email.";
}
function emailShell(heading, innerHtml) {
  return "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\"></head>" +
  "<body style=\"margin:0;padding:0;background-color:#f1f5f9;font-family:Arial,Helvetica,sans-serif;\">" +
  "<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"background-color:#f1f5f9;padding:32px 12px;\"><tr><td align=\"center\">" +
  "<table role=\"presentation\" width=\"560\" cellpadding=\"0\" cellspacing=\"0\" style=\"max-width:560px;width:100%;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;\">" +
  "<tr><td style=\"background:linear-gradient(135deg,#7c3aed 0%,#06b6d4 100%);padding:28px 36px;\">" +
  "<div style=\"font-size:24px;font-weight:bold;color:#ffffff;letter-spacing:.3px;\">NovaWallet</div>" +
  "<div style=\"font-size:13px;color:#e0e7ff;margin-top:4px;\">Secure digital wallet</div></td></tr>" +
  "<tr><td style=\"padding:32px 36px 28px;\">" +
  "<div style=\"font-size:17px;font-weight:bold;color:#0f172a;\">" + heading + "</div>" + innerHtml +
  "</td></tr>" +
  "<tr><td style=\"border-top:1px solid #e2e8f0;padding:18px 36px;background-color:#f8fafc;\">" +
  "<div style=\"font-size:12px;color:#94a3b8;line-height:1.6;\">Thank you,<br><b style=\"color:#64748b;\">The NovaWallet Team</b><br><a href=\"https://novawallet.pp.ua\" style=\"color:#7c3aed;text-decoration:none;\">novawallet.pp.ua</a> \u00B7 Support: support@novawallet.pp.ua</div></td></tr>" +
  "</table>" +
  "<div style=\"font-size:11px;color:#94a3b8;margin-top:16px;\">This is an automated message from NovaWallet. Please do not reply to this email.</div>" +
  "</td></tr></table></body></html>";
}
function otpEmailHtml(code, purpose = "reset") {
  const p = OTP_PURPOSE[purpose] || OTP_PURPOSE.reset;
  const para = (t) => "<p style=\"font-size:14px;line-height:1.65;color:#475569;margin:12px 0 0;\">" + t + "</p>";
  const small = (t) => "<p style=\"font-size:13px;line-height:1.65;color:#64748b;margin:12px 0 0;\">" + t + "</p>";
  return emailShell(p.heading,
    para("Hello,") + para(p.intro) +
    "<div style=\"background-color:#f5f3ff;border:1px solid #ddd6fe;border-radius:12px;padding:18px 12px;text-align:center;font-size:34px;font-weight:bold;letter-spacing:10px;color:#4c1d95;margin-top:20px;\">" + code + "</div>" +
    small("This code expires in <b>2 minutes</b>. Do not share it with anyone \u2014 NovaWallet will never ask you for this code.") +
    small(p.ignore));
}
// A generic branded email (transaction notices, security alerts, …).
function brandedEmail(heading, paras, highlight) {
  const text = heading + "\n\n" + paras.join("\n\n") + (highlight ? "\n\n" + highlight : "") + "\n\nThank you,\nThe NovaWallet Team\nhttps://novawallet.pp.ua \u00B7 Support: support@novawallet.pp.ua\n\nThis is an automated message from NovaWallet. Please do not reply to this email.";
  const para = (t) => "<p style=\"font-size:14px;line-height:1.65;color:#475569;margin:12px 0 0;\">" + t + "</p>";
  const hl = highlight ? "<div style=\"background-color:#f5f3ff;border:1px solid #ddd6fe;border-radius:12px;padding:16px;text-align:center;font-size:20px;font-weight:bold;color:#4c1d95;margin-top:20px;\">" + highlight + "</div>" : "";
  return { text, html: emailShell(heading, paras.map(para).join("") + hl) };
}
// Emails always show amounts in USD (owner rule, 2026-11-25): amounts are
// stored in BDT, so convert at the platform rate. The rate is cached
// here and refreshed by every getSettings() call (seed = platform default).
let emailRateBdtPerUsd = 121;
const fmtTk = (n) => "$" + (Number(n) / (emailRateBdtPerUsd || 121)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
async function logEmail(db, e) {
  try { await db.prepare("INSERT INTO email_log (user_id, to_email, kind, subject, status, error, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(e.userId || null, e.to || "", e.kind || "", e.subject || "", e.status || "", e.error ? String(e.error).slice(0, 300) : null, e.ip || null, Date.now()).run(); } catch { /* ignore */ }
}
async function sendAndLog(env, db, { userId, to, kind, subject, text, html, ip }) {
  // Test accounts live at @novawallet.app — a domain with no mail server
  // (no MX records). Every message sent there bounces back into the sending
  // Gmail as a "Delivery incomplete" notice, once per retry, so mail to that
  // domain is logged as skipped and never leaves the Worker.
  if (/@novawallet\.app$/i.test(String(to || "").trim())) {
    await logEmail(db, { userId, to, kind, subject, status: "skipped", error: "test_domain_no_mail_server", ip });
    return { sent: false, reason: "test_domain" };
  }
  const r = await sendEmail(env, { to, subject, text, html });
  await logEmail(db, { userId, to, kind, subject, status: r.sent ? "sent" : "failed", error: r.sent ? null : r.reason, ip });
  return r;
}
// Sends a branded email to a user by id. kind "tx" respects the user's
// transaction-email preference; other kinds always send. Never throws.
// Post-commit side effects (notification emails) run in the background via
// waitUntil, so API responses return as soon as the real work is committed
// in D1 — an SMTP round-trip must never keep a loading screen up. (OTP and
// verification-code emails still use sendAndLog directly and stay awaited:
// there, delivery IS the operation.) _bgCtx is set per fetch; the worst
// case of a cross-request mixup is a dropped notification email, never a
// data problem — money and state are already committed before this runs.
let _bgCtx = null;
function deferBg(p) { const q = Promise.resolve(p).catch(() => {}); try { if (_bgCtx) _bgCtx.waitUntil(q); } catch { /* ignore */ } }
async function sendUserEmail(env, db, uid, kind, subject, heading, paras, highlight) {
  try {
    const u = await db.prepare("SELECT email FROM users WHERE id = ?").bind(uid).first();
    if (!u?.email) return;
    if (kind === "tx") {
      const pref = await db.prepare("SELECT tx_emails FROM user_email_prefs WHERE user_id = ?").bind(uid).first();
      if (pref && Number(pref.tx_emails) === 0) return;
    }
    const { text, html } = brandedEmail(heading, paras, highlight);
    deferBg(sendAndLog(env, db, { userId: uid, to: u.email, kind, subject, text, html }));
  } catch { /* email never breaks the action */ }
}
// Abuse gate for the public OTP endpoints: max 5 codes/hour per email,
// 10/hour per IP, 400/day overall (protects the Gmail sending quota).
// Returns seconds to wait, or 0 when the request may proceed.
async function otpRateGate(db, email, ip) {
  try {
    const hourAgo = Date.now() - 3600000;
    const perEmail = await db.prepare("SELECT COUNT(*) AS c, MIN(created_at) AS oldest FROM email_log WHERE kind IN ('otp', 'verify') AND status = 'sent' AND to_email = ? AND created_at > ?").bind(email, hourAgo).first();
    if (perEmail && Number(perEmail.c) >= 5) return Math.max(1, Math.ceil((Number(perEmail.oldest) + 3600000 - Date.now()) / 1000));
    if (ip) {
      const perIp = await db.prepare("SELECT COUNT(*) AS c, MIN(created_at) AS oldest FROM email_log WHERE kind IN ('otp', 'verify') AND status = 'sent' AND ip = ? AND created_at > ?").bind(ip, hourAgo).first();
      if (perIp && Number(perIp.c) >= 10) return Math.max(1, Math.ceil((Number(perIp.oldest) + 3600000 - Date.now()) / 1000));
    }
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const total = await db.prepare("SELECT COUNT(*) AS c FROM email_log WHERE kind IN ('otp', 'verify') AND status = 'sent' AND created_at > ?").bind(dayStart.getTime()).first();
    if (total && Number(total.c) >= 400) return 3600;
  } catch { /* a gate failure never blocks a legitimate request */ }
  return 0;
}
async function firebaseAccountUpdate(env, fields) {
  const token = await firebaseAdminToken(env);
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:update", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ returnSecureToken: false, ...fields }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("accounts_update_" + (j?.error?.message || r.status));
  return j;
}
// ---- Email preferences, email change, misc email endpoints ----------------
async function handleEmailPrefs(request, env, auth, body) {
  const db = env.DB;
  const tx = body.txEmails ? 1 : 0;
  await db.prepare("INSERT INTO user_email_prefs (user_id, tx_emails) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET tx_emails = excluded.tx_emails").bind(auth.uid, tx).run();
  return json(request, { ok: true, emailPrefs: { txEmails: tx === 1 } });
}
async function handlePasswordChangedNotice(request, env, auth) {
  const db = env.DB;
  await sendUserEmail(env, db, auth.uid, "security", "Your NovaWallet password was changed", "Password changed", ["Your NovaWallet password was just changed in the app.", "If this was not you, contact support immediately at support@novawallet.pp.ua and secure your account."]);
  return json(request, { ok: true });
}
// Email change is a TWO-STAGE proof (his design): first a code to the
// CURRENT email proves the account owner; only then may a new email be
// entered, and a second code to the NEW address completes the change.
async function handleEmailChangeStart(request, env, auth) {
  const db = env.DB;
  const me = await getUserRow(db, auth.uid);
  if (!me?.email) return json(request, { error: "Account not found." }, 404);
  const now = Date.now();
  const prev = await db.prepare("SELECT stage, code_hash, expires_at FROM email_changes WHERE user_id = ?").bind(auth.uid).first();
  if (prev && Number(prev.stage) === 1 && prev.code_hash && Number(prev.expires_at) > now) {
    return json(request, { ok: true, waitSeconds: Math.ceil((Number(prev.expires_at) - now) / 1000) });
  }
  const gate = await otpRateGate(db, me.email, clientIp(request));
  if (gate > 0) return json(request, { ok: true, waitSeconds: gate });
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  const codeHash = await sha256Hex(me.email + ":" + code);
  await db.prepare("INSERT INTO email_changes (user_id, new_email, code_hash, expires_at, attempts, last_sent_at, stage, stage_expires) VALUES (?, NULL, ?, ?, 0, ?, 1, NULL) ON CONFLICT(user_id) DO UPDATE SET new_email = NULL, code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, last_sent_at = excluded.last_sent_at, stage = 1, stage_expires = NULL")
    .bind(auth.uid, codeHash, now + 2 * 60000, now).run();
  const r = await sendAndLog(env, db, { userId: auth.uid, to: me.email, kind: "verify", subject: "Verify it's you — NovaWallet email change", text: otpEmailText(code, "changecurrent"), html: otpEmailHtml(code, "changecurrent"), ip: clientIp(request) });
  if (!r.sent) {
    try { await db.prepare("DELETE FROM email_changes WHERE user_id = ?").bind(auth.uid).run(); } catch { /* ignore */ }
    return json(request, { error: "We couldn't send the email. Please try again in a moment." }, 502);
  }
  return json(request, { ok: true, waitSeconds: 0 });
}
async function handleEmailChangeVerifyCurrent(request, env, auth, body) {
  const db = env.DB;
  const me = await getUserRow(db, auth.uid);
  if (!me?.email) return json(request, { error: "Account not found." }, 404);
  const code = String(body.code || "").trim();
  const row = await db.prepare("SELECT * FROM email_changes WHERE user_id = ?").bind(auth.uid).first();
  if (!row || Number(row.stage) !== 1 || !row.code_hash) return json(request, { error: OTP_ERR.none }, 400);
  if (Date.now() > Number(row.expires_at)) return json(request, { error: OTP_ERR.expired }, 400);
  if (Number(row.attempts) >= 5) return json(request, { error: OTP_ERR.attempts }, 400);
  const h = await sha256Hex(me.email + ":" + code);
  if (h !== row.code_hash) {
    await db.prepare("UPDATE email_changes SET attempts = attempts + 1 WHERE user_id = ?").bind(auth.uid).run();
    return json(request, { error: OTP_ERR.wrong }, 400);
  }
  // Stage 1 proven — a 10-minute window to enter and confirm the new email.
  await db.prepare("UPDATE email_changes SET code_hash = NULL, stage = 2, stage_expires = ? WHERE user_id = ?").bind(Date.now() + 10 * 60000, auth.uid).run();
  return json(request, { ok: true });
}
async function handleEmailChangeRequestNew(request, env, auth, body) {
  const db = env.DB;
  const row = await db.prepare("SELECT * FROM email_changes WHERE user_id = ?").bind(auth.uid).first();
  if (!row || Number(row.stage) !== 2 || !row.stage_expires || Date.now() > Number(row.stage_expires)) {
    return json(request, { error: "stage_expired" }, 400);
  }
  const newEmail = String(body.newEmail || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) return json(request, { error: "Enter a valid email address." }, 400);
  const me = await getUserRow(db, auth.uid);
  if (!me) return json(request, { error: "Account not found." }, 404);
  if (newEmail === (me.email || "").toLowerCase()) return json(request, { error: "That is already your email address." }, 400);
  const taken = await db.prepare("SELECT id FROM users WHERE email = ? AND id != ?").bind(newEmail, auth.uid).first();
  if (taken) return json(request, { error: "That email is already in use by another account." }, 400);
  const now = Date.now();
  if (row.code_hash && row.new_email === newEmail && Number(row.expires_at) > now) {
    return json(request, { ok: true, waitSeconds: Math.ceil((Number(row.expires_at) - now) / 1000) });
  }
  const gate = await otpRateGate(db, newEmail, clientIp(request));
  if (gate > 0) return json(request, { ok: true, waitSeconds: gate });
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  const codeHash = await sha256Hex(newEmail + ":" + code);
  await db.prepare("UPDATE email_changes SET new_email = ?, code_hash = ?, expires_at = ?, attempts = 0, last_sent_at = ? WHERE user_id = ?")
    .bind(newEmail, codeHash, now + 2 * 60000, now, auth.uid).run();
  const r = await sendAndLog(env, db, { userId: auth.uid, to: newEmail, kind: "verify", subject: "Confirm your new NovaWallet email address", text: otpEmailText(code, "change"), html: otpEmailHtml(code, "change"), ip: clientIp(request) });
  if (!r.sent) {
    try { await db.prepare("UPDATE email_changes SET code_hash = NULL WHERE user_id = ?").bind(auth.uid).run(); } catch { /* ignore */ }
    return json(request, { error: "We couldn't send the email. Please try again in a moment." }, 502);
  }
  return json(request, { ok: true, waitSeconds: 0 });
}
async function handleEmailChangeConfirm(request, env, auth, body) {
  const db = env.DB;
  const code = String(body.code || "").trim();
  const row = await db.prepare("SELECT * FROM email_changes WHERE user_id = ?").bind(auth.uid).first();
  if (!row || Number(row.stage) !== 2 || !row.new_email || !row.code_hash) return json(request, { error: OTP_ERR.none }, 400);
  if (Date.now() > Number(row.expires_at)) return json(request, { error: OTP_ERR.expired }, 400);
  if (Number(row.attempts) >= 5) return json(request, { error: OTP_ERR.attempts }, 400);
  const h = await sha256Hex(row.new_email + ":" + code);
  if (h !== row.code_hash) {
    await db.prepare("UPDATE email_changes SET attempts = attempts + 1 WHERE user_id = ?").bind(auth.uid).run();
    return json(request, { error: OTP_ERR.wrong }, 400);
  }
  if (!env.FIREBASE_SA) return json(request, { error: "not_configured" }, 503);
  const me = await getUserRow(db, auth.uid);
  const oldEmail = me?.email || "";
  try {
    await firebaseAccountUpdate(env, { localId: auth.uid, email: row.new_email });
  } catch (e) {
    if (String(e?.message || e).includes("EMAIL_EXISTS")) return json(request, { error: "That email is already in use by another account." }, 400);
    return json(request, { error: "Email change failed on the server. Please try again." }, 500);
  }
  const sid = request.headers.get("X-Session-Id") || "";
  await db.batch([
    db.prepare("UPDATE users SET email = ?, email_verified = 1 WHERE id = ?").bind(row.new_email, auth.uid),
    db.prepare("DELETE FROM email_changes WHERE user_id = ?").bind(auth.uid),
    db.prepare("DELETE FROM user_sessions WHERE user_id = ? AND id != ?").bind(auth.uid, sid),
  ]);
  await notifyServer(db, auth.uid, "security", "Email address changed", "Your NovaWallet account email was changed to " + row.new_email + ". If this was not you, contact support immediately.", null);
  if (oldEmail && oldEmail !== row.new_email) {
    const { text, html } = brandedEmail("Email address changed", ["The email address on your NovaWallet account was changed to " + row.new_email + ".", "If this was not you, contact support immediately at support@novawallet.pp.ua."]);
    await sendAndLog(env, db, { userId: auth.uid, to: oldEmail, kind: "security", subject: "Your NovaWallet email address was changed", text, html });
  }
  await sendUserEmail(env, db, auth.uid, "account", "This email is now linked to your NovaWallet account", "Email address updated", ["This email address (" + row.new_email + ") is now the email on your NovaWallet account."]);
  return json(request, { ok: true, email: row.new_email });
}
// Admin PIN recovery: a user who forgot their transaction PIN has no
// self-service route (PINs can never be changed in the app), so an admin
// sets a new one here. Rewrites both PIN hashes, clears the failed-attempt
// counter and any lock, audits the action, and notifies the user in-app
// and by email (the PIN itself is never sent — the admin tells the user
// after verifying their identity).
async function handleAdminResetPin(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "Your admin scope cannot reset PINs." }, 403);
  const target = String(body.userId || "");
  const pin = String(body.pin || "");
  if (!/^\d{4}$/.test(pin)) return json(request, { error: "PIN must be exactly 4 digits." }, 400);
  const user = await getUserRow(db, target);
  if (!user) return json(request, { error: "User not found." }, 404);
  if (target === auth.uid) return json(request, { error: "Use Profile to change your own PIN." }, 400);
  if (user.role === "admin" && auth.scope !== "full") return json(request, { error: "Only the full admin can reset another admin's PIN." }, 403);
  const fnv = hashSecret(pin);
  await db.prepare("UPDATE users SET pin_hash = ?, pin_hash_v2 = ?, pin_fail_count = 0, pin_locked_until = NULL WHERE id = ?")
    .bind(fnv, await pbkdf2Hash(fnv), target).run();
  await auditLog(db, auth, "user.pin_reset", (user.username || target) + " — transaction PIN reset by admin");
  await notifyServer(db, target, "security", "Transaction PIN reset", "An admin has reset your transaction PIN. Use the new PIN you received from our support team for your next transaction. If you did not request this, contact support immediately.", null);
  await sendUserEmail(env, db, target, "security", "Your NovaWallet transaction PIN was reset", "Transaction PIN reset", ["Your transaction PIN was reset by the NovaWallet team — for example, because you asked support for help after forgetting it.", "Use the new PIN you received from our support team for your next transaction.", "If you did not request this, contact support immediately at support@novawallet.pp.ua."]);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

// Server-side PIN verification for in-app PIN gates (the PIN hash is no
// longer sent to the client). Lockout lives in checkPin.
async function handlePinVerify(request, env, auth, body) {
  const err = await checkPin(env.DB, auth.uid, body.pin);
  if (err) return json(request, { error: err }, 400);
  return json(request, { ok: true });
}

// Exact-match recipient lookup (username / email / Nova address) so the
// directory no longer needs to expose every user's email.
async function handleLookup(request, env, auth) {
  const db = env.DB;
  const q = (new URL(request.url).searchParams.get("q") || "").trim().toLowerCase();
  if (!q || q.length > 80) return json(request, { ok: true, user: null });
  const row = await db.prepare(
    `SELECT u.id, u.username, u.level, u.status, u.nova_address, p.full_name, p.avatar_url,
       (SELECT status FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_status
     FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
     WHERE lower(u.username) = ? OR lower(u.email) = ? OR lower(u.nova_address) = ? LIMIT 1`
  ).bind(q, q, q).first();
  if (!row || row.id === auth.uid) return json(request, { ok: true, user: null });
  return json(request, { ok: true, user: {
    id: row.id, username: row.username, name: row.full_name || "",
    ...(row.avatar_url ? { photo: row.avatar_url } : {}),
    level: Number(row.level), status: row.status, kyc: row.kyc_status || "unverified",
    novaAddress: row.nova_address || "",
  } });
}

// Admin personal loan limit: persisted in platform_settings
// (user_loan_limits map) and enforced in handleLoanApply.
async function handleAdminUserLoanLimit(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const target = String(body.userId || "");
  const u = await getUserRow(db, target);
  if (!u) return json(request, { error: "User not found." }, 404);
  const limits = await getSettingKey(db, "user_loan_limits", {});
  if (body.limit == null) {
    delete limits[target];
  } else {
    const limit = Math.round(Number(body.limit));
    if (!isFinite(limit) || limit < 0) return json(request, { error: "Enter a valid loan limit." }, 400);
    limits[target] = limit;
  }
  await setSettingKey(db, "user_loan_limits", limits);
  await auditLog(db, auth, "user.loan_limit", target + " · " + (body.limit == null ? "cleared" : body.limit));
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminTestEmail(request, env, auth) {
  const db = env.DB;
  const me = await getUserRow(db, auth.uid);
  if (!me?.email) return json(request, { error: "Your admin account has no email address." }, 400);
  const { text, html } = brandedEmail("Test email", ["This is a test email from your NovaWallet admin panel.", "If you received this, email delivery (Gmail SMTP) is working correctly."]);
  const r = await sendAndLog(env, db, { userId: auth.uid, to: me.email, kind: "test", subject: "NovaWallet test email", text, html, ip: clientIp(request) });
  if (!r.sent) return json(request, { error: "Test email failed: " + r.reason }, 502);
  return json(request, { ok: true });
}

async function handlePasswordRequestOtp(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(request, { error: "Enter a valid email address." }, 400);
  const smtpReady = !!(env.SMTP_USER && env.SMTP_PASS);
  const user = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (user && smtpReady) {
    const gate = await otpRateGate(db, email, clientIp(request));
    if (gate > 0) return json(request, { ok: true, emailed: true, waitSeconds: gate });
  }
  if (user) {
    const now = Date.now();
    const prev = await db.prepare("SELECT code_hash, expires_at FROM password_otps WHERE email = ?").bind(email).first();
    // Resend lock: while a code is still valid it stays the ONLY code — no
    // new email goes out, and the caller is told how long to wait. This is
    // enforced server-side, so it holds even if the user leaves the screen
    // and comes back.
    if (prev?.code_hash && Number(prev.expires_at) > now) {
      return json(request, { ok: true, emailed: smtpReady, waitSeconds: Math.ceil((Number(prev.expires_at) - now) / 1000) });
    }
    const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    const codeHash = await sha256Hex(email + ":" + code);
    await db.prepare("INSERT INTO password_otps (email, user_id, code_hash, expires_at, attempts, grant_hash, grant_expires, last_sent_at) VALUES (?, ?, ?, ?, 0, NULL, NULL, ?) ON CONFLICT(email) DO UPDATE SET user_id = excluded.user_id, code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, grant_hash = NULL, grant_expires = NULL, last_sent_at = excluded.last_sent_at")
      .bind(email, user.id, codeHash, now + 2 * 60000, now).run();
    if (smtpReady) {
      const r = await sendAndLog(env, db, {
        userId: user.id, to: email, kind: "otp",
        subject: "Your NovaWallet verification code",
        text: otpEmailText(code, "reset"),
        html: otpEmailHtml(code, "reset"),
        ip: clientIp(request),
      });
      if (!r.sent) {
        // The code exists but the email never left — cancel it so the user
        // is not stuck behind the resend lock and can retry right away.
        try { await db.prepare("DELETE FROM password_otps WHERE email = ?").bind(email).run(); } catch { /* ignore */ }
        return json(request, { error: "We couldn't send the email. Please try again in a moment." }, 502);
      }
    }
  }
  return json(request, { ok: true, emailed: smtpReady, waitSeconds: 0 });
}
// Forgot password, method 2: verify the transaction PIN server-side (the
// PBKDF2 verifier + lockout live in checkPin) and set the real Firebase
// password — the PIN method now works from any device, not just locally.
async function handlePasswordResetByPin(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  const pin = String(body.pin || "");
  const newPassword = String(body.newPassword || "");
  if (newPassword.length < 6) return json(request, { error: "Password must be at least 6 characters." }, 400);
  const user = await db.prepare("SELECT id, role FROM users WHERE email = ?").bind(email).first();
  if (!user) return json(request, { error: "account_not_on_server" }, 404);
  if (user.role === "admin") return json(request, { error: "Admin accounts must reset their password with the email code." }, 403);
  const pinErr = await checkPin(db, user.id, pin);
  if (pinErr) return json(request, { error: pinErr }, 400);
  if (!env.FIREBASE_SA) return json(request, { error: "not_configured" }, 503);
  try {
    await firebaseAccountUpdate(env, { localId: user.id, password: newPassword });
  } catch (e) {
    try { await db.prepare("INSERT INTO client_errors (user_id, message, stack, url) VALUES (?, ?, '', '')").bind(user.id, ("password_reset_pin_failed: " + String(e?.message || e)).slice(0, 500)).run(); } catch { /* ignore */ }
    return json(request, { error: "Password reset failed on the server. Please try again." }, 500);
  }
  await db.prepare("DELETE FROM user_sessions WHERE user_id = ?").bind(user.id).run();
  await notifyServer(db, user.id, "security", "Password reset", "Your password was reset using your transaction PIN. If this was not you, contact support immediately.", null);
  await sendUserEmail(env, db, user.id, "security", "Your NovaWallet password was changed", "Password changed", ["Your NovaWallet password was changed using your transaction PIN.", "If this was not you, contact support immediately at support@novawallet.pp.ua and secure your account."]);
  return json(request, { ok: true });
}

// Registration email verification: same OTP discipline as password reset
// (2-minute code, resend lock, rate gate), kept in its own table. Confirming
// returns a single-use grant that bootstrap consumes to mark the new
// account's email as verified.
async function handleVerifyEmailRequest(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(request, { error: "Enter a valid email address." }, 400);
  const smtpReady = !!(env.SMTP_USER && env.SMTP_PASS);
  const existing = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json(request, { ok: true, emailed: smtpReady, waitSeconds: 0, alreadyRegistered: true });
  if (smtpReady) {
    const gate = await otpRateGate(db, email, clientIp(request));
    if (gate > 0) return json(request, { ok: true, emailed: true, waitSeconds: gate });
  }
  const now = Date.now();
  const prev = await db.prepare("SELECT code_hash, expires_at FROM email_verifications WHERE email = ?").bind(email).first();
  if (prev?.code_hash && Number(prev.expires_at) > now) {
    return json(request, { ok: true, emailed: smtpReady, waitSeconds: Math.ceil((Number(prev.expires_at) - now) / 1000) });
  }
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  const codeHash = await sha256Hex(email + ":" + code);
  await db.prepare("INSERT INTO email_verifications (email, code_hash, expires_at, attempts, grant_hash, grant_expires, last_sent_at) VALUES (?, ?, ?, 0, NULL, NULL, ?) ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, grant_hash = NULL, grant_expires = NULL, last_sent_at = excluded.last_sent_at")
    .bind(email, codeHash, now + 2 * 60000, now).run();
  if (smtpReady) {
    const r = await sendAndLog(env, db, {
      userId: null, to: email, kind: "verify",
      subject: "Verify your NovaWallet email address",
      text: otpEmailText(code, "verify"),
      html: otpEmailHtml(code, "verify"),
      ip: clientIp(request),
    });
    if (!r.sent) {
      try { await db.prepare("DELETE FROM email_verifications WHERE email = ?").bind(email).run(); } catch { /* ignore */ }
      return json(request, { error: "We couldn't send the email. Please try again in a moment." }, 502);
    }
  }
  return json(request, { ok: true, emailed: smtpReady, waitSeconds: 0 });
}
async function handleVerifyEmailConfirm(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  const code = String(body.code || "").trim();
  const row = await db.prepare("SELECT * FROM email_verifications WHERE email = ?").bind(email).first();
  if (!row || !row.code_hash) return json(request, { error: OTP_ERR.none }, 400);
  if (Date.now() > Number(row.expires_at)) return json(request, { error: OTP_ERR.expired }, 400);
  if (Number(row.attempts) >= 5) return json(request, { error: OTP_ERR.attempts }, 400);
  const h = await sha256Hex(email + ":" + code);
  if (h !== row.code_hash) {
    await db.prepare("UPDATE email_verifications SET attempts = attempts + 1 WHERE email = ?").bind(email).run();
    return json(request, { error: OTP_ERR.wrong }, 400);
  }
  const grantBytes = crypto.getRandomValues(new Uint8Array(32));
  const grant = [...grantBytes].map(b => b.toString(16).padStart(2, "0")).join("");
  await db.prepare("UPDATE email_verifications SET code_hash = NULL, grant_hash = ?, grant_expires = ? WHERE email = ?")
    .bind(await sha256Hex(grant), Date.now() + 30 * 60000, email).run();
  return json(request, { ok: true, grant });
}

async function handlePasswordVerifyOtp(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  const code = String(body.code || "").trim();
  const row = await db.prepare("SELECT * FROM password_otps WHERE email = ?").bind(email).first();
  if (!row || !row.code_hash) return json(request, { error: OTP_ERR.none }, 400);
  if (Date.now() > Number(row.expires_at)) return json(request, { error: OTP_ERR.expired }, 400);
  if (Number(row.attempts) >= 5) return json(request, { error: OTP_ERR.attempts }, 400);
  const h = await sha256Hex(email + ":" + code);
  if (h !== row.code_hash) {
    await db.prepare("UPDATE password_otps SET attempts = attempts + 1 WHERE email = ?").bind(email).run();
    return json(request, { error: OTP_ERR.wrong }, 400);
  }
  const grantBytes = crypto.getRandomValues(new Uint8Array(32));
  const grant = [...grantBytes].map(b => b.toString(16).padStart(2, "0")).join("");
  await db.prepare("UPDATE password_otps SET code_hash = NULL, grant_hash = ?, grant_expires = ? WHERE email = ?")
    .bind(await sha256Hex(grant), Date.now() + 10 * 60000, email).run();
  return json(request, { ok: true, grant });
}
async function handlePasswordResetByOtp(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  const grant = String(body.grant || "");
  const newPassword = String(body.newPassword || "");
  if (newPassword.length < 6) return json(request, { error: "Password must be at least 6 characters." }, 400);
  const row = await db.prepare("SELECT * FROM password_otps WHERE email = ?").bind(email).first();
  if (!row || !row.grant_hash || Date.now() > Number(row.grant_expires || 0) || (await sha256Hex(grant)) !== row.grant_hash) {
    return json(request, { error: "This reset session has expired. Please verify a new code." }, 400);
  }
  if (!env.FIREBASE_SA) return json(request, { error: "not_configured" }, 503);
  try {
    await firebaseAccountUpdate(env, { localId: row.user_id, password: newPassword });
  } catch (e) {
    try { await db.prepare("INSERT INTO client_errors (user_id, message, stack, url) VALUES (?, ?, '', '')").bind(row.user_id, ("password_reset_failed: " + String(e?.message || e)).slice(0, 500)).run(); } catch { /* ignore */ }
    return json(request, { error: "Password reset failed on the server. Please try again." }, 500);
  }
  await db.batch([
    db.prepare("DELETE FROM password_otps WHERE email = ?").bind(email),
    db.prepare("DELETE FROM user_sessions WHERE user_id = ?").bind(row.user_id),
  ]);
  await notifyServer(db, row.user_id, "security", "Password reset", "Your password was reset using an email verification code. If this was not you, contact support immediately.", null);
  await sendUserEmail(env, db, row.user_id, "security", "Your NovaWallet password was changed", "Password changed", ["Your NovaWallet password was changed using an email verification code.", "If this was not you, contact support immediately at support@novawallet.pp.ua and secure your account."]);
  return json(request, { ok: true });
}

export default {
  async fetch(request, env, ctx) {
    _bgCtx = ctx || null;
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    if (path === "/health") return json(request, { ok: true, service: "novawallet-api", version: 2 });

    // Crash reports from the app's error boundary (auth optional — a crash
    // can happen before sign-in). Stored so the exact error can be read
    // back and fixed instead of guessed from a screenshot.
    if (path === "/v1/client-error" && request.method === "POST") {
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      const a = await requireAuth(request).catch(() => null);
      try {
        await env.DB.prepare("INSERT INTO client_errors (user_id, message, stack, url) VALUES (?, ?, ?, ?)")
          .bind(a?.uid ?? null, String(b.message || "").slice(0, 500), String(b.stack || "").slice(0, 2000), String(b.url || "").slice(0, 300)).run();
      } catch { /* ignore */ }
      return json(request, { ok: true });
    }

    // Email-OTP password reset (public: the user is logged out). The OTP
    // itself is generated, hashed and verified server-side; the email goes
    // out over Gmail SMTP when the SMTP secrets are configured.
    if ((path.startsWith("/v1/password/") || path.startsWith("/v1/verify-email/") || path.startsWith("/v1/username/")) && request.method === "POST") {
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      if (path === "/v1/password/request-otp") return await handlePasswordRequestOtp(request, env, b);
      if (path === "/v1/password/verify-otp") return await handlePasswordVerifyOtp(request, env, b);
      if (path === "/v1/password/reset") return await handlePasswordResetByOtp(request, env, b);
      if (path === "/v1/password/reset-by-pin") return await handlePasswordResetByPin(request, env, b);
      if (path === "/v1/verify-email/request") return await handleVerifyEmailRequest(request, env, b);
      if (path === "/v1/username/check") return await handleUsernameCheck(request, env, b);
      if (path === "/v1/verify-email/confirm") return await handleVerifyEmailConfirm(request, env, b);
    }

    if (!path.startsWith("/v1/")) return json(request, { error: "not_found" }, 404);

    const auth = await requireAuth(request);
    if (!auth) return json(request, { error: "unauthorized" }, 401);
    // The D1 row is the source of truth for role/status (Firebase tokens
    // carry neither), so admin checks read it fresh per request.
    const meRow = await getUserRow(env.DB, auth.uid);
    if (meRow) { auth.role = meRow.role; auth.status = meRow.status; auth.scope = meRow.admin_scope || (meRow.role === "admin" ? "full" : null); }
    // A suspended/frozen admin keeps no admin powers until reactivated.
    if (auth.role === "admin" && (auth.status === "suspended" || auth.status === "frozen")) { auth.role = "user"; auth.scope = null; }
    try { await supportSweep(env.DB, env); } catch { /* the sweep must never break a request */ }

    const bodyOf = async () => { try { return await request.json(); } catch { return {}; } };

    try {
      if (path === "/v1/bootstrap" && request.method === "POST") return await handleBootstrap(request, env, auth);
      const sidHdr = request.headers.get("X-Session-Id");
      if (sidHdr) {
        const srow = await env.DB.prepare("SELECT revoked FROM user_sessions WHERE id = ? AND user_id = ?").bind(sidHdr, auth.uid).first();
        if (srow && srow.revoked) return json(request, { error: "session_revoked" }, 401);
      }
      if (path === "/v1/me" && request.method === "GET") return await handleMe(request, env, auth);
      if (path === "/v1/state" && request.method === "GET") {
        const state = await loadState(env.DB, auth.uid);
        if (!state) return json(request, { error: "profile_not_bootstrapped" }, 404);
        return json(request, { ok: true, state });
      }
      if (path === "/v1/directory" && request.method === "GET") {
        return json(request, { ok: true, users: await loadDirectory(env.DB, auth.role === "admin") });
      }
      if (path === "/v1/admin/overview" && request.method === "GET") {
        if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
        return json(request, { ok: true, overview: await loadOverview(env.DB, false, auth) });
      }
      if (path === "/v1/lookup" && request.method === "GET") {
        return await handleLookup(request, env, auth);
      }
      if (path === "/v1/admin/canned" && request.method === "GET") {
        if (!scopeAllowed(auth, ["support"])) return json(request, { error: "scope_denied" }, 403);
        return json(request, { ok: true, cannedReplies: (await getSettingKey(env.DB, "canned_replies", null)) || DEFAULT_CANNED });
      }
      if (path.startsWith("/v1/admin/user-extras") && request.method === "GET") {
        if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403);
        const q = new URL(request.url).searchParams.get("userId") || "";
        return await handleAdminUserExtras(request, env, auth, q);
      }
      if (path.startsWith("/v1/admin/kyc/") && request.method === "GET") {
        if (!scopeAllowed(auth, ["support"])) return json(request, { error: "scope_denied" }, 403);
        return await handleAdminKycGet(request, env, auth, decodeURIComponent(path.slice("/v1/admin/kyc/".length)));
      }
      if (path === "/v1/admin/backup" && request.method === "GET") {
        if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403);
        return await handleAdminBackup(request, env, auth);
      }
      if (request.method === "POST") {
        const body = await bodyOf();
        switch (path) {
          case "/v1/send": return await handleSend(request, env, auth, body);
          case "/v1/deposit": return await handleDeposit(request, env, auth, body);
          case "/v1/withdraw": return await handleWithdraw(request, env, auth, body);
          case "/v1/direct-withdraw": return await handleDirectWithdraw(request, env, auth, body);
          case "/v1/trade/buy": return await handleTrade(request, env, auth, body, "buy");
          case "/v1/trade/sell": return await handleTrade(request, env, auth, body, "sell");
          case "/v1/swap": return await handleSwap(request, env, auth, body);
          case "/v1/stake": return await handleStake(request, env, auth, body);
          case "/v1/unstake": return await handleUnstake(request, env, auth, body);
          case "/v1/loan/apply": return await handleLoanApply(request, env, auth, body);
          case "/v1/loan/repay": return await handleLoanRepay(request, env, auth, body);
          case "/v1/loan/fee": return await handleLoanFee(request, env, auth, body);
          case "/v1/earn/claim": return await handleEarnClaim(request, env, auth, body);
          case "/v1/app-bonus/claim": return await handleAppBonus(request, env, auth);
          case "/v1/kyc/submit": return await handleKycSubmit(request, env, auth, body);
          case "/v1/paymethods/save": return await handlePayMethodSave(request, env, auth, body);
          case "/v1/paymethods/delete": return await handlePayMethodDelete(request, env, auth, body);
          case "/v1/profile/update": return await handleProfileUpdate(request, env, auth, body);
          case "/v1/profile/pin": return await handleProfilePin(request, env, auth, body);
          case "/v1/notifications/read": return await handleNotificationsRead(request, env, auth, body);
          case "/v1/tickets/read": return await handleTicketRead(request, env, auth, body);
          case "/v1/stepup": return await handleStepUp(request, env, auth, body);
          case "/v1/pin/verify": return await handlePinVerify(request, env, auth, body);
          case "/v1/push/subscribe": return await handlePushSubscribe(request, env, auth, body);
          case "/v1/push/unsubscribe": return await handlePushUnsubscribe(request, env, auth, body);
          case "/v1/sessions/revoke": return await handleSessionRevoke(request, env, auth, body);
          case "/v1/tickets": return await handleTicketCreate(request, env, auth, body);
          case "/v1/tickets/reply": return await handleTicketReply(request, env, auth, body);
          case "/v1/tickets/pin-reveal": return await handleTicketPinReveal(request, env, auth, body);
          case "/v1/cards/wishlist": return await handleCardWishlistJoin(request, env, auth, body);
          case "/v1/admin/user-notes": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminUserNotes(request, env, auth, body);
          case "/v1/admin/user-message": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminUserMessage(request, env, auth, body);
          case "/v1/admin/delete-user": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminDeleteUser(request, env, auth, body);
          case "/v1/admin/sessions/revoke": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminSessionRevoke(request, env, auth, body);
          case "/v1/tickets/delete": return await handleTicketDelete(request, env, auth, body);
          case "/v1/tickets/resolve": return await handleTicketResolve(request, env, auth, body);
          case "/v1/admin/tickets/verify-start": return await handleTicketVerifyStart(request, env, auth, body);
          case "/v1/admin/tickets/verify-set": return await handleTicketVerifySet(request, env, auth, body);
          case "/v1/admin/tickets/send-pin": return await handleTicketSendPin(request, env, auth, body);
          case "/v1/admin/canned/save": return await handleAdminCannedSave(request, env, auth, body);
          case "/v1/admin/canned/delete": return await handleAdminCannedDelete(request, env, auth, body);
          case "/v1/levels/request": return await handleLevelRequest(request, env, auth, body);
          case "/v1/email-prefs": return await handleEmailPrefs(request, env, auth, body);
          case "/v1/email-change/start": return await handleEmailChangeStart(request, env, auth);
          case "/v1/email-change/verify-current": return await handleEmailChangeVerifyCurrent(request, env, auth, body);
          case "/v1/email-change/request-new": return await handleEmailChangeRequestNew(request, env, auth, body);
          case "/v1/email-change/confirm": return await handleEmailChangeConfirm(request, env, auth, body);
          case "/v1/security/password-changed": return await handlePasswordChangedNotice(request, env, auth);
        }
        if (path.startsWith("/v1/admin/")) {
          if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403);
          switch (path) {
            case "/v1/admin/test-email": return await handleAdminTestEmail(request, env, auth);
            case "/v1/admin/reset-pin": return await handleAdminResetPin(request, env, auth, body);
            case "/v1/admin/user-loan-limit": return await handleAdminUserLoanLimit(request, env, auth, body);
            case "/v1/admin/decide-deposit": return await handleDecideDeposit(request, env, auth, body);
            case "/v1/admin/decide-withdraw": return await handleDecideWithdraw(request, env, auth, body);
            case "/v1/admin/decide-loan": return await handleDecideLoan(request, env, auth, body);
            case "/v1/admin/adjust": return await handleAdminAdjust(request, env, auth, body);
            case "/v1/admin/tx/hold": return await handleAdminTxHold(request, env, auth, body);
            case "/v1/admin/tx/unhold": return await handleAdminTxUnhold(request, env, auth, body);
            case "/v1/admin/tx/cancel": return await handleAdminTxCancel(request, env, auth, body);
            case "/v1/admin/trade": return await handleTrade(request, env, auth, body, body.side === "sell" ? "sell" : "buy");
            case "/v1/admin/release-stake": return await handleAdminReleaseStake(request, env, auth, body);
            case "/v1/admin/clear-locked": return await handleAdminClearLocked(request, env, auth, body);
            case "/v1/admin/kyc/decide": return await handleAdminKycDecide(request, env, auth, body);
            case "/v1/admin/levels/decide": return await handleAdminLevelDecide(request, env, auth, body);
            case "/v1/admin/set-level": return await handleAdminSetLevel(request, env, auth, body);
            case "/v1/admin/set-status": return await handleAdminSetStatus(request, env, auth, body);
            case "/v1/admin/levels/def": return await handleAdminLevelDef(request, env, auth, body);
            case "/v1/admin/news": return await handleAdminNewsSave(request, env, auth, body);
            case "/v1/admin/news/delete": return await handleAdminNewsDelete(request, env, auth, body);
            case "/v1/admin/banners/toggle": return await handleAdminBannerToggle(request, env, auth, body);
            case "/v1/admin/banners/save": return await handleAdminBannerSave(request, env, auth, body);
            case "/v1/admin/banners/delete": return await handleAdminBannerDelete(request, env, auth, body);
            case "/v1/admin/banners/move": return await handleAdminBannerMove(request, env, auth, body);
            case "/v1/admin/settings": return await handleAdminSettings(request, env, auth, body);
            case "/v1/admin/broadcast": return await handleAdminBroadcast(request, env, auth, body);
            case "/v1/admin/set-scope": return await handleAdminSetScope(request, env, auth, body);
            case "/v1/admin/set-role": return await handleAdminSetRole(request, env, auth, body);
          }
        }
      }
      return json(request, { error: "not_found" }, 404);
    } catch (e) {
      return json(request, { error: "server_error", detail: String(e?.message || e) }, 500);
    }
  },
};
