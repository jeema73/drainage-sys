// =====================================================================
// 배액 관리 시스템 · 보안 API 서버 (Cloudflare Worker)
// ---------------------------------------------------------------------
//  - 로그인: 비밀번호 해시(PBKDF2) 검증 후 Firebase 커스텀 토큰 발급
//  - 계정관리: 최고관리자만 (등록·수정·비밀번호 설정·삭제)
//  - AI: 설정(엔진 등록·키 보관)은 최고관리자, 분석 호출은 최고관리자·매니저 — API 키는 브라우저로 나가지 않음
//  - accounts / ai_engines 컬렉션은 이 서버(서비스계정)만 접근, 브라우저는 규칙으로 차단
// 필요한 비밀값: FIREBASE_SERVICE_ACCOUNT (Firebase 서비스계정 JSON 전체)
// =====================================================================

const DEFAULT_AI_ENDPOINT = "https://generativelanguage.googleapis.com/v1/models/";
const DEFAULT_AI_MODEL = "gemini-3.6-flash";
const IDENTITY_AUD = "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit";
const SECURETOKEN_JWKS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const PBKDF2_ITER = 100000;
const MAX_FAILS = 5;
const LOCK_MS = 10 * 60 * 1000;
const MAX_BODY = 1024 * 1024;
const MIN_PW = 4;

const VALID_ROLES = ["admin", "manager", "worker", "guest"];
const ROLE_ALIAS = {
  admin: "admin", "최고관리자": "admin", "최고님": "admin",
  manager: "manager", "매니저": "manager",
  worker: "worker", "공공근로자": "worker",
  guest: "guest", "게스트": "guest"
};

function normalizeRole(role) {
  const raw = String(role || "").trim();
  return ROLE_ALIAS[raw] || ROLE_ALIAS[raw.toLowerCase()] || "";
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------
// base64 / 바이트 유틸
// ---------------------------------------------------------------------
const te = new TextEncoder();
const td = new TextDecoder();

function bytesToB64(bytes) {
  let bin = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin);
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64url = (bytes) => bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (obj) => b64url(te.encode(JSON.stringify(obj)));
function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return b64ToBytes(b64);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------------------------------------------------------------------
// 비밀번호 해시 (PBKDF2-SHA256)
// ---------------------------------------------------------------------
async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey("raw", te.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITER);
  return `pbkdf2$${PBKDF2_ITER}$${bytesToB64(salt)}$${bytesToB64(hash)}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iter = parseInt(parts[1], 10);
  if (!iter || iter > PBKDF2_ITER) return false;
  const hash = await pbkdf2(password, b64ToBytes(parts[2]), iter);
  return timingSafeEqual(hash, b64ToBytes(parts[3]));
}

// ---------------------------------------------------------------------
// 서비스계정 · Google 토큰
// ---------------------------------------------------------------------
let saCache = null;
let saKeyCache = null;
let accessTokenCache = { token: null, exp: 0 };

function getServiceAccount(env) {
  if (saCache) return saCache;
  let sa;
  try {
    sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT || "");
  } catch {
    throw new HttpError(500, "서버 설정 오류: 서비스계정(FIREBASE_SERVICE_ACCOUNT)이 등록되지 않았습니다.");
  }
  if (!sa.client_email || !sa.private_key || !sa.project_id) {
    throw new HttpError(500, "서버 설정 오류: 서비스계정 JSON 형식이 올바르지 않습니다.");
  }
  saCache = sa;
  return sa;
}

async function getSigningKey(sa) {
  if (saKeyCache) return saKeyCache;
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  saKeyCache = await crypto.subtle.importKey(
    "pkcs8",
    b64ToBytes(pem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return saKeyCache;
}

async function signJwt(payload, sa) {
  const unsigned = `${b64urlJson({ alg: "RS256", typ: "JWT" })}.${b64urlJson(payload)}`;
  const key = await getSigningKey(sa);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, te.encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(sig))}`;
}

