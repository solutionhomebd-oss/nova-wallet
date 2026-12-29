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
// App version (owner spec 2026-12-22): the DATABASE holds the latest
// version (platform_settings 'app_version'); this constant is what the
// current deploy ships. loadContent persists/raises the DB row to at
// least this on every read, so deploying a new Worker+frontend records
// the new version in D1 automatically. Clients compare their baked-in
// APP_VERSION (src/lib/version.ts, kept equal to the SW cache version)
// against settings.latestAppVersion and show the update modal when
// behind. Bump together with public/sw.js CACHE + src/lib/version.ts.
const LATEST_APP_VERSION = 130;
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
let jwksForcedAt = 0;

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

// Consistent error shape for handlers touched in audit-3 area B:
// { error: <code>, detail: <sentence> }. Older handlers keep their
// sentence-in-error shape until their own wave converts them.
function apiErr(request, code, detail, status = 400) {
  return json(request, { error: code, detail }, status);
}
const sessionExpired = (row) => {
  const t = row?.expires_at ? Date.parse(String(row.expires_at).includes("T") ? row.expires_at : String(row.expires_at).replace(" ", "T") + "Z") : NaN;
  return isFinite(t) && t <= Date.now();
};
// Level 2 owner rule: total approved deposits >= 10,000 BDT. Deposits are
// stored in BDT, so the gate itself is 10000; the USDT figure shown to
// users is derived from the live rate, never hardcoded.
async function level2UsdtText(db) {
  const rate = Number((await getSettings(db)).bdtPerUsd) || 121;
  return (10000 / rate).toFixed(2);
}

function b64urlToBytes(s) {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function getJwks(force = false) {
  const now = Date.now();
  if (!force && jwksCache.keys && now - jwksCache.fetchedAt < 3600_000) return jwksCache.keys;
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
    let keys = await getJwks();
    let jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk && Date.now() - jwksForcedAt > 60000) {
      // Unknown kid (Google rotated keys): one rate-limited refetch
      // instead of rejecting every token until the hourly cache expires.
      jwksForcedAt = Date.now();
      keys = await getJwks(true);
      jwk = keys.find((k) => k.kid === header.kid);
    }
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
    return { uid: payload.sub, email: payload.email || null, authTime: Number(payload.auth_time) || 0 };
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
  // Atomic single-use consume: parallel requests may both SELECT the same
  // grant, but only the DELETE that actually removes it (changes = 1)
  // may proceed; the loser looks for another grant or is refused.
  for (let i = 0; i < 3; i++) {
    const g = await db.prepare("SELECT * FROM step_up_grants WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1").bind(uid, new Date().toISOString()).first();
    if (!g) return { error: "step_up_required", stepUpRequired: true, threshold: th };
    const del = await db.prepare("DELETE FROM step_up_grants WHERE id = ?").bind(g.id).run();
    if (Number(del?.meta?.changes || 0) === 1) return null;
  }
  return { error: "step_up_required", stepUpRequired: true, threshold: th };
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
// accidental double-submit lands here even if it slips past the client
// idempotency key. Timestamps are parsed in JS
// because rows mix ISO strings and SQLite CURRENT_TIMESTAMP values.
const DUP_ERR = "This transaction was already submitted \u2014 please check History before retrying. If it is not there, wait 10 minutes and try again.";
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
// Title-scoped dup check with an amount tolerance: trade/swap rows record
// the BDT value at execution price, so a retry recomputing from the live
// price drifts a little — exact equality would miss the duplicate.
const dupTxTol = (db, uid, category, title, amount, tol) => recentDup(db, "SELECT created_at FROM transactions WHERE user_id = ? AND category = ? AND title = ? AND ABS(ABS(amount) - ?) <= ? AND status NOT IN ('cancelled', 'rejected') ORDER BY created_at DESC LIMIT 5", [uid, category, title, amount, tol]);
const round2 = (n) => Math.round(n * 100) / 100;
const wholeTaka = (n) => typeof n === "number" && isFinite(n) && Number.isInteger(n) && n > 0;
// Crypto-backed uniform-ish integer in [0, n) for earn randomness.
const cryptoRandInt = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
// Raster-only image data URLs (SVG is scriptable — never accepted for
// receipt/avatar/KYC/loan photos).
const RASTER_DATA_URL = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const isRasterDataUrl = (v, maxLen = 900000) => typeof v === "string" && v.length <= maxLen && RASTER_DATA_URL.test(v);
// Generic client error: raw exception text is logged server-side only.
function serverErr(e, msg) { try { console.error(msg, String(e?.message || e)); } catch { /* ignore */ } return msg; }
// Loan application info allowlist (fields the UI actually uses — see
// ReferralLoan/Admin). Arbitrary keys are dropped on store AND on read,
// so legacy rows cannot smuggle extra fields into state/overview.
const LOAN_INFO_TEXT = { applicantName: 80, phone: 32, whatsapp: 32, nid: 60, guarantorName: 80, guarantorPhone: 32, idType: 40 };
function sanitizeLoanInfo(info) {
  if (!info || typeof info !== "object" || Array.isArray(info)) return null;
  const out = {};
  for (const [k, max] of Object.entries(LOAN_INFO_TEXT)) {
    if (typeof info[k] === "string" && info[k].trim()) out[k] = info[k].trim().slice(0, max);
  }
  for (const k of ["photo", "idPhoto"]) {
    if (typeof info[k] === "string" && info[k]) {
      if (!isRasterDataUrl(info[k])) return { error: "Loan photos must be JPG, PNG, WebP or GIF images under about 900 KB — please re-upload a smaller photo." };
      out[k] = info[k];
    }
  }
  return out;
}
function loanInfoForClient(raw, stripPhotos = false) {
  if (!raw) return {};
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { return {}; }
  const clean = sanitizeLoanInfo(parsed);
  if (!clean || clean.error) return {};
  if (stripPhotos) {
    // Overview payloads carry flags, not base64 blobs; the photos are
    // fetched on demand via GET /v1/admin/loan-photo/<id>.
    if (clean.photo) { clean.hasPhoto = true; delete clean.photo; }
    if (clean.idPhoto) { clean.hasIdPhoto = true; delete clean.idPhoto; }
  }
  return clean;
}
// Attempt-counting rate limit via email_log (same mechanism as the OTP
// gate): the attempt is recorded first and counted including itself, so
// parallel callers cannot all pass a stale count. Returns "limited",
// "error" (fail closed) or null when the call may proceed.
async function attemptRateLimit(db, kind, bucket, ip, perBucket, perIp, windowMs = 3600000) {
  try {
    const now = Date.now();
    await db.prepare("INSERT INTO email_log (user_id, to_email, kind, subject, status, error, ip, created_at) VALUES (NULL, ?, ?, 'Rate-limit attempt', 'attempt', NULL, ?, ?)")
      .bind(String(bucket || "").slice(0, 120), kind, ip || null, now).run();
    const since = now - windowMs;
    if (perBucket) {
      const r = await db.prepare("SELECT COUNT(*) AS c FROM email_log WHERE kind = ? AND status = 'attempt' AND to_email = ? AND created_at > ?").bind(kind, String(bucket || "").slice(0, 120), since).first();
      if (Number(r?.c || 0) > perBucket) return "limited";
    }
    if (perIp && ip) {
      const r = await db.prepare("SELECT COUNT(*) AS c FROM email_log WHERE kind = ? AND status = 'attempt' AND ip = ? AND created_at > ?").bind(kind, ip, since).first();
      if (Number(r?.c || 0) > perIp) return "limited";
    }
    return null;
  } catch { return "error"; }
}

// ---- Server-side crypto prices (audit fix 2026-12-21) ----------------------
// Trade/swap prices are NEVER taken from the client. The Worker fetches
// CoinGecko prices itself (same coin list as the app market) with a short
// in-memory cache (15s TTL); on fetch failure it serves prices at most
// 60s old (per coin) or rejects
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
let priceCache = { fetchedAt: 0, coins: {} }; // sym -> { price, at }
async function fetchPricesOnce() {
  const ids = Object.values(COIN_GECKO).join(",");
  const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=" + ids + "&vs_currencies=usd");
  if (!res.ok) throw new Error("price http " + res.status);
  const j = await res.json();
  const prices = {};
  for (const [sym, gid] of Object.entries(COIN_GECKO)) {
    const v = Number(j?.[gid]?.usd);
    if (v > 0) prices[sym] = v;
  }
  if (Object.keys(prices).length < 5) throw new Error("price payload empty");
  return prices;
}
// Returns { SYM: usdPrice } with only coins whose price is at most 60s
// old, or null when nothing usable is cached. Callers reject the trade
// (503) when a coin they need is missing — stale prices are never
// served beyond 60s, so a CoinGecko outage cannot be arbitraged.
async function serverPrices() {
  const now = Date.now();
  const usable = () => {
    const out = { USDT: 1 };
    for (const [sym, c] of Object.entries(priceCache.coins)) {
      if (now - c.at <= 60000) out[sym] = c.price;
    }
    return out;
  };
  if (now - priceCache.fetchedAt < 15000 && Object.keys(priceCache.coins).length) return usable();
  try {
    let prices = await fetchPricesOnce();
    // Sanity band: a >40% jump vs the last known price for any coin is
    // more likely a bad payload than the market — refetch once and use
    // the refetched values.
    const jumped = Object.entries(prices).some(([sym, v]) => {
      const prev = priceCache.coins[sym]?.price;
      return prev > 0 && Math.abs(v - prev) / prev > 0.4;
    });
    if (jumped) prices = await fetchPricesOnce();
    const at = Date.now();
    // Merge, never replace: coins missing from a partial payload keep
    // their prior price AND its timestamp (per-coin staleness above).
    for (const [sym, v] of Object.entries(prices)) priceCache.coins[sym] = { price: v, at };
    priceCache.fetchedAt = at;
    return usable();
  } catch {
    const out = usable();
    return Object.keys(out).length > 1 ? out : null;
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
  // Per-user daily outflow override (user_limits.dailyOutflowBdt, set by an
  // admin in USDT) replaces the level daily cap when present; the monthly
  // cap is unchanged.
  const limEntry = (await getSettingKey(db, "user_limits", {}))?.[uid];
  const dailyOverride = Number(limEntry?.dailyOutflowBdt) || 0;
  const daily = dailyOverride > 0 ? dailyOverride : Number(def?.dailyLimit) || 0;
  const monthly = Number(def?.monthlyLimit) || 0;
  if (!daily && !monthly) return null;
  const cats = "category IN ('send', 'cash_out', 'direct_withdraw') AND status IN ('completed', 'pending', 'held', 'processing')";
  if (daily) {
    const b = dhakaDayBounds();
    const r = await db.prepare("SELECT COALESCE(SUM(ABS(amount) + COALESCE(fee, 0)), 0) AS t FROM transactions WHERE user_id = ? AND " + cats + " AND created_at >= ? AND created_at < ?").bind(uid, b.start, b.end).first();
    if (Number(r?.t || 0) + amount > daily) return dailyOverride > 0
      ? "Daily limit reached: your account can send/cash out up to " + fmtUsdtW(daily) + " per day (already used " + fmtUsdtW(Math.round(Number(r?.t || 0))) + ")."
      : "Daily limit reached: Level " + level + " can send/cash out up to " + fmtUsdtW(daily) + " per day (already used " + fmtUsdtW(Math.round(Number(r?.t || 0))) + ").";
  }
  if (monthly) {
    const b = dhakaDayBounds();
    const mStart = new Date(b.day.slice(0, 8) + "01T00:00:00+06:00").toISOString();
    const r = await db.prepare("SELECT COALESCE(SUM(ABS(amount) + COALESCE(fee, 0)), 0) AS t FROM transactions WHERE user_id = ? AND " + cats + " AND created_at >= ?").bind(uid, mStart).first();
    if (Number(r?.t || 0) + amount > monthly) return "Monthly limit reached: Level " + level + " can send/cash out up to " + fmtUsdtW(monthly) + " per month.";
  }
  return null;
}

function emiCalc(principal, annualRatePct, months) {
  const r = annualRatePct / 100 / 12;
  if (r === 0) return { emi: principal / months, total: principal };
  const emi = (principal * r * Math.pow(1 + r, months)) / (Math.pow(1 + r, months) - 1);
  return { emi, total: emi * months };
}

// 5s in-memory cache (audit-3 perf): getSettings runs on most money
// paths, sometimes several times per request. Invalidated by every
// settings write helper (setSettingKey / setUserSettingEntry / the admin
// settings batch); the short TTL bounds staleness for any direct write
// that bypasses them. Only the keys read below are fetched — the table
// also holds per-user authchg/pinreset rows and secrets that must never
// be loaded here.
let _settingsCache = { at: 0, value: null };
function invalidateSettingsCache() { _settingsCache = { at: 0, value: null }; }
async function getSettings(db) {
  if (_settingsCache.value && Date.now() - _settingsCache.at < 5000) {
    emailRateBdtPerUsd = _settingsCache.value.bdtPerUsd;
    return { ..._settingsCache.value };
  }
  const rows = await db.prepare("SELECT key, value FROM platform_settings WHERE key IN ('fees', 'referral', 'loan', 'rates')").all();
  const m = {};
  for (const r of rows.results) { try { m[r.key] = JSON.parse(r.value); } catch { m[r.key] = {}; } }
  const out = {
    sendPct: m.fees?.send_pct ?? 0.5,
    cashoutPct: m.fees?.cashout_pct ?? 1.5,
    // Owner rule (2026-12-22): Send Money and Cash Out minimum 10 USDT.
    minSendUsdt: Math.min(10000, Math.max(0, Number(m.fees?.min_send_usdt ?? 10) || 0)),
    minCashoutUsdt: Math.min(10000, Math.max(0, Number(m.fees?.min_cashout_usdt ?? 10) || 0)),
    referralPct: m.referral?.commission_pct ?? 5,
    loanRatePct: m.loan?.rate_pct ?? 12,
    minLoan: m.loan?.min ?? 1000,
    maxLoan: m.loan?.max ?? 100000,
    loanLimit: m.loan?.limit ?? 100000,
    bdtPerUsd: m.rates?.bdt_per_usd ?? 121,
  };
  emailRateBdtPerUsd = out.bdtPerUsd;
  _settingsCache = { at: Date.now(), value: out };
  return { ...out };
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


// ---- Atomic guarded debit (audit fix) ---------------------------------------
// Every user debit is a single conditional UPDATE: the balance check and the
// deduction are one statement, so parallel requests can never overdraw
// (available has no CHECK constraint — tx-hold drives it negative on
// purpose). Handlers run the debit FIRST, inspect meta.changes, and only
// then write credits/tx rows; on any later failure they refund with
// refundDebit (the exact inverse, itself a plain credit so it cannot fail
// on a balance condition).
async function guardedDebit(db, walletId, currency, amount, dLocked = 0) {
  if (!(amount > 0)) return true;
  const r = await db.prepare(
    "UPDATE wallet_balances SET available = available - ?, locked = locked + ? WHERE wallet_id = ? AND currency = ? AND available >= ?"
  ).bind(amount, dLocked, walletId, currency, amount).run();
  return Number(r?.meta?.changes || 0) === 1;
}
async function refundDebit(db, walletId, currency, amount, dLocked = 0) {
  if (!(amount > 0) && !dLocked) return;
  try { await adjStmt(db, walletId, currency, amount, -dLocked).run(); } catch { /* best effort compensation */ }
}
// Run a list of debits [{walletId, currency, amount, dLocked}] in order;
// on the first failure, refund the ones already taken. Returns true/false.
async function guardedDebits(db, debits) {
  const done = [];
  for (const d of debits) {
    if (!(d.amount > 0)) continue;
    let ok = false;
    try { ok = await guardedDebit(db, d.walletId, d.currency, d.amount, d.dLocked || 0); } catch { ok = false; }
    if (!ok) { for (const x of done) await refundDebit(db, x.walletId, x.currency, x.amount, x.dLocked || 0); return false; }
    done.push(d);
  }
  return true;
}
async function refundDebits(db, debits) {
  for (const d of debits) if (d.amount > 0) await refundDebit(db, d.walletId, d.currency, d.amount, d.dLocked || 0);
}

// Daily/monthly outflow limits, enforced INSIDE the transaction insert so
// the usage check and the write are atomic (parallel sends cannot both
// pass a stale pre-check). Held sends count; fees count. Returns the limit
// context, or null when the level has no limits.
async function outflowGuard(db, uid, level, totalOut) {
  const def = await levelDef(db, level);
  const limEntry = (await getSettingKey(db, "user_limits", {}))?.[uid];
  const dailyOverride = Number(limEntry?.dailyOutflowBdt) || 0;
  const daily = dailyOverride > 0 ? dailyOverride : Number(def?.dailyLimit) || 0;
  const monthly = Number(def?.monthlyLimit) || 0;
  if (!daily && !monthly) return null;
  const b = dhakaDayBounds();
  const mStart = new Date(b.day.slice(0, 8) + "01T00:00:00+06:00").toISOString();
  return { uid, totalOut, daily, monthly, dayStart: b.start, dayEnd: b.end, monthStart: mStart };
}
const OUTFLOW_CATS = "category IN ('send', 'cash_out', 'direct_withdraw') AND status IN ('completed', 'pending', 'held', 'processing')";
// Like txStmt, but the insert only lands if outflow + totalOut stays within
// the daily/monthly caps. Caller checks meta.changes.
function txStmtGuarded(db, t, guard) {
  const pub = pubId("TXN");
  const id = crypto.randomUUID();
  const usage = (from, to) => "(SELECT COALESCE(SUM(ABS(amount) + COALESCE(fee, 0)), 0) FROM transactions WHERE user_id = ? AND " + OUTFLOW_CATS + " AND created_at >= ?" + (to ? " AND created_at < ?" : "") + ")";
  const stmt = db.prepare(
    `INSERT INTO transactions (id, public_id, user_id, category, title, amount, fee, currency, status, note, counterparty, method, created_at, ip, idempotency_key)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (? = 0 OR ${usage(1, 1)} + ? <= ?) AND (? = 0 OR ${usage(1, 0)} + ? <= ?)`
  ).bind(id, pub, t.userId, t.category, t.title, t.amount, t.fee ?? 0, t.currency ?? "BDT",
    t.status ?? "completed", t.note ?? null, t.counterparty ?? null, t.method ?? null, nowISO(), t.ip || null, t.idemKey || null,
    guard.daily, guard.uid, guard.dayStart, guard.dayEnd, guard.totalOut, guard.daily,
    guard.monthly, guard.uid, guard.monthStart, guard.totalOut, guard.monthly);
  return { stmt, pub, id };
}

// Password/email-change revocation record (no dedicated column exists, so
// it lives in platform_settings, one key per user): ID tokens issued
// (auth_time) before the change are rejected, except on the session that
// performed the change (keepSid), so the legitimate current device is not
// signed out by its own password change.
async function getAuthChanged(db, uid) {
  try {
    const v = await getSettingKey(db, "authchg:" + uid, null);
    return v && Number(v.at) > 0 ? v : null;
  } catch { return null; }
}
async function setAuthChanged(db, uid, keepSid) {
  try { await setSettingKey(db, "authchg:" + uid, { at: Date.now(), keep: keepSid || null }); } catch { /* best effort */ }
}

// Session-revocation marker (no revoked_at column exists): the moment any
// session of this user is revoked, stamped in platform_settings like
// authchg. ensureSession refuses to mint a fresh session for a token
// whose auth_time predates the marker, so a force-logout after login
// sticks until the user really signs in again (new auth_time).
async function getSessionRevokedAt(db, uid) {
  try {
    const v = await getSettingKey(db, "sessrevoke:" + uid, null);
    return v && Number(v.at) > 0 ? Number(v.at) : 0;
  } catch { return 0; }
}
async function setSessionRevokedAt(db, uid) {
  try { await setSettingKey(db, "sessrevoke:" + uid, { at: Date.now() }); } catch { /* best effort */ }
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
  // CF-Connecting-IP only: X-Forwarded-For is client-spoofable and must
  // never feed rate limits, session IPs or audit records.
  return request.headers.get("CF-Connecting-IP") || "";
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
    `INSERT INTO transactions (id, public_id, user_id, category, title, amount, fee, currency, status, note, counterparty, method, created_at, ip, idempotency_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, pub, t.userId, t.category, t.title, t.amount, t.fee ?? 0, t.currency ?? "BDT",
    t.status ?? "completed", t.note ?? null, t.counterparty ?? null, t.method ?? null, nowISO(), t.ip || null, t.idemKey || null);
  return { stmt, pub, id };
}

// ---- Idempotency (audit-3 #17) ---------------------------------------------
// Money POSTs carry a client idempotencyKey (one per submit intent, reused
// on an identical retry). The key is stored on the transaction row
// (transactions.idempotency_key, UNIQUE); a retry with a known key replays
// the original result instead of debiting twice. The same-amount 10-minute
// dup guard stays as a backstop for keyless/legacy clients.
const idemKeyOf = (body) => {
  const k = body && typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  return /^[A-Za-z0-9_-]{8,128}$/.test(k) ? k : null;
};
async function idemLookup(db, uid, key) {
  if (!key) return null;
  try {
    const row = await db.prepare("SELECT * FROM transactions WHERE idempotency_key = ?").bind(key).first();
    if (!row) return null;
    return row.user_id === uid ? row : "foreign";
  } catch { return null; }
}
async function idemReplay(request, db, uid, row) {
  return json(request, {
    ok: true, idempotentReplay: true, state: await loadState(db, uid),
    tx: {
      id: row.public_id, userId: row.user_id, category: row.category, title: row.title,
      amount: Number(row.amount), fee: Number(row.fee), currency: row.currency, status: row.status,
      note: row.note && !row.note.startsWith("earn:") && row.note !== "first_deposit_bonus" && !row.note.startsWith("referral_bonus_") ? row.note : undefined,
      method: row.method || undefined, createdAt: isoOf(row.created_at),
    },
  });
}
// Entry check for money handlers: returns { key, response } — response is
// a replay/conflict to return immediately, or null to proceed (key then
// rides on the created transaction row).
async function idemCheck(request, db, uid, body) {
  const key = idemKeyOf(body);
  if (!key) return { key: null, response: null };
  const hit = await idemLookup(db, uid, key);
  if (hit === "foreign") return { key, response: apiErr(request, "idempotency_conflict", "This submission was already recorded under a different account. Please refresh and try again.", 409) };
  if (hit) return { key, response: await idemReplay(request, db, uid, hit) };
  return { key, response: null };
}
// After a UNIQUE(idempotency_key) race: the parallel twin won — replay it.
const isIdemUniqueErr = (e) => /unique/i.test(String(e?.message || e)) && /idempotency/i.test(String(e?.message || e));
async function idemRaceResponse(request, db, uid, key) {
  const hit = await idemLookup(db, uid, key);
  return hit && hit !== "foreign" ? idemReplay(request, db, uid, hit) : null;
}

// ---- Maintenance mode (audit-3 #21) ----------------------------------------
// Enforced on money endpoints; admins are exempt so the owner can still
// operate/test while maintenance is on. Read-only endpoints stay up.
async function maintenanceGate(request, db, auth) {
  if (auth?.role === "admin") return null;
  try {
    const m = await getSettingKey(db, "maintenance", { enabled: false });
    if (m && m.enabled) return apiErr(request, "maintenance", "NovaWallet is under maintenance right now. Please try again a little later.", 503);
  } catch { /* a settings read failure must not block money movement */ }
  return null;
}

const isoOf = (s) => (s && s.includes("T") ? s : (s || "").replace(" ", "T") + "Z");

// Shared D1-row -> client-shape mappers. loadState, the bulk admin
// overview and GET /v1/admin/pending all use these so a row looks
// identical wherever the client receives it. forOverview=true strips
// base64 blobs (deposit receipt / loan photos) down to has* flags.
function mapTxRow(t, names) {
  return {
    id: t.public_id, userId: t.user_id, category: t.category, title: t.title,
    amount: Number(t.amount), fee: Number(t.fee), currency: t.currency, status: t.status,
    note: t.note && (t.note.startsWith("earn:") || t.note === "first_deposit_bonus" || t.note.startsWith("referral_bonus_")) ? undefined : (t.note || undefined), counterparty: t.counterparty ? (names.get(t.counterparty) || undefined) : undefined,
    method: t.method || undefined, ip: t.ip || undefined, createdAt: isoOf(t.created_at),
  };
}
function mapDepositRow(d, forOverview = false) {
  return {
    id: d.id, userId: d.user_id, method: d.method, amount: Number(d.amount), trxId: d.provider_trx_id,
    // Overview: base64 receipt images become a hasReceipt flag (fetch
    // on demand via GET /v1/admin/deposit-receipt/<id>); short text
    // receipts stay inline. Own state keeps the image as before.
    ...(forOverview && typeof d.receipt_url === "string" && d.receipt_url.startsWith("data:")
      ? { hasReceipt: true }
      : { receipt: d.receipt_url || undefined, ...(forOverview ? { hasReceipt: !!d.receipt_url } : {}) }),
    status: d.status, createdAt: isoOf(d.created_at),
    methodId: d.method_id || undefined, kind: d.kind || undefined, verification: d.verification || undefined,
  };
}
function mapWithdrawalRow(w) {
  return {
    id: w.id, userId: w.user_id, method: w.method, amount: Number(w.amount), fee: Number(w.fee),
    destination: w.destination, status: w.status, createdAt: isoOf(w.created_at),
  };
}
function mapLoanRow(l, forOverview = false) {
  return {
    id: l.id, userId: l.user_id, amount: Number(l.principal), months: Number(l.months),
    ratePct: Number(l.rate_pct), emi: Number(l.emi), totalPayable: Number(l.total_payable),
    paid: Number(l.paid), status: l.status, createdAt: isoOf(l.created_at),
    ...loanInfoForClient(l.info, forOverview),
    ...(l.processing_fee != null ? { processingFee: Number(l.processing_fee) } : {}),
    ...(l.fee_status ? { feeStatus: l.fee_status } : {}),
    ...(l.fee_method ? { feeMethod: l.fee_method } : {}),
    ...(l.fee_tx_ref ? { feeTxRef: l.fee_tx_ref } : {}),
    ...(l.auto_checks ? { autoChecks: parseAiJson(l.auto_checks) } : {}),
  };
}
function mapStakeRow(s) {
  return {
    id: s.id, userId: s.user_id, amount: Number(s.amount), apy: Number(s.apy),
    termDays: Number(s.term_days), startAt: isoOf(s.start_at), status: s.status,
  };
}
function mapLevelRequestRow(r) {
  return {
    id: r.id, userId: r.user_id, fromLevel: Number(r.from_level), toLevel: Number(r.to_level),
    status: r.status, createdAt: isoOf(r.created_at),
  };
}

// Maps D1 rows into the app's client shapes. Every independent slice is
// fetched in parallel (one Promise.all wave after the user row); only
// the wallet -> balances chain is inherently sequential, and it runs
// alongside everything else instead of ahead of it.
async function loadState(db, uid, lite = false, forOverview = false) {
  const me = await getUserRow(db, uid);
  if (!me) return null;
  if (!me.nova_address) { try { me.nova_address = await genNovaAddress(db); await db.prepare("UPDATE users SET nova_address = ? WHERE id = ?").bind(me.nova_address, uid).run(); } catch { /* best effort */ } }
  // Overview mode (admin panel, every user at once): cap each per-user
  // list at the 50 most recent rows so the payload stays bounded as
  // history grows. A user's own state pull (the 10s poll) caps closed
  // history at the 100 most recent rows per slice, but every still-open
  // row (pending deposit/withdrawal/loan, active loan/stake, held or
  // processing tx) is always included however old it is — the same
  // recent-or-open rule the admin overview uses — so a pending item
  // can never fall out of the user's own screens.
  const lim = forOverview ? 50 : 100;
  const ownSlice = (table, openStatuses) => forOverview
    ? db.prepare("SELECT * FROM " + table + " WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT " + lim).bind(uid).all()
    : db.prepare("SELECT * FROM " + table + " WHERE user_id = ? AND (status IN (" + openStatuses + ") OR id IN (SELECT id FROM " + table + " WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT " + lim + ")) ORDER BY created_at DESC, rowid DESC").bind(uid, uid).all();
  const walletP = (async () => {
    const wallet = await getWallet(db, uid);
    return wallet ? getBalances(db, wallet.id) : new Map();
  })();
  const refP = lite ? Promise.resolve(null) : (async () => {
    const [rcRow, rtRow, reRow, hdRow, dtRow, rlRows, ldRows] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS c FROM referrals r JOIN users u ON u.id = r.referred_id WHERE r.referrer_id = ? AND u.status = 'active'").bind(uid).first(),
      db.prepare("SELECT COUNT(*) AS c FROM referrals WHERE referrer_id = ?").bind(uid).first(),
      db.prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND category = 'referral' AND status = 'completed'").bind(uid).first(),
      db.prepare("SELECT id FROM deposits WHERE user_id = ? AND status = 'approved' LIMIT 1").bind(uid).first(),
      db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM deposits WHERE user_id = ? AND status = 'approved'").bind(uid).first(),
      db.prepare("SELECT r.referred_id AS rid, r.created_at AS cat, p.full_name AS name, us.username AS username FROM referrals r JOIN users us ON us.id = r.referred_id LEFT JOIN user_profiles p ON p.user_id = us.id WHERE r.referrer_id = ? ORDER BY r.created_at DESC LIMIT 50").bind(uid).all(),
      db.prepare("SELECT u.id AS uid, p.full_name AS name, u.username AS username, COUNT(r.id) AS cnt, COALESCE((SELECT SUM(t.amount) FROM transactions t WHERE t.user_id = u.id AND t.category = 'referral' AND t.status = 'completed'), 0) AS earned FROM users u JOIN referrals r ON r.referrer_id = u.id LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.role = 'user' GROUP BY u.id ORDER BY earned DESC, cnt DESC LIMIT 5").all(),
    ]);
    return {
      count: Number(rcRow?.c || 0),
      total: Number(rtRow?.c || 0),
      earned: Number(reRow?.total || 0),
      hasDeposited: !!hdRow,
      depositTotal: Number(dtRow?.t || 0),
      list: rlRows.results.map((r) => ({ id: r.rid, name: r.name || "", username: r.username, createdAt: isoOf(r.cat) })),
      leaders: ldRows.results.map((r) => ({ id: r.uid, name: r.name || r.username || "", count: Number(r.cnt || 0), earnedBdt: Number(r.earned || 0) })),
    };
  })();
  // Phase 3 slices: platform content, own support tickets, own level
  // requests and server-side notifications (broadcasts, admin alerts,
  // decision notices) — merged by the client store on every pull.
  // Started now so they overlap the main wave instead of following it.
  const phase3P = lite ? null : Promise.all([
    // Own poll: latest 20 news (bodies inline), latest 20 tickets with
    // the latest 50 messages each. Admin overview keeps 50 news and
    // 100 tickets x 100 messages via its own loadContent/loadTickets
    // calls. Notifications already cap at 50, sessions at 10.
    loadContent(db, 20),
    loadTickets(db, uid, "user", null, { ticketLimit: 20, msgLimit: 50 }),
    db.prepare("SELECT * FROM user_sessions WHERE user_id = ? AND revoked = 0 AND expires_at > ? ORDER BY created_at DESC LIMIT 10").bind(uid, new Date().toISOString()).all(),
    loadLevelRequests(db, uid),
    loadServerNotifications(db, uid),
  ]);
  // Awaited below; this branch only prevents an unhandled rejection if
  // the main wave fails first.
  if (phase3P) phase3P.catch(() => {});
  const [bals, allUsers, txRows, depRows, wdrRows, loanRows, stkRows, kycRow, wlRow, prefRow, pmRows, loanLimits, earn, refStats] = await Promise.all([
    walletP,
    db.prepare("SELECT u.id AS id, p.full_name AS full_name FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id").all(),
    ownSlice("transactions", "'pending', 'processing', 'held'"),
    ownSlice("deposits", "'pending'"),
    ownSlice("withdrawals", "'pending'"),
    ownSlice("loans", "'pending', 'active'"),
    ownSlice("stakes", "'active'"),
    db.prepare("SELECT status, doc_type, doc_number, created_at FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(uid).first(),
    db.prepare("SELECT id FROM card_wishlist WHERE user_id = ?").bind(uid).first(),
    db.prepare("SELECT tx_emails FROM user_email_prefs WHERE user_id = ?").bind(uid).first(),
    db.prepare("SELECT * FROM user_payment_methods WHERE user_id = ? ORDER BY created_at").bind(uid).all(),
    getSettingKey(db, "user_loan_limits", {}),
    loadEarnState(db, uid),
    refP,
  ]);
  const holdings = {};
  for (const [cur, b] of bals) {
    if (cur !== "BDT" && b.available > 0) holdings[cur] = b.available;
  }
  const names = new Map();
  for (const r of allUsers.results) names.set(r.id, r.full_name || "");
  const state = {
    profile: {
      id: me.id, email: me.email, username: me.username, name: me.full_name || "",
      phone: me.phone || "", ...(me.avatar_url ? { photo: me.avatar_url } : {}),
      role: me.role, status: me.status, level: Number(me.level), referralCode: me.referral_code, emailVerified: Number(me.email_verified) === 1,
      novaAddress: me.nova_address || "",
      ...(me.registration_country ? { registrationCountry: me.registration_country } : {}),
      ...(me.app_bonus_at ? { appBonusAt: isoOf(me.app_bonus_at) } : {}),
      ...(me.admin_scope ? { adminScope: me.admin_scope } : {}),
      ...(loanLimits?.[uid] != null ? { loanLimitOverride: Number(loanLimits[uid]) } : {}),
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
    transactions: txRows.results.map((t) => mapTxRow(t, names)),
    // Base64 blobs (deposit receipt, loan photo/idPhoto) never ship in
    // the 10s own-state poll: no normal-user screen renders them, and
    // the admin panel already reads the has* flags + fetches on demand
    // (GET /v1/admin/deposit-receipt/<id>, /v1/admin/loan-photo/<id>).
    // Short text receipts still ride inline. Passing true reuses the
    // overview stripping in the mappers; shapes stay the optional
    // receipt/photo + has* fields the client types already declare.
    deposits: depRows.results.map((d) => mapDepositRow(d, true)),
    withdrawals: wdrRows.results.map(mapWithdrawalRow),
    loans: loanRows.results.map((l) => mapLoanRow(l, true)),
    stakes: stkRows.results.map(mapStakeRow),
    earn,
  };
  if (!lite) {
    const [content, tickets, sesRows, levelRequests, notifications] = await phase3P;
    state.content = content;
    state.tickets = tickets;
    state.sessions = sesRows.results.map((x) => ({ id: x.id, device: x.device || "", ip: x.ip || "", createdAt: isoOf(x.created_at), lastSeenAt: x.last_seen_at ? isoOf(x.last_seen_at) : null }));
    state.levelRequests = levelRequests;
    state.notifications = notifications;
  }
  return state;
}

async function loadDirectory(db, view = "public") {
  const adminView = view === "full" || view === "finance";
  const [rows, loanLimits, featureBlocksMap] = await Promise.all([
    db.prepare(
    `SELECT u.id, u.email, u.username, u.phone, u.role, u.status, u.level, u.referral_code, u.nova_address, u.registration_country, u.admin_scope, u.admin_tags, u.created_at, u.pin_fail_count, u.pin_locked_until, p.full_name,
       (SELECT status FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_status,
       (SELECT doc_type FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_doc_type,
       (SELECT doc_number FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_doc_number,
       (SELECT created_at FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_created_at,
       (SELECT auto_checks FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_auto_checks
       FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id ORDER BY u.created_at ASC`
    ).all(),
    adminView ? getSettingKey(db, "user_loan_limits", {}) : Promise.resolve({}),
    adminView ? getSettingKey(db, "user_feature_blocks", {}) : Promise.resolve({}),
  ]);
  // Directory PII is scope-tiered (audit fix): full admin sees everything;
  // finance sees email/phone but NOT the KYC document number or PIN lock
  // state; support/content (and regular users) get the public roster only.
  // Public role/status/kyc stay: the built frontend reads them for the
  // recipient-search fallback (suspended/frozen block, KYC tick) and the
  // referral leaderboard filter — removing them would break those.
  return rows.results.map((u) => adminView ? ({
    id: u.id, email: u.email, username: u.username, name: u.full_name || "",
    phone: u.phone || "",
    role: u.role, status: u.status, level: Number(u.level), referralCode: u.referral_code, novaAddress: u.nova_address || "",
    ...(u.registration_country ? { registrationCountry: u.registration_country } : {}),
    ...(u.admin_scope ? { adminScope: u.admin_scope } : {}),
    ...(loanLimits[u.id] != null ? { loanLimitOverride: Number(loanLimits[u.id]) } : {}),
    blockedFeatures: FEATURE_BLOCK_KEYS.filter((k) => featureBlocksMap?.[u.id]?.[k] === true),
    adminTags: u.admin_tags ? String(u.admin_tags).split(",").map((x) => x.trim()).filter(Boolean) : [],
    ...(view === "full" ? { pinFailCount: Number(u.pin_fail_count || 0), ...(u.pin_locked_until ? { pinLockedUntil: u.pin_locked_until } : {}) } : {}),
    createdAt: isoOf(u.created_at),
    kyc: u.kyc_status || "unverified",
    ...(u.kyc_status ? { kycDocType: u.kyc_doc_type, ...(view === "full" ? { kycDocNumber: u.kyc_doc_number } : {}), kycSubmittedAt: isoOf(u.kyc_created_at), ...(view === "full" && u.kyc_auto_checks ? { kycAutoChecks: parseAiJson(u.kyc_auto_checks) } : {}) } : {}),
  }) : ({
    id: u.id, username: u.username, name: u.full_name || "",
    role: u.role, status: u.status, level: Number(u.level), novaAddress: u.nova_address || "",
    createdAt: isoOf(u.created_at),
    kyc: u.kyc_status || "unverified",
  }));
}

// Bulk admin overview: one query per slice for ALL users (grouped /
// mapped in JS), every slice fetched in parallel — replaces the old
// per-user loadState loop (~16 sequential D1 queries per user, so a
// slow pull could blow the client's 30s timeout and the panel never
// refreshed). Response shape is unchanged. Money lists carry every
// still-open row (pending deposits/withdrawals; pending+active
// loans/stakes — stakes have no 'pending' status, 'active' is their
// open state, and an active loan must not fall out of the panel) plus
// the 300 most recent rows each, so a pending item is always present
// however old it is; transactions are the 500 most recent globally.
async function loadOverview(db, lite = false, auth = null) {
  const recentOrOpen = (table, openStatuses) =>
    "SELECT * FROM " + table + " WHERE status IN (" + openStatuses + ") OR id IN (SELECT id FROM " + table + " ORDER BY created_at DESC, rowid DESC LIMIT 300) ORDER BY created_at DESC, rowid DESC";
  const [
    users, walletRows, nameRows, txRows, depRows, wdrRows, loanRows, stkRows,
    errRows, auditRows, emailRows, tickets, levelRequests, content, wishlistRows, cannedReplies,
  ] = await Promise.all([
    loadDirectory(db, auth?.scope === "full" ? "full" : "finance"),
    db.prepare("SELECT w.user_id AS user_id, b.currency AS currency, b.available AS available, b.locked AS locked FROM wallets w LEFT JOIN wallet_balances b ON b.wallet_id = w.id ORDER BY w.user_id, b.currency").all(),
    db.prepare("SELECT u.id AS id, p.full_name AS full_name FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id").all(),
    db.prepare("SELECT * FROM transactions ORDER BY created_at DESC, rowid DESC LIMIT 500").all(),
    db.prepare(recentOrOpen("deposits", "'pending'")).all(),
    db.prepare(recentOrOpen("withdrawals", "'pending'")).all(),
    db.prepare(recentOrOpen("loans", "'pending', 'active'")).all(),
    db.prepare(recentOrOpen("stakes", "'pending', 'active'")).all(),
    lite ? Promise.resolve({ results: [] }) : db.prepare("SELECT * FROM client_errors ORDER BY created_at DESC LIMIT 50").all(),
    db.prepare("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT " + (lite ? 30 : 100)).all(),
    lite ? Promise.resolve({ results: [] }) : db.prepare("SELECT * FROM email_log ORDER BY id DESC LIMIT 50").all(),
    lite ? Promise.resolve(undefined) : loadTickets(db, null, "admin", auth),
    loadLevelRequests(db, null),
    lite ? Promise.resolve(undefined) : loadContent(db),
    db.prepare("SELECT w.id AS id, w.user_id AS user_id, w.created_at AS created_at, u.email AS email, u.username AS username, p.full_name AS full_name FROM card_wishlist w JOIN users u ON u.id = w.user_id LEFT JOIN user_profiles p ON p.user_id = u.id ORDER BY w.created_at DESC LIMIT 200").all(),
    getSettingKey(db, "canned_replies", null),
  ]);
  // Preserve loadState's best-effort nova-address backfill (normally a
  // no-op: every bootstrapped user already has one).
  for (const u of users) {
    if (!u.novaAddress) { try { const a = await genNovaAddress(db); await db.prepare("UPDATE users SET nova_address = ? WHERE id = ?").bind(a, u.id).run(); } catch { /* best effort */ } }
  }
  const wallets = {};
  for (const u of users) wallets[u.id] = { userId: u.id, available: 0, locked: 0, holdings: {} };
  for (const r of walletRows.results) {
    const w = wallets[r.user_id];
    if (!w || !r.currency) continue;
    if (r.currency === "BDT") { w.available = Number(r.available); w.locked = Number(r.locked); }
    else if (Number(r.available) > 0) w.holdings[r.currency] = Number(r.available);
  }
  const names = new Map();
  for (const r of nameRows.results) names.set(r.id, r.full_name || "");
  const transactions = txRows.results.map((t) => mapTxRow(t, names));
  const deposits = depRows.results.map((d) => mapDepositRow(d, true));
  const withdrawals = wdrRows.results.map(mapWithdrawalRow);
  const loans = loanRows.results.map((l) => mapLoanRow(l, true));
  const stakes = stkRows.results.map(mapStakeRow);
  if (lite) {
    // Loan applications embed the applicant's photo as a base64 data URL
    // (one real application is ~300 KB) — far too heavy for an action
    // response. The client keeps the copy it already has on screen (see
    // applyOverviewInto), so dropping it here loses nothing.
    for (const l of loans) for (const k of Object.keys(l)) { const v = l[k]; if (typeof v === "string" && v.length > 20000 && v.startsWith("data:")) delete l[k]; }
  }
  const byDate = (a, b) => (a.createdAt < b.createdAt ? 1 : -1);
  transactions.sort(byDate); deposits.sort(byDate); withdrawals.sort(byDate); loans.sort(byDate);
  stakes.sort((a, b) => (a.startAt < b.startAt ? 1 : -1)); // stake rows carry startAt, not createdAt
  // Lite mode (action responses — approve/reject, adjust, trade, tx actions):
  // the panel only needs the money/user slices refreshed, so the heavy
  // extras (all ticket threads, content, crash list, email bodies) are left
  // out and transactions/audit are capped. The full GET overview keeps
  // everything. Absent keys are dropped by JSON and the client applies
  // overview slices only when present.
  return {
    users, wallets, transactions: lite ? transactions.slice(0, 200) : transactions, deposits, withdrawals, loans, stakes,
    tickets,
    levelRequests,
    content,
    errors: lite ? undefined : errRows.results.map((e) => ({ id: e.id, userId: e.user_id, message: e.message, url: e.url, createdAt: isoOf(e.created_at) })),
    audit: auditRows.results.map((a) => ({ id: String(a.id), actor: a.actor, action: a.action, detail: a.detail, createdAt: isoOf(a.created_at) })),
    emailLog: lite ? undefined : emailRows.results.map((e) => ({ id: e.id, to: e.to_email, kind: e.kind, subject: e.subject, status: e.status, error: e.error || undefined, createdAt: new Date(Number(e.created_at)).toISOString() })),
    wishlist: wishlistRows.results.map((r) => ({ id: r.id, userId: r.user_id, name: r.full_name || "", email: r.email, username: r.username, createdAt: isoOf(r.created_at) })),
    cannedReplies: cannedReplies || DEFAULT_CANNED,
  };
}

// Lightweight pending-action queues for the admin panel's fast poll:
// only rows awaiting a decision, five parallel queries, row shapes
// identical to the overview rows (shared mappers above; base64
// receipt/loan photos stripped to has* flags). KYC lists the users
// whose LATEST submission is still 'pending'.
async function loadPending(db) {
  const [depRows, wdrRows, loanRows, levelRows, kycRows] = await Promise.all([
    db.prepare("SELECT * FROM deposits WHERE status = 'pending' ORDER BY created_at DESC").all(),
    db.prepare("SELECT * FROM withdrawals WHERE status = 'pending' ORDER BY created_at DESC").all(),
    db.prepare("SELECT * FROM loans WHERE status = 'pending' ORDER BY created_at DESC").all(),
    db.prepare("SELECT * FROM level_upgrade_requests WHERE status = 'pending' ORDER BY created_at DESC").all(),
    db.prepare(
      "SELECT user_id, status, doc_type, created_at FROM (" +
      "SELECT user_id, status, doc_type, created_at, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC, rowid DESC) AS _rn FROM kyc_submissions" +
      ") WHERE _rn = 1 AND status = 'pending' ORDER BY created_at DESC"
    ).all(),
  ]);
  const deposits = depRows.results.map((d) => mapDepositRow(d, true));
  const withdrawals = wdrRows.results.map(mapWithdrawalRow);
  const loans = loanRows.results.map((l) => mapLoanRow(l, true));
  const levelRequests = levelRows.results.map(mapLevelRequestRow);
  const kyc = kycRows.results.map((r) => ({ userId: r.user_id, status: r.status, docType: r.doc_type, submittedAt: isoOf(r.created_at) }));
  return {
    deposits, withdrawals, loans, levelRequests, kyc,
    counts: { deposits: deposits.length, withdrawals: withdrawals.length, loans: loans.length, levelRequests: levelRequests.length, kyc: kyc.length },
  };
}

// ---- Identity endpoints -----------------------------------------------------

async function ensureSession(db, request, auth, body) {
  const sid = body.sessionId ? String(body.sessionId) : "";
  if (sid) {
    const row = await db.prepare("SELECT * FROM user_sessions WHERE id = ? AND user_id = ?").bind(sid, auth.uid).first();
    if (row && !row.revoked && !sessionExpired(row)) {
      try { await db.prepare("UPDATE user_sessions SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?").bind(sid).run(); } catch { /* ignore */ }
      return sid;
    }
  }
  // Minting a NEW session for an account that already has sessions (a
  // revoked/unknown sid, or none supplied) requires a FRESH login proof:
  // the Firebase token's auth_time must be recent. Bootstrap is only called
  // right after sign-in/registration, so normal login is unaffected, but a
  // stolen old token can no longer resurrect a revoked device session.
  // Returns null when blocked; the caller answers session_revoked.
  try {
    // A revocation newer than this token's login blocks minting: the
    // device was signed out after signing in, so only a fresh sign-in
    // (auth_time after the marker) may create a session again.
    const revokedAt = await getSessionRevokedAt(db, auth.uid);
    // auth_time has 1-second granularity: a sign-in in the same second
    // as the revocation is allowed (it may be the fresh login itself),
    // anything whose whole auth second predates the marker is blocked.
    if (revokedAt && !(auth.authTime > 0 && auth.authTime * 1000 + 999 >= revokedAt)) return null;
    const prior = await db.prepare("SELECT COUNT(*) AS c FROM user_sessions WHERE user_id = ?").bind(auth.uid).first();
    if (prior && Number(prior.c) > 0) {
      const freshLogin = auth.authTime > 0 && Date.now() / 1000 - auth.authTime < 15 * 60;
      if (!freshLogin) return null;
    }
  } catch { /* session table hiccup must not lock out a fresh login */ }
  const id = pubId("SES");
  const device = String(body.deviceLabel || request.headers.get("User-Agent") || "").slice(0, 120);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  try { await db.prepare("INSERT INTO user_sessions (id, user_id, device, ip, last_seen_at, expires_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, ?)").bind(id, auth.uid, device, ip, new Date(Date.now() + 30 * 86400000).toISOString()).run(); } catch { /* ignore */ }
  // Cap 10 sessions per user: prune the oldest, never the current one.
  try {
    await db.prepare("DELETE FROM user_sessions WHERE user_id = ? AND id <> ? AND id NOT IN (SELECT id FROM user_sessions WHERE user_id = ? AND id <> ? ORDER BY created_at DESC, rowid DESC LIMIT 9)")
      .bind(auth.uid, id, auth.uid, id).run();
  } catch { /* ignore */ }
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
  const ip = clientIp(request);
  const rl = await attemptRateLimit(env.DB, "username_check", "ip:" + (ip || "unknown"), ip, 240, 0);
  if (rl) return json(request, { error: "Too many checks — please wait a moment and try again." }, 429);
  const u = String(body.username || "").trim().toLowerCase();
  if (!/^[a-z0-9_]{3,24}$/.test(u)) return json(request, { ok: true, available: false, valid: false });
  const row = await env.DB.prepare("SELECT id FROM users WHERE username = ?").bind(u).first();
  return json(request, { ok: true, available: !row, valid: true });
}

async function verifyGrantOk(db, email, grant) {
  if (!grant || !email) return false;
  try {
    const h = await sha256Hex(String(grant));
    // Either grant type completes bootstrap/heal: the verify-email OTP
    // grant, or the password-OTP grant (frontend fallback when the
    // account already exists in Firebase but setup never finished).
    for (const table of ["email_verifications", "password_otps"]) {
      const vr = await db.prepare("SELECT grant_hash, grant_expires FROM " + table + " WHERE email = ?").bind(email).first();
      if (vr?.grant_hash && Number(vr.grant_expires) > Date.now() && h === vr.grant_hash) return true;
    }
    return false;
  } catch { return false; }
}
async function consumeVerifyGrant(db, email) {
  try { await db.prepare("DELETE FROM email_verifications WHERE email = ? AND grant_hash IS NOT NULL").bind(email).run(); } catch { /* ignore */ }
  try { await db.prepare("DELETE FROM password_otps WHERE email = ? AND grant_hash IS NOT NULL").bind(email).run(); } catch { /* ignore */ }
}

async function handleBootstrap(request, env, auth) {
  const db = env.DB;
  let body = {};
  try { body = await request.json(); } catch { /* empty body */ }
  const existing = await getUserRow(db, auth.uid);
  if (existing) {
    // Self-heal: a phone supplied at registration / sign-in that never
    // landed in D1 is written through, so the profile and the admin's
    // user list show the real number. Only when the server phone is
    // EMPTY: an old device carrying a stale number must never overwrite
    // a newer server-side phone.
    const ph = body.phone ? String(body.phone).trim() : "";
    if (ph && !String(existing.phone || "").trim()) {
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
    // Idempotent profile heal: a half-finished setup (missing wallet /
    // profile row / unverified email) is completed here, including when
    // login-time sync presents a fresh verifyGrant.
    try {
      const wallet = await getWallet(db, auth.uid);
      if (!wallet) {
        const wid = crypto.randomUUID();
        await db.batch([
          db.prepare("INSERT OR IGNORE INTO wallets (id, user_id) VALUES (?, ?)").bind(wid, auth.uid),
          db.prepare("INSERT OR IGNORE INTO wallet_balances (wallet_id, currency, available, locked) VALUES ((SELECT id FROM wallets WHERE user_id = ?), 'BDT', 0, 0)").bind(auth.uid),
        ]);
      }
      if (!existing.full_name && body.fullName) {
        await db.prepare("INSERT INTO user_profiles (user_id, full_name) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET full_name = excluded.full_name")
          .bind(auth.uid, String(body.fullName).trim().slice(0, 80)).run();
      }
      if (Number(existing.email_verified) !== 1 && body.verifyGrant && await verifyGrantOk(db, existing.email, body.verifyGrant)) {
        await db.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").bind(auth.uid).run();
        await consumeVerifyGrant(db, existing.email);
      }
    } catch { /* heal is best effort; the account row itself exists */ }
    // Tokens issued before a password/email change cannot re-bootstrap a
    // session (the session that made the change is exempt).
    const chg = await getAuthChanged(db, auth.uid);
    if (chg && auth.authTime * 1000 < Number(chg.at) - 2000 && String(body.sessionId || "") !== chg.keep) {
      return json(request, { error: "session_revoked", detail: "Please log in again." }, 401);
    }
    const sessionId = await ensureSession(db, request, auth, body);
    if (!sessionId) return json(request, { error: "session_revoked", detail: "This device was signed out. Please log in again." }, 401);
    return json(request, {
      ok: true,
      created: false,
      sessionId,
      user: { id: existing.id, email: existing.email, username: existing.username, role: existing.role },
      state: await loadState(db, auth.uid).catch(() => null),
    });
  }
  if (await featureOff(db, "registration")) {
    return json(request, { error: "registration_closed", detail: "New registrations are temporarily closed. Please try again later." }, 403);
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
    if (!passed) return apiErr(request, "bot_check_failed", "Bot check failed. Please retry.", 403);
  }
  const username = String(body.username || "").trim().toLowerCase();
  const fullName = String(body.fullName || "").trim();
  const pinHash = String(body.pinHash || "");
  const phone = body.phone ? String(body.phone).trim() : null;
  if (!username || !fullName || !pinHash) {
    return apiErr(request, "invalid_request", "Username, full name and PIN are required.", 400);
  }
  if (!/^[a-z0-9_]{3,24}$/.test(username)) {
    return json(request, { error: "invalid_username", detail: "Username must be 3-24 characters: lowercase letters, numbers or underscore." }, 400);
  }
  const nameTaken = await db.prepare("SELECT id FROM users WHERE username = ?").bind(username).first();
  if (nameTaken) return json(request, { error: "username_taken", detail: "That username is already taken \u2014 please choose another." }, 400);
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
  const grantOk = await verifyGrantOk(db, email, body.verifyGrant);
  if (!grantOk) return json(request, { error: "email_verification_required", detail: "Verify your email with the code we sent before creating your account." }, 403);
  // Registration velocity cap: at most 5 new profiles per IP per day
  // (email_log attempt rows, same mechanism as the OTP gate). Turnstile
  // above stays wired-but-inactive until the owner adds its keys.
  const regIp = clientIp(request);
  const regRl = await attemptRateLimit(db, "registration", "ip:" + (regIp || "unknown"), regIp, 5, 0, 86400000);
  if (regRl === "limited") return apiErr(request, "rate_limited", "Too many new accounts from this connection today. Please try again tomorrow.", 429);
  if (regRl === "error") return apiErr(request, "server_error", "Account setup is temporarily unavailable \u2014 please try again in a moment.", 503);
  const emailVerified = 1;
  const registrationCountry = requestCountry(request);
  const walletId = crypto.randomUUID();
  const stmts = [
    db.prepare(
      "INSERT INTO users (id, email, phone, username, pin_hash, pin_hash_v2, referral_code, referred_by, email_verified, nova_address, registration_country) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(auth.uid, email, phone, username, "", await pbkdf2Hash(pinHash), referralCode, referrerId, emailVerified, novaAddress, registrationCountry),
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
    const msg = String(e?.message || e);
    if (msg.includes("UNIQUE") && msg.toLowerCase().includes("username")) {
      return json(request, { error: "username_taken", detail: "That username is already taken \u2014 please choose another." }, 400);
    }
    if (msg.includes("UNIQUE") && msg.toLowerCase().includes("email")) {
      return json(request, { error: "email_taken", detail: "An account with this email already exists." }, 400);
    }
    // A parallel bootstrap for the same uid may have won: heal-return it.
    const raced = await getUserRow(db, auth.uid);
    if (raced) {
      const sid2 = await ensureSession(db, request, auth, body);
      return json(request, { ok: true, created: false, sessionId: sid2, user: { id: raced.id, email: raced.email, username: raced.username, role: raced.role }, state: await loadState(db, auth.uid).catch(() => null) });
    }
    return json(request, { error: "bootstrap_failed", detail: serverErr(e, "Account setup failed — please try again.") }, 500);
  }
  await consumeVerifyGrant(db, email);
  if (referrerId) {
    const cnt = await countActiveReferrals(db, referrerId);
    await notifyServer(db, referrerId, "referral", "\u{1F389} New referral", fullName + " joined NovaWallet with your referral code. You now have " + cnt + " active referral" + (cnt === 1 ? "" : "s") + ".", "/level");
    if (cnt >= 50) await maybeAutoLevel2(db, env, referrerId, "referrals");
  }
  const sessionId = await ensureSession(db, request, auth, body);
  await sendUserEmail(env, db, auth.uid, "account", "Welcome to NovaWallet", "Welcome to NovaWallet", ["Hello " + fullName + ", your NovaWallet account is ready.", "You can add money, send and receive payments, trade crypto and more — all from the app. If you ever need help, write to support@novawallet.pp.ua."]);
  return json(request, { ok: true, created: true, sessionId, user: { id: auth.uid, email, username, role: "user" }, state: await loadState(db, auth.uid).catch(() => null) });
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
  const nowIso = new Date().toISOString();
  if (ok) {
    // Reset only if the PIN is not locked by parallel failures meanwhile —
    // a correct guess inside a parallel guessing flood must not unlock it.
    const fix = [db.prepare("UPDATE users SET pin_fail_count = 0, pin_locked_until = NULL WHERE id = ? AND (pin_locked_until IS NULL OR pin_locked_until <= ?)").bind(uid, nowIso)];
    if (!row.pin_hash_v2) { try { fix.push(db.prepare("UPDATE users SET pin_hash_v2 = ? WHERE id = ?").bind(await pbkdf2Hash(fnv), uid)); } catch { /* ignore */ } }
    let reset = null;
    try { reset = await db.batch(fix); } catch { /* best effort */ }
    if (reset && Number(reset[0]?.meta?.changes || 0) === 0) {
      return "Too many wrong PIN attempts. PIN entry is locked for 5 minutes.";
    }
    return null;
  }
  // Atomic increment + lock in ONE statement: parallel wrong guesses each
  // bump the counter exactly once, the 5th engages the 5-minute lock, and
  // further attempts (WHERE not locked) change nothing.
  const lockUntil = new Date(Date.now() + 5 * 60000).toISOString();
  let updRow = undefined; // undefined = write failed (best effort), null = no row changed
  try {
    updRow = await db.prepare(
      "UPDATE users SET pin_fail_count = CASE WHEN pin_fail_count + 1 >= 5 THEN 0 ELSE pin_fail_count + 1 END, " +
      "pin_locked_until = CASE WHEN pin_fail_count + 1 >= 5 THEN ? ELSE pin_locked_until END " +
      "WHERE id = ? AND (pin_locked_until IS NULL OR pin_locked_until <= ?) RETURNING pin_locked_until"
    ).bind(lockUntil, uid, nowIso).first();
  } catch { /* counter write is best effort; the attempt still fails */ }
  if (updRow === null) {
    return "Too many wrong PIN attempts. PIN entry is locked for 5 minutes.";
  }
  // RETURNING the exact lock timestamp identifies the one attempt that
  // engaged the lock (parallel attempts change no row) — record it for
  // System Health. Best-effort, never blocks the PIN answer.
  if (updRow && updRow.pin_locked_until === lockUntil) {
    await recordSecurityEvent(db, "pin_lockout");
  }
  try {
    const after = await db.prepare("SELECT pin_locked_until FROM users WHERE id = ?").bind(uid).first();
    if (after?.pin_locked_until && new Date(after.pin_locked_until).getTime() > Date.now()) {
      return "Too many wrong PIN attempts. PIN entry is locked for 5 minutes.";
    }
  } catch { /* ignore */ }
  return "Incorrect transaction PIN.";
}

async function buyLogic(db, uid, symbol, amount, priceUsd, ip, idemKey = null) {
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  const wallet = await getWallet(db, uid);
  if (!wallet) return { error: "Wallet not found." };
  const bals = await getBalances(db, wallet.id);
  const avail = balOf(bals, "BDT");
  const stmts = [ensureCurrencyStmt(db, symbol)];
  if (symbol === "USDT") {
    if (amount > avail) return { error: "Insufficient balance." };
    const coins = amount / rate;
    stmts.push(adjStmt(db, wallet.id, "USDT", coins));
    const t = txStmt(db, { userId: uid, category: "crypto_buy", title: "Bought USDT", amount, currency: "USDT", note: coins.toFixed(2) + " USDT @ 1.00 USDT", ip, idemKey });
    stmts.push(t.stmt);
    return { stmts, debits: [{ walletId: wallet.id, currency: "BDT", amount }] };
  }
  const heldUsdt = balOf(bals, "USDT");
  const shortfall = Math.max(0, amount - heldUsdt);
  if (shortfall * rate > avail) return { error: "Insufficient balance. Add money first." };
  const coins = amount / priceUsd;
  const debits = [{ walletId: wallet.id, currency: "USDT", amount: Math.min(amount, heldUsdt) }];
  if (shortfall > 0) debits.push({ walletId: wallet.id, currency: "BDT", amount: Math.round(shortfall * rate) });
  stmts.push(adjStmt(db, wallet.id, symbol, coins));
  const t = txStmt(db, { userId: uid, category: "crypto_buy", title: "Bought " + symbol, amount: Math.round(amount * rate), currency: symbol, note: coins.toFixed(6) + " " + symbol + " @ " + priceUsd + " USDT", ip, idemKey });
  stmts.push(t.stmt);
  return { stmts, debits };
}

async function sellLogic(db, uid, symbol, coinAmount, priceUsd, ip, idemKey = null) {
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  const wallet = await getWallet(db, uid);
  if (!wallet) return { error: "Wallet not found." };
  const bals = await getBalances(db, wallet.id);
  if (coinAmount > balOf(bals, symbol)) return { error: "Insufficient " + symbol + " balance." };
  const stmts = [ensureCurrencyStmt(db, symbol)];
  if (symbol === "USDT") {
    const bdt = Math.floor(coinAmount * rate); // whole taka, floored like swap-to-BDT
    stmts.push(adjStmt(db, wallet.id, "BDT", bdt));
    const t = txStmt(db, { userId: uid, category: "crypto_sell", title: "Sold USDT", amount: bdt, currency: "USDT", note: coinAmount + " USDT @ 1.00 USDT", ip, idemKey });
    stmts.push(t.stmt);
    return { stmts, debits: [{ walletId: wallet.id, currency: "USDT", amount: coinAmount }] };
  }
  const usdt = coinAmount * priceUsd;
  stmts.push(adjStmt(db, wallet.id, "USDT", usdt));
  const t = txStmt(db, { userId: uid, category: "crypto_sell", title: "Sold " + symbol, amount: Math.round(usdt * rate), currency: symbol, note: coinAmount + " " + symbol + " @ " + priceUsd + " USDT", ip, idemKey });
  stmts.push(t.stmt);
  return { stmts, debits: [{ walletId: wallet.id, currency: symbol, amount: coinAmount }] };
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
  const idem = await idemCheck(request, db, auth.uid, body);
  if (idem.response) return idem.response;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "send")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  const { toUserId, amount } = body;
  const note = body.note == null ? undefined : String(body.note);
  if (note && note.length > 200) return apiErr(request, "invalid_request", "Note is too long — please keep it under 200 characters.", 400);
  if (!wholeTaka(amount)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
  const settings = await getSettings(db);
  if (amount < Math.round(settings.minSendUsdt * settings.bdtPerUsd)) return apiErr(request, "below_minimum", "Minimum send amount is " + settings.minSendUsdt.toFixed(2) + " USDT.", 400);
  if (!toUserId || toUserId === auth.uid) return apiErr(request, "invalid_request", "You cannot send money to yourself.", 400);
  if (await dupTx(db, auth.uid, "send", amount)) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
  const sender = await getUserRow(db, auth.uid);
  if (!sender) return apiErr(request, "account_not_found", "Account not found.", 404);
  if (sender.status === "frozen") return apiErr(request, "account_frozen", "Your wallet is frozen.", 400);
  if (sender.status === "suspended") return apiErr(request, "account_suspended", "Your account is suspended.", 400);
  const recipient = await getUserRow(db, toUserId);
  if (!recipient) return apiErr(request, "recipient_not_found", "Recipient not found.", 404);
  if (Number(recipient.level) < 2) return apiErr(request, "level_required", "This is a Level " + Number(recipient.level) + " account \u2014 money can only be transferred to Level 2 or higher accounts.", 400);
  const disc = await feeDiscount(db, Number(sender.level));
  const fee = Math.max(1, round2(amount * (settings.sendPct * (1 - disc / 100)) / 100));
  const limitErr = await outflowLimitError(db, auth.uid, Number(sender.level), amount + fee);
  if (limitErr) return apiErr(request, "limit_reached", limitErr, 400);
  const sw = await getWallet(db, auth.uid);
  const rw = await getWallet(db, toUserId);
  if (!sw || !rw) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  const sBals = await getBalances(db, sw.id);
  if (amount + fee > balOf(sBals, "BDT")) return apiErr(request, "insufficient_balance", "Insufficient balance (amount + fee exceeds available balance).", 400);
  const guard = await outflowGuard(db, auth.uid, Number(sender.level), amount + fee);
  const sendTx = guard
    ? txStmtGuarded(db, { userId: auth.uid, category: "send", title: "Sent to " + (recipient.full_name || recipient.username), amount, fee, note: note || undefined, counterparty: toUserId, ip: clientIp(request), idemKey: idem.key }, guard)
    : txStmt(db, { userId: auth.uid, category: "send", title: "Sent to " + (recipient.full_name || recipient.username), amount, fee, note: note || undefined, counterparty: toUserId, ip: clientIp(request), idemKey: idem.key });
  const recvTx = txStmt(db, { userId: toUserId, category: "receive", title: "Received from " + (sender.full_name || sender.username), amount, fee: 0, counterparty: auth.uid, ip: clientIp(request) });
  if (!(await guardedDebit(db, sw.id, "BDT", amount + fee))) {
    return apiErr(request, "insufficient_balance", "Insufficient balance (amount + fee exceeds available balance).", 400);
  }
  try {
    const ins = await sendTx.stmt.run();
    if (!ins?.meta?.changes) {
      await refundDebit(db, sw.id, "BDT", amount + fee);
      const le = await outflowLimitError(db, auth.uid, Number(sender.level), amount + fee);
      return apiErr(request, "limit_reached", le || "Daily/monthly limit reached for your level.", 400);
    }
    await db.batch([
      adjStmt(db, rw.id, "BDT", amount),
      recvTx.stmt,
      db.prepare("INSERT INTO transfers (id, transaction_id, from_user, to_user, amount, fee) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), sendTx.id, auth.uid, toUserId, amount, fee),
    ]);
  } catch (e) {
    await db.prepare("DELETE FROM transactions WHERE id = ?").bind(sendTx.id).run().catch(() => {});
    await refundDebit(db, sw.id, "BDT", amount + fee);
    if (idem.key && isIdemUniqueErr(e)) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    return apiErr(request, "server_error", serverErr(e, "Send failed \u2014 please try again."), 500);
  }
  const state = await loadState(db, auth.uid);
  await notifyServer(db, toUserId, "tx", "💰 Money received", (sender.full_name || sender.username) + " sent you " + fmtUsdtW(amount) + (note ? " — " + note : ""), "/transactions?tx=" + recvTx.pub);
  await sendUserEmail(env, db, toUserId, "tx", "You received " + fmtTk(amount) + " from " + (sender.full_name || sender.username), "Money received", [(sender.full_name || sender.username) + " sent you " + fmtTk(amount) + (note ? " — \u201C" + note + "\u201D" : "") + ". The amount is available in your wallet now."], fmtTk(amount));
  await sendUserEmail(env, db, auth.uid, "tx", "You sent " + fmtTk(amount) + " to " + (recipient.full_name || recipient.username), "Money sent", ["You sent " + fmtTk(amount) + " to " + (recipient.full_name || recipient.username) + ". Fee: " + fmtTk(fee) + ". Transaction ID: " + sendTx.pub + "."], fmtTk(amount));
  return json(request, {
    ok: true, state,
    tx: { id: sendTx.pub, userId: auth.uid, category: "send", title: "Sent to " + (recipient.full_name || recipient.username), amount, fee, currency: "BDT", status: "completed", note: note || undefined, counterparty: recipient.full_name || recipient.username, createdAt: nowISO() },
  });
}

async function handleDeposit(request, env, auth, body) {
  const db = env.DB;
  const idem = await idemCheck(request, db, auth.uid, body);
  if (idem.response) return idem.response;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "deposit")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  if (await featureOff(db, "deposits")) return apiErr(request, "temporarily_unavailable", "Deposits are temporarily unavailable. Please try again later.", 403);
  const sgd = await statusGate(db, auth.uid, { moneyIn: true });
  if (sgd) return apiErr(request, "account_restricted", sgd, 400);
  const amount = body.amount;
  // Method/TrxID are canonicalized server-side so the same payment cannot
  // be resubmitted with different casing/spacing to dodge the UNIQUE guard.
  const method = String(body.method || "").trim().replace(/\s+/g, " ").slice(0, 60);
  let trxId = String(body.trxId || "").trim().slice(0, 64);
  if (idem.key && (!trxId || /^CRYPTO-\d+$/i.test(trxId))) {
    trxId = "CRYPTO-" + idem.key.replace(/[^A-Za-z0-9]/g, "").slice(0, 24).toUpperCase();
  }
  // Canonical forms for uniqueness: TrxID stripped of punctuation/spaces
  // and uppercased; method lowercased with spaces removed. Display values
  // above are what the row stores.
  const canonTrx = trxId.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const canonMethod = method.toLowerCase().replace(/\s+/g, "");
  if (!wholeTaka(amount)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
  const depSettings = await getSettings(db);
  if (amount < Math.round(10 * depSettings.bdtPerUsd)) return apiErr(request, "below_minimum", "Minimum deposit is 10.00 USDT.", 400);
  const depLimEntry = (await getSettingKey(db, "user_limits", {}))?.[auth.uid];
  const depMaxUsdt = Number(depLimEntry?.depositMaxUsdt) > 0 ? Number(depLimEntry.depositMaxUsdt) : 10000;
  if (amount > depMaxUsdt * depSettings.bdtPerUsd) return apiErr(request, "above_maximum", "Maximum deposit is " + depMaxUsdt.toLocaleString("en-US", { maximumFractionDigits: 2 }) + " USDT per transaction.", 400);
  if (!method || !trxId || !canonTrx) return apiErr(request, "invalid_request", "Method and transaction ID are required.", 400);
  const configuredMethods = await getSettingKey(db, "paymethods", []);
  let depMethodId = null, depKind = null, depVerification = "manual";
  if (Array.isArray(configuredMethods) && configuredMethods.length) {
    const wantedId = body.methodId ? String(body.methodId).slice(0, 64) : "";
    const configured = configuredMethods.find((m) => m && String(m.id) === wantedId);
    if (!configured) return apiErr(request, "unknown_method", "This payment method is not available. Please refresh the page and choose a method again.", 400);
    if (body.kind && String(body.kind) !== String(configured.kind || "")) return apiErr(request, "unknown_method", "This payment method does not match the selected channel. Please refresh and try again.", 400);
    depMethodId = String(configured.id).slice(0, 40);
    depKind = ["binance", "crypto", "bank", "mfs"].includes(configured.kind) ? configured.kind : null;
    depVerification = configured.verification === "auto" ? "auto" : "manual";
  } else {
    depMethodId = body.methodId ? String(body.methodId).slice(0, 40) : null;
    depKind = ["binance", "crypto", "bank", "mfs"].includes(body.kind) ? body.kind : null;
  }
  if (body.receipt != null && body.receipt !== "" && !isRasterDataUrl(body.receipt)) {
    return apiErr(request, "invalid_receipt", typeof body.receipt === "string" && body.receipt.length > 900000
      ? "Receipt photo is too large — please upload a smaller photo (under about 900 KB)."
      : "Receipt must be a JPG, PNG, WebP or GIF photo.", 400);
  }
  const receipt = body.receipt ? body.receipt : null;
  if (await recentDup(db, "SELECT created_at FROM deposits WHERE user_id = ? AND amount = ? AND status IN ('pending', 'approved') ORDER BY created_at DESC LIMIT 5", [auth.uid, amount])) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
  const id = pubId("DEP");
  const t = txStmt(db, { userId: auth.uid, category: "add_money", title: "Add Money via " + method, amount, status: "pending", method, ip: clientIp(request), idemKey: idem.key });
  // Conditional insert: canonical (method, TrxID) must not already exist,
  // checked inside the statement so parallel resubmissions with different
  // casing/spacing/punctuation cannot both land. The SQL expressions
  // canonicalize stored rows the same way (legacy rows included).
  const strip = (col, chars) => chars.reduce((e, ch) => "REPLACE(" + e + ", '" + ch + "', '')", col);
  const canonTrxSql = "UPPER(" + strip("provider_trx_id", [" ", "-", "_", ".", "/", "\\", "#", ":", ";", ",", "(", ")", "+"]) + ")";
  const canonMethodSql = "LOWER(REPLACE(REPLACE(method, ' ', ''), char(9), ''))";
  try {
    const ins = await db.prepare(
      "INSERT INTO deposits (id, user_id, method, amount, provider_trx_id, receipt_url, status, method_id, kind, verification, created_at, ip) " +
      "SELECT ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ? " +
      "WHERE NOT EXISTS (SELECT 1 FROM deposits WHERE " + canonMethodSql + " = ? AND " + canonTrxSql + " = ?)"
    ).bind(id, auth.uid, method, amount, trxId, receipt, depMethodId, depKind, depVerification, nowISO(), clientIp(request), canonMethod, canonTrx).run();
    if (!ins?.meta?.changes) {
      if (idem.key) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
      return apiErr(request, "duplicate_trxid", "This transaction ID has already been submitted.", 400);
    }
    try { await t.stmt.run(); } catch (e2) {
      await db.prepare("DELETE FROM deposits WHERE id = ? AND status = 'pending'").bind(id).run().catch(() => {});
      throw e2;
    }
  } catch (e) {
    if (idem.key && isIdemUniqueErr(e)) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    if (String(e?.message || e).includes("UNIQUE")) return apiErr(request, "duplicate_trxid", "This transaction ID has already been submitted.", 400);
    return apiErr(request, "server_error", serverErr(e, "Deposit failed \u2014 please try again."), 500);
  }
  await notifyAdminsServer(db, "deposit", "💰 New deposit request", "A deposit of " + amount + " via " + method + " is waiting for review.", "/admin?tab=deposits");
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleWithdraw(request, env, auth, body) {
  const db = env.DB;
  const idem = await idemCheck(request, db, auth.uid, body);
  if (idem.response) return idem.response;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "cashout")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  if (await featureOff(db, "withdrawals")) return apiErr(request, "temporarily_unavailable", "Withdrawals are temporarily unavailable. Please try again later.", 403);
  const { method, amount, destination, pin } = body;
  if (!wholeTaka(amount)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
  const settings = await getSettings(db);
  if (amount < Math.round(settings.minCashoutUsdt * settings.bdtPerUsd)) return apiErr(request, "below_minimum", "Minimum cash out amount is " + settings.minCashoutUsdt.toFixed(2) + " USDT.", 400);
  const pinErr = await checkPin(db, auth.uid, pin);
  if (pinErr) return apiErr(request, "pin_error", pinErr, 400);
  const suErr = await stepUpGate(db, auth.uid, amount);
  if (suErr) return json(request, suErr, 403);
  if (await dupTx(db, auth.uid, "cash_out", amount)) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
  const me = await getUserRow(db, auth.uid);
  if (!me) return apiErr(request, "account_not_found", "Account not found.", 404);
  if (me.status === "frozen") return apiErr(request, "account_frozen", "Your wallet is frozen. Contact support.", 400);
  if (me.status === "suspended") return apiErr(request, "account_suspended", "Your account is suspended. Contact support.", 400);
  if (Number(me.level) < 2) return apiErr(request, "level_required", "Cash out needs a Level 2 account. Reach " + await level2UsdtText(db) + " USDT in total deposits or refer 50 friends to unlock Level 2.", 400);
  const disc = await feeDiscount(db, Number(me.level));
  const fee = Math.max(1, Math.round(amount * (settings.cashoutPct * (1 - disc / 100)) / 100));
  const limitErr = await outflowLimitError(db, auth.uid, Number(me.level), amount + fee);
  if (limitErr) return apiErr(request, "limit_reached", limitErr, 400);
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  const bals = await getBalances(db, wallet.id);
  if (amount > balOf(bals, "BDT")) return apiErr(request, "insufficient_balance", "Insufficient available balance.", 400);
  const id = pubId("WDR");
  const guard = await outflowGuard(db, auth.uid, Number(me.level), amount + fee);
  const t = guard
    ? txStmtGuarded(db, { userId: auth.uid, category: "cash_out", title: "Cash Out to " + method, amount, fee, status: "pending", method, ip: clientIp(request), idemKey: idem.key }, guard)
    : txStmt(db, { userId: auth.uid, category: "cash_out", title: "Cash Out to " + method, amount, fee, status: "pending", method, ip: clientIp(request), idemKey: idem.key });
  if (!(await guardedDebit(db, wallet.id, "BDT", amount, amount))) {
    return apiErr(request, "insufficient_balance", "Insufficient available balance.", 400);
  }
  try {
    const ins = await t.stmt.run();
    if (!ins?.meta?.changes) {
      await refundDebit(db, wallet.id, "BDT", amount, amount);
      const le = await outflowLimitError(db, auth.uid, Number(me.level), amount + fee);
      return apiErr(request, "limit_reached", le || "Daily/monthly limit reached for your level.", 400);
    }
    await db.prepare("INSERT INTO withdrawals (id, user_id, method, amount, fee, destination, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)").bind(id, auth.uid, method, amount, fee, destination, nowISO()).run();
  } catch (e) {
    await db.prepare("DELETE FROM transactions WHERE id = ?").bind(t.id).run().catch(() => {});
    await refundDebit(db, wallet.id, "BDT", amount, amount);
    if (idem.key && isIdemUniqueErr(e)) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    return apiErr(request, "server_error", serverErr(e, "Cash out failed \u2014 please try again."), 500);
  }
  await notifyAdminsServer(db, "withdraw", "🏧 New cash out request", "A cash out of " + amount + " to " + method + " is waiting for review.", "/admin?tab=withdrawals");
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleDirectWithdraw(request, env, auth, body) {
  const db = env.DB;
  const idem = await idemCheck(request, db, auth.uid, body);
  if (idem.response) return idem.response;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "payment")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  if (await featureOff(db, "withdrawals")) return apiErr(request, "temporarily_unavailable", "Withdrawals are temporarily unavailable. Please try again later.", 403);
  const { method, amount, destination } = body;
  if (!wholeTaka(amount)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
  if (amount < 50) return apiErr(request, "below_minimum", "Minimum payment amount is " + fmtUsdtW(50) + ".", 400);
  const me = await getUserRow(db, auth.uid);
  if (!me) return apiErr(request, "account_not_found", "Account not found.", 404);
  if (Number(me.level) < 2) return apiErr(request, "level_required", "Payment needs a Level 2 account. Reach " + await level2UsdtText(db) + " USDT in total deposits or refer 50 friends to unlock Level 2.", 400);
  if (me.status === "frozen") return apiErr(request, "account_frozen", "Your wallet is frozen. Contact support.", 400);
  if (me.status === "suspended") return apiErr(request, "account_suspended", "Your account is suspended. Contact support.", 400);
  const suErr = await stepUpGate(db, auth.uid, amount);
  if (suErr) return json(request, suErr, 403);
  if (await dupTx(db, auth.uid, "direct_withdraw", amount)) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
  const settings = await getSettings(db);
  const disc = await feeDiscount(db, Number(me.level));
  const fee = Math.max(1, Math.round(amount * (settings.cashoutPct * (1 - disc / 100)) / 100));
  const limitErr = await outflowLimitError(db, auth.uid, Number(me.level), amount + fee);
  if (limitErr) return apiErr(request, "limit_reached", limitErr, 400);
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  const bals = await getBalances(db, wallet.id);
  if (amount > balOf(bals, "BDT")) return apiErr(request, "insufficient_balance", "Insufficient available balance.", 400);
  const id = pubId("WDR");
  const guard = await outflowGuard(db, auth.uid, Number(me.level), amount + fee);
  const t = guard
    ? txStmtGuarded(db, { userId: auth.uid, category: "direct_withdraw", title: "Payment to " + method, amount, fee, status: "completed", method, note: "Instant payment \u2014 no admin review", ip: clientIp(request), idemKey: idem.key }, guard)
    : txStmt(db, { userId: auth.uid, category: "direct_withdraw", title: "Payment to " + method, amount, fee, status: "completed", method, note: "Instant payment \u2014 no admin review", ip: clientIp(request), idemKey: idem.key });
  if (!(await guardedDebit(db, wallet.id, "BDT", amount))) {
    return apiErr(request, "insufficient_balance", "Insufficient available balance.", 400);
  }
  try {
    const ins = await t.stmt.run();
    if (!ins?.meta?.changes) {
      await refundDebit(db, wallet.id, "BDT", amount);
      const le = await outflowLimitError(db, auth.uid, Number(me.level), amount + fee);
      return apiErr(request, "limit_reached", le || "Daily/monthly limit reached for your level.", 400);
    }
    await db.prepare("INSERT INTO withdrawals (id, user_id, method, amount, fee, destination, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'completed', ?)").bind(id, auth.uid, method, amount, fee, destination, nowISO()).run();
  } catch (e) {
    await db.prepare("DELETE FROM transactions WHERE id = ?").bind(t.id).run().catch(() => {});
    await refundDebit(db, wallet.id, "BDT", amount);
    if (idem.key && isIdemUniqueErr(e)) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    return apiErr(request, "server_error", serverErr(e, "Direct withdraw failed \u2014 please try again."), 500);
  }
  await sendUserEmail(env, db, auth.uid, "tx", "Withdrawal completed — " + fmtTk(amount), "Withdrawal completed", ["Your direct withdrawal of " + fmtTk(amount) + " to " + destination + " has been completed. Fee: " + fmtTk(fee) + "."], fmtTk(amount));
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleTrade(request, env, auth, body, side, viaAdmin = false) {
  const db = env.DB;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  // Per-user trade block gates the user's own trades; an admin trading FOR
  // another user (viaAdmin + forUserId) is an explicit admin action.
  if ((!body.forUserId || String(body.forUserId) === auth.uid) && await featureBlocked(db, auth.uid, "trade")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  if (auth.role !== "admin" && await featureOff(db, "trading")) return apiErr(request, "temporarily_unavailable", "Trading is temporarily unavailable. Please try again later.", 403);
  const symbol = String(body.symbol || "").trim().toUpperCase();
  if (!COIN_GECKO[symbol]) return apiErr(request, "coin_unavailable", "This coin is not available for trading.", 400);
  // Price comes from the server's own market fetch, never from the client.
  const prices = await serverPrices();
  const priceUsd = symbol === "USDT" ? 1 : prices?.[symbol];
  if (!(priceUsd > 0)) return apiErr(request, "price_unavailable", PRICE_ERR, 503);
  // Admin trade targeting an admin (incl. self): full admin only.
  if (viaAdmin && body.forUserId && String(body.forUserId) === auth.uid && auth.scope !== "full") return apiErr(request, "admin_target_denied", "Only the full admin can trade for an admin account, including your own.", 403);
  const forUser = body.forUserId && body.forUserId !== auth.uid ? String(body.forUserId) : null;
  if (forUser && !scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const target = forUser || auth.uid;
  if (forUser) {
    const tu = await getUserRow(db, target);
    if (!tu) return apiErr(request, "user_not_found", "User not found.", 404);
    const tg = await adminTargetGuard(request, db, auth, target, tu);
    if (tg) return tg;
    if (tu.status === "suspended" || tu.status === "frozen") return apiErr(request, "account_restricted", "This account is " + tu.status + " — trading is blocked.", 400);
  }
  // Idempotency applies to the user's own trades; an admin trading for
  // another user never replays/stores the admin client's key.
  const idem = target === auth.uid ? await idemCheck(request, db, auth.uid, body) : { key: null, response: null };
  if (idem.response) return idem.response;
  if (target === auth.uid) {
    // Duplicate guard, compared on the BDT value the trade will record,
    // scoped to this coin's title (a same-value buy of another coin is a
    // different transaction). USDT sell records floor(coin x rate), so
    // the guard must floor too; other coins tolerate 1% price drift
    // between the original trade and a retry's recomputation.
    if (side === "buy" && !badAmount(body.amount)) {
      const rate = (await getSettings(db)).bdtPerUsd;
      const exp = symbol === "USDT" ? body.amount : Math.round(body.amount * rate);
      if (await dupTxTol(db, auth.uid, "crypto_buy", "Bought " + symbol, exp, symbol === "USDT" ? 0 : Math.max(1, exp * 0.01))) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
    }
    if (side === "sell" && !badAmount(body.coinAmount)) {
      const rate = (await getSettings(db)).bdtPerUsd;
      const exp = symbol === "USDT" ? Math.floor(body.coinAmount * rate) : Math.round(body.coinAmount * priceUsd * rate);
      if (await dupTxTol(db, auth.uid, "crypto_sell", "Sold " + symbol, exp, symbol === "USDT" ? 0 : Math.max(1, exp * 0.01))) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
    }
  }
  if (target === auth.uid) { const sg = await statusGate(db, auth.uid); if (sg) return apiErr(request, "account_restricted", sg, 400); }
  // Minimum trade: ৳10 equivalent (dust trades only create rounding dust).
  {
    const rate0 = (await getSettings(db)).bdtPerUsd;
    const bdtValue = side === "buy"
      ? (symbol === "USDT" ? Number(body.amount) : Number(body.amount) * rate0)
      : Number(body.coinAmount) * priceUsd * rate0;
    if (isFinite(bdtValue) && bdtValue > 0 && bdtValue < 10) return apiErr(request, "below_minimum", "Minimum trade amount is " + fmtUsdtW(10) + ".", 400);
  }
  let r;
  if (side === "buy") {
    if (badAmount(body.amount)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
    r = await buyLogic(db, target, symbol, body.amount, priceUsd, clientIp(request), idem.key);
  } else {
    if (badAmount(body.coinAmount)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
    r = await sellLogic(db, target, symbol, body.coinAmount, priceUsd, clientIp(request), idem.key);
  }
  if (r.error) return apiErr(request, "trade_rejected", r.error, 400);
  if (target !== auth.uid) {
    // Audit row rides in the SAME batch as the trade — an admin trade can
    // never land without its audit entry.
    r.stmts.push(db.prepare("INSERT INTO audit_logs (id, actor, action, detail) VALUES (?, ?, ?, ?)")
      .bind(pubId("AUD"), auth.uid, "trade.for_user", (target + " · " + side + " " + symbol + " @ " + priceUsd + " · " + (side === "buy" ? body.amount : body.coinAmount)).slice(0, 300)));
  }
  if (!(await guardedDebits(db, r.debits || []))) return apiErr(request, "insufficient_balance", "Insufficient balance.", 400);
  try { await db.batch(r.stmts); } catch (e) {
    await refundDebits(db, r.debits || []);
    if (idem.key && isIdemUniqueErr(e)) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    return apiErr(request, "server_error", serverErr(e, "Trade failed — please try again."), 500);
  }
  if (target !== auth.uid) {
    return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
  }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleSwap(request, env, auth, body) {
  const db = env.DB;
  const idem = await idemCheck(request, db, auth.uid, body);
  if (idem.response) return idem.response;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "trade")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  if (await featureOff(db, "trading")) return apiErr(request, "temporarily_unavailable", "Trading is temporarily unavailable. Please try again later.", 403);
  const sgs = await statusGate(db, auth.uid);
  if (sgs) return apiErr(request, "account_restricted", sgs, 400);
  const fromSym = String(body.fromSym || "").trim().toUpperCase();
  const toSym = String(body.toSym || "").trim().toUpperCase();
  const amountFrom = body.amountFrom;
  if (fromSym === toSym) return apiErr(request, "invalid_request", "Choose two different assets.", 400);
  if ((fromSym !== "BDT" && !COIN_GECKO[fromSym]) || (toSym !== "BDT" && !COIN_GECKO[toSym])) return apiErr(request, "pair_unavailable", "This pair is not available for swapping.", 400);
  if (badAmount(amountFrom)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
  if (fromSym === "BDT" && !wholeTaka(amountFrom)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  const prices = await serverPrices();
  const priceOf = (sym) => sym === "BDT" ? 1 / rate : sym === "USDT" ? 1 : (prices?.[sym] ?? 0);
  if (!priceOf(fromSym) || !priceOf(toSym)) return apiErr(request, "price_unavailable", PRICE_ERR, 503);
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  const bals = await getBalances(db, wallet.id);
  const avail = balOf(bals, "BDT");
  const heldFrom = balOf(bals, fromSym);
  const spendableFrom = fromSym === "BDT" ? avail : fromSym === "USDT" ? heldFrom + avail / rate : heldFrom;
  if (amountFrom > spendableFrom) return apiErr(request, "insufficient_balance", "Insufficient " + (fromSym === "BDT" ? "USDT" : fromSym) + " balance.", 400);
  const usdGross = amountFrom * priceOf(fromSym);
  if (usdGross * rate < 10) return apiErr(request, "below_minimum", "Minimum swap amount is " + fmtUsdtW(10) + ".", 400);
  const feeUsd = usdGross * 0.005;
  let toAmt = (usdGross - feeUsd) / priceOf(toSym);
  if (toSym === "BDT") {
    toAmt = Math.floor(toAmt); // whole taka only, floored consistently
    if (toAmt < 1) return apiErr(request, "below_minimum", "Swap amount is too small.", 400);
  }
  const stmts = [ensureCurrencyStmt(db, fromSym), ensureCurrencyStmt(db, toSym)];
  const debits = [];
  if (fromSym === "BDT") debits.push({ walletId: wallet.id, currency: "BDT", amount: amountFrom });
  else if (fromSym === "USDT") {
    const fromHeld = Math.min(amountFrom, heldFrom);
    debits.push({ walletId: wallet.id, currency: "USDT", amount: fromHeld });
    const rest = amountFrom - fromHeld;
    if (rest > 0) debits.push({ walletId: wallet.id, currency: "BDT", amount: Math.round(rest * rate) });
  } else debits.push({ walletId: wallet.id, currency: fromSym, amount: amountFrom });
  if (toSym === "BDT") stmts.push(adjStmt(db, wallet.id, "BDT", toAmt));
  else stmts.push(adjStmt(db, wallet.id, toSym, toAmt));
  const note = (fromSym === "BDT" ? fmtUsdtW(amountFrom) : amountFrom + " " + fromSym) + " → " + (toSym === "BDT" ? fmtUsdtW(toAmt) : (toSym === "USDT" ? toAmt.toFixed(2) : toAmt.toFixed(6)) + " " + toSym);
  const swapTitle = "Swap " + (fromSym === "BDT" ? "USDT" : fromSym) + " → " + (toSym === "BDT" ? "USDT" : toSym);
  const t = txStmt(db, { userId: auth.uid, category: "swap", title: swapTitle, amount: Math.round(usdGross * rate), fee: Math.round(feeUsd * rate), note, ip: clientIp(request), idemKey: idem.key });
  stmts.push(t.stmt);
  // 1% tolerance: the recorded BDT value used the execution price, a
  // retry recomputes from the live price.
  if (await dupTxTol(db, auth.uid, "swap", swapTitle, Math.round(usdGross * rate), Math.max(1, usdGross * rate * 0.01))) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
  if (!(await guardedDebits(db, debits))) return apiErr(request, "insufficient_balance", "Insufficient " + (fromSym === "BDT" ? "USDT" : fromSym) + " balance.", 400);
  try { await db.batch(stmts); } catch (e) {
    await refundDebits(db, debits);
    if (idem.key && isIdemUniqueErr(e)) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    return apiErr(request, "server_error", serverErr(e, "Swap failed \u2014 please try again."), 500);
  }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleStake(request, env, auth, body) {
  const db = env.DB;
  const idem = await idemCheck(request, db, auth.uid, body);
  if (idem.response) return idem.response;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "trade")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  const sgk = await statusGate(db, auth.uid);
  if (sgk) return apiErr(request, "account_restricted", sgk, 400);
  const { amount } = body;
  // Plans are fixed server-side (mirrors the app): APY/term from the
  // client are never trusted.
  const STAKE_PLANS = [{ days: 0, apy: 5 }, { days: 30, apy: 8 }, { days: 90, apy: 12 }, { days: 180, apy: 16 }];
  const plan = STAKE_PLANS.find((x) => x.days === Number(body.termDays) && x.apy === Number(body.apy));
  if (!plan) return apiErr(request, "invalid_plan", "Please choose one of the available staking plans.", 400);
  const apy = plan.apy, termDays = plan.days;
  if (!wholeTaka(amount)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
  if (await recentDup(db, "SELECT start_at AS created_at FROM stakes WHERE user_id = ? AND amount = ? ORDER BY start_at DESC LIMIT 5", [auth.uid, amount])) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  if (amount < Math.round(rate)) return apiErr(request, "below_minimum", "Minimum stake is 1.00 USDT.", 400);
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  const bals = await getBalances(db, wallet.id);
  const heldUsdt = balOf(bals, "USDT");
  const usdtPart = Math.min(heldUsdt, amount / rate);
  const cashPart = amount - Math.round(usdtPart * rate);
  if (cashPart > balOf(bals, "BDT")) return apiErr(request, "insufficient_balance", "Insufficient balance. Add money first.", 400);
  const id = pubId("STK");
  const t = txStmt(db, { userId: auth.uid, category: "stake", title: "Staked in Earn (" + apy + "% APY)", amount, ip: clientIp(request), idemKey: idem.key });
  const stmts = [];
  const debits = [];
  if (usdtPart > 0) debits.push({ walletId: wallet.id, currency: "USDT", amount: usdtPart });
  if (cashPart > 0) debits.push({ walletId: wallet.id, currency: "BDT", amount: cashPart, dLocked: amount });
  else stmts.push(adjStmt(db, wallet.id, "BDT", 0, amount));
  stmts.push(db.prepare("INSERT INTO stakes (id, user_id, amount, apy, term_days, start_at, status) VALUES (?, ?, ?, ?, ?, ?, 'active')").bind(id, auth.uid, amount, apy, termDays ?? 0, nowISO()));
  stmts.push(t.stmt);
  if (!(await guardedDebits(db, debits))) return apiErr(request, "insufficient_balance", "Insufficient balance. Add money first.", 400);
  try { await db.batch(stmts); } catch (e) {
    await refundDebits(db, debits);
    if (idem.key && isIdemUniqueErr(e)) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    return apiErr(request, "server_error", serverErr(e, "Stake failed \u2014 please try again."), 500);
  }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function unstakeCore(db, uid, stakeId, ignoreTerm, request, idemKey = null) {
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
  const t = txStmt(db, { userId: uid, category: "earn", title: "Earn unstaked + interest", amount: amount + interest, note: "Interest earned: " + fmtUsdtW(interest) + " over " + days.toFixed(2) + " days", ip: clientIp(request), idemKey });
  const stmts = [
    adjStmt(db, wallet.id, "BDT", amount + interest, -amount),
    t.stmt,
  ];
  return { stmts, amount, interest };
}

// Atomic unstake: the stake row is claimed with a guarded UPDATE first, so
// parallel unstake calls can never both credit. If the credit batch fails,
// the stake is reopened.
async function execUnstake(db, uid, stakeId, ignoreTerm, request, idemKey = null) {
  const r = await unstakeCore(db, uid, stakeId, ignoreTerm, request, idemKey);
  if (r.error) return r;
  const claim = await db.prepare("UPDATE stakes SET status = 'closed' WHERE id = ? AND user_id = ? AND status = 'active'").bind(stakeId, uid).run();
  if (!claim?.meta?.changes) return { error: "Stake not found." };
  try {
    await db.batch(r.stmts);
  } catch (e) {
    await db.prepare("UPDATE stakes SET status = 'active' WHERE id = ? AND status = 'closed'").bind(stakeId).run().catch(() => {});
    return { error: serverErr(e, "Unstake failed \u2014 please try again.") };
  }
  return { ok: true, amount: r.amount, interest: r.interest };
}

async function handleUnstake(request, env, auth, body) {
  const db = env.DB;
  const idem = await idemCheck(request, db, auth.uid, body);
  if (idem.response) return idem.response;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "trade")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  const sgu = await statusGate(db, auth.uid);
  if (sgu) return apiErr(request, "account_restricted", sgu, 400);
  const r = await execUnstake(db, auth.uid, body.stakeId, false, request, idem.key);
  if (r.error) {
    // A parallel twin with the same key may have unstaked first.
    if (idem.key) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    return apiErr(request, "unstake_rejected", r.error, 400);
  }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleLoanApply(request, env, auth, body) {
  const db = env.DB;
  const idemKey = idemKeyOf(body);
  const loanReplay = async () => {
    if (!idemKey) return null;
    try {
      const prev = await db.prepare("SELECT id FROM loans WHERE user_id = ? AND json_extract(info, '$._idem') = ?").bind(auth.uid, idemKey).first();
      if (prev) return json(request, { ok: true, idempotentReplay: true, state: await loadState(db, auth.uid) });
    } catch { /* fall through to the normal guards */ }
    return null;
  };
  const replayed = await loanReplay();
  if (replayed) return replayed;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "loan")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  if (await featureOff(db, "loans")) return apiErr(request, "temporarily_unavailable", "Loan applications are temporarily unavailable. Please try again later.", 403);
  const sgl = await statusGate(db, auth.uid);
  if (sgl) return apiErr(request, "account_restricted", sgl, 400);
  const lvlRow = await db.prepare("SELECT level FROM users WHERE id = ?").bind(auth.uid).first();
  if (!lvlRow || Number(lvlRow.level) < 2) return apiErr(request, "level_required", "Loans need a Level 2 account. Reach " + await level2UsdtText(db) + " USDT in total deposits or refer 50 friends to unlock Level 2.", 400);
  const { amount, months } = body;
  const info = sanitizeLoanInfo(body.info);
  if (info?.error) return apiErr(request, "invalid_request", info.error, 400);
  if (!wholeTaka(amount)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
  const settings = await getSettings(db);
  if (amount < settings.minLoan || amount > settings.maxLoan) return apiErr(request, "invalid_amount", "Loan amount must be between " + fmtUsdtW(settings.minLoan) + " and " + fmtUsdtW(settings.maxLoan) + ".", 400);
  // Per-level loan limit (admin override wins), enforced server-side.
  const def = await levelDef(db, Number(lvlRow.level));
  const overrides = await getSettingKey(db, "user_loan_limits", {});
  const limit = Math.min(settings.maxLoan, overrides[auth.uid] != null ? Number(overrides[auth.uid]) : Number(def?.loanLimit ?? settings.loanLimit));
  if (!(limit > 0)) return apiErr(request, "level_required", "Loans are not available for your account level yet.", 400);
  const open = await db.prepare("SELECT status, principal FROM loans WHERE user_id = ? AND status IN ('pending', 'active')").bind(auth.uid).all();
  if (open.results.some((l) => l.status === "pending")) return apiErr(request, "loan_pending", "You already have a loan application under review. Please wait for its decision first.", 400);
  const outstanding = open.results.reduce((sum, l) => sum + Number(l.principal || 0), 0);
  if (outstanding + amount > limit) return apiErr(request, "limit_reached", "Your loan limit is " + fmtUsdtW(limit) + (outstanding ? " and " + fmtUsdtW(outstanding) + " is already in use" : "") + ". Please apply for a smaller amount.", 400);
  if (!Number.isInteger(months) || months < 1 || months > 36) return apiErr(request, "invalid_request", "Choose a whole number of months between 1 and 36.", 400);
  if (await recentDup(db, "SELECT created_at FROM loans WHERE user_id = ? AND principal = ? AND status != 'rejected' ORDER BY created_at DESC LIMIT 5", [auth.uid, amount])) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
  const { emi, total } = emiCalc(amount, settings.loanRatePct, months);
  const id = pubId("LOAN");
  try {
    // Conditional insert: no other pending application, and pending+active
    // principal + this amount within the limit — checked atomically.
    const ins = await db.prepare(
      "INSERT INTO loans (id, user_id, principal, rate_pct, months, emi, total_payable, paid, status, info, created_at, ip) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ? " +
      "WHERE NOT EXISTS (SELECT 1 FROM loans WHERE user_id = ? AND status = 'pending') " +
      "AND (SELECT COALESCE(SUM(principal), 0) FROM loans WHERE user_id = ? AND status IN ('pending', 'active')) + ? <= ?"
    ).bind(id, auth.uid, amount, settings.loanRatePct, months, Math.round(emi), Math.round(total), (info && Object.keys(info).length) || idemKey ? JSON.stringify({ ...(info || {}), ...(idemKey ? { _idem: idemKey } : {}) }) : null, nowISO(), clientIp(request),
      auth.uid, auth.uid, amount, limit).run();
    if (!ins?.meta?.changes) {
      const rp = await loanReplay();
      if (rp) return rp;
      return apiErr(request, "loan_pending", "You already have a loan application under review, or this amount exceeds your loan limit. Please refresh and try again.", 400);
    }
  } catch (e) {
    return apiErr(request, "server_error", serverErr(e, "Loan application failed \u2014 please try again."), 500);
  }
  deferBg(env, runLoanAutoChecks(env, db, id));
  await notifyAdminsServer(db, "loan", "🏦 New loan application", "A loan application of " + amount + " is waiting for review.", "/admin?tab=loans");
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleLoanRepay(request, env, auth, body) {
  const db = env.DB;
  const idem = await idemCheck(request, db, auth.uid, body);
  if (idem.response) return idem.response;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  const { loanId, amount } = body;
  if (!wholeTaka(amount)) return apiErr(request, "invalid_amount", "Enter a valid amount.", 400);
  const loan = await db.prepare("SELECT * FROM loans WHERE id = ? AND user_id = ?").bind(loanId, auth.uid).first();
  if (!loan || loan.status !== "active") return apiErr(request, "loan_not_found", "Active loan not found.", 404);
  const remaining = Number(loan.total_payable) - Number(loan.paid);
  if (amount > remaining) return apiErr(request, "invalid_amount", "Amount exceeds outstanding balance of " + fmtUsdtW(remaining) + ".", 400);
  if (await dupTx(db, auth.uid, "loan_repayment", amount)) return apiErr(request, "duplicate_recent", DUP_ERR, 400);
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  const bals = await getBalances(db, wallet.id);
  if (amount > balOf(bals, "BDT")) return apiErr(request, "insufficient_balance", "Insufficient balance.", 400);
  // Atomic paid increment: parallel repayments cannot overpay or lose an
  // update; the debit batch rolls the increment back if it fails.
  const claim = await db.prepare("UPDATE loans SET paid = paid + ?, status = CASE WHEN paid + ? >= total_payable THEN 'repaid' ELSE status END WHERE id = ? AND user_id = ? AND status = 'active' AND paid + ? <= total_payable")
    .bind(amount, amount, loanId, auth.uid, amount).run();
  if (!claim?.meta?.changes) {
    if (idem.key) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    return apiErr(request, "conflict", "This loan was just updated — please refresh and try again.", 409);
  }
  const rollbackClaim = () => db.prepare("UPDATE loans SET paid = paid - ?, status = 'active' WHERE id = ? AND paid >= ?").bind(amount, loanId, amount).run().catch(() => {});
  if (!(await guardedDebit(db, wallet.id, "BDT", amount))) {
    await rollbackClaim();
    return apiErr(request, "insufficient_balance", "Insufficient balance.", 400);
  }
  const t = txStmt(db, { userId: auth.uid, category: "loan_repayment", title: "Loan repayment", amount, ip: clientIp(request), idemKey: idem.key });
  try {
    await db.batch([
      db.prepare("INSERT INTO loan_repayments (id, loan_id, amount) VALUES (?, ?, ?)").bind(crypto.randomUUID(), loanId, amount),
      t.stmt,
    ]);
  } catch (e) {
    await refundDebit(db, wallet.id, "BDT", amount);
    await rollbackClaim();
    if (idem.key && isIdemUniqueErr(e)) { const rp = await idemRaceResponse(request, db, auth.uid, idem.key); if (rp) return rp; }
    return apiErr(request, "server_error", serverErr(e, "Repayment failed \u2014 please try again."), 500);
  }
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

async function handleLoanFee(request, env, auth, body) {
  const db = env.DB;
  const { loanId, action } = body;
  const loan = await db.prepare("SELECT * FROM loans WHERE id = ?").bind(loanId).first();
  if (!loan) return apiErr(request, "loan_not_found", "Loan not found.", 404);
  if (action === "set") {
    if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
    if (loan.user_id === auth.uid && auth.scope !== "full") return apiErr(request, "forbidden", "You cannot set the fee on your own loan.", 403);
    if (!wholeTaka(body.amount)) return apiErr(request, "invalid_amount", "Enter a valid fee amount.", 400);
    await db.prepare("UPDATE loans SET processing_fee = ?, fee_status = 'unpaid' WHERE id = ?").bind(body.amount, loanId).run();
    await auditLog(db, auth, "loan.fee_set", loanId + " · fee " + body.amount);
    return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
  }
  if (action === "submit") {
    if (loan.user_id !== auth.uid) return apiErr(request, "forbidden", "Not your loan.", 403);
    await db.prepare("UPDATE loans SET fee_status = 'submitted', fee_method = ?, fee_tx_ref = ? WHERE id = ?").bind(body.method || null, body.ref || null, loanId).run();
    return json(request, { ok: true, state: await loadState(db, auth.uid) });
  }
  if (action === "confirm") {
    if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
    if (loan.user_id === auth.uid && auth.scope !== "full") return apiErr(request, "forbidden", "You cannot confirm the fee on your own loan.", 403);
    await db.prepare("UPDATE loans SET fee_status = 'paid' WHERE id = ?").bind(loanId).run();
    await auditLog(db, auth, "loan.fee_confirm", loanId);
    return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
  }
  return apiErr(request, "invalid_request", "Unknown fee action.", 400);
}

// ---- Earn overhaul (2026-12-22, owner-approved all 6 reforms) -------------
// 1) Activity gating: full points only with an approved deposit or
//    Level 2+; everyone else earns at a reduced rate and cannot convert
//    until they deposit (server-enforced, admin-changeable).
// 2) Points, not cash: every reward lands in earn_points via an
//    append-only earn_ledger (unique claim_key per claim slot, unique
//    idempotency_key). Points convert to USDT balance only at/above the
//    minimum, atomically, with ledger + transaction records both sides.
// 3) Ad step: check-in/quiz/scratch/ad claims need a server-issued
//    one-time earn session (issued when the ad step starts, minimum
//    watch time enforced server-side, single-use, short expiry) whenever
//    ads are enabled. Admin pastes the ad-network snippet in Settings;
//    empty snippet = the built-in Adsterra unit the app already ships.
// 4) Promo tasks verified against D1 facts (referrals, approved deposit,
//    stake total, KYC, install), claimable once each.
// 5) Daily pool: budget = poolPct% of yesterday's fee income (+ admin
//    floor, optional cap), tracked in earn_pool and spent with a guarded
//    atomic UPDATE before any credit — the pool can never overspend.
// 6) Streak bonus scaling + weekly lucky draw (eligible: check-in on
//    >= drawMinDays days that week), crypto-random winner, one draw per
//    week enforced by PRIMARY KEY, prize in points, announced via news
//    + winner notification. Cron runs it; admin can trigger manually.
// Anti-scam: amounts are always server-decided (client sends only kind /
// taskId / quiz answers / session token / idempotency key); per-day caps
// are unique claim slots, not counters; IP velocity + per-IP daily
// points cap; points balance CHECK >= 0 and guarded debits; no
// honor-system tasks exist (removed 2026-12-22: verified promo + daily
// fact-checked tasks + ad tasks only); admin adjustments are audited.
const EARN_CAPS = {
  checkin: { perDay: 1 }, ad: { perDay: 5 },
  spin: { perDay: 5 }, scratch: { perDay: 3 },
  daily: { perDay: 4 }, quiz: { perDay: 1 }, promo: { perDay: 20 },
};
const EARN_AD_KINDS = new Set(["checkin", "quiz", "scratch", "ad", "spin", "daily", "promo"]);
const EARN_DEFAULTS = {
  pointsPerUsd: 1000, minConvertPts: 1000, reducedRatePct: 25,
  convertRequiresDeposit: true, poolPct: 20, poolFloorUsdt: 1, poolCapUsdt: 0,
  adEnabled: true, adSnippet: "", adMinSeconds: 8,
  drawPrizePts: 5000, drawMinDays: 5, ipDailyPtsCap: 5000,
  streakBonusPerDay: 10, streakBonusCap: 100,
  dailyTaskPts: 100, adTasksPerDay: 5, adTaskPts: 50,
  quizQuestions: 10, quizPerCorrectBdt: 2, quizMaxWrong: 3,
};
async function getEarnCfg(db) {
  const p = await getSettingKey(db, "earn", {});
  const num = (v, d, lo, hi) => { const n = Number(v); return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  return {
    pointsPerUsd: Math.round(num(p.pointsPerUsd, 1000, 10, 1000000)),
    minConvertPts: Math.round(num(p.minConvertPts, 1000, 1, 10000000)),
    reducedRatePct: num(p.reducedRatePct, 25, 0, 100),
    convertRequiresDeposit: p.convertRequiresDeposit !== false,
    poolPct: num(p.poolPct, 20, 0, 100),
    poolFloorUsdt: num(p.poolFloorUsdt, 1, 0, 100000),
    poolCapUsdt: num(p.poolCapUsdt, 0, 0, 1000000),
    adEnabled: p.adEnabled !== false,
    adSnippet: typeof p.adSnippet === "string" ? p.adSnippet.slice(0, 20000) : "",
    adMinSeconds: Math.round(num(p.adMinSeconds, 8, 0, 120)),
    drawPrizePts: Math.round(num(p.drawPrizePts, 5000, 0, 10000000)),
    drawMinDays: Math.round(num(p.drawMinDays, 5, 1, 7)),
    ipDailyPtsCap: Math.round(num(p.ipDailyPtsCap, 5000, 0, 10000000)),
    streakBonusPerDay: Math.round(num(p.streakBonusPerDay, 10, 0, 10000)),
    streakBonusCap: Math.round(num(p.streakBonusCap, 100, 0, 100000)),
    dailyTaskPts: Math.round(num(p.dailyTaskPts, 100, 0, 1000000)),
    adTasksPerDay: Math.round(num(p.adTasksPerDay, 5, 0, 100)),
    adTaskPts: Math.round(num(p.adTaskPts, 50, 0, 1000000)),
    quizQuestions: Math.round(num(p.quizQuestions, 10, 3, 30)),
    quizPerCorrectBdt: num(p.quizPerCorrectBdt, 2, 0, 1000),
    quizMaxWrong: Math.round(num(p.quizMaxWrong, 3, 1, 10)),
  };
}
let _earnSchemaDone = false;
async function ensureEarnSchema(db) {
  // NEVER cache a promise across requests: Workers module state persists
  // between requests, and a promise created by an ended request can
  // never settle in a later one (owner bug 2026-12-23, cross-request
  // promise error on /v1/earn/session). Cache only a boolean flag;
  // concurrent first requests simply both run the idempotent DDL.
  if (_earnSchemaDone) return;
  {
    await (async () => {
      // NEVER all-or-nothing: a live table created by an older deploy may
      // lack columns the indexes reference (e.g. earn_ledger.ip). In one
      // db.batch() that single CREATE INDEX rejected the whole batch, the
      // ALTER migrations chained in .then() never ran, and every earn
      // call then failed forever (session mint 500 + points zeroed in
      // loadEarnState, owner bug 2026-12-22). Order is tables, then
      // additive columns, then indexes — each statement isolated, and
      // this function never throws: a schema hiccup must not kill earn.
      const run = async (sql) => { try { await db.prepare(sql).run(); } catch (e) { try { console.error("earn schema", sql.slice(0, 60), String(e?.message || e)); } catch { /* ignore */ } } };
      for (const sql of [
        `CREATE TABLE IF NOT EXISTS earn_points (
          user_id TEXT PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
          total_earned INTEGER NOT NULL DEFAULT 0, total_converted INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
        `CREATE TABLE IF NOT EXISTS earn_ledger (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, delta_pts INTEGER NOT NULL,
          reason TEXT NOT NULL, kind TEXT NOT NULL, claim_key TEXT UNIQUE,
          idempotency_key TEXT UNIQUE, balance_after INTEGER, ip TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
        `CREATE TABLE IF NOT EXISTS earn_pool (
          day TEXT PRIMARY KEY, budget_pts INTEGER NOT NULL, spent_pts INTEGER NOT NULL DEFAULT 0,
          fee_income_bdt INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
        `CREATE TABLE IF NOT EXISTS earn_sessions (
          token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL,
          created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT)`,
        `CREATE TABLE IF NOT EXISTS earn_draws (
          week_key TEXT PRIMARY KEY, winner_id TEXT, prize_pts INTEGER NOT NULL DEFAULT 0,
          eligible_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'drawn',
          drawn_at TEXT NOT NULL DEFAULT (datetime('now')))`,
        `CREATE TABLE IF NOT EXISTS earn_quiz_sessions (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, day TEXT NOT NULL,
          seed TEXT NOT NULL, lang TEXT NOT NULL DEFAULT 'en',
          questions TEXT NOT NULL, idx INTEGER NOT NULL DEFAULT 0,
          correct INTEGER NOT NULL DEFAULT 0, wrong INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active', points INTEGER,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL,
          UNIQUE(user_id, day))`,
      ]) await run(sql);
      // Additive columns (older live tables): idempotent via try/catch
      // (duplicate column). Must run BEFORE any index on these columns.
      const addCols = [
        ["earn_sessions", ["used_at TEXT", "rendered_at TEXT", "last_beat_at TEXT", "beats INTEGER NOT NULL DEFAULT 0"]],
        ["earn_ledger", ["claim_key TEXT", "idempotency_key TEXT", "balance_after INTEGER", "ip TEXT", "created_at TEXT"]],
        ["earn_points", ["total_earned INTEGER NOT NULL DEFAULT 0", "total_converted INTEGER NOT NULL DEFAULT 0", "updated_at TEXT"]],
        ["earn_pool", ["spent_pts INTEGER NOT NULL DEFAULT 0", "fee_income_bdt INTEGER NOT NULL DEFAULT 0"]],
        ["earn_draws", ["winner_id TEXT", "prize_pts INTEGER NOT NULL DEFAULT 0", "eligible_count INTEGER NOT NULL DEFAULT 0", "status TEXT NOT NULL DEFAULT 'drawn'", "drawn_at TEXT"]],
        ["earn_quiz_sessions", ["points INTEGER", "lang TEXT NOT NULL DEFAULT 'en'"]],
      ];
      for (const [table, cols] of addCols) {
        for (const col of cols) await run("ALTER TABLE " + table + " ADD COLUMN " + col);
      }
      for (const idx of [
        "CREATE INDEX IF NOT EXISTS idx_earn_ledger_user ON earn_ledger(user_id, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_earn_ledger_ip ON earn_ledger(ip, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_earn_quiz_user ON earn_quiz_sessions(user_id, created_at DESC)",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_earn_ledger_claim_key ON earn_ledger(claim_key)",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_earn_ledger_idem_key ON earn_ledger(idempotency_key)",
      ]) await run(idx);
    })().catch((e) => { try { console.error("earn schema failed", String(e?.message || e)); } catch { /* ignore */ } });
    _earnSchemaDone = true;
  }
}
// Legacy BDT reward -> points at current rate (value parity: 1000 pts = $1).
const bdtToPts = (bdt, cfg, rate) => Math.max(0, Math.round(bdt * cfg.pointsPerUsd / (Number(rate) || 121)));
async function earnEligibility(db, uid) {
  const [u, dep] = await Promise.all([
    db.prepare("SELECT level FROM users WHERE id = ?").bind(uid).first(),
    db.prepare("SELECT id FROM deposits WHERE user_id = ? AND status = 'approved' LIMIT 1").bind(uid).first(),
  ]);
  const level = Number(u?.level || 1);
  return { level, hasDeposit: !!dep, full: !!dep || level >= 2 };
}
// Today's pool row, created once from yesterday's fee income. INSERT OR
// IGNORE + re-read makes concurrent creation safe; the budget is frozen
// for the day once created (settings changes apply next day).
async function ensureEarnPool(db, cfg, rate) {
  const b = dhakaDayBounds();
  let row = await db.prepare("SELECT * FROM earn_pool WHERE day = ?").bind(b.day).first();
  if (row) return row;
  const y = dhakaDayBounds(-1);
  const feeRow = await db.prepare(
    "SELECT COALESCE(SUM(fee), 0) AS t FROM transactions WHERE status = 'completed' AND fee > 0 AND created_at >= ? AND created_at < ?"
  ).bind(y.start, y.end).first();
  const feeBdt = Math.round(Number(feeRow?.t || 0));
  let budgetUsdt = (feeBdt / (Number(rate) || 121)) * cfg.poolPct / 100;
  budgetUsdt = Math.max(budgetUsdt, cfg.poolFloorUsdt);
  if (cfg.poolCapUsdt > 0) budgetUsdt = Math.min(budgetUsdt, cfg.poolCapUsdt);
  const budgetPts = Math.floor(budgetUsdt * cfg.pointsPerUsd);
  await db.prepare("INSERT OR IGNORE INTO earn_pool (day, budget_pts, spent_pts, fee_income_bdt) VALUES (?, ?, 0, ?)")
    .bind(b.day, budgetPts, feeBdt).run();
  row = await db.prepare("SELECT * FROM earn_pool WHERE day = ?").bind(b.day).first();
  return row || { day: b.day, budget_pts: budgetPts, spent_pts: 0, fee_income_bdt: feeBdt };
}
async function earnPointsBalance(db, uid) {
  try {
    const r = await db.prepare("SELECT balance, total_earned, total_converted FROM earn_points WHERE user_id = ?").bind(uid).first();
    return { balance: Number(r?.balance || 0), totalEarned: Number(r?.total_earned || 0), totalConverted: Number(r?.total_converted || 0) };
  } catch {
    // Older live table without the totals columns: the balance itself
    // must still display — never report 0 for a schema-shape problem.
    const r = await db.prepare("SELECT balance FROM earn_points WHERE user_id = ?").bind(uid).first();
    return { balance: Number(r?.balance || 0), totalEarned: Number(r?.balance || 0), totalConverted: 0 };
  }
}
// Credit points with pool spend (daily kinds) or without (promo/install/
// draw/admin). Pool is spent FIRST with a guarded atomic UPDATE (hard
// cap, no race overspend); if the ledger insert then loses a unique
// claim-slot race, the pool spend is refunded. Returns
// { ok, pts, balance } or { ok:false, error }.
async function creditPoints(db, { uid, pts, reason, kind, claimKey, idemKey, ip, usePool, cfg, rate }) {
  pts = Math.round(Number(pts) || 0);
  if (pts < 0) return { ok: false, error: "invalid_amount" };
  let poolDay = null;
  if (usePool && pts > 0) {
    const pool = await ensureEarnPool(db, cfg, rate);
    poolDay = pool.day;
    const remaining = Number(pool.budget_pts) - Number(pool.spent_pts);
    if (remaining <= 0) return { ok: false, error: "pool_exhausted" };
    if (pts > remaining) pts = remaining; // last claim of the day takes what's left
    const spend = await db.prepare("UPDATE earn_pool SET spent_pts = spent_pts + ? WHERE day = ? AND spent_pts + ? <= budget_pts")
      .bind(pts, poolDay, pts).run();
    if (!spend?.meta?.changes) return { ok: false, error: "pool_exhausted" };
  }
  const refundPool = async () => {
    if (poolDay && pts > 0) {
      await db.prepare("UPDATE earn_pool SET spent_pts = MAX(spent_pts - ?, 0) WHERE day = ?").bind(pts, poolDay).run().catch(() => {});
    }
  };
  try {
    const cur = await earnPointsBalance(db, uid);
    await db.batch([
      db.prepare(`INSERT INTO earn_points (user_id, balance, total_earned, total_converted, updated_at) VALUES (?, ?, ?, 0, ?)
        ON CONFLICT(user_id) DO UPDATE SET balance = balance + ?, total_earned = total_earned + ?, updated_at = excluded.updated_at`)
        .bind(uid, pts, pts, nowISO(), pts, pts),
      db.prepare(`INSERT INTO earn_ledger (id, user_id, delta_pts, reason, kind, claim_key, idempotency_key, balance_after, ip, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(crypto.randomUUID(), uid, pts, reason, kind, claimKey || null, idemKey || null, cur.balance + pts, ip || null, nowISO()),
    ]);
  } catch (e) {
    await refundPool();
    const msg = String(e?.message || e);
    if (/unique/i.test(msg) && /claim_key/i.test(msg)) return { ok: false, error: "already_claimed" };
    if (/unique/i.test(msg) && /idempotency/i.test(msg)) return { ok: false, error: "idempotent_replay" };
    throw e;
  }
  const after = await earnPointsBalance(db, uid);
  return { ok: true, pts, balance: after.balance };
}
// sha256Hex is defined with the email-OTP helpers below (hoisted).
// Issue a one-time earn session for the ad step. The raw token goes to
// the client; only its hash is stored.
async function handleEarnSession(request, env, auth, body) {
  const db = env.DB;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "earn")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  const kind = String(body.kind || "");
  if (!EARN_AD_KINDS.has(kind)) return apiErr(request, "invalid_request", "Unknown reward kind.", 400);
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  // Rate limit session minting so tokens can't be farmed in bulk.
  const recent = await db.prepare("SELECT COUNT(*) AS c FROM earn_sessions WHERE user_id = ? AND created_at > ?")
    .bind(auth.uid, new Date(Date.now() - 3600000).toISOString()).first();
  if (Number(recent?.c || 0) >= 40) return apiErr(request, "rate_limited", "Too many reward sessions right now. Please wait a while.", 429);
  const token = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, "");
  const now = Date.now();
  await db.prepare("INSERT INTO earn_sessions (token_hash, user_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), auth.uid, kind, new Date(now).toISOString(), new Date(now + 10 * 60000).toISOString()).run();
  // Opportunistic cleanup of expired sessions (cheap, indexed by PK scan
  // of a small table; runs only on session mint).
  await db.prepare("DELETE FROM earn_sessions WHERE expires_at < ?").bind(new Date(now - 3600000).toISOString()).run().catch(() => {});
  return json(request, {
    ok: true, sessionToken: token, kind,
    adEnabled: cfg.adEnabled, adMinSeconds: cfg.adMinSeconds,
    adSnippet: cfg.adEnabled ? cfg.adSnippet : "",
  });
}
// Consume a session token atomically. Returns { ok } or { error, detail }.
// release() un-consumes it when the claim later fails for a non-fraud
// reason (cap reached, pool empty) so the user need not re-watch.
async function consumeEarnSession(db, uid, kind, token, cfg) {
  if (!cfg.adEnabled) return { ok: true, release: async () => {} };
  if (!token || typeof token !== "string") {
    return { error: "ad_required", detail: "Please watch the short ad first, then claim your reward." };
  }
  const hash = await sha256Hex(token);
  const row = await db.prepare("SELECT * FROM earn_sessions WHERE token_hash = ?").bind(hash).first();
  if (!row || row.user_id !== uid || row.kind !== kind) {
    return { error: "ad_required", detail: "Please watch the short ad first, then claim your reward." };
  }
  if (row.used_at) return { error: "ad_required", detail: "That ad session was already used. Please watch again." };
  if (Date.now() > Date.parse(isoOf(row.expires_at))) {
    return { error: "ad_required", detail: "That ad session expired. Please watch again." };
  }
  // Anti-adblock: the ad must have verifiably RENDERED on the client
  // (heartbeat after iframe/script render + domain probe) and stayed
  // rendered for the minimum watch time. A blocked ad (adblocker /
  // private DNS) never heartbeats, so it can never complete a claim —
  // and no cap is consumed because caps are only spent at claim time.
  if (!row.rendered_at || Number(row.beats || 0) < 2) {
    return { error: "ad_blocked", detail: "Ad blocked \u2014 disable your ad blocker / private DNS to earn." };
  }
  const renderedMs = Date.now() - Date.parse(isoOf(row.rendered_at));
  if (renderedMs < cfg.adMinSeconds * 1000) {
    return { error: "too_soon", detail: "Please watch the ad fully before claiming." };
  }
  const upd = await db.prepare("UPDATE earn_sessions SET used_at = ? WHERE token_hash = ? AND used_at IS NULL")
    .bind(nowISO(), hash).run();
  if (!upd?.meta?.changes) return { error: "ad_required", detail: "That ad session was already used. Please watch again." };
  return {
    ok: true,
    release: async () => {
      await db.prepare("UPDATE earn_sessions SET used_at = NULL WHERE token_hash = ?").bind(hash).run().catch(() => {});
    },
  };
}

// Ad-render heartbeat: the client sends this only after it has verified
// the ad actually rendered (ad iframe/script present with real size +
// ad-domain reachability probe passed), then every ~2s while visible.
// First heartbeat stamps rendered_at; the claim gate measures the
// minimum watch time from there, so blocked ads never progress.
async function handleEarnSessionHeartbeat(request, env, auth, body) {
  const db = env.DB;
  const token = String(body.sessionToken || "");
  if (!token) return apiErr(request, "invalid_request", "sessionToken required.", 400);
  await ensureEarnSchema(db);
  const hash = await sha256Hex(token);
  const row = await db.prepare("SELECT * FROM earn_sessions WHERE token_hash = ?").bind(hash).first();
  if (!row || row.user_id !== auth.uid) return apiErr(request, "ad_required", "Unknown ad session.", 400);
  if (row.used_at) return apiErr(request, "ad_required", "That ad session was already used.", 400);
  if (Date.now() > Date.parse(isoOf(row.expires_at))) return apiErr(request, "ad_required", "That ad session expired. Please watch again.", 400);
  const now = nowISO();
  await db.prepare("UPDATE earn_sessions SET rendered_at = COALESCE(rendered_at, ?), last_beat_at = ?, beats = beats + 1 WHERE token_hash = ? AND used_at IS NULL")
    .bind(now, now, hash).run();
  const after = await db.prepare("SELECT rendered_at, beats FROM earn_sessions WHERE token_hash = ?").bind(hash).first();
  return json(request, { ok: true, renderedAt: after?.rendered_at ? isoOf(after.rendered_at) : now, beats: Number(after?.beats || 0) });
}

async function handleAppBonus(request, env, auth) {
  const db = env.DB;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "earn")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  const me = await getUserRow(db, auth.uid);
  if (!me) return apiErr(request, "account_not_found", "Account not found.", 404);
  if (me.status === "suspended" || me.status === "frozen") return apiErr(request, "account_restricted", "Your account is " + me.status + ". Contact support.", 400);
  if (me.app_bonus_at) return json(request, { ok: true, already: true, state: await loadState(db, auth.uid) });
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  // Install bonus is now POINTS (2000 pts = $2 at the default rate) so
  // every earn path follows the same convert-at-threshold rule.
  const pts = 2 * cfg.pointsPerUsd;
  const claimAt = nowISO();
  const claim = await db.prepare("UPDATE users SET app_bonus_at = ? WHERE id = ? AND app_bonus_at IS NULL").bind(claimAt, auth.uid).run();
  if (!claim?.meta?.changes) return json(request, { ok: true, already: true, state: await loadState(db, auth.uid) });
  const res = await creditPoints(db, {
    uid: auth.uid, pts, reason: "App install bonus", kind: "install",
    claimKey: "install:" + auth.uid, ip: clientIp(request), usePool: false, cfg,
  }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  if (!res.ok && res.error !== "already_claimed") {
    await db.prepare("UPDATE users SET app_bonus_at = NULL WHERE id = ? AND app_bonus_at = ?").bind(auth.uid, claimAt).run().catch(() => {});
    await recordServerError(db, "/v1/app-bonus/claim", "Bonus failed");
    return apiErr(request, "server_error", "Bonus failed \u2014 please try again.", 500);
  }
  await notifyServer(db, auth.uid, "earn", "\u{1F389} " + pts.toLocaleString("en-US") + " points added", "Thanks for installing the NovaWallet app — your $2 install bonus arrived as " + pts.toLocaleString("en-US") + " points. Convert points to USDT from the Earn page.", "/earn");
  return json(request, { ok: true, credited: true, points: pts, amount: 0, state: await loadState(db, auth.uid) });
}

// Earn rewards are decided ENTIRELY server-side: the client only says
// which activity it did. Legacy BDT amounts mirror the app's earn config
// (src/lib/earn.ts) and convert to points at the live rate.
// Daily tasks (2026-12-22 reform): verified against today's D1 facts,
// claimable once per task per Dhaka day, points from the daily pool.
// Targets are USDT-denominated (converted at the live rate server-side);
// the trade task counts completed trade/swap rows.
const DAILY_TASKS_SERVER = {
  send_10: { title: "Send 10 USDT today", desc: "Send at least 10 USDT to another NovaWallet user", target: 10, unit: "USDT", to: "/send" },
  trade_today: { title: "Make a trade today", desc: "Buy, sell or swap any coin", target: 1, unit: "trade", to: "/crypto" },
  deposit_today: { title: "Deposit 10 USDT today", desc: "Add money and get it approved today", target: 10, unit: "USDT", to: "/add" },
  stake_today: { title: "Stake 10 USDT today", desc: "Start a new stake of at least 10 USDT", target: 10, unit: "USDT", to: "/staking" },
};
async function dailyTaskFacts(db, uid, rate) {
  const b = dhakaDayBounds();
  const r = Number(rate) || 121;
  const [sendRow, tradeRow, depRow, stakeRow] = await Promise.all([
    db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM transactions WHERE user_id = ? AND category = 'send' AND status IN ('completed', 'held') AND created_at >= ? AND created_at < ?").bind(uid, b.start, b.end).first(),
    db.prepare("SELECT COUNT(*) AS c FROM transactions WHERE user_id = ? AND category IN ('crypto_buy', 'crypto_sell', 'swap') AND status = 'completed' AND created_at >= ? AND created_at < ?").bind(uid, b.start, b.end).first(),
    db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM transactions WHERE user_id = ? AND category = 'add_money' AND status IN ('completed', 'approved') AND created_at >= ? AND created_at < ?").bind(uid, b.start, b.end).first(),
    db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM stakes WHERE user_id = ? AND created_at >= ? AND created_at < ?").bind(uid, b.start, b.end).first(),
  ]);
  const progress = {
    send_10: Number(sendRow?.t || 0) / r,
    trade_today: Number(tradeRow?.c || 0),
    deposit_today: Number(depRow?.t || 0) / r,
    stake_today: Number(stakeRow?.t || 0) / r,
  };
  return Object.fromEntries(Object.entries(DAILY_TASKS_SERVER).map(([id, t]) => [id, {
    progress: Math.round(progress[id] * 100) / 100,
    target: t.target,
    eligible: progress[id] >= t.target,
  }]));
}
// Promo tasks: verified against D1 facts, points fixed server-side,
// claimable once each, exempt from the daily pool (marketing cost with
// a hard once-only cap per account).
const PROMO_TASKS_SERVER = {
  invite_1: { pts: 500, title: "Invite your first friend", desc: "A friend joins NovaWallet with your referral code" },
  invite_5: { pts: 1000, title: "Invite 5 friends", desc: "Five friends join with your referral code" },
  first_deposit: { pts: 500, title: "Make your first deposit", desc: "Add money and get it approved" },
  stake_50: { pts: 1000, title: "Stake $50 or more", desc: "Start a stake of at least 50 USDT" },
  kyc_verified: { pts: 500, title: "Verify your identity (KYC)", desc: "Complete KYC verification" },
  install_app: { pts: 0, title: "Install the NovaWallet app", desc: "Claimed from the Install page as 2,000 points" },
};
async function promoFacts(db, uid, rate) {
  const [refRow, depRow, stakeRow, kycRow, uRow] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS c FROM referrals r JOIN users u ON u.id = r.referred_id WHERE r.referrer_id = ? AND u.status = 'active'").bind(uid).first(),
    db.prepare("SELECT id FROM deposits WHERE user_id = ? AND status = 'approved' LIMIT 1").bind(uid).first(),
    db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM stakes WHERE user_id = ? AND status IN ('active', 'completed', 'matured')").bind(uid).first(),
    db.prepare("SELECT status FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(uid).first(),
    db.prepare("SELECT app_bonus_at FROM users WHERE id = ?").bind(uid).first(),
  ]);
  return {
    referrals: Number(refRow?.c || 0),
    hasDeposit: !!depRow,
    stakeBdt: Number(stakeRow?.t || 0),
    stakeUsdt: Number(stakeRow?.t || 0) / (Number(rate) || 121),
    kycVerified: kycRow?.status === "verified",
    installed: !!uRow?.app_bonus_at,
  };
}
const promoEligible = (id, f) => id === "invite_1" ? f.referrals >= 1
  : id === "invite_5" ? f.referrals >= 5
  : id === "first_deposit" ? f.hasDeposit
  : id === "stake_50" ? f.stakeUsdt >= 50
  : id === "kyc_verified" ? f.kycVerified
  : id === "install_app" ? f.installed
  : false;
const CHECKIN_REWARDS_SERVER = [10, 15, 20, 25, 30, 40, 50];
const WHEEL_PRIZES_SERVER = [5, 20, 2, 50, 10, 0, 15, 5];
const SCRATCH_PRIZES_SERVER = [0, 5, 10, 5, 25, 5, 50, 10];
// ---- Daily Quiz v2 (2026-12-22): one question at a time, server session --
// 10 questions (admin-changeable), 3 wrong answers = disqualified with
// no points, points awarded ONCE at the end by the server. Questions are
// generated per user per day from a curated bank + procedural templates
// (randomized numbers), seeded server-side and stored in
// earn_quiz_sessions with the answers — answers never ship to the
// client, progress/wrong-count live in D1 (refresh-safe, resumable),
// and recent question ids are excluded so repeats effectively never
// happen. One attempt per Dhaka day (UNIQUE user_id+day).
const QUIZ_BANK_SERVER = [
  { q: "What does USDT track the value of?", o: ["The US dollar", "Gold", "Bitcoin", "The euro"], a: 0, qb: "USDT কোনটির মান অনুসরণ করে?", ob: ["মার্কিন ডলার", "সোনা", "বিটকয়েন", "ইউরো"] },
  { q: "What should you never share with anyone?", o: ["Your username", "Your referral code", "Your PIN or password", "Your NovaWallet address"], a: 2, qb: "কোনটি কখনো কারো সাথে শেয়ার করা যাবে না?", ob: ["আপনার ইউজারনেম", "রেফারেল কোড", "PIN বা পাসওয়ার্ড", "NovaWallet ঠিকানা"] },
  { q: "How many paisa are in one taka?", o: ["10", "100", "50", "1000"], a: 1, qb: "এক টাকায় কত পয়সা?", ob: ["১০", "১০০", "৫০", "১০০০"] },
  { q: "What is KYC verification for?", o: ["Faster internet", "Free money", "Confirming your identity", "Changing your username"], a: 2, qb: "KYC ভেরিফিকেশন কীসের জন্য?", ob: ["দ্রুত ইন্টারনেট", "ফ্রি টাকা", "পরিচয় নিশ্চিত করা", "ইউজারনেম বদলানো"] },
  { q: "If a price goes up after you buy a coin, your holding is worth…", o: ["Less", "More", "Exactly the same", "Zero"], a: 1, qb: "কয়েন কেনার পর দাম বাড়লে আপনার হোল্ডিংয়ের মূল্য…", ob: ["কমবে", "বাড়বে", "একই থাকবে", "শূন্য হবে"] },
  { q: "What does APY mean in staking?", o: ["Annual percentage yield", "A payment year", "Account password yearly", "Automatic price yearly"], a: 0, qb: "স্টেকিংয়ে APY মানে কী?", ob: ["বার্ষিক শতকরা আয়", "পেমেন্টের বছর", "বার্ষিক পাসওয়ার্ড", "স্বয়ংক্রিয় দাম"] },
  { q: "Which of these is a stablecoin?", o: ["BTC", "ETH", "DOGE", "USDT"], a: 3, qb: "কোনটি স্টেবলকয়েন?", ob: ["BTC", "ETH", "DOGE", "USDT"] },
  { q: "What happens if you send money to a wrong address?", o: ["It always comes back", "It may be lost", "The bank refunds it", "Nothing happens"], a: 1, qb: "ভুল ঠিকানায় টাকা পাঠালে কী হয়?", ob: ["সবসময় ফিরে আসে", "হারিয়ে যেতে পারে", "ব্যাংক ফেরত দেয়", "কিছুই হয় না"] },
  { q: "A strong password should be…", o: ["Your birth date", "123456", "Long and unique", "Your phone number"], a: 2, qb: "শক্তিশালী পাসওয়ার্ড কেমন হওয়া উচিত?", ob: ["জন্মতারিখ", "123456", "লম্বা ও অনন্য", "ফোন নম্বর"] },
  { q: "What is a referral bonus?", o: ["A loan", "A reward for inviting friends", "A tax", "A withdrawal fee"], a: 1, qb: "রেফারেল বোনাস কী?", ob: ["একটি লোন", "বন্ধু আমন্ত্রণের পুরস্কার", "একটি কর", "উত্তোলন ফি"] },
  { q: "EMI on a loan is…", o: ["A monthly instalment", "An email address", "A coin", "A bonus"], a: 0, qb: "লোনের EMI কী?", ob: ["মাসিক কিস্তি", "ইমেইল ঠিকানা", "একটি কয়েন", "একটি বোনাস"] },
  { q: "Which is safest before approving a payment request from a stranger?", o: ["Pay quickly", "Share your OTP", "Verify who they are first", "Send double"], a: 2, qb: "অপরিচিতের পেমেন্ট অনুরোধ অনুমোদনের আগে সবচেয়ে নিরাপদ কোনটি?", ob: ["দ্রুত পেমেন্ট করা", "OTP শেয়ার করা", "আগে পরিচয় যাচাই করা", "দ্বিগুণ পাঠানো"] },
  { q: "Bitcoin's smallest unit is called…", o: ["Wei", "Satoshi", "Paisa", "Cent"], a: 1, qb: "বিটকয়েনের ক্ষুদ্রতম একককে বলে…", ob: ["Wei", "Satoshi", "পয়সা", "সেন্ট"] },
  { q: "What does a wallet balance of 0 mean?", o: ["Account deleted", "No money available", "Loan approved", "KYC verified"], a: 1 },
  { q: "Diversifying investments means…", o: ["Putting everything in one coin", "Spreading across different assets", "Never investing", "Borrowing to invest"], a: 1, qb: "বিনিয়োগ বৈচিত্র্যময় করা মানে…", ob: ["সব এক কয়েনে রাখা", "বিভিন্ন সম্পদে ছড়িয়ে দেওয়া", "কখনো বিনিয়োগ না করা", "ধার করে বিনিয়োগ"] },
  { q: "What should you check before a cash out?", o: ["The destination number", "The weather", "Your wallpaper", "Nothing"], a: 0, qb: "ক্যাশ আউটের আগে কী যাচাই করবেন?", ob: ["গন্তব্য নম্বর", "আবহাওয়া", "ওয়ালপেপার", "কিছুই না"] },
  { q: "Interest on a loan is…", o: ["Free money", "The cost of borrowing", "A referral reward", "A deposit bonus"], a: 1 },
  { q: "Two-factor authentication adds…", o: ["A second password check", "More fees", "A second account", "Faster prices"], a: 0, qb: "টু-ফ্যাক্টর অথেনটিকেশন যোগ করে…", ob: ["দ্বিতীয় পাসওয়ার্ড যাচাই", "বেশি ফি", "দ্বিতীয় অ্যাকাউন্ট", "দ্রুত দাম"] },
  { q: "Which coin is known as digital gold?", o: ["Ethereum", "Bitcoin", "Solana", "Ripple"], a: 1 },
  { q: "Ethereum's native coin is…", o: ["ETC", "ETH", "EGLD", "EOS"], a: 1 },
  { q: "What is a blockchain?", o: ["A shared record of transactions", "A bank branch", "A password manager", "A type of loan"], a: 0, qb: "ব্লকচেইন কী?", ob: ["লেনদেনের শেয়ার করা রেকর্ড", "ব্যাংক শাখা", "পাসওয়ার্ড ম্যানেজার", "এক ধরনের লোন"] },
  { q: "Staking usually means…", o: ["Locking coins to earn rewards", "Selling all coins", "Borrowing coins", "Deleting a wallet"], a: 0 },
  { q: "A bull market means prices are generally…", o: ["Falling", "Rising", "Frozen", "Random"], a: 1 },
  { q: "A bear market means prices are generally…", o: ["Rising", "Falling", "Doubling daily", "Stable"], a: 1 },
  { q: "What does 'swap' mean in crypto?", o: ["Exchange one coin for another", "Delete a coin", "Lock a coin forever", "Print a coin"], a: 0 },
  { q: "Which is the largest cryptocurrency by market cap?", o: ["Ethereum", "Tether", "Bitcoin", "BNB"], a: 2 },
  { q: "How many minutes are in 2.5 hours?", o: ["120", "150", "180", "90"], a: 1 },
  { q: "What is the capital of Bangladesh?", o: ["Chattogram", "Khulna", "Dhaka", "Sylhet"], a: 2, qb: "বাংলাদেশের রাজধানী কোনটি?", ob: ["চট্টগ্রাম", "খুলনা", "ঢাকা", "সিলেট"] },
  { q: "Which planet is closest to the Sun?", o: ["Venus", "Mercury", "Mars", "Earth"], a: 1 },
  { q: "Water is made of hydrogen and…", o: ["Carbon", "Oxygen", "Nitrogen", "Helium"], a: 1 },
  { q: "How many days are in a leap year?", o: ["365", "366", "364", "360"], a: 1 },
  { q: "Which organ pumps blood through the body?", o: ["Liver", "Brain", "Heart", "Lung"], a: 2 },
  { q: "What is 15% of 200?", o: ["20", "25", "30", "35"], a: 2 },
  { q: "Which gas do plants absorb?", o: ["Oxygen", "Carbon dioxide", "Nitrogen", "Hydrogen"], a: 1 },
  { q: "The currency of Japan is…", o: ["Won", "Yuan", "Yen", "Ringgit"], a: 2 },
  { q: "Which is a safe place to keep a recovery phrase?", o: ["In a screenshot", "Written offline in a safe place", "In a chat message", "On social media"], a: 1 },
  { q: "Phishing is…", o: ["A fishing game", "Fake messages that steal your data", "A staking plan", "A referral program"], a: 1, qb: "ফিশিং কী?", ob: ["মাছ ধরার খেলা", "ডেটা চুরির ভুয়া মেসেজ", "স্টেকিং প্ল্যান", "রেফারেল প্রোগ্রাম"] },
  { q: "If support asks for your OTP, you should…", o: ["Share it quickly", "Never share it", "Share half of it", "Post it publicly"], a: 1 },
  { q: "A transaction fee is…", o: ["A charge for processing a transaction", "A bonus", "A loan", "Interest you earn"], a: 0 },
  { q: "Compound interest means interest is earned on…", o: ["Principal only", "Principal plus past interest", "Fees only", "Nothing"], a: 1 },
  { q: "An emergency fund is money saved for…", o: ["Parties", "Unexpected expenses", "Crypto only", "Gifts"], a: 1 },
  { q: "Which habit helps saving money?", o: ["Spending first, saving later", "Saving a fixed part of income", "Borrowing often", "Ignoring prices"], a: 1 },
  { q: "What does 'liquidity' mean?", o: ["How easily an asset can be sold", "Water in a wallet", "A loan term", "A coin's color"], a: 0 },
  { q: "A QR code for receiving money contains…", o: ["Your password", "Your receiving address/ID", "Your PIN", "Your OTP"], a: 1 },
  { q: "Which network fee is usually paid in…", o: ["The network's native coin", "Cash", "Points only", "Nothing"], a: 0 },
  { q: "Halving in Bitcoin means the mining reward…", o: ["Doubles", "Is cut in half", "Stops forever", "Becomes free"], a: 1 },
  { q: "What is a smart contract?", o: ["Self-executing code on a blockchain", "A paper contract", "A bank loan", "A chat bot"], a: 0 },
  { q: "Which of these is NOT a cryptocurrency?", o: ["Litecoin", "Cardano", "PayPal", "Polygon"], a: 2 },
  { q: "Saving in USDT mainly protects against…", o: ["Local currency losing value", "All risk", "Fees", "Taxes"], a: 0 },
  { q: "Before investing, the most important check is…", o: ["Hype on social media", "Understanding the risk", "Copying strangers", "Borrowing maximum"], a: 1 },
  { q: "How many months have 31 days?", o: ["5", "6", "7", "8"], a: 2 },
  { q: "Which is the longest river in Bangladesh?", o: ["Padma", "Jamuna", "Meghna", "Surma"], a: 2 },
  { q: "The boiling point of water at sea level is…", o: ["90°C", "100°C", "80°C", "120°C"], a: 1 },
  { q: "Which device is used to measure temperature?", o: ["Barometer", "Thermometer", "Speedometer", "Altimeter"], a: 1 },
  { q: "What is the main function of a bank account?", o: ["Storing and moving money", "Printing money", "Mining crypto", "Setting prices"], a: 0 },
  { q: "Inflation means…", o: ["Prices generally rise over time", "Prices always fall", "Money doubles", "Fees disappear"], a: 0, qb: "মুদ্রাস্ফীতি মানে…", ob: ["সময়ের সাথে দাম সাধারণত বাড়ে", "দাম সবসময় কমে", "টাকা দ্বিগুণ হয়", "ফি উধাও হয়"] },
  { q: "A budget helps you…", o: ["Spend without limits", "Plan income and expenses", "Avoid all saving", "Get free loans"], a: 1 },
  { q: "Which is an example of passive income?", o: ["Daily wage", "Staking rewards", "Overtime pay", "A one-time gift"], a: 1 },
  { q: "What should you do if an app asks for your seed phrase?", o: ["Enter it", "Never enter it — it's a scam risk", "Share with friends", "Post it"], a: 1 },
  { q: "Market cap equals price multiplied by…", o: ["Circulating supply", "Fees", "Users", "Exchanges"], a: 0 },
  { q: "Which wallet type is connected to the internet?", o: ["Cold wallet", "Hot wallet", "Paper wallet", "Hardware wallet"], a: 1 },
];
// Procedural templates: randomized numbers make the supply effectively
// endless. Each returns { q, o, a, qb, ob } with plausible distractors.
const quizFmtN = (n) => Math.round(n * 100) / 100 % 1 === 0 ? String(Math.round(n)) : String(Math.round(n * 100) / 100);
function quizOptions(rng, correct, distractors) {
  const seen = new Set([String(correct)]);
  const opts = [String(correct)];
  for (const d of distractors) {
    const v = String(d);
    if (!seen.has(v) && opts.length < 4) { seen.add(v); opts.push(v); }
  }
  let bump = 1;
  while (opts.length < 4) { const base = parseFloat(correct); const v = isFinite(base) ? String(base + bump * 7) + (String(correct).endsWith('%') ? '%' : '') : String(correct) + ' (' + bump + ')'; if (!seen.has(v)) { seen.add(v); opts.push(v); } bump++; }
  for (let i = opts.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [opts[i], opts[j]] = [opts[j], opts[i]]; }
  return { o: opts, a: opts.indexOf(String(correct)) };
}
const QUIZ_TEMPLATES_SERVER = [
  (rng, ri) => { const a = ri(12, 480), b = ri(11, 390); const r = quizOptions(rng, a + b, [a + b + 10, a + b - 10, a + b + 100]); return { q: `What is ${a} + ${b}?`, qb: `${a} + ${b} = কত?`, ...r }; },
  (rng, ri) => { const a = ri(200, 990), b = ri(37, 190); const r = quizOptions(rng, a - b, [a - b + 10, a - b - 10, a - b + 100]); return { q: `What is ${a} − ${b}?`, qb: `${a} − ${b} = কত?`, ...r }; },
  (rng, ri) => { const a = ri(6, 29), b = ri(4, 19); const r = quizOptions(rng, a * b, [a * b + a, a * b - b, a * b + 10]); return { q: `What is ${a} × ${b}?`, qb: `${a} × ${b} = কত?`, ...r }; },
  (rng, ri) => { const b = ri(3, 24), c = ri(4, 40), a = b * c; const r = quizOptions(rng, c, [c + 2, c - 2, c + 5]); return { q: `What is ${a} ÷ ${b}?`, qb: `${a} ÷ ${b} = কত?`, ...r }; },
  (rng, ri) => { const p = [5, 10, 15, 20, 25, 30, 40, 50][ri(0, 7)], base = ri(2, 40) * 50, ans = base * p / 100; const r = quizOptions(rng, quizFmtN(ans), [quizFmtN(ans + base / 10), quizFmtN(Math.max(1, ans - base / 20)), quizFmtN(ans * 2)]); return { q: `What is ${p}% of ${base}?`, qb: `${base}-এর ${p}% কত?`, ...r }; },
  (rng, ri) => { const usdt = ri(2, 60), rate = ri(110, 135), ans = usdt * rate; const r = quizOptions(rng, ans, [ans + rate, ans - rate, ans + 100]); return { q: `At 1 USDT = ৳${rate}, how many taka is ${usdt} USDT?`, qb: `1 USDT = ৳${rate} হলে ${usdt} USDT = কত টাকা?`, ...r }; },
  (rng, ri) => { const taka = ri(2, 40) * 100, rate = [100, 110, 120, 125][ri(0, 3)], ans = taka / rate; const r = quizOptions(rng, quizFmtN(ans), [quizFmtN(ans + 2), quizFmtN(Math.max(1, ans - 2)), quizFmtN(ans * 2)]); return { q: `At 1 USDT = ৳${rate}, how many USDT is ৳${taka}?`, qb: `1 USDT = ৳${rate} হলে ৳${taka} = কত USDT?`, ...r }; },
  (rng, ri) => { const amt = ri(2, 80) * 100, fee = [1, 1.5, 2, 2.5][ri(0, 3)], ans = amt * fee / 100; const r = quizOptions(rng, quizFmtN(ans), [quizFmtN(ans * 2), quizFmtN(ans + 5), quizFmtN(Math.max(1, ans - 5))]); return { q: `A ${fee}% fee on ৳${amt} is how much?`, qb: `৳${amt}-এর উপর ${fee}% ফি কত?`, ...r }; },
  (rng, ri) => { const buy = ri(20, 200), pct = [10, 20, 25, 50][ri(0, 3)], sell = buy * (100 + pct) / 100; const r = quizOptions(rng, pct + "%", [(pct + 10) + "%", Math.max(5, pct - 5) + "%", (pct * 2) + "%"]); return { q: `You buy at ৳${buy} and sell at ৳${quizFmtN(sell)}. Your profit is…`, qb: `৳${buy}-তে কিনে ৳${quizFmtN(sell)}-তে বেচলে লাভ…`, ...r }; },
  (rng, ri) => { const p = ri(5, 50) * 100, ratePct = [5, 8, 10, 12, 16][ri(0, 4)], ans = p * ratePct / 100; const r = quizOptions(rng, quizFmtN(ans), [quizFmtN(ans * 2), quizFmtN(ans + 50), quizFmtN(Math.max(10, ans - 50))]); return { q: `Staking ৳${p} at ${ratePct}% APY earns about how much in one year?`, qb: `${ratePct}% APY-তে ৳${p} স্টেক করলে এক বছরে প্রায় কত আয় হবে?`, ...r }; },
  (rng, ri) => { const price = ri(4, 60) * 50, disc = [10, 20, 25, 40, 50][ri(0, 4)], ans = price * (100 - disc) / 100; const r = quizOptions(rng, quizFmtN(ans), [quizFmtN(price - disc), quizFmtN(ans + 50), quizFmtN(price * disc / 100)]); return { q: `An item costs ৳${price} with ${disc}% discount. You pay…`, qb: `৳${price} দামের জিনিসে ${disc}% ছাড় পেলে দিতে হবে…`, ...r }; },
  (rng, ri) => { const start = ri(2, 30), step = ri(3, 15); const seq = [0, 1, 2, 3].map((i) => start + step * i); const r = quizOptions(rng, start + step * 4, [start + step * 4 + step, start + step * 4 - 1, start + step * 5]); return { q: `What comes next: ${seq.join(", ")}, ?`, qb: `পরের সংখ্যাটি কী: ${seq.join(", ")}, ?`, ...r }; },
  (rng, ri) => { const n = ri(4, 30); const r = quizOptions(rng, n * n, [n * n + n, n * n - n, (n + 1) * (n + 1)]); return { q: `What is ${n} squared (${n}²)?`, qb: `${n}-এর বর্গ (${n}²) কত?`, ...r }; },
  (rng, ri) => { const days = ri(2, 12), ans = days * 24; const r = quizOptions(rng, ans, [ans + 24, ans - 24, ans + 12]); return { q: `How many hours are in ${days} days?`, qb: `${days} দিনে কত ঘণ্টা?`, ...r }; },
  (rng, ri) => { const weeks = ri(2, 20), ans = weeks * 7; const r = quizOptions(rng, ans, [ans + 7, ans - 7, ans + 10]); return { q: `How many days are in ${weeks} weeks?`, qb: `${weeks} সপ্তাহে কত দিন?`, ...r }; },
  (rng, ri) => { const a = ri(30, 900), b = a + ri(5, 200), c = a - ri(5, 25); const opts = [a, b, c, a + 1]; for (let i = 3; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [opts[i], opts[j]] = [opts[j], opts[i]]; } return { q: `Which number is the largest?`, qb: `সবচেয়ে বড় সংখ্যা কোনটি?`, o: opts.map(String), a: opts.indexOf(b) }; },
  (rng, ri) => { const pts = ri(2, 20) * 500, ans = pts / 1000; const r = quizOptions(rng, quizFmtN(ans), [quizFmtN(ans * 2), quizFmtN(ans + 1), quizFmtN(Math.max(0.5, ans / 2))]); return { q: `At 1000 points = 1 USDT, ${pts} points equals how many USDT?`, qb: `1000 পয়েন্ট = 1 USDT হলে ${pts} পয়েন্ট = কত USDT?`, ...r }; },
  (rng, ri) => { const loan = ri(2, 30) * 1000, months = [6, 10, 12][ri(0, 2)], ans = loan / months; const r = quizOptions(rng, quizFmtN(ans), [quizFmtN(ans + 100), quizFmtN(Math.max(100, ans - 100)), quizFmtN(ans * 2)]); return { q: `A ৳${loan} loan repaid equally over ${months} months (no interest) means a monthly payment of…`, qb: `সুদ ছাড়া ৳${loan} লোন ${months} মাসে সমান কিস্তিতে শোধ করলে মাসিক কিস্তি…`, ...r }; },
  (rng, ri) => { const a = ri(15, 95), b = ri(15, 95), ans = a + b; const r = quizOptions(rng, ans, [ans + 10, ans - 10, ans + 1]); return { q: `What is ${a}% + ${b}%?`, qb: `${a}% + ${b}% = কত?`, ...r }; },
  (rng, ri) => { const half = ri(6, 90) * 2, ans = half / 2; const r = quizOptions(rng, ans, [ans + 5, ans - 5, half]); return { q: `What is half of ${half}?`, qb: `${half}-এর অর্ধেক কত?`, ...r }; },
];
// Seeded PRNG (mulberry32) — seed is generated server-side per session
// and stored, so a session's questions are reproducible for audit but
// unpredictable to the client.
function quizRng(seedStr) {
  let h = 2166136261;
  for (const ch of String(seedStr)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  let t = h >>> 0;
  return () => { t += 0x6D2B79F5; let r = Math.imul(t ^ (t >>> 15), 1 | t); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296; };
}
function generateQuizQuestions(seed, total, lang, excludeIds) {
  const rng = quizRng(seed);
  const ri = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
  const shuffle = (arr) => { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; };
  const bankIdx = shuffle(QUIZ_BANK_SERVER.map((_, i) => i)).filter((i) => !excludeIds.has("bank:" + i));
  const tplIdx = shuffle(QUIZ_TEMPLATES_SERVER.map((_, i) => i));
  const out = [];
  const usedText = new Set();
  const bankTarget = Math.ceil(total / 2);
  for (const i of bankIdx) {
    if (out.length >= bankTarget) break;
    const item = QUIZ_BANK_SERVER[i];
    const q = lang === "bn" && item.qb ? item.qb : item.q;
    const baseOpts = lang === "bn" && item.ob ? item.ob : item.o;
    const order = shuffle(baseOpts.map((_, k) => k));
    out.push({ id: "bank:" + i, q, options: order.map((k) => baseOpts[k]), a: order.indexOf(item.a) });
    usedText.add(q);
  }
  let guard = 0;
  while (out.length < total && guard++ < 200) {
    const ti = tplIdx[out.length % tplIdx.length];
    const gen = QUIZ_TEMPLATES_SERVER[ti](rng, ri);
    const q = lang === "bn" && gen.qb ? gen.qb : gen.q;
    const id = "tpl:" + ti + ":" + q;
    if (usedText.has(q) || excludeIds.has(id)) continue;
    const order = shuffle(gen.o.map((_, k) => k));
    out.push({ id, q, options: order.map((k) => gen.o[k]), a: order.indexOf(gen.a) });
    usedText.add(q);
  }
  // Bank exhausted by exclusions (very long history): top up procedurally.
  guard = 0;
  while (out.length < total && guard++ < 200) {
    const ti = ri(0, QUIZ_TEMPLATES_SERVER.length - 1);
    const gen = QUIZ_TEMPLATES_SERVER[ti](rng, ri);
    const q = lang === "bn" && gen.qb ? gen.qb : gen.q;
    if (usedText.has(q)) continue;
    const order = shuffle(gen.o.map((_, k) => k));
    out.push({ id: "tpl:" + ti + ":" + q, q, options: order.map((k) => gen.o[k]), a: order.indexOf(gen.a) });
    usedText.add(q);
  }
  return shuffle(out).slice(0, total);
}
const quizPublicState = (row, cfg) => {
  const questions = JSON.parse(row.questions);
  const total = questions.length;
  const cur = row.status === "active" && row.idx < total ? questions[row.idx] : null;
  return {
    quizId: row.id, day: row.day, status: row.status,
    idx: row.idx, total, correct: row.correct, wrong: row.wrong,
    maxWrong: cfg.quizMaxWrong, perCorrectBdt: cfg.quizPerCorrectBdt,
    points: row.points == null ? null : Number(row.points),
    question: cur ? { q: cur.q, options: cur.options } : null,
  };
};
async function quizTodayRow(db, uid) {
  return db.prepare("SELECT * FROM earn_quiz_sessions WHERE user_id = ? AND day = ?").bind(uid, dhakaDayBounds().day).first();
}
async function handleEarnQuiz(request, env, auth) {
  const db = env.DB;
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  const row = await quizTodayRow(db, auth.uid);
  if (row) return json(request, { ok: true, quiz: quizPublicState(row, cfg) });
  // Legacy/ledger guard: a quiz claim already recorded today (pre-v2
  // flow or a finished session whose row was cleaned) still counts.
  const b = dhakaDayBounds();
  const led = await db.prepare("SELECT id FROM earn_ledger WHERE user_id = ? AND kind = 'quiz' AND created_at >= ? AND created_at < ? LIMIT 1").bind(auth.uid, b.start, b.end).first();
  if (led) return json(request, { ok: true, quiz: { status: "done", total: cfg.quizQuestions, idx: cfg.quizQuestions, correct: 0, wrong: 0, maxWrong: cfg.quizMaxWrong, perCorrectBdt: cfg.quizPerCorrectBdt, points: null, question: null } });
  return json(request, { ok: true, quiz: { status: "ready", total: cfg.quizQuestions, idx: 0, correct: 0, wrong: 0, maxWrong: cfg.quizMaxWrong, perCorrectBdt: cfg.quizPerCorrectBdt, points: null, question: null } });
}
// Start today's quiz. Ad step first (like scratch): the one-time earn
// session token is consumed here when ads are enabled. Resuming an
// already-started session needs no new ad.
async function handleEarnQuizStart(request, env, auth, body) {
  const db = env.DB;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "earn")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  const sge = await statusGate(db, auth.uid, { moneyIn: true });
  if (sge) return apiErr(request, "account_restricted", sge, 400);
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  const existing = await quizTodayRow(db, auth.uid);
  if (existing) return json(request, { ok: true, quiz: quizPublicState(existing, cfg) });
  const b = dhakaDayBounds();
  const led = await db.prepare("SELECT id FROM earn_ledger WHERE user_id = ? AND kind = 'quiz' AND created_at >= ? AND created_at < ? LIMIT 1").bind(auth.uid, b.start, b.end).first();
  if (led) return apiErr(request, "already_claimed", "You already played the quiz today — come back tomorrow.", 400);
  const session = await consumeEarnSession(db, auth.uid, "quiz", body.sessionToken, cfg);
  if (!session.ok) return apiErr(request, session.error, session.detail, 400);
  const lang = body.lang === "bn" ? "bn" : "en";
  // Exclude questions this user saw in their last 10 sessions.
  const recent = await db.prepare("SELECT questions FROM earn_quiz_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 10").bind(auth.uid).all();
  const exclude = new Set();
  for (const r of recent.results) {
    try { for (const q of JSON.parse(r.questions)) if (q.id) exclude.add(q.id); } catch { /* ignore */ }
  }
  const seed = crypto.randomUUID() + ":" + auth.uid + ":" + b.day;
  const questions = generateQuizQuestions(seed, cfg.quizQuestions, lang, exclude);
  const id = crypto.randomUUID();
  const now = nowISO();
  const ins = await db.prepare(
    "INSERT OR IGNORE INTO earn_quiz_sessions (id, user_id, day, seed, lang, questions, idx, correct, wrong, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 'active', ?, ?, ?)"
  ).bind(id, auth.uid, b.day, seed, lang, JSON.stringify(questions), now, now, b.end).run();
  if (!ins?.meta?.changes) {
    const again = await quizTodayRow(db, auth.uid);
    if (again) return json(request, { ok: true, quiz: quizPublicState(again, cfg) });
    await session.release();
    await recordServerError(db, "/v1/earn/quiz/start", "Could not start the quiz");
    return apiErr(request, "server_error", "Could not start the quiz — please try again.", 500);
  }
  const row = await quizTodayRow(db, auth.uid);
  return json(request, { ok: true, quiz: quizPublicState(row, cfg) });
}
// Award a finished quiz exactly once (claim_key quiz:uid:day). Pool /
// reduced-rate / IP-cap rules match the old claim path. Returns
// { ok, points } or { ok:false, error, detail } — pool exhaustion keeps
// the session claimable later instead of eating the reward.
async function awardQuiz(db, request, auth, row, cfg) {
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  const elig = await earnEligibility(db, auth.uid);
  let pts = bdtToPts(row.correct * cfg.quizPerCorrectBdt, cfg, rate);
  const reduced = !elig.full;
  if (reduced && pts > 0) pts = Math.max(1, Math.floor(pts * cfg.reducedRatePct / 100));
  const ip = clientIp(request);
  const b = dhakaDayBounds();
  if (auth.role !== "admin" && ip && cfg.ipDailyPtsCap > 0 && pts > 0) {
    const ipRow = await db.prepare("SELECT COALESCE(SUM(delta_pts), 0) AS t FROM earn_ledger WHERE ip = ? AND delta_pts > 0 AND created_at >= ? AND created_at < ?").bind(ip, b.start, b.end).first();
    if (Number(ipRow?.t || 0) + pts > cfg.ipDailyPtsCap) return { ok: false, error: "rate_limited", detail: "Daily reward limit reached for this connection. Please try again tomorrow." };
  }
  const res = await creditPoints(db, {
    uid: auth.uid, pts,
    reason: "Daily quiz reward (" + row.correct + "/" + JSON.parse(row.questions).length + " correct)",
    kind: "quiz", claimKey: "quiz:" + auth.uid + ":" + row.day,
    ip, usePool: true, cfg, rate,
  }).catch((e) => ({ ok: false, error: "server_error", detail: serverErr(e, "Quiz reward failed — please try again.") }));
  if (!res.ok) {
    if (res.error === "already_claimed") {
      const led = await db.prepare("SELECT delta_pts FROM earn_ledger WHERE claim_key = ?").bind("quiz:" + auth.uid + ":" + row.day).first();
      return { ok: true, points: Number(led?.delta_pts || 0), reducedRate: reduced };
    }
    if (res.error === "pool_exhausted") return { ok: false, error: "pool_exhausted", detail: "Today's reward pool is finished — your quiz points stay claimable, please try claiming again later." };
    return { ok: false, error: res.error, detail: res.detail || "Quiz reward failed — please try again." };
  }
  return { ok: true, points: res.pts, reducedRate: reduced };
}
async function finishQuizRow(db, row, status, points) {
  await db.prepare("UPDATE earn_quiz_sessions SET status = ?, points = ?, updated_at = ? WHERE id = ?")
    .bind(status, points == null ? null : points, nowISO(), row.id).run();
  return { ...row, status, points };
}
// Answer the current question. Server tracks idx/correct/wrong; the
// guarded UPDATE (WHERE idx = ?) makes double-submits harmless.
async function handleEarnQuizAnswer(request, env, auth, body) {
  const db = env.DB;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "earn")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  const row = await quizTodayRow(db, auth.uid);
  if (!row || row.id !== String(body.quizId || "")) return apiErr(request, "invalid_request", "Quiz session not found — please refresh.", 400);
  if (row.status !== "active") return json(request, { ok: true, quiz: quizPublicState(row, cfg) });
  if (Date.now() > Date.parse(isoOf(row.expires_at))) {
    const done = await finishQuizRow(db, row, "expired", 0);
    return json(request, { ok: true, quiz: quizPublicState(done, cfg) });
  }
  // Anti-bot pace sanity only (250ms): feedback + network already pace
  // humans; 700ms here made fast tappers hit a visible error/lag.
  if (Date.now() - Date.parse(isoOf(row.updated_at)) < 250 && row.idx > 0) {
    return apiErr(request, "too_soon", "Please take a moment to read the question.", 400);
  }
  const questions = JSON.parse(row.questions);
  const cur = questions[row.idx];
  if (!cur) return json(request, { ok: true, quiz: quizPublicState(row, cfg) });
  const answer = Number(body.answer);
  if (!Number.isInteger(answer) || answer < 0 || answer >= cur.options.length) {
    return apiErr(request, "invalid_request", "Please choose an answer.", 400);
  }
  const wasCorrect = answer === cur.a;
  const correct = row.correct + (wasCorrect ? 1 : 0);
  const wrong = row.wrong + (wasCorrect ? 0 : 1);
  const idx = row.idx + 1;
  const upd = await db.prepare(
    "UPDATE earn_quiz_sessions SET idx = ?, correct = ?, wrong = ?, updated_at = ? WHERE id = ? AND idx = ? AND status = 'active'"
  ).bind(idx, correct, wrong, nowISO(), row.id, row.idx).run();
  if (!upd?.meta?.changes) {
    const again = await quizTodayRow(db, auth.uid);
    return json(request, { ok: true, quiz: quizPublicState(again, cfg) });
  }
  let next = { ...row, idx, correct, wrong };
  let award = null;
  if (wrong >= cfg.quizMaxWrong) {
    // Disqualified: record the attempt (0 pts) so today is consumed.
    await creditPoints(db, {
      uid: auth.uid, pts: 0,
      reason: "Daily quiz disqualified (" + wrong + " wrong answers)",
      kind: "quiz", claimKey: "quiz:" + auth.uid + ":" + row.day,
      ip: clientIp(request), usePool: false, cfg,
    }).catch(() => null);
    next = await finishQuizRow(db, next, "disqualified", 0);
  } else if (idx >= questions.length) {
    award = await awardQuiz(db, request, auth, next, cfg);
    if (award.ok) next = await finishQuizRow(db, next, "done", award.points);
    else next = await finishQuizRow(db, next, "awaiting_claim", null);
  }
  // Full state only when the quiz ended (points/earn changed). On a
  // mid-quiz answer it was pure latency on slow networks — the client
  // only needs the verdict + next question.
  const finished = next.status !== "active";
  const state = finished ? await loadState(db, auth.uid, true) : null;
  return json(request, {
    ok: true, wasCorrect, correctAnswer: cur.a,
    points: award?.ok ? award.points : undefined,
    reducedRate: award?.reducedRate,
    awardError: award && !award.ok ? award.detail : undefined,
    quiz: quizPublicState(next, cfg), earn: state?.earn, state: state || undefined,
  });
}
// Retry claiming a finished quiz whose award was blocked (pool/IP cap).
async function handleEarnQuizClaim(request, env, auth, body) {
  const db = env.DB;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  const row = await quizTodayRow(db, auth.uid);
  if (!row || row.id !== String(body.quizId || "")) return apiErr(request, "invalid_request", "Quiz session not found — please refresh.", 400);
  if (row.status === "done") {
    const state = await loadState(db, auth.uid, true);
    return json(request, { ok: true, points: Number(row.points || 0), quiz: quizPublicState(row, cfg), earn: state?.earn, state });
  }
  if (row.status !== "awaiting_claim") return apiErr(request, "invalid_request", "This quiz has no pending reward.", 400);
  const award = await awardQuiz(db, request, auth, row, cfg);
  if (!award.ok) return apiErr(request, award.error, award.detail, 400);
  const next = await finishQuizRow(db, row, "done", award.points);
  const state = await loadState(db, auth.uid, true);
  return json(request, { ok: true, points: award.points, reducedRate: award.reducedRate, quiz: quizPublicState(next, cfg), earn: state?.earn, state });
}

// Dhaka ISO-week helpers for the lucky draw. Week key = Monday's date
// (Dhaka), which is unambiguous and sorts chronologically.
function dhakaWeek(offsetWeeks = 0) {
  const b = dhakaDayBounds();
  const d = new Date(b.day + "T12:00:00Z");
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - dow + offsetWeeks * 7);
  const monday = d.toISOString().slice(0, 10);
  const start = new Date(monday + "T00:00:00+06:00").toISOString();
  return { key: monday, start, end: new Date(Date.parse(start) + 7 * 86400e3).toISOString() };
}
// Server-authoritative earn state for state.earn: counters from the
// points ledger (+ legacy earn transactions for pre-overhaul history),
// points balance, pool status, gating, promo tasks and draw info.
async function loadEarnState(db, uid) {
  const b = dhakaDayBounds();
  const empty = { day: b.day, streak: 0, checkinStreak: 0, lastCheckin: "", checkedInToday: false, adsToday: 0, spinsToday: 0, scratchesToday: 0, tasksDone: [], completedTaskIds: [], quizDay: "", quizPlayedToday: false, points: 0, pointsTotalEarned: 0, pointsTotalConverted: 0 };
  // Points balance is fetched FIRST and on its own: a failure in any
  // secondary slice (pool/draw/facts) must never zero the balance or
  // resurrect claimed tasks on refresh (owner bug 2026-12-22).
  let pts = { balance: 0, totalEarned: 0, totalConverted: 0 };
  try { await ensureEarnSchema(db); } catch { /* ensure never blocks the balance read */ }
  try { pts = await earnPointsBalance(db, uid); } catch (e) { try { console.error("earn balance", String(e?.message || e)); } catch { /* ignore */ } }
  try {
    const cfg = await getEarnCfg(db);
    const settings = await getSettings(db);
    const rate = settings.bdtPerUsd;
    const settled = await Promise.allSettled([
      db.prepare("SELECT kind, claim_key, created_at FROM earn_ledger WHERE user_id = ? AND delta_pts >= 0 AND (created_at >= ? OR kind IN ('checkin', 'promo')) ORDER BY created_at DESC LIMIT 1000").bind(uid, b.start).all(),
      db.prepare("SELECT note, title, created_at FROM transactions WHERE user_id = ? AND category = 'earn' AND note = 'earn:checkin' ORDER BY created_at DESC LIMIT 1000").bind(uid).all(),
      ensureEarnPool(db, cfg, rate),
      earnEligibility(db, uid),
      promoFacts(db, uid, rate),
      db.prepare("SELECT * FROM earn_draws ORDER BY week_key DESC LIMIT 1").bind().first(),
      db.prepare("SELECT claim_key FROM earn_ledger WHERE user_id = ? AND kind = 'promo'").bind(uid).all(),
      db.prepare("SELECT delta_pts, reason, kind, created_at FROM earn_ledger WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10").bind(uid).all(),
      dailyTaskFacts(db, uid, rate),
    ]);
    const pick = (i, fb) => settled[i].status === "fulfilled" ? settled[i].value : fb;
    const ledgerRows = pick(0, { results: [] }), legacyRows = pick(1, { results: [] });
    const pool = pick(2, { budget_pts: 0, spent_pts: 0 });
    const elig = pick(3, { full: false, hasDeposit: false, level: 1 });
    const facts = pick(4, { referrals: 0, hasDeposit: false, stakeUsdt: 0, kycVerified: false, installed: false });
    const drawRow = pick(5, null), promoRows = pick(6, { results: [] });
    const recentRows = pick(7, { results: [] }), dailyFacts = pick(8, {});
    const dayOf = (r) => new Date(Date.parse(isoOf(r.created_at)) + 6 * 3600e3).toISOString().slice(0, 10);
    const checkinDays = new Set();
    const dailyClaimed = new Set();
    let adsToday = 0, spinsToday = 0, scratchesToday = 0, quizPlayedToday = false;
    for (const r of ledgerRows.results) {
      const d = dayOf(r);
      if (r.kind === "checkin") checkinDays.add(d);
      else if (d === b.day && r.kind === "daily" && r.claim_key) dailyClaimed.add(String(r.claim_key).split(":")[3] || "");
      else if (d === b.day && r.kind === "ad") adsToday++;
      else if (d === b.day && r.kind === "spin") spinsToday++;
      else if (d === b.day && r.kind === "scratch") scratchesToday++;
      else if (d === b.day && r.kind === "quiz") quizPlayedToday = true;
    }
    for (const r of legacyRows.results) {
      if (r.note === "earn:checkin") checkinDays.add(dayOf(r));
    }
    const checkedInToday = checkinDays.has(b.day);
    const yesterday = dhakaDayBounds(-1).day;
    let streak = 0;
    if (checkedInToday || checkinDays.has(yesterday)) {
      let offset = checkedInToday ? 0 : -1;
      while (checkinDays.has(dhakaDayBounds(offset).day)) { streak++; offset--; }
    }
    const sortedCheckins = [...checkinDays].sort();
    const tasksDone = [...dailyClaimed].filter(Boolean);
    const promoDone = new Set(promoRows.results.map((r) => String(r.claim_key || "").split(":")[2] || ""));
    const week = dhakaWeek(0);
    const weekCheckins = [...checkinDays].filter((d) => d >= week.key).length;
    let lastWinner = null;
    if (drawRow?.winner_id) {
      const w = await db.prepare("SELECT u.username AS username, p.full_name AS name FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.id = ?").bind(drawRow.winner_id).first();
      lastWinner = { name: w?.name || w?.username || "A NovaWallet user", prizePts: Number(drawRow.prize_pts), weekKey: drawRow.week_key, drawnAt: isoOf(drawRow.drawn_at) };
    }
    return {
      day: b.day, streak, checkinStreak: streak,
      lastCheckin: sortedCheckins.length ? sortedCheckins[sortedCheckins.length - 1] : "",
      checkedInToday, adsToday, spinsToday, scratchesToday,
      tasksDone, completedTaskIds: tasksDone,
      quizDay: quizPlayedToday ? b.day : "", quizPlayedToday,
      points: pts.balance, pointsTotalEarned: pts.totalEarned, pointsTotalConverted: pts.totalConverted,
      pointsPerUsd: cfg.pointsPerUsd, minConvertPts: cfg.minConvertPts,
      fullRate: elig.full, hasDeposit: elig.hasDeposit, level: elig.level,
      reducedRatePct: cfg.reducedRatePct, convertRequiresDeposit: cfg.convertRequiresDeposit,
      canConvert: pts.balance >= cfg.minConvertPts && (!cfg.convertRequiresDeposit || elig.full),
      pool: {
        budgetPts: Number(pool.budget_pts), spentPts: Number(pool.spent_pts),
        remainingPts: Math.max(0, Number(pool.budget_pts) - Number(pool.spent_pts)),
        exhausted: Number(pool.spent_pts) >= Number(pool.budget_pts),
      },
      ad: { enabled: cfg.adEnabled, minSeconds: cfg.adMinSeconds, hasSnippet: !!cfg.adSnippet },
      promoTasks: Object.entries(PROMO_TASKS_SERVER).map(([id, t]) => ({
        id, title: t.title, desc: t.desc, pts: id === "install_app" ? 2 * cfg.pointsPerUsd : t.pts,
        eligible: promoEligible(id, facts), claimed: id === "install_app" ? facts.installed : promoDone.has(id),
      })),
      dailyTasks: Object.entries(DAILY_TASKS_SERVER).map(([id, t]) => ({
        id, title: t.title, desc: t.desc, pts: cfg.dailyTaskPts, to: t.to,
        progress: dailyFacts[id]?.progress ?? 0, target: t.target, unit: t.unit,
        eligible: !!dailyFacts[id]?.eligible, claimed: dailyClaimed.has(id),
      })),
      adTasks: {
        perDay: cfg.adTasksPerDay, rewardPts: cfg.adTaskPts,
        doneToday: adsToday, left: Math.max(0, cfg.adTasksPerDay - adsToday),
      },
      draw: {
        prizePts: cfg.drawPrizePts, minDays: cfg.drawMinDays,
        weekCheckins, eligible: weekCheckins >= cfg.drawMinDays,
        checkinDays: [...checkinDays].filter((d) => d >= week.key).sort(),
        weekStart: week.key,
        nextDrawAt: week.end, lastWinner,
      },
      recentLedger: recentRows.results.map((r) => ({ deltaPts: Number(r.delta_pts), reason: r.reason, kind: r.kind, createdAt: isoOf(r.created_at) })),
    };
  } catch { return { ...empty, points: pts.balance, pointsTotalEarned: pts.totalEarned, pointsTotalConverted: pts.totalConverted }; }
}

async function handleEarnClaim(request, env, auth, body) {
  const db = env.DB;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "earn")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  const sge = await statusGate(db, auth.uid, { moneyIn: true });
  if (sge) return apiErr(request, "account_restricted", sge, 400);
  const kind = String(body.kind || "");
  const cap = EARN_CAPS[kind];
  if (!cap) return apiErr(request, "invalid_request", "Unknown reward kind.", 400);
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  const ip = clientIp(request);
  // IP velocity: >20 earn claims/hour from one IP across all accounts
  // looks like a farm, not a family. Ledger-based (points era).
  if (auth.role !== "admin" && ip) {
    try {
      const recent = await db.prepare("SELECT COUNT(*) AS c FROM earn_ledger WHERE ip = ? AND delta_pts >= 0 AND created_at > ?")
        .bind(ip, new Date(Date.now() - 3600000).toISOString()).first();
      if (Number(recent?.c || 0) >= 20) return apiErr(request, "rate_limited", "Too many reward claims from this connection right now. Please wait a while and try again.", 429);
    } catch { /* velocity check never blocks on its own failure */ }
  }
  const b = dhakaDayBounds();
  const elig = await earnEligibility(db, auth.uid);
  let bdtAmount = 0, fixedPts = null, title = "Earn reward";
  const extra = {};
  let claimKey = null;
  const todayCount = async (k) => {
    const r = await db.prepare("SELECT COUNT(*) AS c FROM earn_ledger WHERE user_id = ? AND kind = ? AND created_at >= ? AND created_at < ?")
      .bind(auth.uid, k, b.start, b.end).first();
    return Number(r?.c || 0);
  };
  if (kind === "checkin") {
    const rows = await db.prepare("SELECT created_at FROM earn_ledger WHERE user_id = ? AND kind = 'checkin' ORDER BY created_at DESC LIMIT 60").bind(auth.uid).all();
    const legacy = await db.prepare("SELECT created_at FROM transactions WHERE user_id = ? AND category = 'earn' AND note = 'earn:checkin' ORDER BY created_at DESC LIMIT 60").bind(auth.uid).all();
    const days = new Set([...rows.results, ...legacy.results].map((r) => new Date(Date.parse(isoOf(r.created_at)) + 6 * 3600e3).toISOString().slice(0, 10)));
    if (days.has(b.day)) return apiErr(request, "already_claimed", "Already claimed today \u2014 come back tomorrow.", 400);
    let streak = 1;
    for (let i = 1; i <= 59; i++) {
      if (days.has(dhakaDayBounds(-i).day)) streak++;
      else break;
    }
    bdtAmount = CHECKIN_REWARDS_SERVER[(streak - 1) % CHECKIN_REWARDS_SERVER.length];
    title = "Daily check-in reward (day " + streak + ")";
    extra.streak = streak;
    extra.streakBonusPts = Math.min(cfg.streakBonusCap, cfg.streakBonusPerDay * (streak - 1));
    claimKey = "checkin:" + auth.uid + ":" + b.day;
  } else if (kind === "ad") {
    const lastAd = await db.prepare("SELECT MAX(created_at) AS last FROM earn_ledger WHERE user_id = ? AND kind = 'ad'").bind(auth.uid).first();
    if (lastAd?.last && Date.now() - Date.parse(isoOf(lastAd.last)) < 8000) return apiErr(request, "too_soon", "Please watch the ad fully before claiming again.", 400);
    fixedPts = cfg.adTaskPts;
    title = "Ad task reward";
  } else if (kind === "spin") {
    const index = cryptoRandInt(WHEEL_PRIZES_SERVER.length);
    bdtAmount = WHEEL_PRIZES_SERVER[index];
    title = "Spin Wheel reward";
    extra.index = index;
  } else if (kind === "scratch") {
    bdtAmount = SCRATCH_PRIZES_SERVER[cryptoRandInt(SCRATCH_PRIZES_SERVER.length)];
    title = "Scratch card reward";
  } else if (kind === "quiz") {
    // Quiz v2 has its own server session flow (start/answer/claim).
    return apiErr(request, "invalid_request", "Please play the quiz from the Quiz page.", 400);
  } else if (kind === "daily") {
    const taskId = String(body.taskId || "");
    const task = DAILY_TASKS_SERVER[taskId];
    if (!task) return apiErr(request, "invalid_request", "Unknown task.", 400);
    const facts = await dailyTaskFacts(db, auth.uid, rate);
    if (!facts[taskId]?.eligible) {
      return apiErr(request, "task_locked", "This daily task is not complete yet \u2014 finish it first, then claim.", 400);
    }
    fixedPts = cfg.dailyTaskPts;
    title = "Daily task: " + task.title;
    claimKey = "daily:" + auth.uid + ":" + b.day + ":" + taskId;
  } else if (kind === "promo") {
    const taskId = String(body.taskId || "");
    const task = PROMO_TASKS_SERVER[taskId];
    if (!task || taskId === "install_app") return apiErr(request, "invalid_request", "Unknown task.", 400);
    const facts = await promoFacts(db, auth.uid, rate);
    if (!promoEligible(taskId, facts)) {
      return apiErr(request, "task_locked", "This task is not complete yet \u2014 finish it first, then claim.", 400);
    }
    fixedPts = task.pts;
    title = "Promo task: " + task.title;
    claimKey = "promo:" + auth.uid + ":" + taskId;
  }
  // Daily cap via claim slots: slot N is unique, so parallel claims
  // cannot both take the same slot and the cap cannot be exceeded.
  if (!claimKey) {
    const used = await todayCount(kind);
    const perDay = kind === "ad" ? cfg.adTasksPerDay : cap.perDay;
    if (used >= perDay) return apiErr(request, "daily_limit", "Daily limit reached for this reward.", 400);
    claimKey = kind + ":" + auth.uid + ":" + b.day + ":" + (used + 1);
  } else if (kind === "daily" || kind === "promo") {
    const used = await todayCount(kind);
    if (used >= cap.perDay) return apiErr(request, "daily_limit", "Daily limit reached for this reward.", 400);
  }
  // Points: promo tasks pay fixed points at full rate for everyone (they
  // ARE the activity we want); daily kinds pay full rate only to
  // depositors / Level 2+, reduced rate otherwise.
  let pts = fixedPts != null ? fixedPts : bdtToPts(bdtAmount, cfg, rate) + (extra.streakBonusPts || 0);
  const reduced = kind !== "promo" && !elig.full;
  if (reduced && pts > 0) pts = Math.max(1, Math.floor(pts * cfg.reducedRatePct / 100));
  extra.reducedRate = reduced;
  extra.fullRate = elig.full;
  // Per-IP daily points cap (multi-account farm brake).
  if (auth.role !== "admin" && ip && cfg.ipDailyPtsCap > 0 && pts > 0) {
    const ipRow = await db.prepare("SELECT COALESCE(SUM(delta_pts), 0) AS t FROM earn_ledger WHERE ip = ? AND delta_pts > 0 AND created_at >= ? AND created_at < ?")
      .bind(ip, b.start, b.end).first();
    if (Number(ipRow?.t || 0) + pts > cfg.ipDailyPtsCap) {
      return apiErr(request, "rate_limited", "Daily reward limit reached for this connection. Please try again tomorrow.", 429);
    }
  }
  // Ad session gate (check-in/quiz/scratch/ad) when ads are enabled.
  let session = { ok: true, release: async () => {} };
  if (EARN_AD_KINDS.has(kind)) {
    session = await consumeEarnSession(db, auth.uid, kind, body.sessionToken, cfg);
    if (!session.ok) return apiErr(request, session.error, session.detail, 400);
  }
  const res = await creditPoints(db, {
    uid: auth.uid, pts, reason: title, kind, claimKey,
    idemKey: idemKeyOf(body), ip, usePool: kind !== "promo", cfg, rate,
  }).catch((e) => ({ ok: false, error: "server_error", detail: serverErr(e, "Claim failed \u2014 please try again.") }));
  if (!res.ok) {
    await session.release();
    if (res.error === "pool_exhausted") {
      return apiErr(request, "pool_exhausted", "Today's reward pool is finished \u2014 rewards refill tomorrow. Thank you for understanding.", 400);
    }
    if (res.error === "already_claimed") {
      return apiErr(request, kind === "daily" || kind === "promo" ? "already_claimed" : "daily_limit",
        kind === "daily" || kind === "promo" ? "Task already completed." : "Daily limit reached for this reward.", 400);
    }
    if (res.error === "idempotent_replay") {
      const claimState = await loadState(db, auth.uid, true);
      return json(request, { ok: true, idempotentReplay: true, points: 0, amount: 0, earn: claimState?.earn, state: claimState });
    }
    await recordServerError(db, "/v1/earn/claim", "Claim failed");
    return apiErr(request, "server_error", res.detail || "Claim failed \u2014 please try again.", 500);
  }
  if (kind === "spin" || kind === "scratch") { extra.prize = res.pts; extra.prizePts = res.pts; }
  const claimState = await loadState(db, auth.uid, true);
  return json(request, {
    ok: true, points: res.pts, amount: 0, balancePoints: res.balance,
    ...extra, earn: claimState?.earn, state: claimState,
  });
}

// Convert points -> USDT balance. Atomic guarded debit first (points can
// never go negative), then ledger + wallet credit + transaction in one
// batch; any failure refunds the debit. Idempotency key required-ish:
// a replayed key returns the original result without double-crediting.
async function handleEarnConvert(request, env, auth, body) {
  const db = env.DB;
  const maint = await maintenanceGate(request, db, auth);
  if (maint) return maint;
  if (await featureBlocked(db, auth.uid, "earn")) return apiErr(request, "feature_disabled", "This feature is disabled for your account. Please contact Support.", 403);
  const sge = await statusGate(db, auth.uid, { moneyIn: true });
  if (sge) return apiErr(request, "account_restricted", sge, 400);
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  const settings = await getSettings(db);
  const rate = settings.bdtPerUsd;
  const idemKey = idemKeyOf(body);
  if (idemKey) {
    const hit = await db.prepare("SELECT * FROM earn_ledger WHERE idempotency_key = ?").bind(idemKey).first();
    if (hit) {
      if (hit.user_id !== auth.uid) return apiErr(request, "idempotency_conflict", "This submission was already recorded under a different account.", 409);
      const state = await loadState(db, auth.uid, true);
      return json(request, { ok: true, idempotentReplay: true, points: Math.abs(Number(hit.delta_pts)), earn: state?.earn, state });
    }
  }
  const elig = await earnEligibility(db, auth.uid);
  if (cfg.convertRequiresDeposit && !elig.full) {
    return apiErr(request, "deposit_required", "Make your first deposit (or reach Level 2) to convert points to USDT. Your points are safe and keep growing.", 400);
  }
  const bal = await earnPointsBalance(db, auth.uid);
  let pts = body.points == null ? bal.balance : Math.floor(Number(body.points));
  if (!isFinite(pts) || pts <= 0) return apiErr(request, "invalid_amount", "Enter a valid points amount.", 400);
  if (pts < cfg.minConvertPts) {
    return apiErr(request, "below_minimum", "You need at least " + cfg.minConvertPts.toLocaleString("en-US") + " points to convert (" + cfg.pointsPerUsd.toLocaleString("en-US") + " points = 1 USDT).", 400);
  }
  if (pts > bal.balance) return apiErr(request, "insufficient_points", "You have " + bal.balance.toLocaleString("en-US") + " points.", 400);
  const bdtCredit = Math.floor(pts * rate / cfg.pointsPerUsd);
  if (bdtCredit <= 0) return apiErr(request, "invalid_amount", "That points amount is too small to convert.", 400);
  const wallet = await getWallet(db, auth.uid);
  if (!wallet) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  const debit = await db.prepare(
    "UPDATE earn_points SET balance = balance - ?, total_converted = total_converted + ?, updated_at = ? WHERE user_id = ? AND balance >= ?"
  ).bind(pts, pts, nowISO(), auth.uid, pts).run();
  if (!debit?.meta?.changes) return apiErr(request, "insufficient_points", "Not enough points \u2014 please refresh and try again.", 400);
  const t = txStmt(db, {
    userId: auth.uid, category: "earn", title: "Points converted to USDT",
    amount: bdtCredit, note: "points_convert", ip: clientIp(request),
  });
  try {
    await db.batch([
      adjStmt(db, wallet.id, "BDT", bdtCredit),
      t.stmt,
      db.prepare(`INSERT INTO earn_ledger (id, user_id, delta_pts, reason, kind, claim_key, idempotency_key, balance_after, ip, created_at)
        VALUES (?, ?, ?, ?, 'convert', NULL, ?, ?, ?, ?)`)
        .bind(crypto.randomUUID(), auth.uid, -pts, "Converted " + pts.toLocaleString("en-US") + " points to USDT", idemKey, bal.balance - pts, clientIp(request) || null, nowISO()),
    ]);
  } catch (e) {
    await db.prepare("UPDATE earn_points SET balance = balance + ?, total_converted = MAX(total_converted - ?, 0), updated_at = ? WHERE user_id = ?")
      .bind(pts, pts, nowISO(), auth.uid).run().catch(() => {});
    if (idemKey && /unique/i.test(String(e?.message || e))) {
      const state = await loadState(db, auth.uid, true);
      return json(request, { ok: true, idempotentReplay: true, points: pts, earn: state?.earn, state });
    }
    await recordServerError(db, "/v1/earn/convert", e);
    return apiErr(request, "server_error", serverErr(e, "Conversion failed \u2014 please try again."), 500);
  }
  tgNotifyEvent(env, db, "redeem", auth.uid, (masked) =>
    "🎉 Points Redeemed\nUser: " + masked + "\nUser earned " + pts.toLocaleString("en-US") + " points → " + (pts / cfg.pointsPerUsd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " USDT\nConverted instantly to wallet balance 💜\nStart earning: novawallet.pp.ua");
  const state = await loadState(db, auth.uid, true);
  return json(request, {
    ok: true, points: pts, amountBdt: bdtCredit,
    amountUsdt: Math.round(pts / cfg.pointsPerUsd * 1e6) / 1e6,
    earn: state?.earn, state,
  });
}

// Weekly lucky draw for a finished week. INSERT OR IGNORE on the week
// PRIMARY KEY is the single-run lock: cron, opportunistic and admin
// triggers race safely and exactly one draw (and one prize) happens.
async function runWeeklyDraw(db, env, weekKey) {
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  const week = weekKey
    ? { key: weekKey, start: new Date(weekKey + "T00:00:00+06:00").toISOString(), end: new Date(Date.parse(new Date(weekKey + "T00:00:00+06:00").toISOString()) + 7 * 86400e3).toISOString() }
    : dhakaWeek(-1);
  if (Date.now() < Date.parse(week.end)) return { ok: false, error: "week_not_finished" };
  const existing = await db.prepare("SELECT * FROM earn_draws WHERE week_key = ?").bind(week.key).first();
  if (existing) return { ok: true, already: true, draw: existing };
  // Eligible: check-in on >= drawMinDays distinct Dhaka days that week
  // (ledger era + legacy money-era check-ins), active non-admin users.
  const rows = await db.prepare(
    `SELECT user_id, COUNT(DISTINCT date(created_at, '+6 hours')) AS days FROM (
       SELECT user_id, created_at FROM earn_ledger WHERE kind = 'checkin' AND created_at >= ? AND created_at < ?
       UNION ALL
       SELECT user_id, created_at FROM transactions WHERE category = 'earn' AND note = 'earn:checkin' AND created_at >= ? AND created_at < ?
     ) GROUP BY user_id HAVING days >= ?`
  ).bind(week.start, week.end, week.start, week.end, cfg.drawMinDays).all();
  let eligible = rows.results.map((r) => r.user_id);
  if (eligible.length) {
    const marks = eligible.map(() => "?").join(",");
    const okRows = await db.prepare("SELECT id FROM users WHERE id IN (" + marks + ") AND role = 'user' AND status = 'active'").bind(...eligible).all();
    const okSet = new Set(okRows.results.map((r) => r.id));
    eligible = eligible.filter((id) => okSet.has(id));
  }
  const winner = eligible.length ? eligible[cryptoRandInt(eligible.length)] : null;
  const ins = await db.prepare(
    "INSERT OR IGNORE INTO earn_draws (week_key, winner_id, prize_pts, eligible_count, status, drawn_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(week.key, winner, winner ? cfg.drawPrizePts : 0, eligible.length, winner ? "drawn" : "no_eligible", nowISO()).run();
  if (!ins?.meta?.changes) {
    const again = await db.prepare("SELECT * FROM earn_draws WHERE week_key = ?").bind(week.key).first();
    return { ok: true, already: true, draw: again };
  }
  if (winner && cfg.drawPrizePts > 0) {
    const settings = await getSettings(db);
    await creditPoints(db, {
      uid: winner, pts: cfg.drawPrizePts, reason: "Weekly lucky draw prize (" + week.key + ")",
      kind: "draw", claimKey: "draw:" + week.key, usePool: false, cfg, rate: settings.bdtPerUsd,
    });
    const w = await db.prepare("SELECT u.username AS username, p.full_name AS name FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.id = ?").bind(winner).first();
    const winnerName = w?.name || w?.username || "A NovaWallet user";
    try {
      await db.prepare("INSERT INTO news (id, title, category, excerpt, body, source, featured, gradient, created_at) VALUES (?, ?, 'Earn', ?, ?, 'NovaWallet', 0, 'from-violet-600 via-purple-600 to-indigo-600', ?)")
        .bind(pubId("NWS"), "\u{1F3C6} Weekly lucky draw winner",
          winnerName + " won " + cfg.drawPrizePts.toLocaleString("en-US") + " points in this week's lucky draw.",
          winnerName + " won " + cfg.drawPrizePts.toLocaleString("en-US") + " points in the weekly lucky draw for checking in at least " + cfg.drawMinDays + " days. Check in daily on the Earn page to enter next week's draw.",
          nowISO()).run();
    } catch { /* announcement is best effort */ }
    await notifyServer(db, winner, "earn", "\u{1F3C6} You won the weekly lucky draw!", cfg.drawPrizePts.toLocaleString("en-US") + " points were added to your Earn balance. Convert them to USDT from the Earn page.", "/earn");
  }
  return { ok: true, already: false, weekKey: week.key, winnerId: winner, eligibleCount: eligible.length, prizePts: winner ? cfg.drawPrizePts : 0 };
}

// Admin Earn overview: pool, totals, top holders, recent ledger, draw.
async function handleAdminEarn(request, env, auth) {
  const db = env.DB;
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  const settings = await getSettings(db);
  const pool = await ensureEarnPool(db, cfg, settings.bdtPerUsd);
  const [totals, holders, recent, draws, coinRows] = await Promise.all([
    db.prepare("SELECT COALESCE(SUM(balance),0) AS outstanding, COALESCE(SUM(total_earned),0) AS earned, COALESCE(SUM(total_converted),0) AS converted, COUNT(*) AS users FROM earn_points").first(),
    db.prepare(`SELECT p.user_id, p.balance, p.total_earned, u.username, pr.full_name AS name FROM earn_points p
      JOIN users u ON u.id = p.user_id LEFT JOIN user_profiles pr ON pr.user_id = p.user_id
      ORDER BY p.balance DESC LIMIT 20`).all(),
    db.prepare(`SELECT l.delta_pts, l.reason, l.kind, l.created_at, l.ip, u.username FROM earn_ledger l
      LEFT JOIN users u ON u.id = l.user_id ORDER BY l.created_at DESC, l.rowid DESC LIMIT 50`).all(),
    db.prepare("SELECT * FROM earn_draws ORDER BY week_key DESC LIMIT 8").all(),
    db.prepare(`SELECT u.id AS user_id, u.username, u.level, u.status, pr.full_name AS name,
      COALESCE(p.balance, 0) AS balance, COALESCE(p.total_earned, 0) AS total_earned, COALESCE(p.total_converted, 0) AS total_converted
      FROM users u LEFT JOIN earn_points p ON p.user_id = u.id LEFT JOIN user_profiles pr ON pr.user_id = u.id
      ORDER BY balance DESC, u.created_at ASC LIMIT 1000`).all(),
  ]);
  return json(request, {
    ok: true,
    earnAdmin: {
      config: cfg,
      pool: { day: pool.day, budgetPts: Number(pool.budget_pts), spentPts: Number(pool.spent_pts), remainingPts: Math.max(0, Number(pool.budget_pts) - Number(pool.spent_pts)), feeIncomeBdt: Number(pool.fee_income_bdt) },
      totals: { outstandingPts: Number(totals?.outstanding || 0), earnedPts: Number(totals?.earned || 0), convertedPts: Number(totals?.converted || 0), usersWithPoints: Number(totals?.users || 0) },
      holders: holders.results.map((r) => ({ userId: r.user_id, name: r.name || "", username: r.username, balance: Number(r.balance), totalEarned: Number(r.total_earned) })),
      pointsPerUsd: cfg.pointsPerUsd,
      coinUsers: coinRows.results.map((r) => ({ userId: r.user_id, name: r.name || "", username: r.username, level: Number(r.level || 1), status: r.status, balance: Number(r.balance), totalEarned: Number(r.total_earned), totalConverted: Number(r.total_converted) })),
      recent: recent.results.map((r) => ({ deltaPts: Number(r.delta_pts), reason: r.reason, kind: r.kind, username: r.username || "", ip: r.ip || "", createdAt: isoOf(r.created_at) })),
      draws: draws.results.map((r) => ({ weekKey: r.week_key, winnerId: r.winner_id, prizePts: Number(r.prize_pts), eligibleCount: Number(r.eligible_count), status: r.status, drawnAt: isoOf(r.drawn_at) })),
    },
  });
}
// Admin manual points adjustment (audited, target-guarded, idempotent).
async function handleAdminEarnAdjust(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const targetId = String(body.userId || "");
  const delta = Math.round(Number(body.deltaPts));
  const reason = String(body.reason || "").trim().slice(0, 200);
  if (!targetId) return apiErr(request, "invalid_request", "userId required.", 400);
  if (!isFinite(delta) || delta === 0 || Math.abs(delta) > 1000000) return apiErr(request, "invalid_amount", "Enter a non-zero points amount (max 1,000,000).", 400);
  if (!reason) return apiErr(request, "invalid_request", "A reason is required for point adjustments.", 400);
  const target = await getUserRow(db, targetId);
  if (!target) return apiErr(request, "user_not_found", "User not found.", 404);
  const tg = await adminTargetGuard(request, db, auth, targetId, target);
  if (tg) return tg;
  await ensureEarnSchema(db);
  const cfg = await getEarnCfg(db);
  const idemKey = idemKeyOf(body);
  if (delta > 0) {
    const res = await creditPoints(db, {
      uid: targetId, pts: delta, reason: "Admin adjustment: " + reason, kind: "admin",
      idemKey, ip: clientIp(request), usePool: false, cfg,
    });
    if (!res.ok && res.error !== "idempotent_replay") {
      await recordServerError(db, "/v1/admin/earn/adjust", "Adjustment failed");
      return apiErr(request, "server_error", "Adjustment failed.", 500);
    }
  } else {
    const debit = await db.prepare(
      "UPDATE earn_points SET balance = balance + ?, updated_at = ? WHERE user_id = ? AND balance >= ?"
    ).bind(delta, nowISO(), targetId, -delta).run();
    if (!debit?.meta?.changes) return apiErr(request, "insufficient_points", "User does not have that many points.", 400);
    try {
      const bal = await earnPointsBalance(db, targetId);
      await db.prepare(`INSERT INTO earn_ledger (id, user_id, delta_pts, reason, kind, claim_key, idempotency_key, balance_after, ip, created_at)
        VALUES (?, ?, ?, ?, 'admin', NULL, ?, ?, ?, ?)`)
        .bind(crypto.randomUUID(), targetId, delta, "Admin adjustment: " + reason, idemKey, bal.balance, clientIp(request) || null, nowISO()).run();
    } catch (e) {
      await db.prepare("UPDATE earn_points SET balance = balance - ?, updated_at = ? WHERE user_id = ?").bind(delta, nowISO(), targetId).run().catch(() => {});
      if (idemKey && /unique/i.test(String(e?.message || e))) {
        return json(request, { ok: true, idempotentReplay: true, overview: await overviewFor(db, auth, true) });
      }
      await recordServerError(db, "/v1/admin/earn/adjust", e);
      return apiErr(request, "server_error", serverErr(e, "Adjustment failed."), 500);
    }
  }
  await auditLog(db, auth, "earn.points_adjust", targetId + " · " + (delta > 0 ? "+" : "") + delta + " pts · " + reason);
  await notifyServer(db, targetId, "earn", "Points " + (delta > 0 ? "added" : "adjusted"), (delta > 0 ? "+" : "") + delta.toLocaleString("en-US") + " points — " + reason, "/earn");
  return json(request, { ok: true, balancePoints: (await earnPointsBalance(db, targetId)).balance, overview: await overviewFor(db, auth, true) });
}
async function handleAdminEarnDraw(request, env, auth, body) {
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const weekKey = typeof body.weekKey === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.weekKey) ? body.weekKey : null;
  const res = await runWeeklyDraw(env.DB, env, weekKey);
  if (!res.ok) return apiErr(request, res.error || "draw_failed", "That week has not finished yet.", 400);
  await auditLog(env.DB, auth, "earn.draw_trigger", (weekKey || dhakaWeek(-1).key) + (res.already ? " · already drawn" : " · winner " + (res.winnerId || "none")));
  return json(request, { ok: true, draw: res, overview: await overviewFor(env.DB, auth, true) });
}

// ---- System Health (admin) + server error / security capture --------------
// server_errors + security_events are created lazily (boolean flag only,
// never a cached promise — cross-request bug, see ensureEarnSchema) and
// every write is best-effort: capture must never break the request that
// triggered it. Only the endpoint path (query stripped) and a truncated,
// redacted message are stored — never bodies, secrets or PII.
let _healthSchemaDone = false;
async function ensureHealthSchema(db) {
  if (_healthSchemaDone) return;
  let tablesOk = true;
  const run = async (sql, isTable) => {
    try { await db.prepare(sql).run(); }
    catch (e) { if (isTable) tablesOk = false; try { console.error("health schema", sql.slice(0, 60), String(e?.message || e)); } catch { /* ignore */ } }
  };
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS server_errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT NOT NULL,
      message TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS security_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
      created_at TEXT NOT NULL)`,
  ]) await run(sql, true);
  for (const sql of [
    "CREATE INDEX IF NOT EXISTS idx_server_errors_time ON server_errors(created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_security_events_kind_time ON security_events(kind, created_at DESC)",
  ]) await run(sql, false);
  // Only latch the flag when the tables really exist, so a transient D1
  // failure on first use is retried by a later request in this isolate.
  if (tablesOk) _healthSchemaDone = true;
}
async function recordServerError(db, endpoint, err) {
  try {
    if (!db) return;
    const ep = String(endpoint || "/unknown").split("?")[0].slice(0, 200) || "/unknown";
    const msg = String(err?.message || err || "unknown_error")
      .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
      .replace(/\b\d{10,}\b/g, "[number]")
      .slice(0, 300);
    await ensureHealthSchema(db);
    // Dedupe / rate cap: the same endpoint+message inside 60s is one row,
    // so an error flood cannot write-amplify into D1.
    const dupe = await db.prepare(
      "SELECT id FROM server_errors WHERE endpoint = ? AND message = ? AND created_at > ? LIMIT 1"
    ).bind(ep, msg, new Date(Date.now() - 60000).toISOString()).first();
    if (dupe) return;
    await db.prepare("INSERT INTO server_errors (endpoint, message, created_at) VALUES (?, ?, ?)")
      .bind(ep, msg, nowISO()).run();
    // Opportunistic prune (>7 days), bounded batch, ~5% of inserts.
    if (Math.random() < 0.05) {
      await db.prepare(
        "DELETE FROM server_errors WHERE id IN (SELECT id FROM server_errors WHERE created_at < ? ORDER BY id ASC LIMIT 500)"
      ).bind(new Date(Date.now() - 7 * 86400000).toISOString()).run().catch(() => {});
    }
  } catch { /* capture never breaks the request */ }
}
async function recordSecurityEvent(db, kind) {
  try {
    if (!db) return;
    await ensureHealthSchema(db);
    await db.prepare("INSERT INTO security_events (kind, created_at) VALUES (?, ?)")
      .bind(String(kind || "unknown").slice(0, 40), nowISO()).run();
    if (Math.random() < 0.02) {
      await db.prepare(
        "DELETE FROM security_events WHERE id IN (SELECT id FROM security_events WHERE created_at < ? ORDER BY id ASC LIMIT 500)"
      ).bind(new Date(Date.now() - 90 * 86400000).toISOString()).run().catch(() => {});
    }
  } catch { /* capture never breaks the request */ }
}
// created_at columns mix ISO strings (nowISO) and SQLite
// 'YYYY-MM-DD HH:MM:SS' UTC defaults; normalize both sides of every
// comparison so boundary-day rows are classified correctly.
const healthTsExpr = (col) => "replace(replace(" + col + ", 'T', ' '), 'Z', '')";
const healthSqlTs = (ms) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
function healthParseTs(s) {
  if (!s) return NaN;
  const raw = String(s);
  return Date.parse(raw.includes("T") ? raw : raw.replace(" ", "T") + "Z");
}

// ---- System Health detection checkboxes -------------------------------------
// Each health item carries a checkbox. When the system itself detects the
// item healthy, the client auto-ticks it ("Detected by system", disabled).
// For warn/unknown/down items the admin may tick manually to acknowledge /
// verify ("Detected by admin" + timestamp); that manual state persists
// server-side in platform_settings.health_checks so it survives refresh.
// A manual tick NEVER changes the item's real status colour — it is an
// acknowledgement only, and a later system-OK takes over the tick again.
const HEALTH_CHECK_KEYS = new Set([
  "service.api", "service.d1", "service.email", "service.push",
  "service.adsterra", "service.firebase",
  "reconciliation", "pending", "errors", "earn", "database", "security",
  "summary.api", "summary.users", "summary.support", "summary.crashes",
  "backup",
]);
async function getHealthChecks(db) {
  const raw = await getSettingKey(db, "health_checks", {});
  const out = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (HEALTH_CHECK_KEYS.has(k) && v && typeof v === "object" && v.by === "admin") {
        out[k] = { by: "admin", at: typeof v.at === "string" ? v.at : null };
      }
    }
  }
  return out;
}
async function handleAdminHealthCheck(request, env, auth, body) {
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const key = String(body?.key || "");
  if (!HEALTH_CHECK_KEYS.has(key)) return apiErr(request, "invalid_request", "Unknown health item.", 400);
  const checked = body?.checked === true;
  const checks = await getHealthChecks(env.DB);
  if (checked) checks[key] = { by: "admin", at: new Date().toISOString() };
  else delete checks[key];
  await setSettingKey(env.DB, "health_checks", checks);
  await auditLog(env.DB, auth, checked ? "health.check" : "health.uncheck", key);
  return json(request, { ok: true, checks });
}

// GET /v1/admin/health — finance/full admin only (same guard as
// /v1/admin/pending and /v1/admin/overview). Read-only: it never creates
// today's earn pool row (that would freeze the day's budget early) and
// never probes external services; anything it cannot verify live is
// reported 'unknown', never dressed up as 'ok'. Each section degrades to
// nulls on its own failure instead of failing the whole response, and
// the first such failure is recorded into server_errors.
async function handleAdminHealth(request, env, auth) {
  const db = env.DB;
  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const today = dhakaDayBounds();
  const todayStartMs = Date.parse(today.start);
  let firstErr = null;
  const safe = (p, fallback = null) => Promise.resolve(p).catch((e) => { if (!firstErr) firstErr = e; return fallback; });
  await safe(ensureHealthSchema(db));
  await safe(ensureEarnSchema(db));

  const pendingQ = (table, where) => safe(db.prepare(
    "SELECT COUNT(*) AS c, MIN(" + healthTsExpr("created_at") + ") AS oldest FROM " + table + " WHERE " + where
  ).first());
  const [
    d1Probe, emailLast, emailLastSent, pushPublic, pushPrivate, pushSubs,
    earnCfg, settings, recon, pendDep, pendWdr, pendKyc, pendLoan,
    errSummary, errByEndpoint, errRecent, poolRow, earnAgg, dbCounts, secCounts, regCounts, healthChecks,
  ] = await Promise.all([
    safe((async () => {
      const t0 = Date.now();
      await db.prepare("SELECT 1 AS one").first();
      return { ms: Date.now() - t0 };
    })()),
    safe(db.prepare("SELECT status, created_at FROM email_log WHERE status IN ('sent', 'failed', 'skipped') ORDER BY id DESC LIMIT 1").first()),
    safe(db.prepare("SELECT created_at FROM email_log WHERE status = 'sent' ORDER BY id DESC LIMIT 1").first()),
    safe(db.prepare("SELECT json_extract(value, '$.vapidPublic') AS vapid FROM platform_settings WHERE key = 'push'").first()),
    safe(db.prepare("SELECT COUNT(*) AS c FROM platform_settings WHERE key = 'push_private' AND LENGTH(value) > 10").first()),
    safe(db.prepare("SELECT COUNT(*) AS c FROM push_subscriptions").first()),
    safe(getEarnCfg(db)),
    safe(getSettings(db)),
    safe(db.prepare(
      `SELECT
        (SELECT COALESCE(SUM(available + locked), 0) FROM wallet_balances WHERE currency = 'BDT') AS balances,
        (SELECT COUNT(*) FROM users) AS user_count,
        (SELECT COALESCE(SUM(amount), 0) FROM stakes WHERE status = 'closed') AS closed_principal,
        COALESCE(SUM(CASE WHEN category = 'add_money' THEN amount ELSE 0 END), 0) AS deposits,
        COALESCE(SUM(CASE WHEN category IN ('cash_out', 'direct_withdraw') THEN amount ELSE 0 END), 0) AS withdrawals,
        COALESCE(SUM(CASE WHEN category = 'send' THEN COALESCE(fee, 0) ELSE 0 END), 0) AS fees,
        COALESCE(SUM(CASE
          WHEN category = 'referral' THEN amount
          WHEN category = 'earn' AND COALESCE(note, '') <> 'points_convert'
            AND title NOT LIKE 'Earn unstaked%' AND title <> 'Stakes released by support' THEN amount
          ELSE 0 END), 0) AS bonuses,
        COALESCE(SUM(CASE
          WHEN category = 'loan_disbursement' THEN amount
          WHEN category = 'loan_repayment' THEN -amount
          ELSE 0 END), 0) AS loans_net,
        COALESCE(SUM(CASE WHEN category = 'earn' AND (title LIKE 'Earn unstaked%' OR title = 'Stakes released by support') THEN amount ELSE 0 END), 0) AS unstake_sum,
        COALESCE(SUM(CASE WHEN category = 'earn' AND note = 'points_convert' THEN amount ELSE 0 END), 0) AS earn_converted,
        COALESCE(SUM(CASE WHEN category = 'adjustment' THEN amount ELSE 0 END), 0) AS adjustments,
        COALESCE(SUM(CASE
          WHEN category = 'crypto_buy' THEN -amount
          WHEN category = 'crypto_sell' AND currency = 'USDT' THEN amount
          WHEN category = 'swap' AND title = 'Swap USDT → USDT' THEN -COALESCE(fee, 0)
          WHEN category = 'swap' AND title LIKE 'Swap USDT → %' THEN -amount
          WHEN category = 'swap' AND title LIKE 'Swap % → USDT' THEN amount - COALESCE(fee, 0)
          ELSE 0 END), 0) AS conversions
       FROM transactions WHERE status IN ('completed', 'held')`
    ).first()),
    pendingQ("deposits", "status = 'pending'"),
    pendingQ("withdrawals", "status = 'pending'"),
    safe(db.prepare(
      "SELECT COUNT(*) AS c, MIN(" + healthTsExpr("created_at") + ") AS oldest FROM (" +
      "SELECT status, created_at, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC, rowid DESC) AS _rn FROM kyc_submissions" +
      ") WHERE _rn = 1 AND status = 'pending'"
    ).first()),
    pendingQ("loans", "status = 'pending'"),
    safe(db.prepare("SELECT COUNT(*) AS c FROM server_errors WHERE created_at >= ?")
      .bind(new Date(nowMs - 86400000).toISOString()).first()),
    safe(db.prepare(
      "SELECT endpoint, COUNT(*) AS c FROM server_errors WHERE created_at >= ? GROUP BY endpoint ORDER BY c DESC, endpoint ASC LIMIT 8"
    ).bind(new Date(nowMs - 86400000).toISOString()).all(), { results: [] }),
    safe(db.prepare("SELECT endpoint, message, created_at FROM server_errors ORDER BY id DESC LIMIT 20").all(), { results: [] }),
    safe(db.prepare("SELECT budget_pts, spent_pts FROM earn_pool WHERE day = ?").bind(today.day).first()),
    safe(db.prepare(
      `SELECT
        (SELECT COUNT(*) FROM earn_sessions WHERE ${healthTsExpr("created_at")} >= ? AND ${healthTsExpr("created_at")} < ?) AS sessions_today,
        (SELECT COALESCE(SUM(balance), 0) FROM earn_points) AS points_outstanding`
    ).bind(healthSqlTs(todayStartMs), healthSqlTs(todayStartMs + 86400000)).first()),
    safe(db.prepare(
      `SELECT
        (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM transactions) AS transactions,
        (SELECT COUNT(*) FROM notifications) AS notifications,
        (SELECT COUNT(*) FROM users WHERE ${healthTsExpr("created_at")} >= ?) AS new_users_7d,
        (SELECT COUNT(*) FROM transactions WHERE ${healthTsExpr("created_at")} >= ?) AS tx_7d`
    ).bind(healthSqlTs(nowMs - 7 * 86400000), healthSqlTs(nowMs - 7 * 86400000)).first()),
    safe(db.prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN kind = 'pin_lockout' THEN 1 ELSE 0 END), 0) AS pin_lockouts,
        COALESCE(SUM(CASE WHEN kind = 'login_fail' THEN 1 ELSE 0 END), 0) AS login_fails
       FROM security_events WHERE ${healthTsExpr("created_at")} >= ? AND ${healthTsExpr("created_at")} < ?`
    ).bind(healthSqlTs(todayStartMs), healthSqlTs(todayStartMs + 86400000)).first()),
    safe(db.prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN ${healthTsExpr("created_at")} >= ? THEN 1 ELSE 0 END), 0) AS today,
        COALESCE(SUM(CASE WHEN ${healthTsExpr("created_at")} >= ? AND ${healthTsExpr("created_at")} < ? THEN 1 ELSE 0 END), 0) AS prior_7d
       FROM users WHERE ${healthTsExpr("created_at")} >= ?`
    ).bind(
      healthSqlTs(todayStartMs),
      healthSqlTs(todayStartMs - 7 * 86400000), healthSqlTs(todayStartMs),
      healthSqlTs(todayStartMs - 7 * 86400000)
    ).first()),
    safe(getHealthChecks(db), {}),
  ]);

  // ---- Services -----------------------------------------------------------
  const smtpConfigured = !!(env.SMTP_USER && env.SMTP_PASS);
  const lastSentAt = emailLastSent?.created_at ? new Date(Number(emailLastSent.created_at)).toISOString() : null;
  const lastStatus = emailLast?.status || null;
  const email = !smtpConfigured
    ? { status: "down", detail: "Gmail SMTP not configured (SMTP_USER/SMTP_PASS secrets missing)", lastSentAt, lastStatus }
    : !lastStatus
      ? { status: "unknown", detail: "Gmail SMTP configured; no delivery recorded in email_log yet", lastSentAt, lastStatus }
      : lastStatus === "sent"
        ? { status: "ok", detail: "Gmail SMTP configured; last recorded delivery sent", lastSentAt, lastStatus }
        : { status: "warn", detail: "Gmail SMTP configured; last recorded delivery " + lastStatus, lastSentAt, lastStatus };
  const vapidSet = !!(pushPublic?.vapid && String(pushPublic.vapid).length > 10);
  const pushPrivateSet = Number(pushPrivate?.c || 0) > 0;
  const subscriptions = pushSubs ? Number(pushSubs.c || 0) : null;
  const push = vapidSet && pushPrivateSet
    ? (subscriptions > 0
      ? { status: "ok", detail: "VAPID keys configured", subscriptions }
      : { status: "warn", detail: "VAPID keys configured; no subscriptions yet", subscriptions })
    : { status: "down", detail: "VAPID " + (!vapidSet && !pushPrivateSet ? "public+private keys" : !vapidSet ? "public key" : "private key") + " not configured", subscriptions };
  const adsterra = !earnCfg
    ? { status: "unknown", detail: "Earn ad config could not be read" }
    : !earnCfg.adEnabled
      ? { status: "warn", detail: "Earn ads disabled in admin settings" }
      : earnCfg.adSnippet
        ? { status: "unknown", detail: "Admin ad snippet set (not probed)" }
        : { status: "unknown", detail: "Built-in Adsterra unit (not probed)" };
  const services = {
    api: { status: "ok", detail: "Worker responding · app v" + (LATEST_APP_VERSION / 10).toFixed(1) },
    d1: d1Probe
      ? { status: "ok", detail: "SELECT 1 in " + d1Probe.ms + " ms" }
      : { status: "down", detail: "SELECT 1 failed" },
    email,
    push,
    adsterra,
    firebase: {
      status: "unknown",
      detail: "Project " + PROJECT_ID + " configured, not probed; service account " + (env.FIREBASE_SA ? "set" : "not set"),
    },
  };

  // ---- Reconciliation -------------------------------------------------------
  // Balances = BDT available+locked across all wallets (locked holds
  // pending cash-outs, active stake principal and held amounts, so those
  // are not subtracted again). Ledger rebuilds that total from completed/
  // held transaction rows: amounts are unsigned except 'adjustment', so
  // direction comes from category. Send/receive pairs net to the send fee
  // (the only wallet-debited fee — cash-out/payment fees are recorded on
  // the row but taken outside the wallet, so they are not subtracted
  // again). Staking net is interest only (unstake/release credits minus
  // closed principal; principal itself never leaves available+locked).
  // Trade/swap BDT↔crypto conversions are included at their recorded BDT
  // value as a separate term named in the formula (no breakdown field).
  let reconciliation;
  if (recon) {
    const depositsBdt = round2(Number(recon.deposits || 0));
    const withdrawalsBdt = round2(Number(recon.withdrawals || 0));
    const feesBdt = round2(Number(recon.fees || 0));
    const bonusesBdt = round2(Number(recon.bonuses || 0));
    const loansNetBdt = round2(Number(recon.loans_net || 0));
    const stakingNetBdt = round2(Number(recon.unstake_sum || 0) - Number(recon.closed_principal || 0));
    const earnConvertedBdt = round2(Number(recon.earn_converted || 0));
    const adjustmentsBdt = round2(Number(recon.adjustments || 0));
    const conversionsBdt = round2(Number(recon.conversions || 0));
    const balancesBdt = round2(Number(recon.balances || 0));
    const ledgerBdt = round2(
      depositsBdt - withdrawalsBdt - feesBdt + bonusesBdt + loansNetBdt +
      stakingNetBdt + earnConvertedBdt + adjustmentsBdt + conversionsBdt
    );
    const differenceBdt = round2(balancesBdt - ledgerBdt);
    const toleranceBdt = Math.max(100, Number(recon.user_count || 0));
    reconciliation = {
      balancesBdt, ledgerBdt, differenceBdt,
      ok: Math.abs(differenceBdt) <= toleranceBdt,
      formula:
        "balances = BDT available+locked (all wallets); ledger = deposits − withdrawals (cash-out+payment) " +
        "− send fees + bonuses (referral, first-deposit, legacy earn rewards) + loans net (disbursed−repaid) " +
        "+ staking interest (unstake credits − closed principal) + earn points converted + admin adjustments " +
        "+ net BDT↔crypto conversions (" + conversionsBdt + " BDT, trade/swap at recorded BDT value); " +
        "completed/held transactions only; ok if |difference| ≤ " + toleranceBdt + " BDT (max of 100, 1×users). " +
        "Not separable in the transaction record, so they land in the difference: USDT-funded portions of " +
        "non-USDT buys/swaps and of stakes (locked as BDT), deleted accounts' counterparty rows, and holds " +
        "placed on already-completed outflows.",
      breakdown: {
        depositsBdt, withdrawalsBdt, feesBdt, bonusesBdt,
        loansNetBdt, stakingNetBdt, earnConvertedBdt, adjustmentsBdt,
      },
    };
  } else {
    reconciliation = {
      balancesBdt: null, ledgerBdt: null, differenceBdt: null, ok: false,
      formula: "Reconciliation query failed — balances could not be compared with the transaction ledger.",
      breakdown: {
        depositsBdt: null, withdrawalsBdt: null, feesBdt: null, bonusesBdt: null,
        loansNetBdt: null, stakingNetBdt: null, earnConvertedBdt: null, adjustmentsBdt: null,
      },
    };
  }

  // ---- Pending aging --------------------------------------------------------
  const pendingOf = (row) => {
    if (!row) return { count: null, oldestHours: null };
    const count = Number(row.c || 0);
    const oldestMs = count > 0 ? healthParseTs(row.oldest) : NaN;
    return {
      count,
      oldestHours: isFinite(oldestMs) ? Math.round(Math.max(0, (nowMs - oldestMs) / 3600000) * 10) / 10 : null,
    };
  };
  const pending = {
    deposits: pendingOf(pendDep),
    cashouts: pendingOf(pendWdr),
    kyc: pendingOf(pendKyc),
    loans: pendingOf(pendLoan),
  };

  // ---- Errors ----------------------------------------------------------------
  const errors = {
    last24h: errSummary ? Number(errSummary.c || 0) : null,
    byEndpoint: (errByEndpoint?.results || []).map((r) => ({ endpoint: r.endpoint, count: Number(r.c || 0) })),
    recent: (errRecent?.results || []).map((r) => ({
      endpoint: r.endpoint, message: r.message,
      createdAt: isFinite(healthParseTs(r.created_at)) ? new Date(healthParseTs(r.created_at)).toISOString() : r.created_at,
    })),
  };

  // ---- Earn --------------------------------------------------------------------
  // Pool row is read, never created here (see header). No row yet today =
  // budget not frozen yet, so pool amounts are null rather than a fake 0.
  const ptsToBdt = (pts) => (earnCfg && settings)
    ? round2(Number(pts || 0) / earnCfg.pointsPerUsd * (Number(settings.bdtPerUsd) || 121))
    : null;
  const earn = {
    poolTotalBdt: poolRow ? ptsToBdt(poolRow.budget_pts) : null,
    poolSpentBdt: poolRow ? ptsToBdt(poolRow.spent_pts) : null,
    poolRemainingBdt: poolRow ? ptsToBdt(Math.max(0, Number(poolRow.budget_pts || 0) - Number(poolRow.spent_pts || 0))) : null,
    spentPct: poolRow && Number(poolRow.budget_pts) > 0
      ? Math.round(Number(poolRow.spent_pts || 0) / Number(poolRow.budget_pts) * 1000) / 10
      : null,
    adSessionsToday: earnAgg ? Number(earnAgg.sessions_today || 0) : null,
    pointsOutstanding: earnAgg ? Number(earnAgg.points_outstanding || 0) : null,
  };

  // ---- DB + security ------------------------------------------------------------
  const dbSection = dbCounts
    ? {
      users: Number(dbCounts.users || 0),
      transactions: Number(dbCounts.transactions || 0),
      notifications: Number(dbCounts.notifications || 0),
      newUsers7d: Number(dbCounts.new_users_7d || 0),
      tx7d: Number(dbCounts.tx_7d || 0),
    }
    : { users: null, transactions: null, notifications: null, newUsers7d: null, tx7d: null };
  const registrationsToday = regCounts ? Number(regCounts.today || 0) : null;
  const registrations7dAvg = regCounts ? Math.round(Number(regCounts.prior_7d || 0) / 7 * 100) / 100 : null;
  const security = {
    // From security_events, recorded from this deploy onward (PIN lockout
    // engaging in checkPin; step-up password failure — the only password
    // check the Worker sees, Firebase sign-in failures never reach it).
    // Earlier today / before deploy is not in the table, so counts are a
    // floor, not history. Null only when the count query itself failed.
    pinLockoutsToday: secCounts ? Number(secCounts.pin_lockouts || 0) : null,
    failedLoginsToday: secCounts ? Number(secCounts.login_fails || 0) : null,
    registrationsToday,
    registrations7dAvg,
    burst: registrationsToday != null && registrations7dAvg != null
      ? registrationsToday > Math.max(10, 3 * registrations7dAvg)
      : false,
  };

  if (firstErr) await recordServerError(db, "/v1/admin/health", firstErr);
  return json(request, {
    ok: true, checkedAt, services, reconciliation, pending, errors, earn,
    db: dbSection, security, checks: healthChecks || {},
  });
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
  invalidateSettingsCache();
}

// ---- Telegram channel notifications (real events only, 2026-12-29) ----
// Settings live in platform_settings 'telegram_notify':
// { enabled, botToken, channel, types: { withdrawal|redeem|addmoney:
// { on, maxPerHour } } }. The bot token is a secret: it is never
// returned by any endpoint (GET reports hasToken + a masked hint),
// never logged, and an empty token on save keeps the stored one.
// Notifications fire ONLY on real completed events (admin-approved
// Add Money / Cash Out, points conversion) — never on a schedule and
// never with invented amounts. maxPerHour <= 0 means no sends for
// that type. Every failure is swallowed: a Telegram outage must
// never break a money flow.
const TG_TYPES = ["withdrawal", "redeem", "addmoney"];
const TG_DEFAULTS = {
  enabled: false,
  botToken: "",
  channel: "@NovaWalletChannel",
  types: {
    withdrawal: { on: true, maxPerHour: 20 },
    redeem: { on: true, maxPerHour: 20 },
    addmoney: { on: true, maxPerHour: 20 },
  },
};
function sanitizeTgSettings(raw) {
  const out = JSON.parse(JSON.stringify(TG_DEFAULTS));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  out.enabled = raw.enabled === true;
  if (typeof raw.botToken === "string") out.botToken = raw.botToken.trim().slice(0, 200);
  if (typeof raw.channel === "string" && raw.channel.trim()) out.channel = raw.channel.trim().slice(0, 64);
  for (const t of TG_TYPES) {
    const v = raw.types && typeof raw.types === "object" ? raw.types[t] : null;
    if (v && typeof v === "object") {
      out.types[t].on = v.on !== false;
      const n = Math.floor(Number(v.maxPerHour));
      out.types[t].maxPerHour = isFinite(n) ? Math.min(10000, Math.max(0, n)) : TG_DEFAULTS.types[t].maxPerHour;
    }
  }
  return out;
}
async function getTgSettings(db) {
  return sanitizeTgSettings(await getSettingKey(db, "telegram_notify", null));
}
// "ab********aa" — first 2 + 8 stars + last 2 of the username (or the
// email local part). Short names keep only their first character.
function tgMaskUser(userOrName) {
  let name = "";
  if (typeof userOrName === "string") name = userOrName;
  else if (userOrName && typeof userOrName === "object") name = userOrName.username || String(userOrName.email || "").split("@")[0] || "";
  name = String(name).split("@")[0].trim();
  if (name.length >= 5) return name.slice(0, 2) + "********" + name.slice(-2);
  if (name.length >= 1) return name.slice(0, 1) + "********";
  return "********";
}
// Dhaka wall-clock, e.g. "29 Dec 2026, 1:05 PM".
function tgDhakaTime(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka", day: "numeric", month: "short", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  }).formatToParts(d);
  const g = (t) => parts.find((x) => x.type === t)?.value || "";
  return g("day") + " " + g("month") + " " + g("year") + ", " + g("hour") + ":" + g("minute") + " " + String(g("dayPeriod")).toUpperCase();
}
const tgUsdt2 = (bdt, rate) => (Number(bdt) / (Number(rate) || 121)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
async function tgSendRaw(settings, text) {
  const res = await fetch("https://api.telegram.org/bot" + settings.botToken + "/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: settings.channel, text }),
  });
  return res.ok;
}
// Fire-and-forget channel notification for one real event. Callers
// wrap with deferBg(env, tgNotify(...)) so the response never waits
// on Telegram. Rate limit: sends of this type in the last hour are
// counted in tg_notify_log (created lazily); at/over the cap the
// notification is skipped silently.
async function tgNotify(db, type, text) {
  try {
    const settings = await getTgSettings(db);
    if (!settings.enabled || !settings.botToken || !settings.channel) return;
    const cfg = settings.types[type];
    if (!cfg || !cfg.on || cfg.maxPerHour <= 0) return;
    await db.prepare("CREATE TABLE IF NOT EXISTS tg_notify_log (type TEXT NOT NULL, created_at INTEGER NOT NULL)").run();
    const since = Date.now() - 3600e3;
    const row = await db.prepare("SELECT COUNT(*) AS c FROM tg_notify_log WHERE type = ? AND created_at >= ?").bind(type, since).first();
    if (Number(row?.c || 0) >= cfg.maxPerHour) return;
    if (await tgSendRaw(settings, text)) {
      await db.prepare("INSERT INTO tg_notify_log (type, created_at) VALUES (?, ?)").bind(type, Date.now()).run();
      await db.prepare("DELETE FROM tg_notify_log WHERE created_at < ?").bind(since).run().catch(() => {});
    }
  } catch { /* notifications must never break a money flow */ }
}
// Build + send one event notification in the background: resolves the
// masked user and the live BDT/USDT rate, then defers to tgNotify.
function tgNotifyEvent(env, db, type, userId, buildText) {
  deferBg(env, (async () => {
    try {
      const [user, settings] = await Promise.all([getUserRow(db, userId), getSettings(db)]);
      await tgNotify(db, type, buildText(tgMaskUser(user), settings.bdtPerUsd));
    } catch { /* best effort only */ }
  })());
}
function tgSettingsView(settings) {
  return {
    enabled: settings.enabled,
    hasToken: !!settings.botToken,
    tokenHint: settings.botToken ? "••••" + settings.botToken.slice(-4) : "",
    channel: settings.channel,
    types: settings.types,
  };
}
async function handleAdminTelegramGet(request, env, auth) {
  if (auth.scope !== "full") return apiErr(request, "scope_denied", "Only the full admin can view Telegram notification settings.", 403);
  return json(request, { ok: true, telegram: tgSettingsView(await getTgSettings(env.DB)) });
}
async function handleAdminTelegramSave(request, env, auth, body) {
  const db = env.DB;
  if (auth.scope !== "full") return apiErr(request, "scope_denied", "Only the full admin can change Telegram notification settings.", 403);
  const input = body.telegram;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return apiErr(request, "invalid_settings", "Telegram settings must be sent as an object.", 400);
  }
  const current = await getTgSettings(db);
  const next = sanitizeTgSettings({ ...input, botToken: typeof input.botToken === "string" && input.botToken.trim() ? input.botToken : current.botToken });
  if (!/^(@[A-Za-z0-9_]{5,}|-?\d{5,})$/.test(next.channel)) {
    return apiErr(request, "invalid_settings", "Channel must be a public @username or a numeric chat id.", 400);
  }
  if (next.botToken && /\s/.test(next.botToken)) {
    return apiErr(request, "invalid_settings", "Bot token must not contain spaces.", 400);
  }
  await setSettingKey(db, "telegram_notify", next);
  await auditLog(db, auth, "telegram.settings", "enabled=" + next.enabled + " channel=" + next.channel + " token=" + (next.botToken ? "set" : "none"));
  return json(request, { ok: true, telegram: tgSettingsView(next) });
}
async function handleAdminTelegramTest(request, env, auth) {
  if (auth.scope !== "full") return apiErr(request, "scope_denied", "Only the full admin can send a Telegram test message.", 403);
  const settings = await getTgSettings(env.DB);
  if (!settings.botToken || !settings.channel) {
    return apiErr(request, "telegram_not_configured", "Save a bot token and channel first, then send the test.", 400);
  }
  let sent = false;
  try { sent = await tgSendRaw(settings, "🔔 NovaWallet notification test — bot connected ✔️"); } catch { sent = false; }
  if (!sent) return apiErr(request, "telegram_send_failed", "Telegram rejected the test message. Check the bot token, the channel name, and that the bot is a channel admin with post permission.", 400);
  await auditLog(env.DB, auth, "telegram.test", "channel=" + settings.channel);
  return json(request, { ok: true });
}

const FEATURE_DEFAULTS = { deposits: true, withdrawals: true, trading: true, loans: true, registration: true };
async function getFeatures(db) {
  return { ...FEATURE_DEFAULTS, ...(await getSettingKey(db, "features", {})) };
}
async function featureOff(db, name) {
  const f = await getFeatures(db);
  return f[name] === false;
}

// Per-user feature blocks (admin-set, platform_settings 'user_feature_blocks':
// { uid: { cashout|loan|send|payment|deposit|trade|earn: true } }).
const FEATURE_BLOCK_KEYS = ["cashout", "loan", "send", "payment", "deposit", "trade", "earn"];
async function featureBlocked(db, uid, feature) {
  const map = await getSettingKey(db, "user_feature_blocks", {});
  return !!(map && typeof map === "object" && map[uid] && map[uid][feature] === true);
}
function sanitizeFeatureBlocks(input) {
  const out = {};
  if (input && typeof input === "object") for (const k of FEATURE_BLOCK_KEYS) if (input[k] === true) out[k] = true;
  return out;
}
function featureBlocksView(entry) {
  const out = {};
  for (const k of FEATURE_BLOCK_KEYS) out[k] = !!(entry && entry[k] === true);
  return out;
}
// Per-user limits view (platform_settings 'user_limits':
// { uid: { dailyOutflowBdt, depositMaxUsdt } }); USDT in/out, null = unset.
function userLimitsView(entry, rate) {
  return {
    dailyOutflowUsdt: Number(entry?.dailyOutflowBdt) > 0 ? Math.round(Number(entry.dailyOutflowBdt) / (Number(rate) || 121) * 100) / 100 : null,
    depositMaxUsdt: Number(entry?.depositMaxUsdt) > 0 ? Number(entry.depositMaxUsdt) : null,
  };
}
// Atomic single-statement upsert/remove of one uid entry in a settings JSON
// map (same pattern as user_loan_limits). Empty entry removes the uid.
async function setUserSettingEntry(db, key, uid, entry) {
  const jsonPath = '$."' + String(uid).replace(/[^A-Za-z0-9_-]/g, "") + '"';
  if (!entry || !Object.keys(entry).length) {
    await db.prepare("INSERT INTO platform_settings (key, value) VALUES (?, '{}') ON CONFLICT(key) DO UPDATE SET value = json_remove(platform_settings.value, ?)")
      .bind(key, jsonPath).run();
  } else {
    const v = JSON.stringify(entry);
    await db.prepare("INSERT INTO platform_settings (key, value) VALUES (?, json_set('{}', ?, json(?))) ON CONFLICT(key) DO UPDATE SET value = json_set(platform_settings.value, ?, json(?))")
      .bind(key, jsonPath, v, jsonPath, v).run();
  }
  invalidateSettingsCache();
}

async function loadContent(db, newsLimit = 50) {
  // Every setting key / table read is independent — one parallel wave
  // instead of a dozen sequential round-trips. A normal user's 10s
  // state poll passes a smaller newsLimit (full article bodies ship
  // inline — the news detail page reads them from this payload, there
  // is no per-article endpoint); the admin overview keeps the full 50
  // so older items stay editable.
  const [s, maint, plat, payMethods, newsRows, bannerRows, features, security, promo, push, turnstile, levels, earnCfg, appVerRow] = await Promise.all([
    getSettings(db),
    getSettingKey(db, "maintenance", { enabled: false }),
    getSettingKey(db, "platform", { name: "NovaWallet" }),
    getSettingKey(db, "paymethods", []),
    db.prepare("SELECT * FROM news ORDER BY created_at DESC LIMIT " + Math.max(1, Math.min(50, newsLimit | 0))).all(),
    db.prepare("SELECT * FROM banners ORDER BY sort_order ASC").all(),
    getFeatures(db),
    getSecurity(db),
    getPromo(db),
    getSettingKey(db, "push", {}),
    getSettingKey(db, "turnstile", {}),
    getSettingKey(db, "levels", null),
    getEarnCfg(db),
    getSettingKey(db, "app_version", null),
  ]);
  // Database is the version registry: seed/raise it to this deploy's
  // version (never lower an admin-set higher value).
  let latestAppVersion = Math.max(LATEST_APP_VERSION, Number(appVerRow?.version) || 0);
  if ((Number(appVerRow?.version) || 0) < LATEST_APP_VERSION) {
    latestAppVersion = LATEST_APP_VERSION;
    try { await setSettingKey(db, "app_version", { version: LATEST_APP_VERSION, updatedAt: new Date().toISOString() }); } catch { /* read path must not fail on the seed write */ }
  }
  return {
    settings: {
      sendFeePct: s.sendPct, cashoutFeePct: s.cashoutPct, referralPct: s.referralPct,
      minSendUsdt: s.minSendUsdt, minCashoutUsdt: s.minCashoutUsdt,
      loanRatePct: s.loanRatePct, minLoan: s.minLoan, maxLoan: s.maxLoan, loanLimit: s.loanLimit,
      bdtPerUsd: s.bdtPerUsd, maintenance: !!maint.enabled, platformName: plat.name || "NovaWallet",
      features, payMethods,
      stepUpThresholdBdt: Number(security.stepUpThresholdBdt) || 0,
      firstDepositBonusPct: promo.firstDepositBonusPct,
      vapidPublic: push.vapidPublic || "",
      turnstileSiteKey: turnstile.sitekey || "",
      earnPointsPerUsd: earnCfg.pointsPerUsd, earnMinConvertPts: earnCfg.minConvertPts,
      earnReducedRatePct: earnCfg.reducedRatePct, earnPoolPct: earnCfg.poolPct,
      earnPoolFloorUsdt: earnCfg.poolFloorUsdt, earnPoolCapUsdt: earnCfg.poolCapUsdt,
      earnAdMinSeconds: earnCfg.adMinSeconds, earnDrawPrizePts: earnCfg.drawPrizePts,
      earnDrawMinDays: earnCfg.drawMinDays, earnIpDailyPtsCap: earnCfg.ipDailyPtsCap,
      earnAdEnabled: earnCfg.adEnabled, earnConvertRequiresDeposit: earnCfg.convertRequiresDeposit,
      earnDailyTaskPts: earnCfg.dailyTaskPts, earnAdTasksPerDay: earnCfg.adTasksPerDay, earnAdTaskPts: earnCfg.adTaskPts, earnQuizQuestions: earnCfg.quizQuestions, earnQuizPerCorrectBdt: earnCfg.quizPerCorrectBdt, earnQuizMaxWrong: earnCfg.quizMaxWrong,
      earnAdSnippetSet: !!earnCfg.adSnippet,
      latestAppVersion,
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
    levels,
  };
}

async function loadTickets(db, uid, stampSide, auth = null, opts = null) {
  // Own-state polls pass tighter caps ({ ticketLimit, msgLimit }); the
  // admin overview (uid = null, no opts) keeps 100 tickets x 100 msgs.
  const ticketLimit = opts?.ticketLimit ?? (uid ? 50 : 100);
  const msgLimit = opts?.msgLimit ?? 100;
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
    ? await db.prepare("SELECT * FROM support_tickets WHERE user_id = ? ORDER BY COALESCE(updated_at, created_at) DESC LIMIT " + ticketLimit).bind(uid).all()
    : await db.prepare("SELECT * FROM support_tickets ORDER BY COALESCE(updated_at, created_at) DESC LIMIT " + ticketLimit).all();
  if (!uid && auth && auth.scope !== "full") {
    rows = { results: rows.results.filter((t) => ticketRouteAllowed(auth, t.route || routeForSubject(t.subject))) };
  }
  if (!rows.results.length) return [];
  // One bulk message query for every listed ticket (was one query per
  // ticket): latest msgLimit+1 messages per ticket via ROW_NUMBER (the
  // extra row only detects truncation), grouped in JS in chronological
  // order.
  const placeholders = rows.results.map(() => "?").join(", ");
  const msgRows = await db.prepare(
    "SELECT * FROM (" +
    "SELECT *, rowid AS _rid, ROW_NUMBER() OVER (PARTITION BY ticket_id ORDER BY created_at DESC, rowid DESC) AS _rn " +
    "FROM ticket_messages WHERE ticket_id IN (" + placeholders + ")" +
    ") WHERE _rn <= " + (msgLimit + 1) + " ORDER BY created_at ASC, _rid ASC"
  ).bind(...rows.results.map((t) => t.id)).all();
  const byTicket = new Map();
  for (const m of msgRows.results) {
    let list = byTicket.get(m.ticket_id);
    if (!list) { list = []; byTicket.set(m.ticket_id, list); }
    list.push(m);
  }
  return rows.results.map((t) => {
    let msgs = byTicket.get(t.id) || [];
    const messagesTruncated = msgs.length > msgLimit;
    if (messagesTruncated) msgs = msgs.slice(1);
    return {
      id: t.id, userId: t.user_id, subject: t.subject, status: t.status, verifyStatus: t.verify_status || null, route: t.route || routeForSubject(t.subject), rating: t.rating || null, ratingAsked: !!t.rating_asked,
      createdAt: isoOf(t.created_at), updatedAt: isoOf(t.updated_at || t.created_at),
      userReadAt: t.user_read_at ? isoOf(t.user_read_at) : null, adminReadAt: t.admin_read_at ? isoOf(t.admin_read_at) : null,
      userFetchedAt: t.user_fetched_at ? isoOf(t.user_fetched_at) : null, adminFetchedAt: t.admin_fetched_at ? isoOf(t.admin_fetched_at) : null,
      ...(messagesTruncated ? { messagesTruncated: true } : {}),
      messages: msgs.map((m) => typeof m.text === "string" && m.text.startsWith("PINSECURE::")
        ? { id: m.id, from: m.sender, text: "PINSECURE::****", pinAvailable: !m.revealed_at, at: isoOf(m.created_at) }
        : { id: m.id, from: m.sender, text: m.text, at: isoOf(m.created_at) }),
    };
  });
}

async function loadLevelRequests(db, uid) {
  const rows = uid
    ? await db.prepare("SELECT * FROM level_upgrade_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 20").bind(uid).all()
    : await db.prepare("SELECT * FROM level_upgrade_requests ORDER BY created_at DESC LIMIT 100").all();
  return rows.results.map(mapLevelRequestRow);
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
    const l2Usdt = await level2UsdtText(db);
    await notifyServer(db, userId, "level", "\u{1F389} You reached Level 2!", reason === "deposit" ? "Your approved deposits reached " + l2Usdt + " USDT \u2014 your account is now Level 2. Cash Out, Payment and higher limits are active right away." : "You completed 50 referrals \u2014 your account is now Level 2. Cash Out, Payment and higher limits are active right away.", "/level");
    await sendUserEmail(env, db, userId, "account", "Your NovaWallet level was upgraded \u2014 you are now Level 2 \u{1F389}", "Level upgraded", [reason === "deposit" ? "Great news \u2014 your approved deposits reached " + l2Usdt + " USDT, so your account has been upgraded to Level 2." : "Great news \u2014 you completed 50 referrals, so your account has been upgraded to Level 2.", "Your higher limits and benefits are active right away."], "Level 2");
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
// Admin-target guard (audit-3): a scoped (finance) admin may never act on
// any admin account, including their own; the full admin may act on
// anyone, including themselves (the owner legitimately adjusts their own
// balance / limits). Returns an error Response, or null to proceed.
// Pass the already-loaded target row when the handler has it.
async function adminTargetGuard(request, db, auth, targetUid, targetRow) {
  if (auth.scope === "full") return null;
  if (String(targetUid || "") === auth.uid) {
    return apiErr(request, "admin_target_denied", "Only the full admin can do this to an admin account, including your own.", 403);
  }
  const t = targetRow || await getUserRow(db, String(targetUid || ""));
  if (!t) return apiErr(request, "user_not_found", "User not found.", 404);
  if (t.role === "admin") {
    return apiErr(request, "admin_target_denied", "Only the full admin can do this to an admin account.", 403);
  }
  return null;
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
    const insPm = await db.prepare("INSERT INTO user_payment_methods (id, user_id, type, label, detail) SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM user_payment_methods WHERE user_id = ?) < 20")
      .bind(pubId("PM"), auth.uid, type, label, detail, auth.uid).run();
    if (!insPm?.meta?.changes) return json(request, { error: "You can save at most 20 payment methods — delete one first." }, 400);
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
  if (auth.status === "suspended" || auth.status === "frozen") return json(request, { error: "Your account is " + auth.status + ". Contact support." }, 400);
  const err = await checkPin(db, auth.uid, body.oldPin);
  if (err) return json(request, { error: err }, 400);
  const newPin = String(body.newPin || "");
  if (!/^\d{4,6}$/.test(newPin)) return json(request, { error: "New PIN must be 4-6 digits." }, 400);
  const fnv = hashSecret(newPin);
  await db.prepare("UPDATE users SET pin_hash = '', pin_hash_v2 = ?, pin_fail_count = 0, pin_locked_until = NULL WHERE id = ?")
    .bind(await pbkdf2Hash(fnv), auth.uid).run();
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
  if (localId !== auth.uid) {
    await recordSecurityEvent(env.DB, "login_fail");
    return json(request, { error: "Incorrect password." }, 400);
  }
  const id = pubId("STP");
  const expiresAt = new Date(Date.now() + 5 * 60000).toISOString();
  await db.prepare("INSERT INTO step_up_grants (id, user_id, expires_at) VALUES (?, ?, ?)").bind(id, auth.uid, expiresAt).run();
  return json(request, { ok: true, expiresAt });
}

const PUSH_HOST_OK = (host) =>
  host === "fcm.googleapis.com" || host === "android.googleapis.com" ||
  host === "updates.push.services.mozilla.com" || host.endsWith(".push.services.mozilla.com") ||
  host === "web.push.apple.com" || host.endsWith(".push.apple.com") ||
  host.endsWith(".notify.windows.com");
async function handlePushSubscribe(request, env, auth, body) {
  const db = env.DB;
  const endpoint = String(body.endpoint || "");
  const p256dh = String(body.keys?.p256dh || "");
  const authKey = String(body.keys?.auth || "");
  let host = "";
  try { const u = new URL(endpoint); if (u.protocol === "https:") host = u.hostname.toLowerCase(); } catch { /* invalid */ }
  if (!host || !PUSH_HOST_OK(host) || endpoint.length > 500 ||
      !/^[A-Za-z0-9_-]{20,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{10,100}$/.test(authKey)) {
    return json(request, { error: "Invalid subscription." }, 400);
  }
  await db.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth WHERE push_subscriptions.user_id = excluded.user_id")
    .bind(pubId("PSB"), auth.uid, endpoint, p256dh, authKey).run();
  // Cap 5 subscriptions per user, replacing the oldest (keep this one).
  try {
    await db.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint <> ? AND id NOT IN (SELECT id FROM push_subscriptions WHERE user_id = ? AND endpoint <> ? ORDER BY rowid DESC LIMIT 4)")
      .bind(auth.uid, endpoint, auth.uid, endpoint).run();
  } catch { /* ignore */ }
  return json(request, { ok: true });
}

async function handlePushUnsubscribe(request, env, auth, body) {
  const db = env.DB;
  await db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?").bind(String(body.endpoint || ""), auth.uid).run();
  return json(request, { ok: true });
}

async function handleSessionRevoke(request, env, auth, body) {
  const db = env.DB;
  const upd = await db.prepare("UPDATE user_sessions SET revoked = 1 WHERE id = ? AND user_id = ? AND revoked = 0").bind(String(body.id || ""), auth.uid).run();
  if (Number(upd?.meta?.changes || 0) > 0) await setSessionRevokedAt(db, auth.uid);
  return json(request, { ok: true, state: await loadState(db, auth.uid) });
}

// Client sign-out: revoke the caller's OWN current session so the device
// cannot silently re-bootstrap with the same login. Body may carry
// { sessionId }; the X-Session-Id header is used when it does not.
// Idempotent and best-effort by design (already-revoked/unknown ids
// still return ok) so sign-out never blocks on it.
async function handleSessionRevokeSelf(request, env, auth, body) {
  const db = env.DB;
  const sid = String(body.sessionId || body.id || request.headers.get("X-Session-Id") || "");
  let revoked = 0;
  if (sid) {
    const upd = await db.prepare("UPDATE user_sessions SET revoked = 1 WHERE id = ? AND user_id = ? AND revoked = 0").bind(sid, auth.uid).run();
    revoked = Number(upd?.meta?.changes || 0);
    if (revoked > 0) await setSessionRevokedAt(db, auth.uid);
  }
  return json(request, { ok: true, revoked });
}

async function handleProfileUpdate(request, env, auth, body) {
  const db = env.DB;
  if (auth.status === "suspended" || auth.status === "frozen") return json(request, { error: "Your account is " + auth.status + ". Contact support." }, 400);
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
  if (body.photo === null || isRasterDataUrl(body.photo)) {
    stmts.push(db.prepare("UPDATE user_profiles SET avatar_url = ? WHERE user_id = ?").bind(body.photo, auth.uid));
  } else if (body.photo != null) {
    return json(request, { error: "Profile photo must be a JPG, PNG, WebP or GIF image under about 900 KB." }, 400);
  }
  if (stmts.length) {
    try { await db.batch(stmts); } catch (e) { return json(request, { error: serverErr(e, "Profile save failed \u2014 please try again.") }, 500); }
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
  if (auth.status === "suspended" || auth.status === "frozen") return json(request, { error: "Your account is " + auth.status + ". Contact support." }, 400);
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
    deferBg(env, sendAndLog(env, db, { userId: auth.uid, to: "solution.home.bd@gmail.com", kind: "alert", subject: "🚨 New SECURITY support ticket — " + subject, text: "A user opened a security support chat.\n\nUser: " + (me?.username || "") + " (" + (me?.email || "") + ")\nSubject: " + subject + "\nMessage: " + message + "\n\nOpen the admin panel → Support to reply.", ip: null }));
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
    // Always notify the ticket owner on an admin reply — even when the
    // admin replies on their OWN ticket from the panel (owner report
    // 2026-12-23: the tk.user_id !== auth.uid guard silently swallowed
    // the user-account notification in exactly that case).
    if (asAdmin) await notifyServer(db, tk.user_id, "support", "Support replied", "The support team replied to your chat: " + tk.subject, "/support");
    if (!asAdmin) await notifyAdminsServer(db, "support", "Support chat reply", "New reply in: " + tk.subject, "/admin?tab=support", tk.route || undefined);
    // TXN auto-lookup: when the user mentions one of their transaction
    // ids, post a system summary of that transaction into the chat.
    if (!asAdmin) {
      const mTx = text.match(/TXN-[A-Z0-9]{6,12}/i);
      if (mTx) {
        const txRow = await db.prepare("SELECT * FROM transactions WHERE public_id = ? AND (user_id = ? OR counterparty = ?)").bind(mTx[0].toUpperCase(), tk.user_id, tk.user_id).first();
        if (txRow) {
          const when = new Date(isoOf(txRow.created_at)).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
          await db.prepare("INSERT INTO ticket_messages (id, ticket_id, sender, text) VALUES (?, ?, 'system', ?)").bind(pubId("MSG"), ticketId, "🧾 " + txRow.public_id + " · " + txRow.category + " · " + fmtUsdtW(Math.abs(Number(txRow.amount))) + " · " + txRow.status + " · " + when).run();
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
      // Atomic attempt claim before comparing (parallel guesses each
      // consume one of the 5 attempts); expiry/over-limit cancels once.
      const vClaim = await db.prepare("UPDATE support_tickets SET verify_attempts = verify_attempts + 1 WHERE id = ? AND verify_status = 'pending' AND verify_code_hash = ? AND verify_attempts < 5 AND verify_expires > ?")
        .bind(ticketId, tk.verify_code_hash, Date.now()).run();
      if (!vClaim?.meta?.changes) {
        const cancel = await db.prepare("UPDATE support_tickets SET verify_status = NULL, verify_code_hash = NULL, verify_expires = NULL, verify_attempts = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND verify_status = 'pending'").bind(ticketId).run();
        if (cancel?.meta?.changes) {
          await sysMsg(Date.now() > Number(tk.verify_expires || 0)
            ? "⌛ That verification code expired — ask support to send a new one."
            : "❌ Verification cancelled — too many incorrect codes. Ask support to start again.");
        }
      } else if ((await sha256Hex(ticketId + ":" + text)) === tk.verify_code_hash) {
        const won = await db.prepare("UPDATE support_tickets SET verify_status = 'verified', verify_code_hash = NULL, verify_expires = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND verify_status = 'pending' AND verify_code_hash = ?").bind(ticketId, tk.verify_code_hash).run();
        if (won?.meta?.changes) await sysMsg("✅ Verified successfully");
      } else {
        const after = await db.prepare("SELECT verify_attempts FROM support_tickets WHERE id = ?").bind(ticketId).first();
        if (Number(after?.verify_attempts || 0) >= 5) {
          const cancel = await db.prepare("UPDATE support_tickets SET verify_status = NULL, verify_code_hash = NULL, verify_expires = NULL, verify_attempts = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND verify_status = 'pending'").bind(ticketId).run();
          if (cancel?.meta?.changes) await sysMsg("❌ Verification cancelled — too many incorrect codes. Ask support to start again.");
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

// Atomic settings gate: exactly one caller (cron or an opportunistic
// request, across isolates) wins per interval. The value is a JSON
// number (epoch ms); the UPDATE only lands when the stored stamp is
// older than the cutoff, and INSERT OR IGNORE covers the first run.
async function claimSettingGate(db, key, intervalMs) {
  const now = Date.now();
  const upd = await db.prepare("UPDATE platform_settings SET value = ? WHERE key = ? AND CAST(value AS INTEGER) <= ?")
    .bind(JSON.stringify(now), key, now - intervalMs).run();
  if (Number(upd?.meta?.changes || 0) > 0) return true;
  const ins = await db.prepare("INSERT OR IGNORE INTO platform_settings (key, value) VALUES (?, ?)")
    .bind(key, JSON.stringify(now)).run();
  return Number(ins?.meta?.changes || 0) > 0;
}
let _sweepCheckedAt = 0;
async function supportSweep(db, env) {
  if (!(await claimSettingGate(db, "support_sweep_at", 10 * 60000))) return;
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
      deferBg(env, sendAndLog(env, db, { userId: t.user_id, to: "solution.home.bd@gmail.com", kind: "alert", subject: "⏰ Support chat waiting over 2 hours — " + t.subject, text: "A support chat has been waiting for a reply for over 2 hours.\n\nUser: " + (u?.username || "") + " (" + (u?.email || "") + ")\nSubject: " + t.subject + "\n\nOpen the admin panel → Support to reply.", ip: null }));
      await db.prepare("UPDATE support_tickets SET sla_alerted_at = CURRENT_TIMESTAMP WHERE id = ?").bind(t.id).run();
    }
    if (lastMsg.sender === "admin" && t.status === "processing" && Date.now() - lastAt > 24 * 3600000 && (!t.nudged_at || new Date(String(t.nudged_at).replace(" ", "T") + "Z").getTime() < updatedAt)) {
      await sysMsg(t.id, "👋 Just checking in — do you still need help with this? Reply here and we'll continue right where we left off.");
      await db.prepare("UPDATE support_tickets SET nudged_at = CURRENT_TIMESTAMP WHERE id = ?").bind(t.id).run();
    }
  }
}

// Daily pruning (cron; audit-3): logs/notifications older than 90 days
// and stale per-user auth-change markers. Rate-limit windows read only
// recent email_log rows (<= 24h), so 90 days is far outside every
// window. Each delete is independent — one failure never blocks rest.
async function pruneOldData(db) {
  if (!(await claimSettingGate(db, "prune_at", 24 * 3600000))) return;
  const cutoffMs = Date.now() - 90 * 86400000;
  const jobs = [
    ["audit_logs", "DELETE FROM audit_logs WHERE datetime(created_at) < datetime('now', '-90 days')", []],
    ["client_errors", "DELETE FROM client_errors WHERE datetime(created_at) < datetime('now', '-90 days')", []],
    ["notifications", "DELETE FROM notifications WHERE datetime(created_at) < datetime('now', '-90 days')", []],
    ["email_log", "DELETE FROM email_log WHERE created_at < ?", [cutoffMs]],
    // authchg:<uid> markers older than 90 days: any token issued before
    // the change is long past refresh usefulness for this check.
    ["authchg", "DELETE FROM platform_settings WHERE key LIKE 'authchg:%' AND json_valid(value) AND CAST(json_extract(value, '$.at') AS INTEGER) > 0 AND CAST(json_extract(value, '$.at') AS INTEGER) < ?", [cutoffMs]],
    // Expired PIN-reset grants are dead weight (5-minute lifetime).
    ["pinreset", "DELETE FROM platform_settings WHERE key LIKE 'pinreset:%' AND json_valid(value) AND CAST(json_extract(value, '$.exp') AS INTEGER) > 0 AND CAST(json_extract(value, '$.exp') AS INTEGER) < ?", [Date.now()]],
  ];
  for (const [name, sql, binds] of jobs) {
    try {
      const r = await db.prepare(sql).bind(...binds).run();
      const n = Number(r?.meta?.changes || 0);
      if (n) console.log("prune", name, n);
    } catch (e) { console.error("prune failed", name, String(e?.message || e)); }
  }
  invalidateSettingsCache();
}

// Scoped admin data (support/content): route-filtered tickets, card
// wishlist (support) and audit logs (content) — no wallet, phone or
// KYC-document PII. Full/finance may call it too and get all three.
async function handleAdminScopedData(request, env, auth) {
  const db = env.DB;
  if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403);
  const scope = auth.scope || "full";
  const tickets = await loadTickets(db, null, null, auth);
  let cardWishlist = [];
  if (scope === "support" || scope === "full" || scope === "finance") {
    const rows = await db.prepare("SELECT w.id AS id, w.user_id AS user_id, w.created_at AS created_at, u.username AS username, p.full_name AS full_name FROM card_wishlist w JOIN users u ON u.id = w.user_id LEFT JOIN user_profiles p ON p.user_id = u.id ORDER BY w.created_at DESC LIMIT 200").all();
    cardWishlist = rows.results.map((r) => ({ id: r.id, userId: r.user_id, name: r.full_name || "", username: r.username, createdAt: isoOf(r.created_at) }));
  }
  let auditLogs = [];
  if (scope === "content" || scope === "full" || scope === "finance") {
    const rows = await db.prepare("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100").all();
    auditLogs = rows.results.map((a) => ({ id: String(a.id), actor: a.actor, action: a.action, detail: a.detail, createdAt: isoOf(a.created_at) }));
  }
  return json(request, { ok: true, tickets, cardWishlist, auditLogs });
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
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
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
  if (tk.verify_status !== "verified") return json(request, { error: "Verify the user's identity in this chat first — the PIN can only be sent after verification." }, 403);
  const u = await getUserRow(db, tk.user_id);
  if (!u || !u.pin_hash) return json(request, { error: "This account's PIN cannot be recovered (it was set with the stronger verifier) — reset the PIN instead and tell the user the new one." }, 400);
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

// Remove self from the Cards wishlist (owner order 2026-12-22). No KYC
// gate on leaving; idempotent — removing when not listed still succeeds.
async function handleCardWishlistRemove(request, env, auth, body) {
  const db = env.DB;
  const r = await db.prepare("DELETE FROM card_wishlist WHERE user_id = ?").bind(auth.uid).run();
  if (r?.meta?.changes) {
    await notifyServer(db, auth.uid, "info", "Removed from the Cards wishlist", "You have been removed from the NovaWallet Cards wishlist. You can join again any time from the Cards page.", "/cards");
  }
  return json(request, { ok: true, removed: !!r?.meta?.changes });
}

// Admin removes a user from the Cards wishlist (owner order 2026-12-22).
// Finance/full scope, consistent with the overview that lists entries;
// support/content see the list read-only. Audit-logged; user notified and
// free to join again from the Cards page.
async function handleAdminCardWishlistRemove(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const targetUid = String(body.userId || "");
  if (!targetUid) return json(request, { error: "userId is required." }, 400);
  const guard = await adminTargetGuard(request, db, auth, targetUid);
  if (guard) return guard;
  const r = await db.prepare("DELETE FROM card_wishlist WHERE user_id = ?").bind(targetUid).run();
  if (r?.meta?.changes) {
    await auditLog(db, auth, "cards.wishlist.remove", "user " + targetUid);
    await notifyServer(db, targetUid, "info", "Removed from the Cards wishlist", "You have been removed from the NovaWallet Cards wishlist. You can join again any time from the Cards page.", "/cards");
  }
  return json(request, { ok: true, removed: !!r?.meta?.changes });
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
  if (!scopeAllowed(auth, ["support", "finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot view user extras.", 403);
  // Support scope gets a redacted view (audit-3): identity/status/notes
  // only — no money figures, no session ids, no IPs, no email subjects
  // or audit details (both can embed amounts).
  const support = auth.scope === "support";
  const u = await db.prepare("SELECT admin_notes, admin_tags FROM users WHERE id = ?").bind(targetUid).first();
  if (!u) return apiErr(request, "user_not_found", "User not found.", 404);
  const ses = await db.prepare("SELECT * FROM user_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 15").bind(targetUid).all();
  const eml = await db.prepare("SELECT * FROM email_log WHERE user_id = ? ORDER BY created_at DESC LIMIT 30").bind(targetUid).all();
  const aud = await db.prepare("SELECT * FROM audit_logs WHERE actor = ? OR detail LIKE ? ORDER BY created_at DESC LIMIT 40").bind(targetUid, "%" + targetUid + "%").all();
  const refBy = await db.prepare("SELECT r.referrer_id AS rid, p.full_name AS name, us.username AS username FROM referrals r JOIN users us ON us.id = r.referrer_id LEFT JOIN user_profiles p ON p.user_id = us.id WHERE r.referred_id = ?").bind(targetUid).first();
  const refs = await db.prepare("SELECT r.referred_id AS rid, r.created_at AS cat, p.full_name AS name, us.username AS username, us.level AS level, (SELECT status FROM kyc_submissions WHERE user_id = us.id ORDER BY created_at DESC LIMIT 1) AS kyc_status FROM referrals r JOIN users us ON us.id = r.referred_id LEFT JOIN user_profiles p ON p.user_id = us.id WHERE r.referrer_id = ? ORDER BY r.created_at DESC LIMIT 50").bind(targetUid).all();
  // Referral earnings split: deposit commissions are titled 'Referral
  // commission' (no note); the $5/$10 KYC bonuses carry note
  // 'referral_bonus_referee' / 'referral_bonus_referrer:<uid>'.
  const earn = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(CASE WHEN title = 'Referral commission' THEN amount ELSE 0 END), 0) AS commission, COALESCE(SUM(CASE WHEN substr(COALESCE(note, ''), 1, 15) = 'referral_bonus_' THEN amount ELSE 0 END), 0) AS bonus FROM transactions WHERE user_id = ? AND category = 'referral' AND status = 'completed'").bind(targetUid).first();
  const nowIso = new Date().toISOString();
  const sameIp = await db.prepare("SELECT DISTINCT s2.user_id AS uid2, s2.ip AS ip, p.full_name AS name, us.username AS username FROM user_sessions s1 JOIN user_sessions s2 ON s2.ip = s1.ip AND s2.user_id != s1.user_id JOIN users us ON us.id = s2.user_id LEFT JOIN user_profiles p ON p.user_id = us.id WHERE s1.user_id = ? AND s1.ip != '' AND s1.revoked = 0 AND s2.revoked = 0 AND s1.expires_at > ? AND s2.expires_at > ? LIMIT 10").bind(targetUid, nowIso, nowIso).all();
  const otp = await db.prepare("SELECT COUNT(*) AS n FROM email_log WHERE user_id = ? AND kind IN ('otp', 'verify') AND created_at >= ?").bind(targetUid, Date.now() - 7 * 86400000).first();
  // Same-device detection (audit-3): only live (non-revoked, unexpired)
  // sessions count. A device-label match alone is a WEAK signal (labels
  // are generic); it is a red flag only when the IP matches too.
  const sameDevice = await db.prepare("SELECT s2.user_id AS uid2, s2.device AS device, MAX(CASE WHEN s1.ip != '' AND s2.ip = s1.ip THEN 1 ELSE 0 END) AS same_ip, p.full_name AS name, us.username AS username FROM user_sessions s1 JOIN user_sessions s2 ON s2.device = s1.device AND s2.user_id != s1.user_id JOIN users us ON us.id = s2.user_id LEFT JOIN user_profiles p ON p.user_id = us.id WHERE s1.user_id = ? AND s1.device != '' AND s1.revoked = 0 AND s2.revoked = 0 AND s1.expires_at > ? AND s2.expires_at > ? GROUP BY s2.user_id, s2.device LIMIT 10").bind(targetUid, nowIso, nowIso).all();
  let earnPts = null;
  if (!support) {
    try {
      await ensureEarnSchema(db);
      const cfg2 = await getEarnCfg(db);
      const bal = await earnPointsBalance(db, targetUid);
      const led = await db.prepare("SELECT delta_pts, reason, kind, balance_after, created_at FROM earn_ledger WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20").bind(targetUid).all();
      earnPts = { balance: bal.balance, totalEarned: bal.totalEarned, totalConverted: bal.totalConverted, pointsPerUsd: cfg2.pointsPerUsd,
        recentLedger: led.results.map((r) => ({ deltaPts: Number(r.delta_pts), reason: r.reason, kind: r.kind, balanceAfter: Number(r.balance_after), createdAt: isoOf(r.created_at) })) };
    } catch { earnPts = null; }
  }
  const blocksMap = await getSettingKey(db, "user_feature_blocks", {});
  const limitsMap = await getSettingKey(db, "user_limits", {});
  const extrasRate = (await getSettings(db)).bdtPerUsd;
  await auditLog(db, auth, "user.extras_read", targetUid + " \u00B7 scope=" + (auth.scope || "full"));
  return json(request, { ok: true, extras: {
    notes: u.admin_notes || "", tags: u.admin_tags ? String(u.admin_tags).split(",").map(x => x.trim()).filter(Boolean) : [],
    sessions: ses.results.map(x => ({ id: support ? null : x.id, device: x.device || "", ip: support ? null : (x.ip || ""), createdAt: isoOf(x.created_at), lastSeenAt: x.last_seen_at ? isoOf(x.last_seen_at) : null, revoked: !!x.revoked, expired: sessionExpired(x) })),
    emails: eml.results.map(e => ({ id: e.id, kind: e.kind, subject: support ? null : e.subject, status: e.status, createdAt: new Date(Number(e.created_at)).toISOString() })),
    audit: aud.results.map(a => ({ id: String(a.id), actor: a.actor, action: a.action, detail: support ? null : a.detail, createdAt: isoOf(a.created_at) })),
    referredBy: refBy ? { id: refBy.rid, name: refBy.name || "", username: refBy.username } : null,
    referrals: refs.results.map(r => ({ id: r.rid, name: r.name || "", username: r.username, createdAt: isoOf(r.cat), level: Number(r.level || 1), kyc: r.kyc_status || "unverified" })),
    referralEarningsBdt: support ? null : Number(earn?.total || 0),
    referralCommissionBdt: support ? null : Number(earn?.commission || 0),
    referralBonusBdt: support ? null : Number(earn?.bonus || 0),
    sameIpUsers: sameIp.results.map(r => ({ id: r.uid2, name: r.name || "", username: r.username, ip: support ? null : r.ip })),
    sameDeviceUsers: sameDevice.results.map(r => ({ id: r.uid2, name: r.name || "", username: r.username, device: r.device, sameIp: Number(r.same_ip || 0) === 1, flag: Number(r.same_ip || 0) === 1 ? "red" : "weak" })),
    featureBlocks: featureBlocksView(blocksMap?.[targetUid]),
    userLimits: support ? null : userLimitsView(limitsMap?.[targetUid], extrasRate),
    earn: earnPts,
    otpCount7d: Number(otp?.n || 0),
    redacted: support,
  } });
}

async function handleAdminUserNotes(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["support", "finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot edit user notes.", 403);
  const targetUid = String(body.userId || "");
  const target = await db.prepare("SELECT role, admin_notes, admin_tags FROM users WHERE id = ?").bind(targetUid).first();
  if (!target) return apiErr(request, "user_not_found", "User not found.", 404);
  // Support cannot edit an admin's notes/tags; full/finance can.
  if (target.role === "admin" && auth.scope === "support") {
    return apiErr(request, "admin_target_denied", "Support admins cannot edit an admin account's notes.", 403);
  }
  const notes = String(body.notes || "").slice(0, 2000);
  // Tags: commas are stripped from each tag (a comma inside a tag must
  // not smuggle in extra tags), whitespace collapsed, 8-tag cap enforced.
  const tagList = [];
  if (Array.isArray(body.tags)) {
    for (const raw of body.tags) {
      const t = String(raw).replace(/,/g, " ").replace(/\s+/g, " ").trim().slice(0, 24).trim();
      if (t && !tagList.some((x) => x.toLowerCase() === t.toLowerCase())) tagList.push(t);
      if (tagList.length >= 8) break;
    }
  }
  const tags = tagList.join(",");
  const upd = await db.prepare("UPDATE users SET admin_notes = ?, admin_tags = ? WHERE id = ?").bind(notes, tags, targetUid).run();
  if (!upd.meta || Number(upd.meta.changes || 0) === 0) return apiErr(request, "user_not_found", "User not found.", 404);
  // Audit old->new tags and whether the note text changed (note content
  // itself never enters the audit log).
  await auditLog(db, auth, "user.notes", targetUid + " tags: " + (target.admin_tags || "-") + " -> " + (tags || "-") +
    " \u00B7 notes " + ((target.admin_notes || "") === notes ? "unchanged" : "changed (" + (target.admin_notes || "").length + " -> " + notes.length + " chars)"));
  return json(request, { ok: true, tags: tagList });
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
        if (!msg.includes("USER_NOT_FOUND")) return json(request, { error: serverErr(msg, "Could not delete the login. Nothing was deleted.") }, 502);
      }
    } catch (e) {
      return json(request, { error: serverErr(e, "Could not delete the login. Nothing was deleted.") }, 502);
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
    d("DELETE FROM earn_ledger WHERE user_id = ?", U),
    d("DELETE FROM earn_points WHERE user_id = ?", U),
    d("DELETE FROM earn_sessions WHERE user_id = ?", U),
    d("DELETE FROM earn_quiz_sessions WHERE user_id = ?", U),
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
    d("UPDATE transactions SET counterparty = NULL WHERE counterparty = ?", U),
    d("DELETE FROM transactions WHERE user_id = ?", U),
    d("DELETE FROM platform_settings WHERE key IN (?, ?, ?)", "authchg:" + U, "pinreset:" + U, "sessrevoke:" + U),
    d("DELETE FROM wallet_balances WHERE wallet_id IN (SELECT id FROM wallets WHERE user_id = ?)", U),
    d("DELETE FROM wallets WHERE user_id = ?", U),
    d("DELETE FROM user_profiles WHERE user_id = ?", U),
    d("DELETE FROM users WHERE id = ?", U),
  ]);
  // Remove per-user settings-map entries so no orphan blocks/limits
  // outlive the account.
  try {
    await setUserSettingEntry(db, "user_feature_blocks", U, {});
    await setUserSettingEntry(db, "user_limits", U, {});
    await setUserSettingEntry(db, "user_loan_limits", U, {});
  } catch { /* account is deleted; orphan cleanup is best effort */ }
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
  // Rate limit: max 30 admin user-messages/hour per admin. The audit row is
  // written first and counted (including this attempt), so parallel calls
  // cannot all slip past a stale count.
  try {
    await db.prepare("INSERT INTO audit_logs (id, actor, action, detail) VALUES (?, ?, 'user.message', ?)")
      .bind(pubId("AUD"), auth.uid, (targetUid + " " + title).slice(0, 300)).run();
    const recent = await db.prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE actor = ? AND action = 'user.message' AND created_at >= datetime('now', '-1 hour')").bind(auth.uid).first();
    if (Number(recent?.c || 0) > 30) return json(request, { error: "Too many messages sent in the last hour — please wait before sending more." }, 429);
  } catch { return json(request, { error: "Message could not be sent right now. Please try again." }, 503); }
  await notifyServer(db, targetUid, "account", title, text, "/");
  if (body.email) { try { await sendUserEmail(env, db, targetUid, "account", title, title, [text]); } catch { /* best effort */ } }
  return json(request, { ok: true });
}

async function handleAdminSessionRevoke(request, env, auth, body) {
  const db = env.DB;
  // Single-session revoke is finance/full only (audit-3): support loses it.
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot revoke sessions.", 403);
  const sid = String(body.sessionId || "");
  const row = await db.prepare("SELECT user_id FROM user_sessions WHERE id = ?").bind(sid).first();
  if (!row) return apiErr(request, "session_not_found", "Session not found.", 404);
  const sg = await adminTargetGuard(request, db, auth, row.user_id);
  if (sg) return sg;
  await db.prepare("UPDATE user_sessions SET revoked = 1 WHERE id = ?").bind(sid).run();
  await setSessionRevokedAt(db, row.user_id);
  await auditLog(db, auth, "user.session_revoke", row.user_id + " " + sid);
  return json(request, { ok: true });
}

async function handleAdminSessionRevokeAll(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot force-logout users.", 403);
  const targetUid = String(body.userId || "");
  if (!targetUid) return apiErr(request, "user_id_required", "A userId is required.", 400);
  const target = await getUserRow(db, targetUid);
  if (!target) return apiErr(request, "user_not_found", "User not found.", 404);
  const fg = await adminTargetGuard(request, db, auth, targetUid, target);
  if (fg) return fg;
  // Force-logout also kills push subscriptions, so a signed-out device
  // stops receiving account notifications.
  const [upd, pushDel] = await db.batch([
    db.prepare("UPDATE user_sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0").bind(targetUid),
    db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").bind(targetUid),
  ]);
  const revoked = Number(upd?.meta?.changes || 0);
  const pushRevoked = Number(pushDel?.meta?.changes || 0);
  await setSessionRevokedAt(db, targetUid);
  await auditLog(db, auth, "user.force_logout", targetUid + " \u00B7 " + revoked + " session(s) \u00B7 " + pushRevoked + " push subscription(s)");
  return json(request, { ok: true, revoked, pushRevoked });
}

async function handleAdminUserFeatureBlocks(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const targetUid = String(body.userId || "");
  if (!targetUid) return apiErr(request, "user_id_required", "A userId is required.", 400);
  const target = await getUserRow(db, targetUid);
  if (!target) return apiErr(request, "user_not_found", "User not found.", 404);
  const fg = await adminTargetGuard(request, db, auth, targetUid, target);
  if (fg) return fg;
  const blocks = sanitizeFeatureBlocks(body.blocks);
  await setUserSettingEntry(db, "user_feature_blocks", targetUid, blocks);
  const blocked = FEATURE_BLOCK_KEYS.filter((k) => blocks[k]);
  await auditLog(db, auth, "user.feature_blocks", targetUid + " \u00B7 " + (blocked.length ? blocked.join(",") : "none"));
  return json(request, { ok: true, blocks: featureBlocksView(blocks) });
}

async function handleAdminUserLimits(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const targetUid = String(body.userId || "");
  if (!targetUid) return apiErr(request, "user_id_required", "A userId is required.", 400);
  const target = await getUserRow(db, targetUid);
  if (!target) return apiErr(request, "user_not_found", "User not found.", 404);
  const lg = await adminTargetGuard(request, db, auth, targetUid, target);
  if (lg) return lg;
  const hasDaily = Object.prototype.hasOwnProperty.call(body, "dailyOutflowUsdt");
  const hasDepMax = Object.prototype.hasOwnProperty.call(body, "depositMaxUsdt");
  for (const [has, v] of [[hasDaily, body.dailyOutflowUsdt], [hasDepMax, body.depositMaxUsdt]]) {
    if (has && v !== null && !(typeof v === "number" && isFinite(v) && v > 0)) {
      return apiErr(request, "invalid_limit", "Limits must be positive numbers in USDT, or null to clear.", 400);
    }
  }
  const rate = (await getSettings(db)).bdtPerUsd;
  // Hard caps (audit-3): a per-user override can never exceed these, no
  // matter what a scoped admin types. Daily cap is in BDT terms
  // (10,000,000) converted at the live rate for the error message.
  const DAILY_CAP_BDT = 10000000;
  if (hasDepMax && body.depositMaxUsdt !== null && body.depositMaxUsdt > 100000) {
    return apiErr(request, "invalid_limit", "Deposit limit cannot exceed 100,000 USDT.", 400);
  }
  if (hasDaily && body.dailyOutflowUsdt !== null && Math.round(body.dailyOutflowUsdt * rate) > DAILY_CAP_BDT) {
    return apiErr(request, "invalid_limit", "Daily outflow limit cannot exceed about " + Math.floor(DAILY_CAP_BDT / rate).toLocaleString("en-US") + " USDT at the current rate.", 400);
  }
  // Tiny values that would round to 0 are rejected, never silently
  // treated as "clear the limit".
  if (hasDaily && body.dailyOutflowUsdt !== null && Math.round(body.dailyOutflowUsdt * rate) < 1) {
    return apiErr(request, "invalid_limit", "Daily outflow limit is too small. Enter a larger amount, or null to clear.", 400);
  }
  if (hasDepMax && body.depositMaxUsdt !== null && Math.round(body.depositMaxUsdt * 100) / 100 < 0.01) {
    return apiErr(request, "invalid_limit", "Deposit limit is too small \u2014 it rounds to 0 USDT. Enter at least 0.01 USDT, or null to clear.", 400);
  }
  const existing = (await getSettingKey(db, "user_limits", {}))?.[targetUid] || {};
  const entry = {};
  if (Number(existing.dailyOutflowBdt) > 0) entry.dailyOutflowBdt = Number(existing.dailyOutflowBdt);
  if (Number(existing.depositMaxUsdt) > 0) entry.depositMaxUsdt = Number(existing.depositMaxUsdt);
  if (hasDaily) {
    if (body.dailyOutflowUsdt === null) delete entry.dailyOutflowBdt;
    else entry.dailyOutflowBdt = Math.round(body.dailyOutflowUsdt * rate);
  }
  if (hasDepMax) {
    if (body.depositMaxUsdt === null) delete entry.depositMaxUsdt;
    else entry.depositMaxUsdt = Math.round(body.depositMaxUsdt * 100) / 100;
  }
  await setUserSettingEntry(db, "user_limits", targetUid, entry);
  const limits = userLimitsView(entry, rate);
  await auditLog(db, auth, "user.limits", targetUid + " \u00B7 dailyOutflowUsdt=" + (limits.dailyOutflowUsdt ?? "null") + " depositMaxUsdt=" + (limits.depositMaxUsdt ?? "null"));
  return json(request, { ok: true, limits });
}

// Read-only impersonation-style view of one user for support/finance admins.
// No PIN, no KYC document number.
async function handleAdminUserView(request, env, auth, targetUid) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["support", "finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot view users.", 403);
  // Support scope: identity/status/KYC only — balances, holdings and
  // every money amount are redacted to null (audit-3).
  const support = auth.scope === "support";
  const u = await getUserRow(db, targetUid);
  if (!u) return apiErr(request, "user_not_found", "User not found.", 404);
  const kycRow = await db.prepare("SELECT status FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(targetUid).first();
  const wallet = await getWallet(db, targetUid);
  const bals = wallet ? await getBalances(db, wallet.id) : new Map();
  const holdings = {};
  for (const [cur, b] of bals) if (cur !== "BDT" && b.available > 0) holdings[cur] = b.available;
  const stkRows = await db.prepare("SELECT * FROM stakes WHERE user_id = ? ORDER BY created_at DESC").bind(targetUid).all();
  const loanRows = await db.prepare("SELECT * FROM loans WHERE user_id = ? ORDER BY created_at DESC").bind(targetUid).all();
  const txRows = await db.prepare("SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 20").bind(targetUid).all();
  await auditLog(db, auth, "user.view_read", targetUid + " \u00B7 scope=" + (auth.scope || "full"));
  return json(request, { ok: true, view: {
    user: {
      id: u.id, name: u.full_name || "", username: u.username, email: u.email,
      level: Number(u.level), kyc: kycRow?.status ?? "unverified", status: u.status,
      createdAt: isoOf(u.created_at), referralCode: u.referral_code,
      notes: u.admin_notes || "",
      tags: u.admin_tags ? String(u.admin_tags).split(",").map((x) => x.trim()).filter(Boolean) : [],
    },
    wallet: support
      ? { availableBdt: null, lockedBdt: null, holdings: null }
      : { availableBdt: balOf(bals, "BDT"), lockedBdt: lockedOf(bals, "BDT"), holdings },
    stakes: stkRows.results.map((x) => ({ id: x.id, amountBdt: support ? null : Number(x.amount), apy: Number(x.apy), termDays: Number(x.term_days), status: x.status, startAt: isoOf(x.start_at) })),
    loans: loanRows.results.map((l) => ({ id: l.id, principalBdt: support ? null : Number(l.principal), paidBdt: support ? null : Number(l.paid), status: l.status, months: Number(l.months), createdAt: isoOf(l.created_at) })),
    txs: txRows.results.map((t) => ({ id: t.public_id, category: t.category, title: t.title, amountBdt: support ? null : Number(t.amount), feeBdt: support ? null : Number(t.fee), currency: t.currency, status: t.status, createdAt: isoOf(t.created_at) })),
    redacted: support,
  } });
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
  { level: 2, name: 'Level 2', tagline: 'For verified everyday users', dailyLimit: 50000, monthlyLimit: 500000, loanLimit: 30000, depositRequired: 10000, feeDiscountPct: 5, requirement: 'Total deposits of about 82.64 USDT OR 50 referrals', gradient: 'from-slate-400 to-slate-600' },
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
  if (target === auth.uid) return json(request, { error: "You cannot change your own account status." }, 400);
  if (u.role === "admin" && auth.scope !== "full") return json(request, { error: "Only the full admin can change another admin's status." }, 403);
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
  if (target === auth.uid && auth.scope !== "full") return json(request, { error: "You cannot change your own level." }, 403);
  const prevLevel = Number(u.level);
  await db.prepare("UPDATE users SET level = ? WHERE id = ?").bind(level, target).run();
  await auditLog(db, auth, "level.set", target + " → Level " + level);
  await notifyServer(db, target, "security", "Account level changed", "An admin set your account to Level " + level + ".", null);
  await sendUserEmail(env, db, target, "account", level > prevLevel ? "Your NovaWallet level was upgraded — you are now Level " + level + " 🎉" : "Your NovaWallet level was updated to Level " + level, level > prevLevel ? "Level upgraded" : "Level updated", ["Your account level was changed from Level " + prevLevel + " to Level " + level + " by our team.", level > prevLevel ? "Your new limits and benefits are active right away." : "If you have questions about this change, reply to this email or open a support chat."], "Level " + level);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminLevelDef(request, env, auth, body) {
  const db = env.DB;
  if (auth.scope !== "full") return json(request, { error: "scope_denied" }, 403);
  const level = Math.round(Number(body.level));
  const patch = body.patch || {};
  const defs = await getSettingKey(db, "levels", null) || LEVEL_DEFAULTS.slice();
  const def = defs.find((x) => x.level === level);
  if (!def) return json(request, { error: "Level not found." }, 404);
  for (const k of ["name", "tagline", "requirement", "gradient"]) if (typeof patch[k] === "string") def[k] = patch[k].slice(0, 200);
  for (const k of ["dailyLimit", "monthlyLimit", "loanLimit", "depositRequired", "feeDiscountPct"]) if (typeof patch[k] === "number" && isFinite(patch[k])) def[k] = Math.min(k === "feeDiscountPct" ? 90 : 10000000, Math.max(0, Math.round(patch[k])));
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
  if (row.user_id === auth.uid && auth.scope !== "full") return json(request, { error: "You cannot decide your own level request." }, 403);
  const ok = !!body.ok;
  const lvlClaim = await db.prepare("UPDATE level_upgrade_requests SET status = ?, reviewed_by = ? WHERE id = ? AND status = 'pending'")
    .bind(ok ? "approved" : "rejected", auth.uid, row.id).run();
  if (!lvlClaim?.meta?.changes) return json(request, { error: "Request not found or already decided." }, 404);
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
  if (auth.scope !== "full") return apiErr(request, "scope_denied", "Only the full admin can change platform settings.", 403);
  const s = body.settings;
  if (!s || typeof s !== "object" || Array.isArray(s)) {
    return apiErr(request, "invalid_settings", "Settings must be sent as an object.", 400);
  }
  const bad = (detail) => apiErr(request, "invalid_settings", detail, 400);
  // Validate EVERYTHING first, write nothing until the whole save is
  // known-good (audit-3): a rejected save never partially applies.
  const num = (v) => typeof v === "number" && isFinite(v);
  const range = (key, label, min, max) => {
    if (s[key] == null) return null;
    if (!num(s[key]) || s[key] < min || s[key] > max) {
      return label + " must be a number between " + min.toLocaleString("en-US") + " and " + max.toLocaleString("en-US") + ".";
    }
    return null;
  };
  for (const e of [
    range("sendFeePct", "Send fee percent", 0, 100),
    range("minSendUsdt", "Minimum send (USDT)", 0, 10000),
    range("minCashoutUsdt", "Minimum cash out (USDT)", 0, 10000),
    range("cashoutFeePct", "Cash out fee percent", 0, 100),
    range("referralPct", "Referral commission percent", 0, 100),
    range("loanRatePct", "Loan rate percent", 0, 100),
    range("minLoan", "Minimum loan", 1, 10000000),
    range("maxLoan", "Maximum loan", 1, 100000000),
    range("loanLimit", "Loan limit", 0, 100000000),
    range("bdtPerUsd", "BDT per USD rate", 1, 100000),
    range("stepUpThresholdBdt", "Step-up threshold", 0, 100000000),
    range("firstDepositBonusPct", "First deposit bonus percent", 0, 200),
    range("firstDepositBonusCapUsdt", "First deposit bonus cap (USDT)", 0, 100000),
    range("earnPointsPerUsd", "Earn points per USDT", 10, 1000000),
    range("earnMinConvertPts", "Earn minimum convert points", 1, 10000000),
    range("earnReducedRatePct", "Earn reduced rate percent", 0, 100),
    range("earnPoolPct", "Earn pool percent of fees", 0, 100),
    range("earnPoolFloorUsdt", "Earn pool daily floor (USDT)", 0, 100000),
    range("earnPoolCapUsdt", "Earn pool daily cap (USDT)", 0, 1000000),
    range("earnAdMinSeconds", "Earn ad minimum seconds", 0, 120),
    range("earnDrawPrizePts", "Earn draw prize points", 0, 10000000),
    range("earnDrawMinDays", "Earn draw minimum check-in days", 1, 7),
    range("earnIpDailyPtsCap", "Earn per-IP daily points cap", 0, 10000000),
    range("earnDailyTaskPts", "Earn daily task reward points", 0, 1000000),
    range("earnAdTasksPerDay", "Earn ad tasks per day", 0, 100),
    range("earnAdTaskPts", "Earn ad task reward points", 0, 1000000),
    range("earnQuizQuestions", "Earn quiz questions", 3, 30),
    range("earnQuizPerCorrectBdt", "Earn quiz reward per correct (BDT)", 0, 1000),
    range("earnQuizMaxWrong", "Earn quiz max wrong answers", 1, 10),
  ]) if (e) return bad(e);
  if (s.earnAdEnabled != null && typeof s.earnAdEnabled !== "boolean") return bad("Earn ads enabled must be true or false.");
  if (s.earnConvertRequiresDeposit != null && typeof s.earnConvertRequiresDeposit !== "boolean") return bad("Earn convert-requires-deposit must be true or false.");
  if (s.earnAdSnippet != null && (typeof s.earnAdSnippet !== "string" || s.earnAdSnippet.length > 20000)) return bad("Earn ad snippet must be text up to 20,000 characters.");
  if (s.maintenance != null && typeof s.maintenance !== "boolean") return bad("Maintenance must be true or false.");
  if (s.platformName != null && (typeof s.platformName !== "string" || !s.platformName.trim() || s.platformName.trim().length > 40)) {
    return bad("Platform name must be 1-40 characters.");
  }
  if (s.features != null) {
    if (typeof s.features !== "object" || Array.isArray(s.features)) return bad("Features must be an object of true/false switches.");
    for (const [k, v] of Object.entries(s.features)) {
      if (!(k in FEATURE_DEFAULTS)) return bad("Unknown feature switch: " + k + ".");
      if (typeof v !== "boolean") return bad("Feature switch " + k + " must be true or false.");
    }
  }
  // Current values (for merged validation + old->new audit).
  const [curFees, curReferral, curLoan, curRates, curMaint, curPlatform, curFeatures, curSecurity, curPromo, curPayMethods, curEarn] = await Promise.all([
    getSettingKey(db, "fees", {}), getSettingKey(db, "referral", {}), getSettingKey(db, "loan", {}),
    getSettingKey(db, "rates", {}), getSettingKey(db, "maintenance", { enabled: false }),
    getSettingKey(db, "platform", { name: "NovaWallet" }), getFeatures(db),
    getSettingKey(db, "security", {}), getSettingKey(db, "promo", {}), getSettingKey(db, "paymethods", []), getSettingKey(db, "earn", {}),
  ]);
  const mergedLoan = {
    rate_pct: s.loanRatePct ?? curLoan.rate_pct ?? 12,
    min: s.minLoan ?? curLoan.min ?? 1000,
    max: s.maxLoan ?? curLoan.max ?? 100000,
    limit: s.loanLimit ?? curLoan.limit ?? 100000,
  };
  if (!(Number(mergedLoan.min) < Number(mergedLoan.max))) {
    return bad("Minimum loan must be less than maximum loan.");
  }
  // Payment methods: shape-validated, capped, cleaned to known fields.
  // Owner's rule (2026-12-21): only ONE Binance Pay and ONE Bank account.
  // Editing pre-existing duplicate-kind rows stays allowed while that
  // kind's count does not increase (legacy duplicates can be fixed or
  // removed, never grown).
  let cleanPayMethods = null;
  if (s.payMethods != null) {
    if (!Array.isArray(s.payMethods)) return bad("Payment methods must be a list.");
    if (s.payMethods.length > 50) return bad("At most 50 payment methods can be saved.");
    const PM_TEXT = { label: 80, accountName: 120, accountNumber: 200, routing: 60, swift: 60, branch: 120, network: 80, detail: 300 };
    const seenIds = new Set();
    cleanPayMethods = [];
    for (const m of s.payMethods) {
      if (!m || typeof m !== "object" || Array.isArray(m)) return bad("Each payment method must be an object.");
      for (const k of Object.keys(m)) {
        if (!["id", "kind", "type", "verification", ...Object.keys(PM_TEXT)].includes(k)) return bad("Unknown payment method field: " + k + ".");
      }
      if (typeof m.id !== "string" || !m.id.trim() || m.id.length > 64) return bad("Each payment method needs an id (max 64 characters).");
      if (seenIds.has(m.id)) return bad("Duplicate payment method id: " + m.id + ".");
      seenIds.add(m.id);
      if (!["bank", "crypto", "binance", "mfs"].includes(m.kind)) return bad("Payment method kind must be bank, crypto, binance or mfs.");
      if (m.type != null && !["bank", "crypto"].includes(m.type)) return bad("Payment method type must be bank or crypto.");
      if (m.verification != null && !["manual", "auto"].includes(m.verification)) return bad("Payment method verification must be manual or auto.");
      if (typeof m.label !== "string" || !m.label.trim()) return bad("Each payment method needs a label.");
      const clean = { id: m.id, kind: m.kind };
      if (m.type != null) clean.type = m.type;
      for (const [k, max] of Object.entries(PM_TEXT)) {
        if (m[k] == null) continue;
        if (typeof m[k] !== "string" || m[k].length > max) return bad("Payment method " + k + " must be text up to " + max + " characters.");
        if (m[k].trim()) clean[k] = m[k].trim();
      }
      if (m.verification != null) clean.verification = m.verification;
      cleanPayMethods.push(clean);
    }
    const existing = Array.isArray(curPayMethods) ? curPayMethods : [];
    for (const kind of ["binance", "bank"]) {
      const next = cleanPayMethods.filter((m) => m.kind === kind).length;
      const prev = existing.filter((m) => m && m.kind === kind).length;
      if (next > 1 && next > prev) {
        return bad("Only one " + (kind === "binance" ? "Binance Pay" : "Bank") + " account can be added \u2014 edit the existing one.");
      }
    }
  }
  // Build the full write set + old->new audit lines, then one D1 batch.
  const writes = []; // [settingsKey, value]
  const changes = []; // audit detail strings
  const note = (label, oldV, newV) => {
    if (JSON.stringify(oldV ?? null) !== JSON.stringify(newV ?? null)) {
      changes.push(label + ": " + JSON.stringify(oldV ?? null) + " -> " + JSON.stringify(newV ?? null));
    }
  };
  if (s.sendFeePct != null || s.cashoutFeePct != null || s.minSendUsdt != null || s.minCashoutUsdt != null) {
    const v = { send_pct: s.sendFeePct ?? curFees.send_pct ?? 0.5, cashout_pct: s.cashoutFeePct ?? curFees.cashout_pct ?? 1.5, min_send_usdt: s.minSendUsdt ?? curFees.min_send_usdt ?? 10, min_cashout_usdt: s.minCashoutUsdt ?? curFees.min_cashout_usdt ?? 10 };
    writes.push(["fees", v]);
    note("sendFeePct", curFees.send_pct ?? 0.5, v.send_pct);
    note("cashoutFeePct", curFees.cashout_pct ?? 1.5, v.cashout_pct);
    note("minSendUsdt", curFees.min_send_usdt ?? 10, v.min_send_usdt);
    note("minCashoutUsdt", curFees.min_cashout_usdt ?? 10, v.min_cashout_usdt);
  }
  if (s.referralPct != null) {
    writes.push(["referral", { commission_pct: s.referralPct }]);
    note("referralPct", curReferral.commission_pct ?? 5, s.referralPct);
  }
  if (s.loanRatePct != null || s.minLoan != null || s.maxLoan != null || s.loanLimit != null) {
    writes.push(["loan", mergedLoan]);
    note("loanRatePct", curLoan.rate_pct ?? 12, mergedLoan.rate_pct);
    note("minLoan", curLoan.min ?? 1000, mergedLoan.min);
    note("maxLoan", curLoan.max ?? 100000, mergedLoan.max);
    note("loanLimit", curLoan.limit ?? 100000, mergedLoan.limit);
  }
  if (s.bdtPerUsd != null) {
    writes.push(["rates", { bdt_per_usd: s.bdtPerUsd }]);
    note("bdtPerUsd", curRates.bdt_per_usd ?? 121, s.bdtPerUsd);
  }
  if (s.maintenance != null) {
    writes.push(["maintenance", { enabled: s.maintenance }]);
    note("maintenance", !!curMaint.enabled, s.maintenance);
  }
  if (s.platformName != null) {
    const name = s.platformName.trim();
    writes.push(["platform", { name }]);
    note("platformName", curPlatform.name || "NovaWallet", name);
  }
  if (s.features != null) {
    const v = { ...FEATURE_DEFAULTS, ...s.features };
    writes.push(["features", v]);
    note("features", curFeatures, v);
  }
  if (s.stepUpThresholdBdt != null) {
    writes.push(["security", { stepUpThresholdBdt: s.stepUpThresholdBdt }]);
    note("stepUpThresholdBdt", Number(curSecurity.stepUpThresholdBdt) || 0, s.stepUpThresholdBdt);
  }
  if (s.firstDepositBonusPct != null || s.firstDepositBonusCapUsdt != null) {
    const v = {
      firstDepositBonusPct: s.firstDepositBonusPct ?? curPromo.firstDepositBonusPct ?? 100,
      firstDepositBonusCapUsdt: s.firstDepositBonusCapUsdt ?? curPromo.firstDepositBonusCapUsdt ?? 100,
    };
    writes.push(["promo", v]);
    note("firstDepositBonusPct", curPromo.firstDepositBonusPct ?? 100, v.firstDepositBonusPct);
    note("firstDepositBonusCapUsdt", curPromo.firstDepositBonusCapUsdt ?? 100, v.firstDepositBonusCapUsdt);
  }
  const earnKeys = ["earnPointsPerUsd", "earnMinConvertPts", "earnReducedRatePct", "earnPoolPct", "earnPoolFloorUsdt", "earnPoolCapUsdt", "earnAdMinSeconds", "earnDrawPrizePts", "earnDrawMinDays", "earnIpDailyPtsCap", "earnAdEnabled", "earnConvertRequiresDeposit", "earnAdSnippet", "earnDailyTaskPts", "earnAdTasksPerDay", "earnAdTaskPts", "earnQuizQuestions", "earnQuizPerCorrectBdt", "earnQuizMaxWrong"];
  if (earnKeys.some((k) => s[k] != null)) {
    const v = {
      pointsPerUsd: s.earnPointsPerUsd ?? curEarn.pointsPerUsd ?? 1000,
      minConvertPts: s.earnMinConvertPts ?? curEarn.minConvertPts ?? 1000,
      reducedRatePct: s.earnReducedRatePct ?? curEarn.reducedRatePct ?? 25,
      poolPct: s.earnPoolPct ?? curEarn.poolPct ?? 20,
      poolFloorUsdt: s.earnPoolFloorUsdt ?? curEarn.poolFloorUsdt ?? 1,
      poolCapUsdt: s.earnPoolCapUsdt ?? curEarn.poolCapUsdt ?? 0,
      adMinSeconds: s.earnAdMinSeconds ?? curEarn.adMinSeconds ?? 8,
      drawPrizePts: s.earnDrawPrizePts ?? curEarn.drawPrizePts ?? 5000,
      drawMinDays: s.earnDrawMinDays ?? curEarn.drawMinDays ?? 5,
      ipDailyPtsCap: s.earnIpDailyPtsCap ?? curEarn.ipDailyPtsCap ?? 5000,
      adEnabled: s.earnAdEnabled ?? curEarn.adEnabled ?? true,
      convertRequiresDeposit: s.earnConvertRequiresDeposit ?? curEarn.convertRequiresDeposit ?? true,
      adSnippet: s.earnAdSnippet ?? curEarn.adSnippet ?? "",
      dailyTaskPts: s.earnDailyTaskPts ?? curEarn.dailyTaskPts ?? 100,
      adTasksPerDay: s.earnAdTasksPerDay ?? curEarn.adTasksPerDay ?? 5,
      adTaskPts: s.earnAdTaskPts ?? curEarn.adTaskPts ?? 50,
      quizQuestions: s.earnQuizQuestions ?? curEarn.quizQuestions ?? 10,
      quizPerCorrectBdt: s.earnQuizPerCorrectBdt ?? curEarn.quizPerCorrectBdt ?? 2,
      quizMaxWrong: s.earnQuizMaxWrong ?? curEarn.quizMaxWrong ?? 3,
    };
    writes.push(["earn", v]);
    // Audit every change except the snippet body (length only).
    for (const k of Object.keys(v)) {
      if (k === "adSnippet") {
        if (String(curEarn.adSnippet || "") !== String(v.adSnippet || "")) changes.push("earnAdSnippet: " + String(curEarn.adSnippet || "").length + " chars -> " + String(v.adSnippet || "").length + " chars");
      } else note("earn." + k, curEarn[k] ?? EARN_DEFAULTS[k], v[k]);
    }
  }
  if (cleanPayMethods) {
    writes.push(["paymethods", cleanPayMethods]);
    // Audit counts/kinds only \u2014 account numbers never enter the audit log.
    const kinds = (list) => ["bank", "crypto", "binance", "mfs"].map((k) => k + "=" + (Array.isArray(list) ? list.filter((m) => m && m.kind === k).length : 0)).join(",");
    if (JSON.stringify(curPayMethods) !== JSON.stringify(cleanPayMethods)) {
      changes.push("payMethods: " + (Array.isArray(curPayMethods) ? curPayMethods.length : 0) + " (" + kinds(curPayMethods) + ") -> " +
        cleanPayMethods.length + " (" + kinds(cleanPayMethods) + ")");
    }
  }
  if (writes.length) {
    await db.batch(writes.map(([key, value]) =>
      db.prepare("INSERT INTO platform_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(key, JSON.stringify(value))));
    invalidateSettingsCache();
  }
  if (changes.length) {
    for (const c of changes) await auditLog(db, auth, "settings.update", c);
  } else {
    await auditLog(db, auth, "settings.update", "no changes (" + Object.keys(s).join(",") + ")");
  }
  return json(request, { ok: true, overview: await overviewFor(db, auth), state: await loadState(db, auth.uid) });
}

async function handleAdminBroadcast(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["content", "finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot send broadcasts.", 403);
  const title = String(body.title || "").trim().slice(0, 120);
  const text = String(body.body || "").trim().slice(0, 500);
  if (!title || !text) return apiErr(request, "broadcast_empty", "Title and message are required.", 400);
  // Atomic rate limit (audit-3): the claim/audit row is inserted FIRST
  // and counted including itself, so parallel broadcasts cannot all pass
  // a stale count. Max 5 broadcasts/hour per admin. The claim row is
  // updated with the final counts below, so it stays the one audit row.
  const claimId = pubId("AUD");
  try {
    await db.prepare("INSERT INTO audit_logs (id, actor, action, detail) VALUES (?, ?, 'broadcast', ?)")
      .bind(claimId, auth.uid, (title + " (claim)").slice(0, 300)).run();
    const recent = await db.prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE actor = ? AND action = 'broadcast' AND created_at >= datetime('now', '-1 hour')").bind(auth.uid).first();
    if (Number(recent?.c || 0) > 5) return apiErr(request, "broadcast_rate_limited", "Broadcast limit reached (5 per hour) \u2014 try again later.", 429);
  } catch (e) {
    return apiErr(request, "broadcast_unavailable", serverErr(e, "Broadcast could not be sent right now. Please try again."), 503);
  }
  // Suspended users are skipped entirely (no notification, no email).
  const users = await db.prepare("SELECT id, email, status FROM users ORDER BY created_at ASC").all();
  const recipients = users.results.filter((u) => u.status !== "suspended");
  const skippedSuspended = users.results.length - recipients.length;
  const stmts = recipients.map((u) => db.prepare("INSERT INTO notifications (id, user_id, kind, title, body, link) VALUES (?, ?, 'announcement', ?, ?, NULL)")
    .bind(pubId("NTF"), u.id, title, text));
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  // Optional email copy, capped (audit-3): at most 200 recipients per
  // broadcast and 500 queued per rolling 24h across all broadcasts.
  // Queue rows are logged BEFORE sending (kind 'announcement_queue'), so
  // parallel broadcasts count each other's queued mail and the daily cap
  // holds. Counts are reported honestly: emailQueued = accepted into
  // the background send queue; emailNotQueued = eligible recipients the
  // caps left out. Per-recipient delivery results land in email_log.
  let emailQueued = 0, emailNotQueued = 0, emailEligible = 0;
  if (body.email === true) {
    const eligible = recipients.filter((u) => u.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(u.email).trim()) && !/@novawallet\.app$/i.test(String(u.email).trim()));
    emailEligible = eligible.length;
    let dailyUsed = 0;
    try {
      const r = await db.prepare("SELECT COUNT(*) AS c FROM email_log WHERE kind = 'announcement_queue' AND created_at > ?").bind(Date.now() - 86400000).first();
      dailyUsed = Number(r?.c || 0);
    } catch { dailyUsed = 500; /* fail closed on the email cap */ }
    const allowed = Math.max(0, Math.min(200, 500 - dailyUsed));
    const queued = eligible.slice(0, allowed);
    emailQueued = queued.length;
    emailNotQueued = eligible.length - queued.length;
    if (queued.length) {
      const qStmts = queued.map((u) => db.prepare("INSERT INTO email_log (user_id, to_email, kind, subject, status, error, ip, created_at) VALUES (?, ?, 'announcement_queue', ?, 'queued', NULL, NULL, ?)")
        .bind(u.id, u.email, title.slice(0, 200), Date.now()));
      for (let i = 0; i < qStmts.length; i += 100) await db.batch(qStmts.slice(i, i + 100));
      const mail = brandedEmail(title, [text]);
      deferBg(env, (async () => {
        for (const u of queued) {
          try { await sendAndLog(env, db, { userId: u.id, to: u.email, kind: "announcement", subject: title, text: mail.text, html: mail.html }); } catch { /* per-recipient result is in email_log */ }
        }
      })());
    }
  }
  try {
    await db.prepare("UPDATE audit_logs SET detail = ? WHERE id = ?")
      .bind((title + " \u2192 " + recipients.length + " users" + (skippedSuspended ? " (" + skippedSuspended + " suspended skipped)" : "") +
        (body.email === true ? " \u00B7 email queued " + emailQueued + "/" + emailEligible : "")).slice(0, 300), claimId).run();
  } catch { /* claim row already records the broadcast */ }
  return json(request, {
    ok: true, sent: recipients.length, skippedSuspended,
    emailed: emailQueued, emailQueued, emailNotQueued, emailEligible,
    overview: await overviewFor(db, auth),
  });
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

// Backup/restore table allowlist, in FK-safe insert order (parents
// first; deletes run in reverse). Every live table is included EXCEPT:
// password_otps, step_up_grants, email_verifications, email_changes
// (short-lived code hashes/grants — restoring them would resurrect
// dead credentials) and _cf_KV (D1-internal). PIN hashes ARE included:
// this is a full-admin-only disaster-recovery export, and users.pin_hash
// is NOT NULL, so a backup without them could never be restored.
// platform_settings secrets (push_private etc.) and pinreset grants
// are filtered out on both export and restore; ticket verify-code
// hashes are stripped on export.
const BACKUP_TABLES = [
  "account_levels", "currencies", "crypto_assets", "admin_roles",
  "platform_settings", "users", "user_profiles", "wallets",
  "wallet_balances", "admin_users", "admin_permissions",
  "payment_methods", "user_payment_methods", "user_email_prefs",
  "push_subscriptions", "card_wishlist", "watchlists", "crypto_prices",
  "transactions", "transaction_ledger", "transfers", "deposits",
  "withdrawals", "referrals", "referral_commissions",
  "loan_applications", "loans", "loan_repayments", "stakes",
  "kyc_submissions", "support_tickets", "ticket_messages",
  "level_upgrade_requests", "notifications", "news", "banners",
  "audit_logs", "email_log", "client_errors", "user_sessions",
  "earn_points", "earn_ledger", "earn_pool", "earn_draws",
];
const RESTORE_CLEAR_TABLES = ["password_otps", "step_up_grants", "email_verifications", "email_changes"];
const isSecretSettingKey = (k) => /private|secret|token|password/i.test(String(k || "")) || String(k || "").startsWith("pinreset:");

async function handleAdminBackup(request, env, auth) {
  const db = env.DB;
  if (auth.scope !== "full") return json(request, { error: "scope_denied" }, 403);
  const dump = { version: 2, exportedAt: new Date().toISOString(), service: "novawallet-backup", tables: {} };
  let total = 0;
  for (const t of BACKUP_TABLES) {
    const rows = await db.prepare(`SELECT * FROM ${t}`).all();
    let out = rows.results;
    if (t === "platform_settings") out = out.filter((r) => !isSecretSettingKey(r.key));
    if (t === "support_tickets") out = out.map(({ verify_code_hash, ...rest }) => rest);
    dump.tables[t] = out;
    total += out.length;
  }
  await auditLog(db, auth, "admin.backup", "Full backup exported (" + BACKUP_TABLES.length + " tables, " + total + " rows)");
  // Returned as JSON; the admin client turns it into a file download so
  // the normal CORS/JSON path applies.
  return json(request, { ok: true, backup: dump });
}

// POST /v1/admin/restore — full-admin disaster recovery. Replaces ALL
// allowlisted tables with the backup's contents. Everything is
// validated BEFORE the first delete (shape, table allowlist, column
// allowlist from the live schema, required columns, scalar values);
// deletes+inserts then run table-by-table in FK-safe order, batched
// 100 statements at a time (each D1 batch is atomic; the whole restore
// is not, so a mid-restore failure reports the exact stage).
async function handleAdminRestore(request, env, auth, body) {
  const db = env.DB;
  if (auth.scope !== "full") return json(request, { error: "scope_denied" }, 403);
  if (!body || body.confirm !== "RESTORE") {
    return apiErr(request, "confirm_required", 'Restore replaces all data. Send confirm: "RESTORE" to proceed.', 400);
  }
  const backup = body.backup && typeof body.backup === "object" ? body.backup : body;
  if (backup.service != null && backup.service !== "novawallet-backup") {
    return apiErr(request, "invalid_backup", "This file is not a NovaWallet backup.", 400);
  }
  const tables = backup.tables;
  if (!tables || typeof tables !== "object" || Array.isArray(tables)) {
    return apiErr(request, "invalid_backup", "Backup has no tables object.", 400);
  }
  const unknown = Object.keys(tables).filter((t) => !BACKUP_TABLES.includes(t));
  if (unknown.length) return apiErr(request, "invalid_backup", "Unknown tables in backup: " + unknown.join(", "), 400);
  const missing = BACKUP_TABLES.filter((t) => !(t in tables));
  if (missing.length) {
    return apiErr(request, "incomplete_backup", "Backup is missing tables (only full backups can be restored): " + missing.join(", "), 400);
  }
  let totalRows = 0;
  for (const t of BACKUP_TABLES) {
    if (!Array.isArray(tables[t])) return apiErr(request, "invalid_backup", "Table " + t + " is not a list of rows.", 400);
    totalRows += tables[t].length;
  }
  if (totalRows > 200000) return apiErr(request, "invalid_backup", "Backup has too many rows (" + totalRows + ").", 400);
  if (!tables.users.length || !tables.account_levels.length) {
    return apiErr(request, "invalid_backup", "Backup has no users or account levels — refusing to restore an empty platform.", 400);
  }
  // The caller must survive the restore as a full admin, or they would
  // lock themselves out of the restored platform.
  const caller = tables.users.find((u) => u && u.id === auth.uid);
  if (!caller || caller.role !== "admin" || (caller.admin_scope != null && caller.admin_scope !== "" && caller.admin_scope !== "full")) {
    return apiErr(request, "caller_not_in_backup", "Your admin account is not in this backup as a full admin — restore refused so you are not locked out.", 400);
  }
  // Column validation against the live schema.
  const columnsOf = {};
  for (const t of BACKUP_TABLES) {
    const info = await db.prepare(`PRAGMA table_info(${t})`).all();
    if (!info.results.length) return apiErr(request, "schema_mismatch", "Table " + t + " does not exist in the live database.", 500);
    columnsOf[t] = info.results;
  }
  for (const t of BACKUP_TABLES) {
    const cols = columnsOf[t];
    const names = new Set(cols.map((c) => c.name));
    const required = cols.filter((c) => Number(c.notnull) === 1 && c.dflt_value == null && !(Number(c.pk) > 0 && String(c.type).toUpperCase() === "INTEGER")).map((c) => c.name);
    for (let i = 0; i < tables[t].length; i++) {
      const row = tables[t][i];
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        return apiErr(request, "invalid_backup", "Row " + i + " of " + t + " is not an object.", 400);
      }
      for (const [k, v] of Object.entries(row)) {
        if (!names.has(k)) return apiErr(request, "invalid_backup", "Unknown column " + t + "." + k + " in backup.", 400);
        if (v !== null && typeof v !== "string" && typeof v !== "boolean" && !(typeof v === "number" && isFinite(v))) {
          return apiErr(request, "invalid_backup", "Value at " + t + "." + k + " (row " + i + ") is not a plain value.", 400);
        }
      }
      for (const k of required) {
        if (row[k] == null) return apiErr(request, "invalid_backup", "Row " + i + " of " + t + " is missing required column " + k + ".", 400);
      }
    }
  }
  const runBatched = async (stmts) => {
    for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  };
  let stage = "delete";
  try {
    // Deletes: children first (reverse insert order), plus the
    // short-lived credential tables so no old code/grant survives.
    for (const t of [...RESTORE_CLEAR_TABLES, ...[...BACKUP_TABLES].reverse()]) {
      stage = "delete " + t;
      await db.prepare(`DELETE FROM ${t}`).run();
    }
    const restored = {};
    let skippedSettings = 0;
    for (const t of BACKUP_TABLES) {
      stage = "insert " + t;
      let rows = tables[t];
      if (t === "platform_settings") {
        const before = rows.length;
        rows = rows.filter((r) => !isSecretSettingKey(r.key));
        skippedSettings = before - rows.length;
      }
      const stmts = [];
      const refUpdates = [];
      for (const row of rows) {
        // users.referred_by is a self-reference: insert with NULL, then
        // patch it once every user exists.
        const cols = Object.keys(row).filter((k) => !(t === "users" && k === "referred_by"));
        if (!cols.length) continue;
        stmts.push(db.prepare(
          `INSERT INTO ${t} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
        ).bind(...cols.map((k) => typeof row[k] === "boolean" ? (row[k] ? 1 : 0) : row[k])));
        if (t === "users" && row.referred_by != null) {
          refUpdates.push(db.prepare("UPDATE users SET referred_by = ? WHERE id = ?").bind(row.referred_by, row.id));
        }
      }
      await runBatched(stmts);
      if (refUpdates.length) { stage = "insert users.referred_by"; await runBatched(refUpdates); }
      restored[t] = rows.length;
    }
    invalidateSettingsCache();
    await auditLog(db, auth, "admin.restore", "Restored backup exported " + String(backup.exportedAt || "unknown") + " (" + totalRows + " rows, " + BACKUP_TABLES.length + " tables)");
    return json(request, { ok: true, restored, totalRows, skippedSettings, exportedAt: backup.exportedAt || null });
  } catch (e) {
    console.error("restore failed at", stage, String(e?.message || e));
    return apiErr(request, "restore_failed", "Restore failed during " + stage + ". The database may be partially restored — retry the restore or re-import the backup. (" + String(e?.message || e).slice(0, 200) + ")", 500);
  }
}

// On-demand blob fetch for the admin panel (overview carries only
// hasReceipt/hasPhoto flags — see loadState forOverview).
async function handleAdminDepositReceipt(request, env, auth, id) {
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const row = await env.DB.prepare("SELECT receipt_url FROM deposits WHERE id = ?").bind(String(id || "").slice(0, 80)).first();
  if (!row) return json(request, { error: "Deposit not found." }, 404);
  return json(request, { ok: true, receipt: row.receipt_url || null, hasReceipt: !!row.receipt_url });
}
async function handleAdminLoanPhoto(request, env, auth, id) {
  if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
  const row = await env.DB.prepare("SELECT info FROM loans WHERE id = ?").bind(String(id || "").slice(0, 80)).first();
  if (!row) return json(request, { error: "Loan not found." }, 404);
  const info = loanInfoForClient(row.info);
  return json(request, { ok: true, photo: info.photo || null, idPhoto: info.idPhoto || null, hasPhoto: !!info.photo, hasIdPhoto: !!info.idPhoto });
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
const normDocNumber = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
function docNumberError(docType, docNumber) {
  const n = normDocNumber(docNumber);
  if (docType === "nid") return /^\d{10}$|^\d{13}$|^\d{17}$/.test(n) ? null : "Enter a valid NID number (10, 13 or 17 digits).";
  if (docType === "passport") return /^[A-Z]{1,2}\d{7,8}$/.test(n) ? null : "Enter a valid passport number (for example A01234567).";
  if (docType === "driving") return /^[A-Z0-9]{6,24}$/.test(n) ? null : "Enter a valid driving licence number.";
  return "Choose a valid document type (NID, passport or driving licence).";
}
// Another account already VERIFIED with this document? Returns its uid.
async function verifiedDocOwner(db, docType, docNumber, exceptUid) {
  const n = normDocNumber(docNumber);
  if (!n) return null;
  // Targeted query (audit-3): normalize the stored number in SQL the
  // same way normDocNumber does (uppercase, strip separators) and match
  // exactly, instead of loading every verified document number.
  let expr = "UPPER(COALESCE(doc_number, ''))";
  for (const ch of [" ", "-", "_", "/", ".", "#", ":", ";", ",", "(", ")", "+", "\t"]) {
    expr = "REPLACE(" + expr + ", " + (ch === "\t" ? "char(9)" : "'" + ch + "'") + ", '')";
  }
  const row = await db.prepare(
    "SELECT user_id FROM kyc_submissions WHERE status = 'verified' AND user_id != ? AND doc_number != '' AND " + expr + " = ? LIMIT 1"
  ).bind(exceptUid, n).first();
  return row ? row.user_id : null;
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
  if (auth.status === "suspended" || auth.status === "frozen") return json(request, { error: "Your account is " + auth.status + ". Contact support." }, 400);
  const docType = String(body.docType || "").trim().toLowerCase().slice(0, 30);
  if (!["nid", "passport", "driving"].includes(docType)) return json(request, { error: "Choose a valid document type (NID, passport or driving licence)." }, 400);
  const docNumber = String(body.docNumber || "").trim().slice(0, 60);
  if (!docType || !docNumber) return json(request, { error: "Document type and number are required." }, 400);
  const fmtErr = docNumberError(docType, docNumber);
  if (fmtErr) return json(request, { error: fmtErr }, 400);
  const latest = await db.prepare("SELECT status FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(auth.uid).first();
  if (latest?.status === "pending") return json(request, { error: "Your previous KYC submission is still under review — please wait for the result before submitting again." }, 400);
  if (latest?.status === "verified") return json(request, { error: "Your identity is already verified." }, 400);
  if (await verifiedDocOwner(db, docType, docNumber, auth.uid)) return json(request, { error: "This document is already verified on another NovaWallet account." }, 400);
  if (!body.docPhoto || !body.facePhoto) return json(request, { error: "Both the document photo and a face photo are required." }, 400);
  let docPhoto = null, facePhoto = null;
  if (body.docPhoto) { docPhoto = sanitizeImageDataUrl(body.docPhoto); if (!docPhoto) return json(request, { error: "The document photo could not be read — please retake it as a JPG or PNG photo." }, 400); }
  if (body.facePhoto) { facePhoto = sanitizeImageDataUrl(body.facePhoto); if (!facePhoto) return json(request, { error: "The face photo could not be read — please retake it." }, 400); }
  const id = pubId("KYC");
  await db.prepare("INSERT INTO kyc_submissions (id, user_id, doc_type, doc_number, doc_url, face_url, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')")
    .bind(id, auth.uid, docType, docNumber, docPhoto, facePhoto).run();
  deferBg(env, runKycAutoChecks(env, db, id));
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
    const insertedTxIds = [];
    const bt = txStmt(db, { userId, category: "referral", title: "Referral welcome bonus ($5)", amount: refereeBonus, note: "referral_bonus_referee" });
    const insReferee = await db.prepare(
      `INSERT INTO transactions (id, public_id, user_id, category, title, amount, fee, currency, status, note, counterparty, method, created_at, ip)
       SELECT ?, ?, ?, 'referral', ?, ?, 0, 'BDT', 'completed', 'referral_bonus_referee', NULL, NULL, ?, NULL
       WHERE NOT EXISTS (SELECT 1 FROM transactions WHERE user_id = ? AND note = 'referral_bonus_referee')`
    ).bind(bt.id, bt.pub, userId, "Referral welcome bonus ($5)", refereeBonus, nowISO(), userId).run();
    if (!insReferee?.meta?.changes) return;
    insertedTxIds.push(bt.id);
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
      if (insReferrer?.meta?.changes) { insertedTxIds.push(rt.id); stmts.push(adjStmt(db, refWallet.id, "BDT", referrerBonus)); }
    }
    try {
      await db.batch(stmts);
    } catch (e) {
      // Credit batch is atomic: if it failed, no credit landed, so remove
      // the guarded bonus rows — otherwise the bonus would be lost forever.
      for (const tid of insertedTxIds) await db.prepare("DELETE FROM transactions WHERE id = ?").bind(tid).run().catch(() => {});
      throw e;
    }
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
  const row = await db.prepare("SELECT id, status FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1").bind(target).first();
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
  if (row.status !== "pending" && auth.scope !== "full") {
    return json(request, { error: "This KYC submission was already decided." }, 400);
  }
  const kycClaim = await db.prepare("UPDATE kyc_submissions SET status = ?, reviewed_by = ? WHERE id = ? AND status = ?")
    .bind(body.ok ? "verified" : "unverified", auth.uid, row.id, row.status).run();
  if (!kycClaim?.meta?.changes) return json(request, { error: "This KYC submission was already decided." }, 400);
  await auditLog(db, auth, body.ok ? "kyc.verify" : "kyc.reject", target);
  await notifyServer(db, target, "security", body.ok ? "✅ KYC verified" : "KYC not approved", body.ok ? "Your identity is verified. All limits and features are unlocked." : "Your KYC submission was not approved. Please check your documents and submit again.", null);
  await sendUserEmail(env, db, target, "account", body.ok ? "Your NovaWallet identity is verified" : "KYC not approved — action needed", body.ok ? "Identity verified" : "KYC not approved", [body.ok ? "Your identity verification is complete. All limits and features are now unlocked." : "Your KYC submission was not approved. Please check your documents and submit again from the app."]);
  if (body.ok) await maybeReferralBonus(env, db, auth, target);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

// ---- Admin endpoints ----------------------------------------------------------

async function handleDecideDeposit(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const dep = await db.prepare("SELECT * FROM deposits WHERE id = ?").bind(body.id).first();
  if (!dep || dep.status !== "pending") return apiErr(request, "not_pending", "Deposit not pending.", 400);
  if (dep.user_id === auth.uid && auth.scope !== "full") return apiErr(request, "forbidden", "You cannot decide your own deposit — another admin must review it.", 403);
  const ok = !!body.ok;
  if (ok && await featureBlocked(db, dep.user_id, "deposit")) return apiErr(request, "feature_disabled", "This user is blocked from deposits, so this deposit cannot be approved. Remove the deposit block first, or reject it.", 403);
  const wallet = await getWallet(db, dep.user_id);
  if (!wallet) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  // Atomic claim: only one decision (even in parallel) flips pending ->
  // approved/rejected; the loser stops before any money moves. On batch
  // failure the deposit returns to pending.
  const claim = await db.prepare("UPDATE deposits SET status = ?, reviewed_by = ? WHERE id = ? AND status = 'pending'")
    .bind(ok ? "approved" : "rejected", auth.uid, dep.id).run();
  if (!claim?.meta?.changes) return apiErr(request, "not_pending", "Deposit not pending.", 400);
  let bonusGranted = 0;
  let bonusTxId = null;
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
        // Eligible when no EARLIER-created deposit is already approved.
        // Two different first deposits approved in parallel: the
        // earlier-created one is eligible, the later one sees it approved
        // (claim already flipped it) and skips; if both somehow attempt,
        // the guarded bonus-tx insert below lets exactly one win. Both
        // deposits credit either way.
        const others = await db.prepare("SELECT created_at FROM deposits WHERE user_id = ? AND status = 'approved' AND id != ?").bind(dep.user_id, dep.id).all();
        const depAt = Date.parse(isoOf(dep.created_at));
        const priorEarlier = others.results.some((r) => Date.parse(isoOf(r.created_at)) < depAt);
        if (!priorEarlier) {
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
              bonusTxId = bt.id;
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
    await db.prepare("UPDATE deposits SET status = 'pending', reviewed_by = NULL WHERE id = ? AND status = ?").bind(dep.id, ok ? "approved" : "rejected").run().catch(() => {});
    if (bonusTxId) await db.prepare("DELETE FROM transactions WHERE id = ?").bind(bonusTxId).run().catch(() => {});
    return apiErr(request, "server_error", serverErr(e, "Decision failed \u2014 please try again."), 500);
  }
  await auditLog(db, auth, ok ? "deposit.approve" : "deposit.reject", dep.id + " · user " + dep.user_id + " · " + dep.amount + (bonusGranted > 0 ? " · bonus +" + bonusGranted : ""));
  if (ok) {
    const tot = await db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM deposits WHERE user_id = ? AND status = 'approved'").bind(dep.user_id).first();
    // Deposit amounts are stored in BDT: 10,000 BDT total approved is
    // the owner rule itself (= 10000 / bdtPerUsd USDT at the live rate).
    if (Number(tot?.t || 0) >= 10000) await maybeAutoLevel2(db, env, dep.user_id, "deposit");
  }
  await notifyServer(db, dep.user_id, "deposit", ok ? "Deposit approved" : "Deposit rejected", ok ? "Your deposit of " + fmtUsdtW(dep.amount) + " was approved and credited." + (bonusGranted > 0 ? " \u{1F381} First-deposit bonus: +" + fmtUsdtW(bonusGranted) + " credited!" : "") : "Your deposit of " + fmtUsdtW(dep.amount) + " was rejected. Please check the details and try again.", null);
  await sendUserEmail(env, db, dep.user_id, "tx", ok ? "Deposit approved — " + fmtTk(dep.amount) + " credited" : "Deposit not approved", ok ? "Deposit approved" : "Deposit not approved", [ok ? "Your deposit of " + fmtTk(dep.amount) + " via " + dep.method + " has been approved and credited to your wallet." + (bonusGranted > 0 ? " You also received a first-deposit bonus of " + fmtTk(bonusGranted) + "." : "") : "Your deposit of " + fmtTk(dep.amount) + " via " + dep.method + " was not approved, so nothing was credited. Please check the details and try again, or contact support."], ok ? fmtTk(Number(dep.amount) + bonusGranted) + " credited" : undefined);
  if (ok) tgNotifyEvent(env, db, "addmoney", dep.user_id, (masked, rate) =>
    "⬇️ Add Money Successful\nUser: " + masked + "\nAmount: " + tgUsdt2(dep.amount, rate) + " USDT\nMethod: " + (dep.method || "—") + "\nTime: " + tgDhakaTime() + "\nStatus: Completed ✔️\n🌐 novawallet.pp.ua");
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleDecideWithdraw(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const wd = await db.prepare("SELECT * FROM withdrawals WHERE id = ?").bind(body.id).first();
  if (!wd || wd.status !== "pending") return apiErr(request, "not_pending", "Withdrawal not pending.", 400);
  if (wd.user_id === auth.uid && auth.scope !== "full") return apiErr(request, "forbidden", "You cannot decide your own cash out — another admin must review it.", 403);
  const ok = !!body.ok;
  if (ok && await featureBlocked(db, wd.user_id, "cashout")) return apiErr(request, "feature_disabled", "This user is blocked from cash out, so this withdrawal cannot be approved. Remove the cash out block first, or reject it.", 403);
  const wallet = await getWallet(db, wd.user_id);
  if (!wallet) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  const claim = await db.prepare("UPDATE withdrawals SET status = ?, reviewed_by = ? WHERE id = ? AND status = 'pending'")
    .bind(ok ? "completed" : "rejected", auth.uid, wd.id).run();
  if (!claim?.meta?.changes) return apiErr(request, "not_pending", "Withdrawal not pending.", 400);
  try {
    await db.batch([
      adjStmt(db, wallet.id, "BDT", ok ? 0 : Number(wd.amount), -Number(wd.amount)),
      db.prepare("UPDATE transactions SET status = ? WHERE rowid = (SELECT rowid FROM transactions WHERE user_id = ? AND category = 'cash_out' AND status = 'pending' AND amount = ? ORDER BY created_at ASC, rowid ASC LIMIT 1)")
        .bind(ok ? "completed" : "rejected", wd.user_id, wd.amount),
    ]);
  } catch (e) {
    await db.prepare("UPDATE withdrawals SET status = 'pending', reviewed_by = NULL WHERE id = ? AND status = ?").bind(wd.id, ok ? "completed" : "rejected").run().catch(() => {});
    return apiErr(request, "server_error", serverErr(e, "Decision failed \u2014 please try again."), 500);
  }
  await auditLog(db, auth, ok ? "withdraw.approve" : "withdraw.reject", wd.id + " · user " + wd.user_id + " · " + wd.amount);
  await notifyServer(db, wd.user_id, "withdraw", ok ? "Cash out completed" : "Cash out rejected", ok ? "Your cash out of " + fmtUsdtW(wd.amount) + " has been sent." : "Your cash out of " + fmtUsdtW(wd.amount) + " was rejected and the amount returned to your balance.", null);
  await sendUserEmail(env, db, wd.user_id, "tx", ok ? "Cash out completed — " + fmtTk(wd.amount) : "Cash out not approved", ok ? "Cash out completed" : "Cash out not approved", [ok ? "Your cash out of " + fmtTk(wd.amount) + " to " + wd.destination + " has been completed." : "Your cash out of " + fmtTk(wd.amount) + " was not approved. The full amount has been returned to your wallet balance."]);
  if (ok) tgNotifyEvent(env, db, "withdrawal", wd.user_id, (masked, rate) =>
    "✅ Withdrawal Successful\nUser: " + masked + "\nAmount: " + tgUsdt2(wd.amount, rate) + " USDT\nMethod: " + (wd.method || "—") + "\nTime: " + tgDhakaTime() + "\nStatus: Completed ✔️\n🌐 novawallet.pp.ua");
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleDecideLoan(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const loan = await db.prepare("SELECT * FROM loans WHERE id = ?").bind(body.id).first();
  if (!loan || loan.status !== "pending") return apiErr(request, "not_pending", "Loan not pending.", 400);
  if (loan.user_id === auth.uid && auth.scope !== "full") return apiErr(request, "forbidden", "You cannot decide your own loan — another admin must review it.", 403);
  const ok = !!body.ok;
  if (ok && await featureBlocked(db, loan.user_id, "loan")) return apiErr(request, "feature_disabled", "This user is blocked from loans, so this loan cannot be approved. Remove the loan block first, or reject it.", 403);
  const wallet = ok ? await getWallet(db, loan.user_id) : null;
  if (ok && !wallet) return apiErr(request, "wallet_not_found", "Wallet not found.", 404);
  let claim;
  if (ok) {
    // Re-check the outstanding cap inside the claim itself: active
    // principal + this loan must stay within the user's current limit.
    const borrower = await getUserRow(db, loan.user_id);
    const settings = await getSettings(db);
    const def = await levelDef(db, Number(borrower?.level || 1));
    const overrides = await getSettingKey(db, "user_loan_limits", {});
    const limit = Math.min(settings.maxLoan, overrides[loan.user_id] != null ? Number(overrides[loan.user_id]) : Number(def?.loanLimit ?? settings.loanLimit));
    claim = await db.prepare(
      "UPDATE loans SET status = 'active' WHERE id = ? AND status = 'pending' " +
      "AND (SELECT COALESCE(SUM(principal), 0) FROM loans WHERE user_id = ? AND status = 'active') + ? <= ?"
    ).bind(loan.id, loan.user_id, Number(loan.principal), limit).run();
    if (!claim?.meta?.changes) {
      const still = await db.prepare("SELECT status FROM loans WHERE id = ?").bind(loan.id).first();
      if (still?.status === "pending") return apiErr(request, "limit_reached", "This loan would exceed the user's current loan limit (" + fmtUsdtW(limit) + "). It stays pending.", 400);
      return apiErr(request, "not_pending", "Loan not pending.", 400);
    }
  } else {
    claim = await db.prepare("UPDATE loans SET status = 'rejected' WHERE id = ? AND status = 'pending'").bind(loan.id).run();
    if (!claim?.meta?.changes) return apiErr(request, "not_pending", "Loan not pending.", 400);
  }
  try {
    if (ok) {
      const t = txStmt(db, { userId: loan.user_id, category: "loan_disbursement", title: "Loan disbursed", amount: Number(loan.principal), ip: loan.ip || undefined });
      await db.batch([adjStmt(db, wallet.id, "BDT", Number(loan.principal)), t.stmt]);
    }
  } catch (e) {
    await db.prepare("UPDATE loans SET status = 'pending' WHERE id = ? AND status = ?").bind(loan.id, ok ? "active" : "rejected").run().catch(() => {});
    return apiErr(request, "server_error", serverErr(e, "Decision failed \u2014 please try again."), 500);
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
  if (!userId || !amount || !Number.isInteger(amount)) return json(request, { error: "Enter a valid amount." }, 400);
  if (!title) return json(request, { error: "A title is required." }, 400);
  const ag = await adminTargetGuard(request, db, auth, userId);
  if (ag) return ag;
  const wallet = await getWallet(db, userId);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const bals = await getBalances(db, wallet.id);
  if (amount < 0 && Math.abs(amount) > balOf(bals, "BDT")) return json(request, { error: "Deduction exceeds the available balance." }, 400);
  const t = txStmt(db, { userId, category: "adjustment", title: String(title).slice(0, 80), amount, note: note || undefined, ip: clientIp(request) });
  // Deductions are guarded debits (never below zero, even in parallel);
  // credits keep the plain batch. Admin deduct does not go negative by
  // design — the pre-check above already enforced that.
  if (amount < 0 && !(await guardedDebit(db, wallet.id, "BDT", -amount))) {
    return json(request, { error: "Deduction exceeds the available balance." }, 400);
  }
  try {
    await db.batch(amount < 0 ? [t.stmt] : [adjStmt(db, wallet.id, "BDT", amount), t.stmt]);
  } catch (e) {
    if (amount < 0) await refundDebit(db, wallet.id, "BDT", -amount);
    return json(request, { error: serverErr(e, "Adjustment failed \u2014 please try again.") }, 500);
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
  // Claim the funds-side tx first (guarded transition): a parallel hold
  // of the same transfer loses here and never moves money twice.
  const holdClaim = await db.prepare("UPDATE transactions SET status = 'held' WHERE id = ? AND status = 'completed'").bind(target.id).run();
  if (!holdClaim?.meta?.changes) return json(request, { error: "This transfer is already on hold." }, 400);
  const stmts = [adjStmtRaw(db, wallet.id, tx.currency, -amt, amt)];
  const ids = new Set([tx.id]); if (pair) ids.add(pair.id);
  ids.delete(target.id);
  for (const id of ids) stmts.push(db.prepare("UPDATE transactions SET status = 'held' WHERE id = ? AND status = 'completed'").bind(id));
  try { await db.batch(stmts); } catch (e) {
    await db.prepare("UPDATE transactions SET status = 'completed' WHERE id = ? AND status = 'held'").bind(target.id).run().catch(() => {});
    return json(request, { error: serverErr(e, "Hold failed \u2014 please try again.") }, 500);
  }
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
  const unholdClaim = await db.prepare("UPDATE transactions SET status = 'completed' WHERE id = ? AND status = 'held'").bind(fundsTx.id).run();
  if (!unholdClaim?.meta?.changes) return json(request, { error: "This transaction is not on hold." }, 400);
  const stmts = [adjStmt(db, wallet.id, tx.currency, amt, -amt)];
  const ids = new Set([tx.id]); if (pair) ids.add(pair.id);
  ids.delete(fundsTx.id);
  for (const id of ids) stmts.push(db.prepare("UPDATE transactions SET status = 'completed' WHERE id = ? AND status = 'held'").bind(id));
  try { await db.batch(stmts); } catch (e) {
    await db.prepare("UPDATE transactions SET status = 'held' WHERE id = ? AND status = 'completed'").bind(fundsTx.id).run().catch(() => {});
    return json(request, { error: serverErr(e, "Unhold failed \u2014 please try again.") }, 500);
  }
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
  const reversalDebits = [];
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
      reversalDebits.push({ walletId: wallet.id, currency: tx.currency, amount: rest });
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
        reversalDebits.push({ walletId: pWallet.id, currency: pair.currency, amount: pRest });
      }
    } else if (pDir === "out") {
      if (pHeldHere > 0) stmts.push(adjStmt(db, pWallet.id, pair.currency, pHeldHere, -pHeldHere));
      stmts.push(adjStmt(db, pWallet.id, pair.currency, amt + (Number(pair.fee) || 0)));
    }
    stmts.push(db.prepare("UPDATE transactions SET note = ? WHERE id = ? AND status = 'cancelled'").bind(((pair.note ? pair.note + " · " : "") + "Cancelled by admin — reversed").slice(0, 300), pair.id));
  }
  stmts.push(db.prepare("UPDATE transactions SET note = ? WHERE id = ? AND status = 'cancelled'").bind(((tx.note ? tx.note + " · " : "") + "Cancelled by admin — reversed").slice(0, 300), tx.id));
  // Guarded status claims first: parallel cancels/holds/unholds cannot
  // reverse the same money twice. Claims roll back to the exact prior
  // status if the reversal cannot complete.
  const claimed = [];
  const rollbackClaims = async () => {
    for (const c of claimed) await db.prepare("UPDATE transactions SET status = ? WHERE id = ? AND status = 'cancelled'").bind(c.from, c.id).run().catch(() => {});
  };
  for (const c of [{ id: tx.id, from: tx.status }, ...(pair ? [{ id: pair.id, from: pair.status }] : [])]) {
    const cl = await db.prepare("UPDATE transactions SET status = 'cancelled' WHERE id = ? AND status = ?").bind(c.id, c.from).run();
    if (!cl?.meta?.changes) { await rollbackClaims(); return json(request, { error: "This transaction was just updated — please refresh and try again." }, 409); }
    claimed.push(c);
  }
  if (!(await guardedDebits(db, reversalDebits))) {
    await rollbackClaims();
    return json(request, { error: "Cannot cancel: the money from this transaction has already been spent." }, 400);
  }
  try { await db.batch(stmts); } catch (e) {
    await refundDebits(db, reversalDebits);
    await rollbackClaims();
    return json(request, { error: serverErr(e, "Cancel failed \u2014 please try again.") }, 500);
  }
  await auditLog(db, auth, "tx.cancel", tx.public_id + " · " + tx.title + " · " + amt + " " + tx.currency + (pair ? " · pair " + pair.public_id : ""));
  await notifyServer(db, tx.user_id, "tx", "\u21A9\uFE0F Transaction cancelled", "Your transaction \"" + tx.title + "\" (" + tx.public_id + ") was cancelled by the NovaWallet team and its amount has been reversed.", "/transactions?tx=" + tx.public_id);
  if (pair) await notifyServer(db, pair.user_id, "tx", "\u21A9\uFE0F Transaction cancelled", "A transaction involving you (" + pair.public_id + ") was cancelled by the NovaWallet team and its amount has been reversed.", "/transactions?tx=" + pair.public_id);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminReleaseStake(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const rg = await adminTargetGuard(request, db, auth, body.userId);
  if (rg) return rg;
  const r = await execUnstake(db, body.userId, body.stakeId, true, request);
  if (r.error) return json(request, { error: r.error }, 400);
  await auditLog(db, auth, "stake.release", body.userId + " · " + body.stakeId + " · principal " + r.amount + " + interest " + r.interest);
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminClearLocked(request, env, auth, body) {
  const db = env.DB;
  if (!scopeAllowed(auth, ["finance"])) return apiErr(request, "scope_denied", "Your admin scope cannot do this.", 403);
  const cg = await adminTargetGuard(request, db, auth, body.userId);
  if (cg) return cg;
  const uid = body.userId;
  const wallet = await getWallet(db, uid);
  if (!wallet) return json(request, { error: "Wallet not found." }, 404);
  const stmts = [];
  const claimedStakes = [], claimedWds = [], claimedHeld = [];
  // Claim each item with a guarded transition FIRST, so parallel
  // unstake/unhold/decide calls cannot also credit the same money, and
  // only items actually claimed here are flipped/counted.
  const stk = await db.prepare("SELECT * FROM stakes WHERE user_id = ? AND status = 'active'").bind(uid).all();
  let interestTotal = 0, principalTotal = 0;
  for (const s of stk.results) {
    const cl = await db.prepare("UPDATE stakes SET status = 'closed' WHERE id = ? AND status = 'active'").bind(s.id).run();
    if (!cl?.meta?.changes) continue;
    claimedStakes.push(s.id);
    const days = Math.max(0, (Date.now() - new Date(s.start_at).getTime()) / 86_400_000);
    interestTotal += Math.round(Number(s.amount) * Math.min(Math.max(Number(s.apy) || 0, 0), 16) / 100 * days / 365);
    principalTotal += Number(s.amount);
  }
  if (principalTotal > 0) {
    const t = txStmt(db, { userId: uid, category: "earn", title: "Stakes released by support", amount: principalTotal + interestTotal, note: "Principal + accrued interest released early by support.", ip: clientIp(request) });
    stmts.push(t.stmt);
  }
  // Cancel pending cash outs (their locked amounts return via the release below).
  const wds = await db.prepare("SELECT * FROM withdrawals WHERE user_id = ? AND status = 'pending'").bind(uid).all();
  for (const w of wds.results) {
    const cl = await db.prepare("UPDATE withdrawals SET status = 'rejected' WHERE id = ? AND status = 'pending'").bind(w.id).run();
    if (!cl?.meta?.changes) continue;
    claimedWds.push(w.id);
    // Flip exactly one matching pending cash-out tx per claimed withdrawal.
    stmts.push(db.prepare("UPDATE transactions SET status = 'rejected' WHERE rowid = (SELECT rowid FROM transactions WHERE user_id = ? AND category = 'cash_out' AND status = 'pending' AND amount = ? ORDER BY created_at ASC, rowid ASC LIMIT 1)").bind(uid, w.amount));
  }
  // Held transactions in BDT release with the rest of the locked balance.
  // A held SEND whose receive side is also held keeps its funds in the
  // RECIPIENT's locked balance — clearing THIS user's locked must not
  // release it; a held RECEIVE flips its paired send along with it.
  const heldRows = await db.prepare("SELECT * FROM transactions WHERE user_id = ? AND status = 'held' AND currency = 'BDT'").bind(uid).all();
  for (const h of heldRows.results) {
    const hPair = await findPairTx(db, h);
    if (h.category === "send" && hPair && hPair.status === "held") continue;
    const cl = await db.prepare("UPDATE transactions SET status = 'completed' WHERE id = ? AND status = 'held'").bind(h.id).run();
    if (!cl?.meta?.changes) continue;
    claimedHeld.push(h.id);
    if (hPair && hPair.status === "held") {
      const pc = await db.prepare("UPDATE transactions SET status = 'completed' WHERE id = ? AND status = 'held'").bind(hPair.id).run().catch(() => null);
      if (pc?.meta?.changes) claimedHeld.push(hPair.id);
    }
  }
  // Locked is read AFTER the claims, so amounts already released by a
  // parallel unstake/unhold are not credited a second time.
  const bals = await getBalances(db, wallet.id);
  const locked = lockedOf(bals, "BDT");
  if (locked > 0 || interestTotal > 0) {
    stmts.push(adjStmt(db, wallet.id, "BDT", locked + interestTotal, -locked));
  }
  try { await db.batch(stmts); } catch (e) {
    // Credit batch is atomic and did not land: reopen exactly the items
    // claimed above (guarded), so nothing is lost.
    for (const id of claimedStakes) await db.prepare("UPDATE stakes SET status = 'active' WHERE id = ? AND status = 'closed'").bind(id).run().catch(() => {});
    for (const id of claimedWds) await db.prepare("UPDATE withdrawals SET status = 'pending' WHERE id = ? AND status = 'rejected'").bind(id).run().catch(() => {});
    for (const id of claimedHeld) await db.prepare("UPDATE transactions SET status = 'held' WHERE id = ? AND status = 'completed'").bind(id).run().catch(() => {});
    return json(request, { error: serverErr(e, "Clear locked failed \u2014 please try again.") }, 500);
  }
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
const stripCrlf = (v) => String(v ?? "").replace(/[\r\n]+/g, " ").trim();
const escHtml = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
async function sendEmail(env, { to, subject, text, html }) {
  // Header-injection guard: no CRLF (or angle brackets/spaces in the
  // address) can ever reach the SMTP envelope or message headers.
  to = stripCrlf(to).replace(/[<>"\s]/g, "");
  subject = stripCrlf(subject).slice(0, 300);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { sent: false, reason: "invalid_recipient" };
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
  "<div style=\"font-size:17px;font-weight:bold;color:#0f172a;\">" + escHtml(heading) + "</div>" + innerHtml +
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
  const para = (t) => "<p style=\"font-size:14px;line-height:1.65;color:#475569;margin:12px 0 0;\">" + escHtml(t) + "</p>";
  const hl = highlight ? "<div style=\"background-color:#f5f3ff;border:1px solid #ddd6fe;border-radius:12px;padding:16px;text-align:center;font-size:20px;font-weight:bold;color:#4c1d95;margin-top:20px;\">" + escHtml(highlight) + "</div>" : "";
  return { text, html: emailShell(heading, paras.map(para).join("") + hl) };
}
// Emails always show amounts in USD (owner rule, 2026-11-25): amounts are
// stored in BDT, so convert at the platform rate. The rate is cached
// here and refreshed by every getSettings() call (seed = platform default).
let emailRateBdtPerUsd = 121;
const fmtTk = (n) => "$" + (Number(n) / (emailRateBdtPerUsd || 121)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// In-app amounts always display in USDT (owner rule 2026-12-22).
const fmtUsdtW = (n) => { const u = Number(n) / (emailRateBdtPerUsd || 121); const d = u === 0 || Math.abs(u) >= 1 ? 2 : Math.abs(u) >= 0.01 ? 4 : 6; return u.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }) + " USDT"; };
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
// there, delivery IS the operation.) The execution ctx is threaded
// explicitly: dispatchFetch/scheduled put it on a per-request copy of
// env (env.__ctx) and every caller passes that env here — no
// module-global, so concurrent requests in one isolate can never
// waitUntil on each other's ctx.
function deferBg(env, p) { const q = Promise.resolve(p).catch(() => {}); try { if (env?.__ctx) env.__ctx.waitUntil(q); } catch { /* ignore */ } }
async function sendUserEmail(env, db, uid, kind, subject, heading, paras, highlight) {
  try {
    const u = await db.prepare("SELECT email FROM users WHERE id = ?").bind(uid).first();
    if (!u?.email) return;
    if (kind === "tx") {
      const pref = await db.prepare("SELECT tx_emails FROM user_email_prefs WHERE user_id = ?").bind(uid).first();
      if (pref && Number(pref.tx_emails) === 0) return;
    }
    const { text, html } = brandedEmail(heading, paras, highlight);
    deferBg(env, sendAndLog(env, db, { userId: uid, to: u.email, kind, subject, text, html }));
  } catch { /* email never breaks the action */ }
}
// Abuse gate for the public OTP endpoints: max 5 codes/hour per email,
// 10/hour per IP, 400/day overall (protects the Gmail sending quota).
// Returns seconds to wait, or 0 when the request may proceed.
async function otpRateGate(db, email, ip, kind = "otp") {
  // The attempt itself is recorded FIRST and counted (including this
  // request), so parallel requests cannot all pass a stale count. Caps:
  // 5/hour per email, 10/hour per IP, 400/day overall. Fails CLOSED on
  // any DB error (returns a wait) rather than letting codes flood out.
  try {
    const now = Date.now();
    await db.prepare("INSERT INTO email_log (user_id, to_email, kind, subject, status, error, ip, created_at) VALUES (NULL, ?, ?, 'OTP code requested', 'attempt', NULL, ?, ?)")
      .bind(email, kind, ip || null, now).run();
    const hourAgo = now - 3600000;
    const perEmail = await db.prepare("SELECT COUNT(*) AS c, MIN(created_at) AS oldest FROM email_log WHERE kind IN ('otp', 'verify') AND status = 'attempt' AND to_email = ? AND created_at > ?").bind(email, hourAgo).first();
    if (perEmail && Number(perEmail.c) > 5) return Math.max(1, Math.ceil((Number(perEmail.oldest) + 3600000 - now) / 1000));
    if (ip) {
      const perIp = await db.prepare("SELECT COUNT(*) AS c, MIN(created_at) AS oldest FROM email_log WHERE kind IN ('otp', 'verify') AND status = 'attempt' AND ip = ? AND created_at > ?").bind(ip, hourAgo).first();
      if (perIp && Number(perIp.c) > 10) return Math.max(1, Math.ceil((Number(perIp.oldest) + 3600000 - now) / 1000));
    }
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const total = await db.prepare("SELECT COUNT(*) AS c FROM email_log WHERE kind IN ('otp', 'verify') AND status = 'attempt' AND created_at > ?").bind(dayStart.getTime()).first();
    if (total && Number(total.c) > 400) return 3600;
  } catch { return 3600; }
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
  // Tokens issued before this change stop working (except this session),
  // and other device sessions are revoked.
  const sid = request.headers.get("X-Session-Id") || "";
  await setAuthChanged(db, auth.uid, sid || null);
  try { await db.prepare("UPDATE user_sessions SET revoked = 1 WHERE user_id = ? AND id != ?").bind(auth.uid, sid).run(); } catch { /* ignore */ }
  await sendUserEmail(env, db, auth.uid, "security", "Your NovaWallet password was changed", "Password changed", ["Your NovaWallet password was just changed in the app.", "If this was not you, contact support immediately at support@novawallet.pp.ua and secure your account."]);
  return json(request, { ok: true });
}
// Email change is a TWO-STAGE proof (his design): first a code to the
// CURRENT email proves the account owner; only then may a new email be
// entered, and a second code to the NEW address completes the change.
async function handleEmailChangeStart(request, env, auth) {
  const db = env.DB;
  if (auth.status === "suspended" || auth.status === "frozen") return json(request, { error: "Your account is " + auth.status + ". Contact support." }, 400);
  const me = await getUserRow(db, auth.uid);
  if (!me?.email) return json(request, { error: "Account not found." }, 404);
  const now = Date.now();
  const prev = await db.prepare("SELECT stage, code_hash, expires_at FROM email_changes WHERE user_id = ?").bind(auth.uid).first();
  if (prev && Number(prev.stage) === 1 && prev.code_hash && Number(prev.expires_at) > now) {
    return json(request, { ok: true, waitSeconds: Math.ceil((Number(prev.expires_at) - now) / 1000) });
  }
  const gate = await otpRateGate(db, me.email, clientIp(request), "verify");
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
  if (auth.status === "suspended" || auth.status === "frozen") return json(request, { error: "Your account is " + auth.status + ". Contact support." }, 400);
  const me = await getUserRow(db, auth.uid);
  if (!me?.email) return json(request, { error: "Account not found." }, 404);
  const code = String(body.code || "").trim();
  const row = await db.prepare("SELECT * FROM email_changes WHERE user_id = ?").bind(auth.uid).first();
  if (!row || Number(row.stage) !== 1 || !row.code_hash) return json(request, { error: OTP_ERR.none }, 400);
  if (Date.now() > Number(row.expires_at)) return json(request, { error: OTP_ERR.expired }, 400);
  const claim = await db.prepare("UPDATE email_changes SET attempts = attempts + 1 WHERE user_id = ? AND stage = 1 AND code_hash = ? AND attempts < 5 AND expires_at > ?")
    .bind(auth.uid, row.code_hash, Date.now()).run();
  if (!claim?.meta?.changes) return json(request, { error: OTP_ERR.attempts }, 400);
  const h = await sha256Hex(me.email + ":" + code);
  if (h !== row.code_hash) return json(request, { error: OTP_ERR.wrong }, 400);
  // Stage 1 proven — a 10-minute window to enter and confirm the new email.
  const consume = await db.prepare("UPDATE email_changes SET code_hash = NULL, stage = 2, stage_expires = ? WHERE user_id = ? AND stage = 1 AND code_hash = ?").bind(Date.now() + 10 * 60000, auth.uid, row.code_hash).run();
  if (!consume?.meta?.changes) return json(request, { error: OTP_ERR.expired }, 400);
  return json(request, { ok: true });
}
async function handleEmailChangeRequestNew(request, env, auth, body) {
  const db = env.DB;
  if (auth.status === "suspended" || auth.status === "frozen") return json(request, { error: "Your account is " + auth.status + ". Contact support." }, 400);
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
  const gate = await otpRateGate(db, newEmail, clientIp(request), "verify");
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
  if (auth.status === "suspended" || auth.status === "frozen") return json(request, { error: "Your account is " + auth.status + ". Contact support." }, 400);
  const code = String(body.code || "").trim();
  const row = await db.prepare("SELECT * FROM email_changes WHERE user_id = ?").bind(auth.uid).first();
  if (!row || Number(row.stage) !== 2 || !row.new_email || !row.code_hash) return json(request, { error: OTP_ERR.none }, 400);
  if (Date.now() > Number(row.expires_at)) return json(request, { error: OTP_ERR.expired }, 400);
  const claim = await db.prepare("UPDATE email_changes SET attempts = attempts + 1 WHERE user_id = ? AND stage = 2 AND code_hash = ? AND attempts < 5 AND expires_at > ?")
    .bind(auth.uid, row.code_hash, Date.now()).run();
  if (!claim?.meta?.changes) return json(request, { error: OTP_ERR.attempts }, 400);
  const h = await sha256Hex(row.new_email + ":" + code);
  if (h !== row.code_hash) return json(request, { error: OTP_ERR.wrong }, 400);
  const consume = await db.prepare("UPDATE email_changes SET code_hash = NULL WHERE user_id = ? AND stage = 2 AND code_hash = ?").bind(auth.uid, row.code_hash).run();
  if (!consume?.meta?.changes) return json(request, { error: OTP_ERR.expired }, 400);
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
  await setAuthChanged(db, auth.uid, sid || null);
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
  await db.prepare("UPDATE users SET pin_hash = '', pin_hash_v2 = ?, pin_fail_count = 0, pin_locked_until = NULL WHERE id = ?")
    .bind(await pbkdf2Hash(fnv), target).run();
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
  const rl = await attemptRateLimit(db, "lookup", auth.uid, clientIp(request), 300, 600);
  if (rl) return json(request, { error: "Too many lookups — please wait a moment and try again." }, 429);
  const q = (new URL(request.url).searchParams.get("q") || "").trim().toLowerCase();
  if (!q || q.length > 80) return json(request, { ok: true, user: null });
  // Phone exact-match too (digits only, last-10 compare so +880/0 prefixes
  // both work) — normal users no longer download the directory roster, so
  // Send-money phone search resolves here instead. Exact match only, and
  // the response never includes the phone/email.
  const digits = q.replace(/\D/g, "");
  const phoneKey = digits.length >= 10 ? digits.slice(-10) : "";
  const row = await db.prepare(
    `SELECT u.id, u.username, u.level, u.status, u.nova_address, p.full_name, p.avatar_url,
       (SELECT status FROM kyc_submissions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1) AS kyc_status
     FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
     WHERE lower(u.username) = ? OR lower(u.email) = ? OR lower(u.nova_address) = ?
        OR (? != '' AND substr(replace(replace(replace(replace(coalesce(u.phone,''),' ',''),'-',''),'+',''),'(',''), -10) = ?)
     LIMIT 1`
  ).bind(q, q, q, phoneKey, phoneKey).first();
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
  if (target === auth.uid && auth.scope !== "full") return json(request, { error: "You cannot set your own loan limit." }, 403);
  const u = await getUserRow(db, target);
  if (!u) return json(request, { error: "User not found." }, 404);
  // Atomic single-statement JSON update (no read-modify-write race when
  // two admins set limits at once), capped at the global maxLoan.
  const jsonPath = '$."' + target.replace(/[^A-Za-z0-9_-]/g, "") + '"';
  if (body.limit == null) {
    await db.prepare("INSERT INTO platform_settings (key, value) VALUES ('user_loan_limits', '{}') ON CONFLICT(key) DO UPDATE SET value = json_remove(platform_settings.value, ?)")
      .bind(jsonPath).run();
  } else {
    const limit = Math.round(Number(body.limit));
    const settings = await getSettings(db);
    if (!isFinite(limit) || limit < 0) return json(request, { error: "Enter a valid loan limit." }, 400);
    if (limit > settings.maxLoan) return json(request, { error: "Personal loan limit cannot exceed the global maximum loan of " + fmtUsdtW(Number(settings.maxLoan)) + "." }, 400);
    await db.prepare("INSERT INTO platform_settings (key, value) VALUES ('user_loan_limits', json_set('{}', ?, ?)) ON CONFLICT(key) DO UPDATE SET value = json_set(platform_settings.value, ?, ?)")
      .bind(jsonPath, limit, jsonPath, limit).run();
  }
  await auditLog(db, auth, "user.loan_limit", target + " · " + (body.limit == null ? "cleared" : body.limit));
  return json(request, { ok: true, overview: await overviewFor(db, auth, true) });
}

async function handleAdminTestEmail(request, env, auth) {
  const db = env.DB;
  const me = await getUserRow(db, auth.uid);
  if (!me?.email) return json(request, { error: "Your admin account has no email address." }, 400);
  const { text, html } = brandedEmail("Test email", ["This is a test email from your NovaWallet admin panel.", "If you received this, email delivery (Gmail SMTP) is working correctly."]);
  const r = await sendAndLog(env, db, { userId: auth.uid, to: me.email, kind: "test", subject: "NovaWallet test email", text, html, ip: clientIp(request) });
  if (!r.sent) return json(request, { error: serverErr(r.reason, "Test email failed — check the email settings and try again.") }, 502);
  return json(request, { ok: true });
}

async function handlePasswordRequestOtp(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(request, { error: "Enter a valid email address." }, 400);
  const smtpReady = !!(env.SMTP_USER && env.SMTP_PASS);
  const user = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (!user) {
    // Owner's rule: say so plainly instead of a fake "code sent". No code
    // is created or sent. IP probe cap keeps enumeration bounded.
    try {
      const ip = clientIp(request);
      // Cap checked BEFORE inserting (audit-3): probes beyond the cap
      // are refused without writing another email_log row, so the log
      // itself cannot be flooded by enumeration.
      if (ip) {
        const perIp = await db.prepare("SELECT COUNT(*) AS c FROM email_log WHERE kind = 'otp_probe' AND status = 'attempt' AND ip = ? AND created_at > ?").bind(ip, Date.now() - 3600000).first();
        if (Number(perIp?.c || 0) >= 30) return apiErr(request, "rate_limited", "Too many attempts. Please wait an hour and try again.", 429);
      }
      await db.prepare("INSERT INTO email_log (user_id, to_email, kind, subject, status, error, ip, created_at) VALUES (NULL, ?, 'otp_probe', 'Password reset unknown email', 'attempt', NULL, ?, ?)")
        .bind(email, ip || null, Date.now()).run();
    } catch { /* probe logging must not block the answer */ }
    return json(request, { error: "Account not found. Check the email address and try again.", code: "account_not_found" }, 404);
  }
  if (user && smtpReady) {
    const gate = await otpRateGate(db, email, clientIp(request), "otp");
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
// IP+email rate limit shared by PIN verify + PIN reset: the attempt is
// logged first and counted (including this one) — max 10/hour per email,
// 20/hour per IP. Fails closed on DB error. Returns an error Response or
// null. (PIN lockout in checkPin still applies on top.)
async function pinResetRateGate(request, env, email) {
  const db = env.DB;
  try {
    const ip = clientIp(request);
    await db.prepare("INSERT INTO email_log (user_id, to_email, kind, subject, status, error, ip, created_at) VALUES (NULL, ?, 'pin_reset', 'Password reset by PIN attempt', 'attempt', NULL, ?, ?)")
      .bind(email, ip || null, Date.now()).run();
    const hourAgo = Date.now() - 3600000;
    const perEmail = await db.prepare("SELECT COUNT(*) AS c FROM email_log WHERE kind = 'pin_reset' AND status = 'attempt' AND to_email = ? AND created_at > ?").bind(email, hourAgo).first();
    if (Number(perEmail?.c || 0) > 10) return apiErr(request, "rate_limited", "Too many attempts. Please wait an hour and try again, or use the email code.", 429);
    if (ip) {
      const perIp = await db.prepare("SELECT COUNT(*) AS c FROM email_log WHERE kind = 'pin_reset' AND status = 'attempt' AND ip = ? AND created_at > ?").bind(ip, hourAgo).first();
      if (Number(perIp?.c || 0) > 20) return apiErr(request, "rate_limited", "Too many attempts. Please wait an hour and try again, or use the email code.", 429);
    }
  } catch { return apiErr(request, "server_error", "Password reset is temporarily unavailable. Please try again in a moment.", 503); }
  return null;
}
// Oracle fix (audit-3 #18): unknown email and admin accounts return the
// identical "Account not found" response (owner's forgot-email rule), and
// a dummy PBKDF2 run equalizes timing with a real PIN check, so neither
// the body nor the clock reveals whether the account exists / is admin.
const DUMMY_PIN_HASH = "pbk$100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
async function dummyPinWork(pin) {
  try { await pbkdf2Verify(hashSecret(String(pin || "")), DUMMY_PIN_HASH); } catch { /* timing only */ }
}
const accountNotFound = (request) => apiErr(request, "account_not_found", "Account not found. Check the email address and try again.", 404);
// A successful verify-pin issues a 5-minute single-use grant (hash stored
// in platform_settings); reset-by-pin consumes it and skips the rate
// gate, so the two-step flow counts once against the limit. A reset
// without a grant still works and logs the gate normally.
async function issuePinResetGrant(db, email) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const grant = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  try { await setSettingKey(db, "pinreset:" + email, { h: await sha256Hex(grant), exp: Date.now() + 5 * 60000 }); } catch { /* grant is an optimization; reset still works without it */ }
  return grant;
}
async function consumePinResetGrant(db, email, grant) {
  if (!grant) return false;
  try {
    const row = await db.prepare("SELECT value FROM platform_settings WHERE key = ?").bind("pinreset:" + email).first();
    if (!row) return false;
    const v = JSON.parse(row.value);
    if (!v || Number(v.exp) <= Date.now() || v.h !== await sha256Hex(String(grant))) return false;
    const del = await db.prepare("DELETE FROM platform_settings WHERE key = ? AND value = ?").bind("pinreset:" + email, row.value).run();
    return Number(del?.meta?.changes || 0) === 1;
  } catch { return false; }
}
// Forgot password by PIN, step 1 of 2: verify email + PIN only (owner's
// two-page flow). Same rate limit + atomic PIN lockout as the reset itself;
// a wrong PIN here counts toward lockout exactly like a wrong reset.
async function handlePasswordVerifyPin(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  const pin = String(body.pin || "");
  const gate = await pinResetRateGate(request, env, email);
  if (gate) return gate;
  const user = await db.prepare("SELECT id, role FROM users WHERE email = ?").bind(email).first();
  if (!user || user.role === "admin") { await dummyPinWork(pin); return accountNotFound(request); }
  const pinErr = await checkPin(db, user.id, pin);
  if (pinErr) return apiErr(request, "pin_error", pinErr, 400);
  const grant = await issuePinResetGrant(db, email);
  return json(request, { ok: true, grant, grantExpiresIn: 300 });
}
async function handlePasswordResetByPin(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  const pin = String(body.pin || "");
  const newPassword = String(body.newPassword || "");
  if (newPassword.length < 6) return apiErr(request, "weak_password", "Password must be at least 6 characters.", 400);
  const grantOk = await consumePinResetGrant(db, email, body.grant || body.pinGrant);
  if (!grantOk) {
    const gate = await pinResetRateGate(request, env, email);
    if (gate) return gate;
  }
  const user = await db.prepare("SELECT id, role FROM users WHERE email = ?").bind(email).first();
  if (!user || user.role === "admin") { await dummyPinWork(pin); return accountNotFound(request); }
  const pinErr = await checkPin(db, user.id, pin);
  if (pinErr) return apiErr(request, "pin_error", pinErr, 400);
  if (!env.FIREBASE_SA) return apiErr(request, "not_configured", "Password reset is not configured on the server. Please contact support.", 503);
  try {
    await firebaseAccountUpdate(env, { localId: user.id, password: newPassword });
  } catch (e) {
    try { await db.prepare("INSERT INTO client_errors (user_id, message, stack, url) VALUES (?, ?, '', '')").bind(user.id, ("password_reset_pin_failed: " + String(e?.message || e)).slice(0, 500)).run(); } catch { /* ignore */ }
    return apiErr(request, "server_error", "Password reset failed on the server. Please try again.", 500);
  }
  await db.prepare("DELETE FROM user_sessions WHERE user_id = ?").bind(user.id).run();
  await setAuthChanged(db, user.id, null);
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
  const existing = await db.prepare("SELECT id, email_verified FROM users WHERE email = ?").bind(email).first();
  // An existing-but-unbootstrapped / unverified address must still receive
  // the code — suppressing it as "already registered" blocked the
  // completion/heal flow. The code only ever goes to the address owner
  // and the OTP rate gate below still applies; alreadyRegistered is
  // reported for the UI but does not stop the email.
  const alreadyRegistered = !!existing;
  if (smtpReady) {
    const gate = await otpRateGate(db, email, clientIp(request), "verify");
    if (gate > 0) return json(request, { ok: true, emailed: true, waitSeconds: gate, alreadyRegistered });
  }
  const now = Date.now();
  const prev = await db.prepare("SELECT code_hash, expires_at FROM email_verifications WHERE email = ?").bind(email).first();
  if (prev?.code_hash && Number(prev.expires_at) > now) {
    return json(request, { ok: true, emailed: smtpReady, waitSeconds: Math.ceil((Number(prev.expires_at) - now) / 1000), alreadyRegistered });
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
  return json(request, { ok: true, emailed: smtpReady, waitSeconds: 0, alreadyRegistered });
}
async function handleVerifyEmailConfirm(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  const code = String(body.code || "").trim();
  const row = await db.prepare("SELECT * FROM email_verifications WHERE email = ?").bind(email).first();
  if (!row || !row.code_hash) return json(request, { error: OTP_ERR.none }, 400);
  if (Date.now() > Number(row.expires_at)) return json(request, { error: OTP_ERR.expired }, 400);
  const claim = await db.prepare("UPDATE email_verifications SET attempts = attempts + 1 WHERE email = ? AND code_hash = ? AND attempts < 5 AND expires_at > ?")
    .bind(email, row.code_hash, Date.now()).run();
  if (!claim?.meta?.changes) return json(request, { error: OTP_ERR.attempts }, 400);
  const h = await sha256Hex(email + ":" + code);
  if (h !== row.code_hash) return json(request, { error: OTP_ERR.wrong }, 400);
  const grantBytes = crypto.getRandomValues(new Uint8Array(32));
  const grant = [...grantBytes].map(b => b.toString(16).padStart(2, "0")).join("");
  const consume = await db.prepare("UPDATE email_verifications SET code_hash = NULL, grant_hash = ?, grant_expires = ? WHERE email = ? AND code_hash = ?")
    .bind(await sha256Hex(grant), Date.now() + 30 * 60000, email, row.code_hash).run();
  if (!consume?.meta?.changes) return json(request, { error: OTP_ERR.expired }, 400);
  return json(request, { ok: true, grant });
}

async function handlePasswordVerifyOtp(request, env, body) {
  const db = env.DB;
  const email = String(body.email || "").trim().toLowerCase();
  const code = String(body.code || "").trim();
  const row = await db.prepare("SELECT * FROM password_otps WHERE email = ?").bind(email).first();
  if (!row || !row.code_hash) return json(request, { error: OTP_ERR.none }, 400);
  if (Date.now() > Number(row.expires_at)) return json(request, { error: OTP_ERR.expired }, 400);
  // Atomic attempt claim BEFORE comparing: parallel guesses each consume
  // exactly one of the 5 attempts.
  const claim = await db.prepare("UPDATE password_otps SET attempts = attempts + 1 WHERE email = ? AND code_hash = ? AND attempts < 5 AND expires_at > ?")
    .bind(email, row.code_hash, Date.now()).run();
  if (!claim?.meta?.changes) return json(request, { error: OTP_ERR.attempts }, 400);
  const h = await sha256Hex(email + ":" + code);
  if (h !== row.code_hash) return json(request, { error: OTP_ERR.wrong }, 400);
  const grantBytes = crypto.getRandomValues(new Uint8Array(32));
  const grant = [...grantBytes].map(b => b.toString(16).padStart(2, "0")).join("");
  const consume = await db.prepare("UPDATE password_otps SET code_hash = NULL, grant_hash = ?, grant_expires = ? WHERE email = ? AND code_hash = ?")
    .bind(await sha256Hex(grant), Date.now() + 10 * 60000, email, row.code_hash).run();
  if (!consume?.meta?.changes) return json(request, { error: OTP_ERR.expired }, 400);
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
  await setAuthChanged(db, row.user_id, null);
  await notifyServer(db, row.user_id, "security", "Password reset", "Your password was reset using an email verification code. If this was not you, contact support immediately.", null);
  await sendUserEmail(env, db, row.user_id, "security", "Your NovaWallet password was changed", "Password changed", ["Your NovaWallet password was changed using an email verification code.", "If this was not you, contact support immediately at support@novawallet.pp.ua and secure your account."]);
  return json(request, { ok: true });
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await dispatchFetch(request, env, ctx);
    } catch (e) {
      let ep = "/unknown";
      try { ep = new URL(request.url).pathname; } catch { /* keep /unknown */ }
      const rec = recordServerError(env.DB, ep, e);
      try { if (ctx) ctx.waitUntil(rec); else await rec; } catch { /* capture is best effort */ }
      return json(request, { error: "server_error", detail: serverErr(e, "Something went wrong \u2014 please try again.") }, 500);
    }
  },
  // Cron (wrangler.toml: every 10 minutes): support sweep + daily
  // pruning, each behind its atomic settings gate so overlapping or
  // opportunistic runs cannot double-fire.
  async scheduled(event, env, ctx) {
    const env2 = Object.create(env); env2.__ctx = ctx || null;
    ctx.waitUntil((async () => {
      try { await supportSweep(env2.DB, env2); } catch (e) { console.error("scheduled sweep", String(e?.message || e)); }
      try { await pruneOldData(env2.DB); } catch (e) { console.error("scheduled prune", String(e?.message || e)); }
      try { await runWeeklyDraw(env2.DB, env2, null); } catch (e) { console.error("scheduled draw", String(e?.message || e)); }
    })());
  },
};

// POST body cap: 5 MB. Receipt/KYC/loan/profile images are each capped
// at ~900 KB data URLs server-side, so 5 MB never breaks a legitimate
// upload, but unbounded bodies are refused before any handler parses.
const MAX_BODY_BYTES = 5 * 1024 * 1024;
async function dispatchFetch(request, env, ctx) {
    // Per-request env copy: handlers receive ctx explicitly as
    // env.__ctx (see deferBg) without mutating the runtime's env.
    const reqEnv = Object.create(env); reqEnv.__ctx = ctx || null; env = reqEnv;
    if (request.method === "POST") {
      // Restore uploads a whole backup file (photos included), so it
      // gets a larger cap; the handler itself is full-admin only.
      const maxBody = new URL(request.url).pathname === "/v1/admin/restore" ? 32 * 1024 * 1024 : MAX_BODY_BYTES;
      if (Number(request.headers.get("Content-Length") || 0) > maxBody) {
        return apiErr(request, "payload_too_large", "Request body is too large.", 413);
      }
      const buf = await request.arrayBuffer();
      if (buf.byteLength > maxBody) {
        return apiErr(request, "payload_too_large", "Request body is too large.", 413);
      }
      const rebuilt = new Request(request.url, { method: request.method, headers: request.headers, body: buf.byteLength ? buf : undefined });
      try { Object.defineProperty(rebuilt, "cf", { value: request.cf }); } catch { /* cf is best effort */ }
      request = rebuilt;
    }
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
      if (Number(request.headers.get("Content-Length") || 0) > 8192) return json(request, { error: "payload_too_large" }, 413);
      const ceRl = await attemptRateLimit(env.DB, "client_error", "ip:" + (clientIp(request) || "unknown"), clientIp(request), 60, 0);
      if (ceRl === "limited") return json(request, { error: "rate_limited" }, 429);
      let b = {};
      try { b = await request.json(); } catch { /* ignore */ }
      if (String(b.message || "").length + String(b.stack || "").length + String(b.url || "").length > 8192) {
        return json(request, { error: "payload_too_large" }, 413);
      }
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
      if (path === "/v1/password/verify-pin") return await handlePasswordVerifyPin(request, env, b);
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
    // Authenticated but no D1 profile: only bootstrap (finish setup) and
    // /v1/me (report that state) are reachable.
    if (!meRow && path !== "/v1/bootstrap" && path !== "/v1/me") {
      return json(request, { error: "profile_not_bootstrapped" }, 403);
    }
    // Tokens issued before a password/email change are revoked (the
    // session that made the change keeps working). Bootstrap performs
    // the same check against its body sessionId.
    if (path !== "/v1/bootstrap" && meRow) {
      const chg = await getAuthChanged(env.DB, auth.uid);
      if (chg && auth.authTime * 1000 < Number(chg.at) - 2000 && (request.headers.get("X-Session-Id") || "") !== chg.keep) {
        return json(request, { error: "session_revoked" }, 401);
      }
    }
    // Opportunistic sweep (the 10-minute cron is primary): never
    // awaited on the request path. supportSweep's atomic gate makes
    // it run at most once per 10 minutes across isolates; the
    // in-isolate check timestamp keeps even the gate query off most
    // requests.
    if (Date.now() - _sweepCheckedAt > 60000) {
      _sweepCheckedAt = Date.now();
      deferBg(env, supportSweep(env.DB, env));
    }

    const bodyOf = async () => { try { return await request.json(); } catch { return {}; } };

    try {
      if (path === "/v1/bootstrap" && request.method === "POST") return await handleBootstrap(request, env, auth);
      const sidHdr = request.headers.get("X-Session-Id");
      // Money + admin endpoints require a valid, non-revoked device
      // session (X-Session-Id from bootstrap/login). An explicitly
      // revoked session is session_revoked (client clears + re-logins);
      // a missing/unknown one is session_required (rejected, but the
      // client can bootstrap to mint one without a destructive reload).
      const SESSION_REQUIRED = new Set([
        "/v1/send", "/v1/deposit", "/v1/withdraw", "/v1/direct-withdraw",
        "/v1/trade/buy", "/v1/trade/sell", "/v1/swap", "/v1/stake", "/v1/unstake",
        "/v1/loan/apply", "/v1/loan/repay", "/v1/loan/fee", "/v1/earn/claim", "/v1/earn/session", "/v1/earn/session/heartbeat", "/v1/earn/convert", "/v1/earn/quiz/start", "/v1/earn/quiz/answer", "/v1/earn/quiz/claim",
        "/v1/app-bonus/claim", "/v1/kyc/submit", "/v1/profile/pin", "/v1/pin/verify",
        "/v1/stepup", "/v1/paymethods/save", "/v1/paymethods/delete",
        "/v1/cards/wishlist", "/v1/cards/wishlist/remove", "/v1/email-change/start", "/v1/email-change/verify-current",
        "/v1/email-change/request-new", "/v1/email-change/confirm",
        "/v1/security/password-changed", "/v1/tickets/pin-reveal",
        "/v1/tickets/delete", "/v1/tickets/resolve",
      ]);
      const needsSession = path.startsWith("/v1/admin/") || SESSION_REQUIRED.has(path);
      if (sidHdr) {
        const srow = await env.DB.prepare("SELECT revoked, expires_at FROM user_sessions WHERE id = ? AND user_id = ?").bind(sidHdr, auth.uid).first();
        // Revoked OR expired sid is rejected on every authenticated
        // endpoint when presented (state/directory/profile/tickets
        // included), not just money/admin ones. Sign-out revoke-self is
        // exempt so it stays idempotent.
        if (srow && (srow.revoked || sessionExpired(srow)) && path !== "/v1/sessions/revoke-self") {
          return json(request, { error: "session_revoked", detail: "This device was signed out. Please log in again." }, 401);
        }
        if (needsSession && !srow) return json(request, { error: "session_required", detail: "Please log in again to continue." }, 401);
      } else if (needsSession) {
        return json(request, { error: "session_required", detail: "Please log in again to continue." }, 401);
      }
      if (path === "/v1/me" && request.method === "GET") return await handleMe(request, env, auth);
      if (path === "/v1/state" && request.method === "GET") {
        const state = await loadState(env.DB, auth.uid);
        if (!state) return json(request, { error: "profile_not_bootstrapped" }, 404);
        return json(request, { ok: true, state });
      }
      if (path === "/v1/directory" && request.method === "GET") {
        return json(request, { ok: true, users: await loadDirectory(env.DB, auth.role !== "admin" ? "public" : auth.scope === "full" ? "full" : auth.scope === "finance" ? "finance" : "public") });
      }
      if (path === "/v1/admin/scoped-data" && request.method === "GET") {
        return await handleAdminScopedData(request, env, auth);
      }
      if (path === "/v1/admin/overview" && request.method === "GET") {
        if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
        return json(request, { ok: true, overview: await loadOverview(env.DB, false, auth) });
      }
      if (path === "/v1/admin/pending" && request.method === "GET") {
        if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
        return json(request, { ok: true, pending: await loadPending(env.DB) });
      }
      if (path === "/v1/admin/health" && request.method === "GET") {
        if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
        return await handleAdminHealth(request, env, auth);
      }
      if (path === "/v1/admin/health-checks" && request.method === "GET") {
        if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
        return json(request, { ok: true, checks: await getHealthChecks(env.DB) });
      }
      if (path === "/v1/admin/telegram" && request.method === "GET") {
        if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403);
        return await handleAdminTelegramGet(request, env, auth);
      }
      if (path === "/v1/admin/earn" && request.method === "GET") {
        if (!scopeAllowed(auth, ["finance"])) return json(request, { error: "scope_denied" }, 403);
        return await handleAdminEarn(request, env, auth);
      }
      if (path === "/v1/earn/quiz" && request.method === "GET") {
        return await handleEarnQuiz(request, env, auth);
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
      if (path === "/v1/admin/user-view" && request.method === "GET") {
        if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403);
        const q = new URL(request.url).searchParams.get("userId") || "";
        return await handleAdminUserView(request, env, auth, q);
      }
      if (path.startsWith("/v1/admin/kyc/") && request.method === "GET") {
        if (!scopeAllowed(auth, ["support"])) return json(request, { error: "scope_denied" }, 403);
        return await handleAdminKycGet(request, env, auth, decodeURIComponent(path.slice("/v1/admin/kyc/".length)));
      }
      if (path.startsWith("/v1/admin/deposit-receipt/") && request.method === "GET") {
        if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403);
        return await handleAdminDepositReceipt(request, env, auth, decodeURIComponent(path.slice("/v1/admin/deposit-receipt/".length)));
      }
      if (path.startsWith("/v1/admin/loan-photo/") && request.method === "GET") {
        if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403);
        return await handleAdminLoanPhoto(request, env, auth, decodeURIComponent(path.slice("/v1/admin/loan-photo/".length)));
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
          case "/v1/earn/session": return await handleEarnSession(request, env, auth, body);
          case "/v1/earn/session/heartbeat": return await handleEarnSessionHeartbeat(request, env, auth, body);
          case "/v1/earn/quiz/start": return await handleEarnQuizStart(request, env, auth, body);
          case "/v1/earn/quiz/answer": return await handleEarnQuizAnswer(request, env, auth, body);
          case "/v1/earn/quiz/claim": return await handleEarnQuizClaim(request, env, auth, body);
          case "/v1/earn/convert": return await handleEarnConvert(request, env, auth, body);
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
          case "/v1/sessions/revoke-self": return await handleSessionRevokeSelf(request, env, auth, body);
          case "/v1/tickets": return await handleTicketCreate(request, env, auth, body);
          case "/v1/tickets/reply": return await handleTicketReply(request, env, auth, body);
          case "/v1/tickets/pin-reveal": return await handleTicketPinReveal(request, env, auth, body);
          case "/v1/cards/wishlist": return await handleCardWishlistJoin(request, env, auth, body);
          case "/v1/cards/wishlist/remove": return json(request, { error: "admin_only", detail: "Only an admin can remove you from the Cards wishlist. Please contact support." }, 403);
          case "/v1/admin/user-notes": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminUserNotes(request, env, auth, body);
          case "/v1/admin/user-message": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminUserMessage(request, env, auth, body);
          case "/v1/admin/delete-user": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminDeleteUser(request, env, auth, body);
          case "/v1/admin/cards/wishlist/remove": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminCardWishlistRemove(request, env, auth, body);
          case "/v1/admin/sessions/revoke": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminSessionRevoke(request, env, auth, body);
          case "/v1/admin/sessions/revoke-all": if (auth.role !== "admin") return json(request, { error: "admin_only" }, 403); return await handleAdminSessionRevokeAll(request, env, auth, body);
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
            case "/v1/admin/user-feature-blocks": return await handleAdminUserFeatureBlocks(request, env, auth, body);
            case "/v1/admin/user-limits": return await handleAdminUserLimits(request, env, auth, body);
            case "/v1/admin/decide-deposit": return await handleDecideDeposit(request, env, auth, body);
            case "/v1/admin/decide-withdraw": return await handleDecideWithdraw(request, env, auth, body);
            case "/v1/admin/decide-loan": return await handleDecideLoan(request, env, auth, body);
            case "/v1/admin/adjust": return await handleAdminAdjust(request, env, auth, body);
            case "/v1/admin/tx/hold": return await handleAdminTxHold(request, env, auth, body);
            case "/v1/admin/tx/unhold": return await handleAdminTxUnhold(request, env, auth, body);
            case "/v1/admin/tx/cancel": return await handleAdminTxCancel(request, env, auth, body);
            case "/v1/admin/trade": return await handleTrade(request, env, auth, body, body.side === "sell" ? "sell" : "buy", true);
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
            case "/v1/admin/telegram/save": return await handleAdminTelegramSave(request, env, auth, body);
            case "/v1/admin/telegram/test": return await handleAdminTelegramTest(request, env, auth);
            case "/v1/admin/earn/adjust": return await handleAdminEarnAdjust(request, env, auth, body);
            case "/v1/admin/earn/draw": return await handleAdminEarnDraw(request, env, auth, body);
            case "/v1/admin/broadcast": return await handleAdminBroadcast(request, env, auth, body);
            case "/v1/admin/set-scope": return await handleAdminSetScope(request, env, auth, body);
            case "/v1/admin/set-role": return await handleAdminSetRole(request, env, auth, body);
            case "/v1/admin/restore": return await handleAdminRestore(request, env, auth, body);
            case "/v1/admin/health-check": return await handleAdminHealthCheck(request, env, auth, body);
          }
        }
      }
      return json(request, { error: "not_found" }, 404);
    } catch (e) {
      deferBg(env, recordServerError(env.DB, path, e));
      // Earn failures carry a safe, diagnosable detail (path + message)
      // so a generic toast never hides the root cause again.
      const earnDetail = path.startsWith("/v1/earn/") || path === "/v1/app-bonus/claim"
        ? "Something went wrong \u2014 please try again. (" + path + ": " + String(e?.message || e).slice(0, 160) + ")"
        : "Something went wrong \u2014 please try again.";
      return json(request, { error: "server_error", detail: serverErr(e, earnDetail) }, 500);
    }
}
