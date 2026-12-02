import { TikTokClient } from "./tiktok";
import {
  NEEDS_SHIPPING,
  PAID,
  dueReminder,
  formatDuration,
  formatShipBy,
  materialUsage,
  newOrderMessage,
  newlyLowSpools,
  shipBy,
  summarizeItems,
} from "./logic";
import { sendPush } from "./notify";
import type { Env, MaterialRow, SpoolRow, TikTokOrder } from "./types";

const now = () => Math.floor(Date.now() / 1000);

interface OrderRow {
  id: string;
  status: string;
  notified_new: number;
  notified_cancel: number;
  materials_json: string | null;
}

/** Save an order and send whatever alerts it calls for. Safe to call repeatedly for the same order. */
export async function handleOrder(env: Env, order: TikTokOrder, opts: { silent?: boolean } = {}) {
  const t = now();
  const items = summarizeItems(order);
  const prev = await env.DB.prepare("SELECT id, status, notified_new, notified_cancel, materials_json FROM orders WHERE id=?1")
    .bind(order.id)
    .first<OrderRow>();

  await env.DB.prepare(
    `INSERT INTO orders (id, status, total, currency, created_at, paid_at, ship_by, items_json, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(id) DO UPDATE SET status=?2, total=?3, currency=?4, paid_at=?6, ship_by=?7, items_json=?8, updated_at=?9`,
  )
    .bind(
      order.id,
      order.status,
      order.payment?.total_amount ? Number(order.payment.total_amount) : null,
      order.payment?.currency ?? null,
      order.create_time ?? null,
      order.paid_time ?? null,
      shipBy(order),
      JSON.stringify(items),
      t,
    )
    .run();

  // First sync after connecting: record existing orders without alerting or deducting filament.
  if (opts.silent) {
    await env.DB.prepare("UPDATE orders SET notified_new=1 WHERE id=?1").bind(order.id).run();
    return;
  }

  // New paid order: alert with contents, deduct filament once.
  if (PAID.has(order.status) && !prev?.notified_new) {
    const materials = (await env.DB.prepare("SELECT * FROM materials").all<MaterialRow>()).results;
    const usage = materialUsage(items, materials);
    const msg = newOrderMessage(order, items, usage, t);
    await sendPush(env, { ...msg, priority: 4, tags: ["package"] });

    if (!prev?.materials_json) {
      const spools = (await env.DB.prepare("SELECT * FROM spools").all<SpoolRow>()).results;
      const low = newlyLowSpools(spools, usage.byFilament);
      const stmts = Object.entries(usage.byFilament).map(([f, g]) =>
        env.DB.prepare("UPDATE spools SET grams_left = grams_left - ?1 WHERE filament=?2").bind(g, f),
      );
      stmts.push(
        env.DB.prepare("UPDATE orders SET materials_json=?1 WHERE id=?2").bind(JSON.stringify(usage.byFilament), order.id),
      );
      await env.DB.batch(stmts);
      for (const s of low) {
        await sendPush(env, {
          title: `Low filament: ${s.filament}`,
          body: `About ${Math.max(0, Math.round(s.grams_left))}g left after this order.`,
          priority: 3,
          tags: ["warning"],
        });
      }
    }
    await env.DB.prepare("UPDATE orders SET notified_new=1 WHERE id=?1").bind(order.id).run();
  }

  // Cancelled after we told you about it.
  if (order.status === "CANCELLED" && prev?.notified_new && !prev.notified_cancel) {
    const what = items.map((i) => `${i.qty}x ${i.name}${i.variant ? ` (${i.variant})` : ""}`).join("\n");
    await sendPush(env, { title: "Order cancelled", body: `${what}\nOrder ${order.id}`, priority: 4, tags: ["x"] });
    await env.DB.prepare("UPDATE orders SET notified_cancel=1 WHERE id=?1").bind(order.id).run();
  }
}

export async function fetchAndHandle(env: Env, ids: string[]) {
  const orders = await new TikTokClient(env).getOrders(ids);
  for (const o of orders) await handleOrder(env, o);
}

/** Every 15 minutes: pull recently updated orders in case a webhook was missed. */
export async function reconcile(env: Env) {
  const last = await env.DB.prepare("SELECT value FROM kv WHERE key='last_sync'").first<{ value: string }>();
  const t = now();
  // Overlap by 10 minutes; first run looks back 3 days.
  const since = last ? Number(last.value) - 600 : t - 3 * 86400;
  const orders = await new TikTokClient(env).searchOrdersUpdatedSince(since);
  for (const o of orders) await handleOrder(env, o, { silent: !last });
  await env.DB.prepare("INSERT INTO kv (key, value) VALUES ('last_sync', ?1) ON CONFLICT(key) DO UPDATE SET value=?1")
    .bind(String(t))
    .run();
  return orders.length;
}

/** Ship-by reminders at 24h, 4h and overdue for orders not yet shipped. */
export async function sendReminders(env: Env) {
  const t = now();
  const placeholders = [...NEEDS_SHIPPING].map((_, i) => `?${i + 1}`).join(",");
  const rows = (
    await env.DB.prepare(
      `SELECT id, ship_by, items_json FROM orders WHERE ship_by IS NOT NULL AND status IN (${placeholders})`,
    )
      .bind(...NEEDS_SHIPPING)
      .all<{ id: string; ship_by: number; items_json: string }>()
  ).results;

  for (const r of rows) {
    const sentRows = (
      await env.DB.prepare("SELECT kind FROM reminders_sent WHERE order_id=?1").bind(r.id).all<{ kind: string }>()
    ).results;
    const kind = dueReminder(t, r.ship_by, new Set(sentRows.map((s) => s.kind)));
    if (!kind) continue;
    const items = JSON.parse(r.items_json) as { qty: number; name: string; variant: string }[];
    const what = items.map((i) => `${i.qty}x ${i.name}${i.variant ? ` (${i.variant})` : ""}`).join("\n");
    const left = r.ship_by - t;
    await sendPush(env, {
      title: kind === "overdue" ? `OVERDUE by ${formatDuration(left)}` : `Ship within ${formatDuration(left)}`,
      body: `${what}\nShip by ${formatShipBy(r.ship_by)}`,
      priority: kind === "24h" ? 3 : 5,
      tags: [kind === "overdue" ? "rotating_light" : "alarm_clock"],
    });
    await env.DB.prepare("INSERT OR IGNORE INTO reminders_sent (order_id, kind, sent_at) VALUES (?1, ?2, ?3)")
      .bind(r.id, kind, t)
      .run();
  }
}