async function getAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (accessTokenCache.token && accessTokenCache.exp - 120 > now) return accessTokenCache.token;
  const sa = getServiceAccount(env);
  const assertion = await signJwt({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }, sa);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${assertion}`
  });
  if (!res.ok) {
    console.error("access token error", res.status, await res.text().catch(() => ""));
    throw new HttpError(500, "서버 인증 오류 (서비스계정 확인 필요)");
  }
  const json = await res.json();
  accessTokenCache = { token: json.access_token, exp: now + (json.expires_in || 3600) };
  return accessTokenCache.token;
}

export async function createCustomToken(env, uid, claims) {
  const sa = getServiceAccount(env);
  const now = Math.floor(Date.now() / 1000);
  return signJwt({
    iss: sa.client_email,
    sub: sa.client_email,
    aud: IDENTITY_AUD,
    iat: now,
    exp: now + 3600,
    uid,
    claims
  }, sa);
}

// ---------------------------------------------------------------------
// Firebase ID 토큰 검증 (브라우저 로그인 세션 확인)
// ---------------------------------------------------------------------
let jwksCache = { keys: null, exp: 0 };

async function getJwks() {
  if (jwksCache.keys && jwksCache.exp > Date.now()) return jwksCache.keys;
  const res = await fetch(SECURETOKEN_JWKS);
  if (!res.ok) throw new HttpError(503, "로그인 확인 서버에 연결할 수 없습니다.");
  const json = await res.json();
  const m = /max-age=(\d+)/.exec(res.headers.get("cache-control") || "");
  jwksCache = { keys: json.keys || [], exp: Date.now() + (m ? parseInt(m[1], 10) : 3600) * 1000 };
  return jwksCache.keys;
}

export async function verifyIdToken(env, token, jwksLoader = getJwks) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new HttpError(401, "로그인이 필요합니다.");
  let header, payload;
  try {
    header = JSON.parse(td.decode(b64urlToBytes(parts[0])));
    payload = JSON.parse(td.decode(b64urlToBytes(parts[1])));
  } catch {
    throw new HttpError(401, "로그인 정보가 올바르지 않습니다.");
  }
  if (header.alg !== "RS256" || !header.kid) throw new HttpError(401, "로그인 정보가 올바르지 않습니다.");
  const jwk = (await jwksLoader()).find((k) => k.kid === header.kid);
  if (!jwk) throw new HttpError(401, "로그인이 만료되었습니다. 다시 로그인하세요.");
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlToBytes(parts[2]),
    te.encode(`${parts[0]}.${parts[1]}`)
  );
  if (!ok) throw new HttpError(401, "로그인 정보가 올바르지 않습니다.");

  const pid = getServiceAccount(env).project_id;
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== pid || payload.iss !== `https://securetoken.google.com/${pid}`) {
    throw new HttpError(401, "로그인 정보가 올바르지 않습니다.");
  }
  if (!payload.sub || typeof payload.sub !== "string") throw new HttpError(401, "로그인 정보가 올바르지 않습니다.");
  if (!(payload.exp > now) || payload.iat > now + 300) throw new HttpError(401, "로그인이 만료되었습니다. 다시 로그인하세요.");
  return payload;
}

// ---------------------------------------------------------------------
// Firestore REST (서비스계정 권한 — 보안규칙과 무관하게 서버만 접근)
// ---------------------------------------------------------------------
function fsBase(env) {
  return `https://firestore.googleapis.com/v1/projects/${getServiceAccount(env).project_id}/databases/(default)/documents`;
}

function toFsValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFsValue) } };
  if (typeof v === "object") {
    const fields = {};
    for (const [k, val] of Object.entries(v)) fields[k] = toFsValue(val);
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

function fromFsValue(v) {
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return v.timestampValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromFsValue);
  if ("mapValue" in v) {
    const o = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) o[k] = fromFsValue(val);
    return o;
  }
  return null;
}

function docToObj(doc) {
  const o = { id: doc.name.split("/").pop() };
  for (const [k, v] of Object.entries(doc.fields || {})) o[k] = fromFsValue(v);
  return o;
}

function toFields(data) {
  const fields = {};
  for (const [k, v] of Object.entries(data)) fields[k] = toFsValue(v);
  return fields;
}

