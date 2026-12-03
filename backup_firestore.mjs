// =====================================================================
// 배액 앱 Firestore 백업 (읽기 전용 — 데이터를 바꾸거나 지우지 않습니다)
// ---------------------------------------------------------------------
// 실행:  node backup_firestore.mjs                 (계정 제외, AI 키는 가림)
//        node backup_firestore.mjs --with-accounts  (계정 포함: 암호화된 비밀번호)
//        node backup_firestore.mjs --with-keys      (AI API 키 원문 포함)
//        node backup_firestore.mjs --key "D:\경로\키파일.json"
// 결과:  backups\날짜_시각\컬렉션이름.json
//
// 🔐 Firebase 서비스계정 키(JSON)로 읽습니다. 키 파일을 찾는 순서:
//    1) --key 로 지정한 파일   2) 환경변수 FIREBASE_SERVICE_ACCOUNT_FILE
//    3) 이 폴더 또는 바로 위 폴더의 *firebase-adminsdk*.json
// 추가 설치 필요 없음 (Node.js 18 이상)
// =====================================================================
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const WITH_ACCOUNTS = args.includes("--with-accounts");
const WITH_KEYS = args.includes("--with-keys");

// 먼저 백업할 컬렉션 (그 외 새로 생긴 컬렉션도 자동으로 포함)
const KNOWN = ["drain_records", "zones", "supply_settings", "supply_standards",
  "settings", "farm_settings_history", "ai_engines", "ai_analysis_logs", "accounts"];

function findKeyFile() {
  const i = args.indexOf("--key");
  if (i >= 0 && args[i + 1]) return args[i + 1];
  if (process.env.FIREBASE_SERVICE_ACCOUNT_FILE) return process.env.FIREBASE_SERVICE_ACCOUNT_FILE;
  for (const dir of [HERE, path.dirname(HERE)]) {
    const hit = fs.readdirSync(dir).filter((f) => /firebase-adminsdk.*\.json$/i.test(f)).sort().pop();
    if (hit) return path.join(dir, hit);
  }
  return null;
}

function loadServiceAccount() {
  const file = findKeyFile();
  if (!file || !fs.existsSync(file)) {
    throw new Error(
      "서비스계정 키 파일을 찾지 못했습니다.\n" +
      "  - Firebase 콘솔 → 프로젝트 설정 → 서비스 계정 → 새 비공개 키 생성\n" +
      `  - 받은 JSON 파일을 ${path.dirname(HERE)} 폴더에 두거나 --key "경로" 로 지정하세요.`
    );
  }
  const sa = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!sa.client_email || !sa.private_key || !sa.project_id) throw new Error("서비스계정 키 파일 형식이 올바르지 않습니다: " + file);
  return { sa, file };
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({
    iss: sa.client_email,
    // 읽기 전용 백업이지만 Firestore REST는 datastore 범위가 필요
    scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }))}`;
  const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(sa.private_key);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${b64url(sig)}`
    })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`구글 인증 실패 (${res.status}): ${json.error_description || json.error || ""}`);
  return json.access_token;
}

function plain(v) {
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return v.timestampValue;
  if ("referenceValue" in v) return v.referenceValue;
  if ("geoPointValue" in v) return v.geoPointValue;
  if ("bytesValue" in v) return v.bytesValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(plain);
  if ("mapValue" in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, plain(x)]));
  return v;
}

async function api(token, url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) }
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${json.error?.message || ""}`.trim());
  return json;
}

async function listCollections(token, base) {
  const ids = [];
  let pageToken = "";
  do {
    const json = await api(token, `${base}:listCollectionIds`, {
      method: "POST",
      body: JSON.stringify({ pageSize: 100, ...(pageToken ? { pageToken } : {}) })
    });
    ids.push(...(json.collectionIds || []));
    pageToken = json.nextPageToken || "";
  } while (pageToken);
  return ids;
}

async function fetchCollection(token, base, name) {
  const docs = [];
  let pageToken = "";
  do {
    const url = `${base}/${encodeURIComponent(name)}?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const json = await api(token, url);
    for (const d of json.documents || []) {
      const item = { _id: d.name.split("/").pop() };
      for (const [k, x] of Object.entries(d.fields || {})) item[k] = plain(x);
      docs.push(item);
    }
    pageToken = json.nextPageToken || "";
  } while (pageToken);
  return docs;
}

function maskKey(k) {
  if (!k) return k;
  return k.length > 8 ? `${k.slice(0, 4)}••••${k.slice(-4)}` : "••••••••";
}

function stamp() {
  const t = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}_${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
}

async function main() {
  const { sa, file } = loadServiceAccount();
  const base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
  console.log(`프로젝트: ${sa.project_id}`);
  console.log(`키 파일: ${path.basename(file)}`);

  const token = await getAccessToken(sa);

  let names;
  try {
    const found = await listCollections(token, base);
    names = [...KNOWN.filter((n) => found.includes(n)), ...found.filter((n) => !KNOWN.includes(n)).sort()];
  } catch (e) {
    console.log(`  (컬렉션 목록 조회 실패 → 기본 목록 사용: ${e.message})`);
    names = KNOWN;
  }
  if (!WITH_ACCOUNTS) names = names.filter((n) => n !== "accounts");

  const out = path.join(HERE, "backups", stamp());
  fs.mkdirSync(out, { recursive: true });
  console.log(`저장 위치: ${out}\n`);

  let total = 0;
  let fail = 0;
  for (const name of names) {
    try {
      let docs = await fetchCollection(token, base, name);
      if (name === "ai_engines" && !WITH_KEYS) docs = docs.map((d) => ({ ...d, apiKey: maskKey(d.apiKey) }));
      fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(docs, null, 1), "utf8");
      total += docs.length;
      console.log(`  ✅ ${name}: ${docs.length}건`);
    } catch (e) {
      fail++;
      console.log(`  ❌ ${name}: ${e.message}`);
    }
  }

  fs.writeFileSync(path.join(out, "_info.json"), JSON.stringify({
    project: sa.project_id,
    savedAt: new Date().toISOString(),
    collections: names,
    withAccounts: WITH_ACCOUNTS,
    withKeys: WITH_KEYS
  }, null, 1), "utf8");

  console.log(`\n완료 - 총 ${total}건 백업${fail ? ` (실패 ${fail}개 컬렉션)` : ""}`);
  if (!WITH_ACCOUNTS) console.log("※ 계정(accounts)은 제외됨 — 포함하려면 --with-accounts");
  if (!WITH_KEYS) console.log("※ AI API 키는 가려서 저장됨 — 원문이 필요하면 --with-keys");
  if (fail) process.exitCode = 1;
}

main().catch((e) => {
  console.error("❌ 백업 실패: " + e.message);
  process.exitCode = 1;
});
