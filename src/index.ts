import { exchangeAuthCode, loadShop, verifyWebhook } from "./tiktok";
import { fetchAndHandle, reconcile, sendReminders } from "./orders";
import { sendPush } from "./notify";
import type { Env } from "./types";

const ORDER_STATUS_CHANGE = 1;
const UPCOMING_AUTHORIZATION_EXPIRATION = 7;
const CANCELLATION_STATUS_CHANGE = 11;

interface WebhookBody {
  type: number;
  tts_notification_id?: string;
  shop_id?: string;
  timestamp?: number;
  data?: { order_id?: string; order_status?: string; [k: string]: unknown };
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, null, 2), { status, headers: { "content-type": "application/json" } });

function isAdmin(req: Request, env: Env) {
  return req.headers.get("authorization") === `Bearer ${env.ADMIN_TOKEN}`;
}

async function handleWebhook(req: Request, env: Env, ctx: ExecutionContext) {
  const raw = await req.text();
  const ok = await verifyWebhook(env.TIKTOK_APP_KEY, env.TIKTOK_APP_SECRET, raw, req.headers.get("authorization"));
  if (!ok) return new Response("bad signature", { status: 401 });

  const body = JSON.parse(raw) as WebhookBody;
  const eventId = body.tts_notification_id ?? `${body.type}:${body.data?.order_id}:${body.data?.order_status}:${body.timestamp}`;
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id, received_at) VALUES (?1, ?2)")
    .bind(eventId, Math.floor(Date.now() / 1000))
    .run();
  if (ins.meta.changes === 0) return new Response("duplicate");

  // TikTok wants a 200 within 3 seconds, so do the slow work after responding.
  const orderId = body.data?.order_id;
  if ((body.type === ORDER_STATUS_CHANGE || body.type === CANCELLATION_STATUS_CHANGE) && orderId) {
    ctx.waitUntil(fetchAndHandle(env, [orderId]).catch((e) => console.error("order fetch failed", orderId, e)));
  } else if (body.type === UPCOMING_AUTHORIZATION_EXPIRATION) {
    ctx.waitUntil(
      sendPush(env, {
        title: "Reconnect your TikTok shop soon",
        body: "The app's access to your shop expires within 30 days. Open /oauth/start on the server to renew it.",
        tags: ["key"],
      }),
    );
  }
  return new Response("ok");
}