async function fsFetch(env, url, init = {}) {
  const token = await getAccessToken(env);
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) }
  });
  if (res.status === 404 && (init.method || "GET") === "GET") return null;
  if (!res.ok) {
    console.error("firestore error", res.status, await res.text().catch(() => ""));
    throw new HttpError(500, "데이터베이스 처리 중 오류가 발생했습니다.");
  }
  return res.status === 204 ? {} : res.json();
}

function checkDocId(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new HttpError(400, "잘못된 요청입니다.");
  return id;
}

async function fsGet(env, coll, id) {
  const doc = await fsFetch(env, `${fsBase(env)}/${coll}/${checkDocId(id)}`);
  return doc ? docToObj(doc) : null;
}

async function fsList(env, coll) {
  const out = [];
  let pageToken = "";
  do {
    const url = `${fsBase(env)}/${coll}?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const json = (await fsFetch(env, url)) || {};
    (json.documents || []).forEach((d) => out.push(docToObj(d)));
    pageToken = json.nextPageToken || "";
  } while (pageToken);
  return out;
}

async function fsQueryEq(env, coll, field, value, limit = 5) {
  const json = await fsFetch(env, `${fsBase(env)}:runQuery`, {
    method: "POST",
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: coll }],
        where: { fieldFilter: { field: { fieldPath: field }, op: "EQUAL", value: toFsValue(value) } },
        limit
      }
    })
  });
  return (json || []).filter((r) => r.document).map((r) => docToObj(r.document));
}

async function fsCreate(env, coll, data) {
  const doc = await fsFetch(env, `${fsBase(env)}/${coll}`, {
    method: "POST",
    body: JSON.stringify({ fields: toFields(data) })
  });
  return docToObj(doc);
}

// data의 필드는 덮어쓰고, removeFields의 필드는 삭제 (문서가 있어야만 수정)
async function fsPatch(env, coll, id, data, removeFields = []) {
  const keys = [...Object.keys(data), ...removeFields];
  if (!keys.length) return;
  const mask = keys.map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&");
  await fsFetch(env, `${fsBase(env)}/${coll}/${checkDocId(id)}?${mask}&currentDocument.exists=true`, {
    method: "PATCH",
    body: JSON.stringify({ fields: toFields(data) })
  });
}

async function fsDelete(env, coll, id) {
  await fsFetch(env, `${fsBase(env)}/${coll}/${checkDocId(id)}`, { method: "DELETE" });
}

// ---------------------------------------------------------------------
// Firebase Authentication 관리 (세션 강제 만료 · 사용자 삭제)
// ---------------------------------------------------------------------
async function identityCall(env, action, body) {
  const token = await getAccessToken(env);
  const pid = getServiceAccount(env).project_id;
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${pid}/accounts:${action}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // 아직 한 번도 로그인하지 않은 계정은 Auth 사용자가 없음 → 무시
    if (text.includes("USER_NOT_FOUND")) return;
    console.error("identitytoolkit error", action, res.status, text);
  }
}

// 비밀번호·권한 변경 시 기존 로그인 세션 만료 (최대 1시간 내 재로그인 필요)
const revokeSessions = (env, uid) =>
  identityCall(env, "update", { localId: uid, validSince: String(Math.floor(Date.now() / 1000)) });
const deleteAuthUser = (env, uid) => identityCall(env, "delete", { localId: uid });

// ---------------------------------------------------------------------
// 공통: 요청 · 응답 · 권한
// ---------------------------------------------------------------------
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const h = {
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store"
  };
  if (origin && allowed.includes(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    h["Access-Control-Max-Age"] = "600";
  }
  return { headers: h, originOk: !origin || allowed.includes(origin) };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" }
  });
}

async function readBody(request) {
  const len = parseInt(request.headers.get("Content-Length") || "0", 10);
  if (len > MAX_BODY) throw new HttpError(413, "요청이 너무 큽니다.");
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "요청이 너무 큽니다.");
  if (!text) return {};
  try {
    const body = JSON.parse(text);
    return body && typeof body === "object" ? body : {};
  } catch {
    throw new HttpError(400, "잘못된 요청입니다.");
  }
}

function str(v, max, name, { required = false } = {}) {
  const s = typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
  if (required && !s) throw new HttpError(400, `${name}을(를) 입력하세요.`);
  if (s.length > max) throw new HttpError(400, `${name}이(가) 너무 깁니다. (최대 ${max}자)`);
  return s;
}

// 권한 확인 — 토큰뿐 아니라 DB의 현재 계정 상태(권한)로 다시 확인
async function requireRole(request, env, roles) {
  const m = /^Bearer\s+(.+)$/.exec(request.headers.get("Authorization") || "");
  if (!m) throw new HttpError(401, "로그인이 필요합니다.");
  const payload = await verifyIdToken(env, m[1]);
  const acct = await fsGet(env, "accounts", payload.sub);
  if (!acct) throw new HttpError(401, "계정이 없습니다. 다시 로그인하세요.");
  const role = normalizeRole(acct.userRole);
  if (!roles.includes(role)) {
    throw new HttpError(403, roles.length === 1 ? "최고관리자만 사용할 수 있습니다." : "사용 권한이 없습니다.");
  }
  return { uid: payload.sub, acct, role };
}

// ---------------------------------------------------------------------
// 로그인
// ---------------------------------------------------------------------
const LOGIN_FAIL_MSG = "아이디 또는 비밀번호가 올바르지 않습니다.";

async function handleLogin(env, body) {
  const userId = str(body.userId, 60, "아이디", { required: true });
  const password = typeof body.password === "string" ? body.password : "";
  if (!password || password.length > 200) throw new HttpError(401, LOGIN_FAIL_MSG);

  const found = await fsQueryEq(env, "accounts", "userId", userId, 2);
  if (found.length !== 1) {
    // 존재하지 않는 아이디도 같은 시간이 걸리도록 해시 1회 수행
    await pbkdf2(password, new Uint8Array(16), PBKDF2_ITER);
    throw new HttpError(401, LOGIN_FAIL_MSG);
  }
  const acct = found[0];
  const now = Date.now();

  if (acct.lockUntil && Number(acct.lockUntil) > now) {
    const min = Math.ceil((Number(acct.lockUntil) - now) / 60000);
    throw new HttpError(429, `비밀번호를 여러 번 틀려 잠겼습니다. ${min}분 후 다시 시도하세요.`);
  }

  let ok = false;
  let migrate = false;
  if (acct.pwHash) {
    ok = await verifyPassword(password, acct.pwHash);
  } else if (typeof acct.userPw === "string" && acct.userPw) {
    // 예전 방식(평문) 계정 → 맞으면 즉시 해시로 전환하고 평문 삭제
    ok = timingSafeEqual(te.encode(password), te.encode(acct.userPw));
    migrate = ok;
  }

  if (!ok) {
    const fails = (Number(acct.failCount) || 0) + 1;
    if (fails >= MAX_FAILS) {
      await fsPatch(env, "accounts", acct.id, { failCount: 0, lockUntil: now + LOCK_MS });
      throw new HttpError(429, `비밀번호를 ${MAX_FAILS}번 틀려 ${LOCK_MS / 60000}분간 잠겼습니다.`);
    }
    await fsPatch(env, "accounts", acct.id, { failCount: fails });
    throw new HttpError(401, `${LOGIN_FAIL_MSG} (${fails}/${MAX_FAILS}회)`);
  }

  const role = normalizeRole(acct.userRole);
  if (!VALID_ROLES.includes(role)) throw new HttpError(403, "계정 권한이 올바르지 않습니다. 최고관리자에게 문의하세요.");

  const update = { failCount: 0, lockUntil: 0, lastLoginAt: new Date().toISOString() };
  const remove = [];
  if (migrate) {
    update.pwHash = await hashPassword(password);
    remove.push("userPw");
  }
  await fsPatch(env, "accounts", acct.id, update, remove);

  const user = { id: acct.id, userId: acct.userId, userName: acct.userName || acct.userId, role };
  const token = await createCustomToken(env, acct.id, { role, userId: user.userId, userName: user.userName });
  return { token, user };
}

// ---------------------------------------------------------------------
// 계정관리 (최고관리자)
// ---------------------------------------------------------------------
function publicAccount(a) {
  return {
    id: a.id,
    userId: a.userId || "",
    userName: a.userName || "",
    userRole: normalizeRole(a.userRole) || a.userRole || "",
    userNote: a.userNote || "",
    createdAt: a.createdAt || null,
    updatedAt: a.updatedAt || null,
    lastLoginAt: a.lastLoginAt || null,
    locked: !!(a.lockUntil && Number(a.lockUntil) > Date.now())
  };
}

async function handleAccountsList(env) {
  const list = await fsList(env, "accounts");
  // 남아있는 평문 비밀번호는 목록을 여는 즉시 모두 해시로 전환
  for (const a of list) {
    if (typeof a.userPw === "string" && a.userPw && !a.pwHash) {
      await fsPatch(env, "accounts", a.id, { pwHash: await hashPassword(a.userPw) }, ["userPw"]);
    } else if (a.userPw != null && a.pwHash) {
      await fsPatch(env, "accounts", a.id, {}, ["userPw"]);
    }
  }
  return { accounts: list.map(publicAccount) };
}

async function handleAccountsSave(env, body, me) {
  const id = body.id ? checkDocId(body.id) : "";
  const userId = str(body.userId, 40, "아이디", { required: true });
  if (/\s/.test(userId)) throw new HttpError(400, "아이디에는 공백을 넣을 수 없습니다.");
  const userName = str(body.userName, 40, "사용자명", { required: true });
  const userNote = str(body.userNote, 200, "기타사항");
  const role = normalizeRole(body.userRole);
  if (!VALID_ROLES.includes(role)) throw new HttpError(400, "계정 종류를 선택하세요.");
  const password = typeof body.password === "string" ? body.password : "";
  if (password && (password.length < MIN_PW || password.length > 100)) {
    throw new HttpError(400, `비밀번호는 ${MIN_PW}자 이상 100자 이하로 입력하세요.`);
  }

  const dup = await fsQueryEq(env, "accounts", "userId", userId, 2);
  if (dup.some((d) => d.id !== id)) throw new HttpError(409, "이미 사용 중인 아이디입니다.");

  const nowIso = new Date().toISOString();
  const data = { userId, userName, userRole: role, userNote, updatedAt: nowIso };

  if (!id) {
    if (!password) throw new HttpError(400, `비밀번호를 ${MIN_PW}자 이상 입력하세요.`);
    data.pwHash = await hashPassword(password);
    data.createdAt = nowIso;
    data.failCount = 0;
    data.lockUntil = 0;
    const created = await fsCreate(env, "accounts", data);
    return { ok: true, id: created.id };
  }

  const prev = await fsGet(env, "accounts", id);
  if (!prev) throw new HttpError(404, "계정을 찾을 수 없습니다.");
  if (id === me.uid && role !== "admin") {
    throw new HttpError(400, "본인 계정의 최고관리자 권한은 해제할 수 없습니다.");
  }
  const remove = [];
  if (password) {
    data.pwHash = await hashPassword(password);
    data.failCount = 0;
    data.lockUntil = 0;
    if (prev.userPw != null) remove.push("userPw");
  }
  await fsPatch(env, "accounts", id, data, remove);

  const roleChanged = normalizeRole(prev.userRole) !== role;
  if ((password || roleChanged) && id !== me.uid) await revokeSessions(env, id);
  return { ok: true, id };
}

async function handleAccountsDelete(env, body, me) {
  const id = checkDocId(body.id);
  if (id === me.uid) throw new HttpError(400, "본인 계정은 삭제할 수 없습니다.");
  await fsDelete(env, "accounts", id);
  await deleteAuthUser(env, id);
  return { ok: true };
}

// ---------------------------------------------------------------------
// AI — 설정(키 등록·수정·삭제·테스트)은 최고관리자, 분석 실행은 최고관리자·매니저
//      키는 서버에만 보관
// ---------------------------------------------------------------------
const AI_FIELDS = ["aiName", "aiTitle", "modelName", "apiEndpoint", "analysisRole", "analysisPrompt", "etcInfo"];

function maskKey(k) {
  if (!k) return "";
  return k.length > 8 ? `${k.slice(0, 4)}••••${k.slice(-4)}` : "••••••••";
}

function publicEngine(e) {
  const o = { id: e.id, isMain: !!e.isMain, hasKey: !!e.apiKey, keyMasked: maskKey(e.apiKey) };
  AI_FIELDS.forEach((f) => { o[f] = e[f] ?? ""; });
  o.createdAt = e.createdAt || null;
  o.updatedAt = e.updatedAt || null;
  return o;
}

function checkEndpoint(ep) {
  const url = ep || DEFAULT_AI_ENDPOINT;
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new HttpError(400, "호출주소(URL)가 올바르지 않습니다.");
  }
  if (u.protocol !== "https:") throw new HttpError(400, "호출주소는 https:// 로 시작해야 합니다.");
  return url;
}

async function handleEnginesList(env) {
  const list = await fsList(env, "ai_engines");
  return { engines: list.map(publicEngine) };
}

async function handleEnginesSave(env, body) {
  const id = body.id ? checkDocId(body.id) : "";
  const data = {};
  data.aiName = str(body.aiName, 60, "AI 이름", { required: true });
  data.aiTitle = str(body.aiTitle, 60, "표시 이름");
  data.modelName = str(body.modelName, 100, "모델명") || DEFAULT_AI_MODEL;
  data.apiEndpoint = checkEndpoint(str(body.apiEndpoint, 300, "호출주소"));
  data.analysisRole = str(body.analysisRole, 40, "분석 역할");
  data.analysisPrompt = str(body.analysisPrompt, 4000, "분석 지시문");
  data.etcInfo = str(body.etcInfo, 500, "기타정보");
  data.isMain = !!body.isMain;
  data.updatedAt = new Date().toISOString();
  const apiKey = str(body.apiKey, 500, "API 키");
  if (apiKey) data.apiKey = apiKey;

  if (data.isMain) {
    const all = await fsList(env, "ai_engines");
    if (all.some((e) => e.isMain && e.id !== id)) {
      throw new HttpError(409, "종합 AI는 하나만 지정할 수 있습니다. 기존 종합AI 지정을 먼저 해제하세요.");
    }
  }

  if (!id) {
    if (!apiKey) throw new HttpError(400, "API 키를 입력하세요.");
    data.createdAt = data.updatedAt;
    const created = await fsCreate(env, "ai_engines", data);
    return { ok: true, id: created.id };
  }
  const prev = await fsGet(env, "ai_engines", id);
  if (!prev) throw new HttpError(404, "AI를 찾을 수 없습니다.");
  await fsPatch(env, "ai_engines", id, data);
  return { ok: true, id };
}

async function handleEnginesDelete(env, body) {
  await fsDelete(env, "ai_engines", checkDocId(body.id));
  return { ok: true };
}

async function fetchWithRetry(url, options, retries = 2, delayMs = 2500) {
  let res;
  for (let i = 0; i <= retries; i++) {
    res = await fetch(url, options);
    if (res.ok) return res;
    if ([429, 500, 503].includes(res.status) && i < retries) {
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
      continue;
    }
    return res;
  }
  return res;
}

async function callAI(engine, messages, { maxTokens } = {}) {
  if (!engine.apiKey) throw new HttpError(400, "API 키가 없습니다. AI설정에서 API 키를 등록하세요.");
  const endpoint = checkEndpoint((engine.apiEndpoint || DEFAULT_AI_ENDPOINT).trim());
  const base = endpoint.endsWith("/") ? endpoint : endpoint + "/";
  const model = engine.modelName || DEFAULT_AI_MODEL;
  const isGemini = endpoint.includes("generativelanguage.googleapis.com");

  let res;
  if (isGemini) {
    const contents = messages.map((m) => ({ role: m.role === "model" ? "model" : "user", parts: [{ text: m.text }] }));
    const payload = { contents };
    if (maxTokens) payload.generationConfig = { maxOutputTokens: maxTokens };
    res = await fetchWithRetry(`${base}${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": engine.apiKey },
      body: JSON.stringify(payload)
    });
  } else {
    const payload = {
      model,
      messages: messages.map((m) => ({ role: m.role === "model" ? "assistant" : "user", content: m.text }))
    };
    if (maxTokens) payload.max_tokens = maxTokens;
    res = await fetchWithRetry(`${base}chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${engine.apiKey}` },
      body: JSON.stringify(payload)
    });
  }

  const raw = await res.text().catch(() => "");
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || raw.slice(0, 300);
    const busy = [429, 500, 503].includes(res.status) ? " (서버 혼잡 — 잠시 후 다시 시도하세요)" : "";
    throw new HttpError(502, `AI 서버 오류 HTTP ${res.status}${busy}${msg ? " - " + msg.split(engine.apiKey).join("***") : ""}`);
  }
  const text = isGemini
    ? data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || ""
    : data?.choices?.[0]?.message?.content || "";
  return text || "응답을 받아오지 못했습니다.";
}

