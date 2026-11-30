/**
 * 義家藝館 — Sanity 投稿代理
 *
 * POST /submit/freedom-door   multipart: title, authorName, concept, outfitData, image, turnstileToken
 * POST /submit/freedom-person application/json: { answer, turnstileToken }
 * GET  /health
 *
 * 防護：
 *  1. 來源檢查：POST 必須帶有 ALLOWED_ORIGINS 名單內的 Origin
 *  2. 次數限制：每個 IP 每分鐘最多 10 筆（wrangler.toml 的 SUBMIT_LIMITER）
 *  3. 人機驗證：有設定 TURNSTILE_SECRET_KEY 時，必須通過 Cloudflare Turnstile
 *  系統錯誤只回通用訊息，詳細原因寫進 Cloudflare Logs（console.error）
 */

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8MB
const MAX_ANSWER_CHARS = 2000;
const MAX_CONCEPT_CHARS = 200;

const GENERIC_ERROR = "投稿失敗，請稍後再試。";

function parseAllowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function corsHeaders(origin, env) {
  const allowed = parseAllowedOrigins(env);
  const ok = Boolean(origin) && allowed.includes(origin);

  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (ok) headers["Access-Control-Allow-Origin"] = origin;
  return { ok, headers };
}

function json(data, status, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function requireConfig(env) {
  const projectId = String(env.SANITY_PROJECT_ID || "").trim();
  const dataset = String(env.SANITY_DATASET || "production").trim();
  const token = String(env.SANITY_WRITE_TOKEN || "").trim();
  if (!projectId || !token) {
    throw new Error("Worker 未設定 SANITY_PROJECT_ID 或 SANITY_WRITE_TOKEN");
  }
  return { projectId, dataset, token };
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

/** 每個 IP 每分鐘上限（設定在 wrangler.toml）。本機未綁定時略過。 */
async function checkRateLimit(request, env) {
  if (!env.SUBMIT_LIMITER || typeof env.SUBMIT_LIMITER.limit !== "function") return true;
  const { success } = await env.SUBMIT_LIMITER.limit({ key: clientIp(request) });
  return success;
}

function turnstileEnabled(env) {
  return Boolean(String(env.TURNSTILE_SECRET_KEY || "").trim());
}

/** 驗證 Cloudflare Turnstile；未設定 secret 時略過（方便分階段上線）。 */
async function verifyTurnstile(env, token, request) {
  if (!turnstileEnabled(env)) return true;
  const response = String(token || "").trim();
  if (!response) return false;

  const body = new FormData();
  body.append("secret", String(env.TURNSTILE_SECRET_KEY).trim());
  body.append("response", response);
  body.append("remoteip", clientIp(request));

  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body,
  });
  const outcome = await res.json().catch(() => ({}));
  if (!outcome.success) {
    console.warn("Turnstile 驗證未通過：", JSON.stringify(outcome["error-codes"] || []));
  }
  return Boolean(outcome.success);
}

const TURNSTILE_FAILED = {
  status: 403,
  body: { ok: false, error: "人機驗證未通過，請重新整理頁面後再試。" },
};

async function uploadImage(env, bytes, contentType) {
  const { projectId, dataset, token } = requireConfig(env);
  const url = `https://${projectId}.api.sanity.io/v1/assets/images/${dataset}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": contentType || "image/png",
    },
    body: bytes,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`圖片上傳失敗：HTTP ${res.status} ${detail.slice(0, 200)}`);
  }
  const payload = await res.json();
  const doc = payload.document || payload;
  if (!doc?._id) throw new Error("圖片上傳成功但未取得 asset id");
  return {
    _type: "image",
    asset: { _type: "reference", _ref: doc._id },
  };
}

async function mutateCreate(env, doc) {
  const { projectId, dataset, token } = requireConfig(env);
  const url = `https://${projectId}.api.sanity.io/v1/data/mutate/${dataset}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ mutations: [{ create: doc }] }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Sanity 寫入失敗：HTTP ${res.status} ${detail.slice(0, 300)}`);
  }
  return res.json();
}