async function stats(env: Env) {
  const t = Math.floor(Date.now() / 1000);
  const q = (since: number) =>
    env.DB.prepare("SELECT COUNT(*) AS orders, COALESCE(SUM(total),0) AS revenue FROM orders WHERE paid_at >= ?1 AND status != 'CANCELLED'")
      .bind(since)
      .first<{ orders: number; revenue: number }>();
  const startOfDay = t - (t % 86400) + 6 * 3600; // midnight Central (UTC-6); close enough for v1
  const [today, week, month, toShip, spools] = await Promise.all([
    q(startOfDay > t ? startOfDay - 86400 : startOfDay),
    q(t - 7 * 86400),
    q(t - 30 * 86400),
    env.DB.prepare(
      "SELECT id, ship_by, items_json FROM orders WHERE status IN ('ON_HOLD','AWAITING_SHIPMENT','PARTIALLY_SHIPPING') ORDER BY ship_by",
    ).all(),
    env.DB.prepare("SELECT * FROM spools ORDER BY filament").all(),
  ]);
  return { today, last7days: week, last30days: month, toShip: toShip.results, spools: spools.results };
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const route = `${req.method} ${url.pathname}`;

    if (route === "POST /webhook/tiktok") return handleWebhook(req, env, ctx);

    if (route === "GET /oauth/start") {
      if (!env.TIKTOK_AUTH_URL) return new Response("Set TIKTOK_AUTH_URL from Partner Center first", { status: 500 });
      return Response.redirect(env.TIKTOK_AUTH_URL, 302);
    }

    // Finish connecting without a new auth code, using the saved tokens.
    if (route === "GET /oauth/check") {
      try {
        const saved = await env.DB.prepare("SELECT shop_name, shop_cipher FROM auth WHERE id=1").first<{
          shop_name: string | null;
          shop_cipher: string | null;
        }>();
        const lines: string[] = [];
        let shop = saved?.shop_name ?? "";
        if (saved?.shop_cipher) {
          lines.push(`Shop already saved: ${shop}.`);
        } else {
          shop = await loadShop(env);
          lines.push(`Connected to ${shop}.`);
        }
        try {
          const n = await reconcile(env);
          lines.push(`Order sync OK: ${n} recently updated order(s) found.`);
        } catch (e) {
          lines.push(`Order sync failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        const push = await sendPush(env, { title: "Shop connected", body: `Alerts are on for ${shop}.`, tags: ["white_check_mark"] });
        lines.push(push.ok ? "Test push sent to ntfy." : `Push failed: ${push.error}`);
        return new Response(lines.join("\n"));
      } catch (e) {
        console.error("oauth check failed", e);
        return new Response(`Check failed: ${e instanceof Error ? e.message : String(e)}`, { status: 500 });
      }
    }

    if (route === "GET /oauth/callback") {
      const code = url.searchParams.get("code");
      if (!code) return new Response("missing code", { status: 400 });
      let shop: string;
      try {
        shop = await exchangeAuthCode(env, code);
      } catch (e) {
        console.error("oauth callback failed", e);
        return new Response(`Connecting failed: ${e instanceof Error ? e.message : String(e)}\n\nSend this message to Claude, then try /oauth/start again.`, {
          status: 500,
        });
      }
      ctx.waitUntil(
        (async () => {
          await sendPush(env, { title: "Shop connected", body: `Alerts are on for ${shop}.`, tags: ["white_check_mark"] });
          await reconcile(env); // first sync records existing orders quietly
        })().catch((e) => console.error("first sync failed", e)),
      );
      return new Response(`Connected to ${shop}. You can close this page.`);
    }

    if (url.pathname.startsWith("/admin/") || url.pathname === "/stats") {
      if (!isAdmin(req, env)) return new Response("unauthorized", { status: 401 });
      if (route === "GET /stats") return json(await stats(env));

      // Replace the whole SKU -> filament list: [{seller_sku, filament, grams, print_minutes}]
      if (route === "PUT /admin/materials") {
        const rows = (await req.json()) as { seller_sku: string; filament: string; grams: number; print_minutes?: number }[];
        await env.DB.batch([
          env.DB.prepare("DELETE FROM materials"),
          ...rows.map((r) =>
            env.DB.prepare("INSERT INTO materials (seller_sku, filament, grams, print_minutes) VALUES (?1, ?2, ?3, ?4)").bind(
              r.seller_sku,
              r.filament,
              r.grams,
              r.print_minutes ?? null,
            ),
          ),
        ]);
        return json({ saved: rows.length });
      }

      // Set spool stock: [{filament, grams_left, low_threshold_g?}]
      if (route === "PUT /admin/spools") {
        const rows = (await req.json()) as { filament: string; grams_left: number; low_threshold_g?: number }[];
        await env.DB.batch(
          rows.map((r) =>
            env.DB.prepare(
              `INSERT INTO spools (filament, grams_left, low_threshold_g) VALUES (?1, ?2, ?3)
               ON CONFLICT(filament) DO UPDATE SET grams_left=?2, low_threshold_g=?3`,
            ).bind(r.filament, r.grams_left, r.low_threshold_g ?? 200),
          ),
        );
        return json({ saved: rows.length });
      }

      if (route === "POST /admin/test-push") {
        await sendPush(env, { title: "Test alert", body: "If you can read this, alerts work.", tags: ["white_check_mark"] });
        return json({ sent: true });
      }

      if (route === "POST /admin/sync") {
        await reconcile(env);
        await sendReminders(env);
        return json({ synced: true });
      }
    }

    return new Response("not found", { status: 404 });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        try {
          await reconcile(env);
        } catch (e) {
          console.error("reconcile failed", e);
        }
        await sendReminders(env);
      })(),
    );
  },
};