async function loadEngine(env, id) {
  const engine = await fsGet(env, "ai_engines", checkDocId(id));
  if (!engine) throw new HttpError(404, "AI를 찾을 수 없습니다.");
  return engine;
}

async function handleEnginesTest(env, body) {
  const engine = await loadEngine(env, body.id);
  await callAI(engine, [{ role: "user", text: "ping" }], { maxTokens: 16 });
  return { ok: true };
}

async function handleAIChat(env, body) {
  const engine = await loadEngine(env, body.engineId);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length || messages.length > 50) throw new HttpError(400, "잘못된 요청입니다.");
  let total = 0;
  const clean = messages.map((m) => {
    const text = typeof m?.text === "string" ? m.text : "";
    total += text.length;
    return { role: m?.role === "model" ? "model" : "user", text };
  });
  if (total > 400000) throw new HttpError(413, "분석 데이터가 너무 큽니다. 기간을 줄여주세요.");
  const text = await callAI(engine, clean);
  return { text };
}

// ---------------------------------------------------------------------
// 라우터
// ---------------------------------------------------------------------
const ADMIN = ["admin"];
const ADMIN_MANAGER = ["admin", "manager"];

const ROUTES = {
  "/api/login": { roles: null, fn: (env, body) => handleLogin(env, body) },
  "/api/accounts/list": { roles: ADMIN, fn: (env) => handleAccountsList(env) },
  "/api/accounts/save": { roles: ADMIN, fn: (env, body, me) => handleAccountsSave(env, body, me) },
  "/api/accounts/delete": { roles: ADMIN, fn: (env, body, me) => handleAccountsDelete(env, body, me) },
  "/api/ai/engines/list": { roles: ADMIN_MANAGER, fn: (env) => handleEnginesList(env) },
  "/api/ai/engines/save": { roles: ADMIN, fn: (env, body) => handleEnginesSave(env, body) },
  "/api/ai/engines/delete": { roles: ADMIN, fn: (env, body) => handleEnginesDelete(env, body) },
  "/api/ai/engines/test": { roles: ADMIN, fn: (env, body) => handleEnginesTest(env, body) },
  "/api/ai/chat": { roles: ADMIN_MANAGER, fn: (env, body) => handleAIChat(env, body) }
};

export default {
  async fetch(request, env) {
    const { headers, originOk } = corsHeaders(request, env);
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: originOk ? 204 : 403, headers });
    }
    if (url.pathname === "/" || url.pathname === "/api/health") {
      return json({ ok: true, service: "drainage-api" }, 200, headers);
    }
    const route = ROUTES[url.pathname];
    if (!route) return json({ error: "없는 주소입니다." }, 404, headers);
    if (request.method !== "POST") return json({ error: "POST만 허용됩니다." }, 405, headers);
    if (!originOk) return json({ error: "허용되지 않은 접속 주소입니다." }, 403, headers);

    try {
      const body = await readBody(request);
      const me = route.roles ? await requireRole(request, env, route.roles) : null;
      const result = await route.fn(env, body, me);
      return json(result, 200, headers);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status, headers);
      console.error("unexpected error", e && e.stack ? e.stack : e);
      return json({ error: "서버 오류가 발생했습니다." }, 500, headers);
    }
  }
};