async function handleFreedomDoor(request, env) {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.includes("multipart/form-data")) {
    return { status: 400, body: { ok: false, error: "請使用 multipart/form-data" } };
  }

  const form = await request.formData();

  if (!(await verifyTurnstile(env, form.get("turnstileToken"), request))) {
    return TURNSTILE_FAILED;
  }

  const title = String(form.get("title") || "").trim();
  const authorName = String(form.get("authorName") || "").trim();
  const concept = String(form.get("concept") || "").trim();
  const outfitData = String(form.get("outfitData") || "").trim();
  const image = form.get("image");

  if (!title) return { status: 400, body: { ok: false, error: "請填寫作品名稱" } };
  if (concept.length > MAX_CONCEPT_CHARS) {
    return { status: 400, body: { ok: false, error: `創作理念請勿超過 ${MAX_CONCEPT_CHARS} 字` } };
  }

  let imageField;
  if (image && typeof image === "object" && typeof image.arrayBuffer === "function") {
    const buf = await image.arrayBuffer();
    if (buf.byteLength > MAX_IMAGE_BYTES) {
      return { status: 400, body: { ok: false, error: "圖片過大，請壓縮後再試（上限 8MB）" } };
    }
    if (buf.byteLength > 0) {
      imageField = await uploadImage(env, buf, image.type || "image/png");
    }
  }

  await mutateCreate(env, {
    _type: "freedomDoorSubmission",
    title,
    authorName,
    concept,
    outfitData,
    status: "approved",
    ...(imageField ? { image: imageField } : {}),
  });

  return {
    status: 200,
    body: {
      ok: true,
      mode: "sanity",
      message: "已上傳，作品已公開於作品牆。",
    },
  };
}

async function handleFreedomPerson(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return { status: 400, body: { ok: false, error: "請傳送 JSON" } };
  }

  if (!(await verifyTurnstile(env, payload?.turnstileToken, request))) {
    return TURNSTILE_FAILED;
  }

  const answer = String(payload?.answer || "").trim();
  if (!answer) return { status: 400, body: { ok: false, error: "請輸入回答" } };
  if (answer.length > MAX_ANSWER_CHARS) {
    return { status: 400, body: { ok: false, error: `回答請勿超過 ${MAX_ANSWER_CHARS} 字` } };
  }

  await mutateCreate(env, {
    _type: "freedomPersonSubmission",
    answer,
    status: "approved",
  });

  return {
    status: 200,
    body: {
      ok: true,
      mode: "sanity",
      message: "已送出，回答已公開於徵稿牆。",
    },
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const { ok: originOk, headers: cors } = corsHeaders(origin, env);
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      if (!originOk) {
        return json({ ok: false, error: "來源未允許" }, 403);
      }
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json(
        {
          ok: true,
          hasProjectId: Boolean(String(env.SANITY_PROJECT_ID || "").trim()),
          hasToken: Boolean(String(env.SANITY_WRITE_TOKEN || "").trim()),
          hasTurnstile: turnstileEnabled(env),
          hasRateLimit: Boolean(env.SUBMIT_LIMITER),
        },
        200,
        cors
      );
    }

    if (request.method !== "POST") {
      return json({ ok: false, error: "Method not allowed" }, 405, cors);
    }

    // 沒帶 Origin（例如用程式直接送）或不在名單內，一律拒絕
    if (!originOk) {
      console.warn("拒絕來源：", origin || "(無 Origin)");
      return json({ ok: false, error: "來源未允許" }, 403, cors);
    }

    try {
      if (!(await checkRateLimit(request, env))) {
        return json({ ok: false, error: "送出太頻繁，請稍等一分鐘後再試。" }, 429, cors);
      }

      let result;
      if (url.pathname === "/submit/freedom-door") {
        result = await handleFreedomDoor(request, env);
      } else if (url.pathname === "/submit/freedom-person") {
        result = await handleFreedomPerson(request, env);
      } else {
        return json({ ok: false, error: "Not found" }, 404, cors);
      }
      return json(result.body, result.status, cors);
    } catch (err) {
      // 詳細原因只記在 Cloudflare Logs，不回傳給訪客
      console.error("投稿處理失敗：", err?.stack || err?.message || String(err));
      return json({ ok: false, error: GENERIC_ERROR }, 500, cors);
    }
  },
};
