import type { Env, TikTokOrder } from "./types";

export const API_BASE = "https://open-api.tiktokglobalshop.com";
export const AUTH_BASE = "https://auth.tiktok-shops.com";

const enc = new TextEncoder();

export async function hmacSha256Hex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Request signature for TikTok Shop Open API (202309):
 * path + sorted(query key+value, minus sign/access_token) + body, wrapped in the app secret,
 * then HMAC-SHA256 keyed with the app secret, lowercase hex.
 */
export async function signRequest(
  path: string,
  query: Record<string, string>,
  body: string | undefined,
  appSecret: string,
): Promise<string> {
  const keys = Object.keys(query)
    .filter((k) => k !== "sign" && k !== "access_token")
    .sort();
  let s = path;
  for (const k of keys) s += k + query[k];
  if (body) s += body;
  return hmacSha256Hex(appSecret, appSecret + s + appSecret);
}

/**
 * Webhook signature: the `authorization` header is HMAC-SHA256(app_secret, app_key + raw body), hex.
 * Verify against the first real webhook; if it fails, this is the first place to look.
 */
export async function verifyWebhook(appKey: string, appSecret: string, rawBody: string, header: string | null) {
  if (!header) return false;
  const expected = await hmacSha256Hex(appSecret, appKey + rawBody);
  return timingSafeEqual(expected, header.trim().toLowerCase());
}

interface TokenData {
  access_token: string;
  access_token_expire_in: number;
  refresh_token: string;
  refresh_token_expire_in: number;
}

async function authCall(url: string): Promise<TokenData> {
  const res = await fetch(url);
  const text = await res.text();
  let json: { code: number; message: string; data: TokenData; request_id?: string };
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`TikTok auth returned HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (json.code !== 0) throw new Error(`TikTok auth error ${json.code}: ${json.message} (request ${json.request_id ?? "?"})`);
  return json.data;
}

async function saveTokens(env: Env, t: TokenData) {
  await env.DB.prepare(
    `INSERT INTO auth (id, access_token, access_expires, refresh_token, refresh_expires)
     VALUES (1, ?1, ?2, ?3, ?4)
     ON CONFLICT(id) DO UPDATE SET access_token=?1, access_expires=?2, refresh_token=?3, refresh_expires=?4`,
  )
    .bind(t.access_token, t.access_token_expire_in, t.refresh_token, t.refresh_token_expire_in)
    .run();
}

/** Called from /oauth/callback after you authorize the app on your shop. */
export async function exchangeAuthCode(env: Env, code: string) {
  const q = new URLSearchParams({
    app_key: env.TIKTOK_APP_KEY,
    app_secret: env.TIKTOK_APP_SECRET,
    auth_code: code,
    grant_type: "authorized_code",
  });
  await saveTokens(env, await authCall(`${AUTH_BASE}/api/v2/token/get?${q}`));
  return loadShop(env);
}

/** Look up the authorized shop and save its cipher (needed for every order call). */
export async function loadShop(env: Env) {
  const client = new TikTokClient(env);
  const shops = await client.call<{ shops: { cipher: string; name: string }[] }>("GET", "/authorization/202309/shops");
  const shop = shops.shops?.[0];
  if (!shop) throw new Error("No authorized shop returned");
  await env.DB.prepare("UPDATE auth SET shop_cipher=?1, shop_name=?2 WHERE id=1").bind(shop.cipher, shop.name).run();
  return shop.name;
}

export class TikTokClient {
  constructor(private env: Env) {}

  private async auth() {
    const row = await this.env.DB.prepare("SELECT * FROM auth WHERE id=1").first<{
      access_token: string;
      access_expires: number;
      refresh_token: string;
      shop_cipher: string | null;
    }>();
    if (!row) throw new Error("Shop not connected yet: open /oauth/start");
    const now = Math.floor(Date.now() / 1000);
    if (row.access_expires - now < 3600) {
      const q = new URLSearchParams({
        app_key: this.env.TIKTOK_APP_KEY,
        app_secret: this.env.TIKTOK_APP_SECRET,
        refresh_token: row.refresh_token,
        grant_type: "refresh_token",
      });
      const t = await authCall(`${AUTH_BASE}/api/v2/token/refresh?${q}`);
      await saveTokens(this.env, t);
      row.access_token = t.access_token;
    }
    return row;
  }

  async call<T>(method: "GET" | "POST", path: string, query: Record<string, string> = {}, body?: unknown): Promise<T> {
    const a = await this.auth();
    const q: Record<string, string> = {
      app_key: this.env.TIKTOK_APP_KEY,
      timestamp: String(Math.floor(Date.now() / 1000)),
      ...query,
    };
    if (a.shop_cipher && !path.startsWith("/authorization/")) q.shop_cipher = a.shop_cipher;
    const bodyStr = body === undefined ? undefined : JSON.stringify(body);
    q.sign = await signRequest(path, q, bodyStr, this.env.TIKTOK_APP_SECRET);
    const res = await fetch(`${API_BASE}${path}?${new URLSearchParams(q)}`, {
      method,
      headers: { "x-tts-access-token": a.access_token, "content-type": "application/json" },
      body: bodyStr,
    });
    const text = await res.text();
    let json: { code: number; message: string; data: T; request_id?: string };
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`TikTok API ${path} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    if (json.code !== 0) throw new Error(`TikTok API ${path} error ${json.code}: ${json.message} (request ${json.request_id ?? "?"})`);
    return json.data;
  }

  /** Full details for up to 50 orders. */
  async getOrders(ids: string[]): Promise<TikTokOrder[]> {
    const out: TikTokOrder[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const d = await this.call<{ orders: TikTokOrder[] }>("GET", "/order/202309/orders", {
        ids: ids.slice(i, i + 50).join(","),
      });
      out.push(...(d.orders ?? []));
    }
    return out;
  }

  /** Orders updated at or after `since` (unix seconds). Backup for missed webhooks. */
  async searchOrdersUpdatedSince(since: number): Promise<TikTokOrder[]> {
    const out: TikTokOrder[] = [];
    let pageToken = "";
    for (let page = 0; page < 20; page++) {
      const query: Record<string, string> = { page_size: "50" };
      if (pageToken) query.page_token = pageToken;
      const d = await this.call<{ orders?: TikTokOrder[]; next_page_token?: string }>(
        "POST",
        "/order/202309/orders/search",
        query,
        { update_time_ge: since },
      );
      out.push(...(d.orders ?? []));
      if (!d.next_page_token) break;
      pageToken = d.next_page_token;
    }
    return out;
  }
}
