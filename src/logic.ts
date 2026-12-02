// Pure functions: no database or network, so they are easy to test.
import type { MaterialRow, SpoolRow, TikTokOrder } from "./types";

/** Orders that still need to be printed and shipped. */
export const NEEDS_SHIPPING = new Set(["ON_HOLD", "AWAITING_SHIPMENT", "PARTIALLY_SHIPPING"]);
/** Statuses that mean a paid order exists (worth a "new order" alert). */
export const PAID = new Set([
  "ON_HOLD",
  "AWAITING_SHIPMENT",
  "PARTIALLY_SHIPPING",
  "AWAITING_COLLECTION",
  "IN_TRANSIT",
  "DELIVERED",
  "COMPLETED",
]);

export function shipBy(order: Pick<TikTokOrder, "rts_sla_time" | "shipping_due_time">): number | null {
  return order.rts_sla_time || order.shipping_due_time || null;
}

export type ReminderKind = "24h" | "4h" | "overdue";

/** Which reminder (if any) is due now, given the ones already sent. Sends only the most urgent unsent one. */
export function dueReminder(now: number, deadline: number, sent: Set<string>): ReminderKind | null {
  const left = deadline - now;
  if (left <= 0) return sent.has("overdue") ? null : "overdue";
  if (left <= 4 * 3600) return sent.has("4h") || sent.has("overdue") ? null : "4h";
  if (left <= 24 * 3600) return sent.has("24h") || sent.has("4h") || sent.has("overdue") ? null : "24h";
  return null;
}

export interface ItemSummary {
  name: string;
  variant: string;
  sku: string;
  qty: number;
}

/** Collapse line items (one per unit) into "2x Product (Red)". */
export function summarizeItems(order: TikTokOrder): ItemSummary[] {
  const map = new Map<string, ItemSummary>();
  for (const li of order.line_items ?? []) {
    const sku = li.seller_sku || "";
    const key = `${sku}|${li.product_name}|${li.sku_name}`;
    const qty = li.quantity && li.quantity > 0 ? li.quantity : 1;
    const cur = map.get(key);
    if (cur) cur.qty += qty;
    else map.set(key, { name: li.product_name || "Unknown item", variant: li.sku_name || "", sku, qty });
  }
  return [...map.values()];
}

export interface Usage {
  /** grams per filament */
  byFilament: Record<string, number>;
  printMinutes: number;
  /** SKUs with no materials entry */
  unknownSkus: string[];
}

export function materialUsage(items: ItemSummary[], materials: MaterialRow[]): Usage {
  const bySku = new Map<string, MaterialRow[]>();
  for (const m of materials) {
    const list = bySku.get(m.seller_sku) ?? [];
    list.push(m);
    bySku.set(m.seller_sku, list);
  }
  const usage: Usage = { byFilament: {}, printMinutes: 0, unknownSkus: [] };
  for (const it of items) {
    const rows = it.sku ? bySku.get(it.sku) : undefined;
    if (!rows) {
      usage.unknownSkus.push(it.sku || `(no SKU) ${it.name}`);
      continue;
    }
    for (const r of rows) {
      usage.byFilament[r.filament] = (usage.byFilament[r.filament] ?? 0) + r.grams * it.qty;
      usage.printMinutes += (r.print_minutes ?? 0) * it.qty;
    }
  }
  return usage;
}

/** Spools that cross below their threshold because of this usage. */
export function newlyLowSpools(spools: SpoolRow[], used: Record<string, number>): SpoolRow[] {
  return spools
    .filter((s) => used[s.filament])
    .map((s) => ({ before: s.grams_left, after: { ...s, grams_left: s.grams_left - used[s.filament] } }))
    .filter(({ before, after }) => before >= after.low_threshold_g && after.grams_left < after.low_threshold_g)
    .map(({ after }) => after);
}

export function formatDuration(seconds: number): string {
  const s = Math.abs(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function formatShipBy(deadline: number, tz = "America/Chicago"): string {
  return new Date(deadline * 1000).toLocaleString("en-US", {
    timeZone: tz,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function newOrderMessage(order: TikTokOrder, items: ItemSummary[], usage: Usage, now: number) {
  const lines = items.map((i) => `${i.qty}x ${i.name}${i.variant ? ` (${i.variant})` : ""}`);
  const total = order.payment?.total_amount ? `$${order.payment.total_amount}` : "";
  const deadline = shipBy(order);
  if (deadline) lines.push(`Ship by ${formatShipBy(deadline)} (${formatDuration(deadline - now)} left)`);
  const fil = Object.entries(usage.byFilament).map(([f, g]) => `${f} ${Math.round(g)}g`);
  if (fil.length) lines.push(`Filament: ${fil.join(", ")}`);
  if (usage.printMinutes) lines.push(`Print time: ${formatDuration(usage.printMinutes * 60)}`);
  if (usage.unknownSkus.length) lines.push(`No materials set for: ${usage.unknownSkus.join(", ")}`);
  if (order.buyer_message) lines.push(`Buyer note: ${order.buyer_message}`);
  const count = items.reduce((n, i) => n + i.qty, 0);
  return { title: `New order ${total} · ${count} item${count === 1 ? "" : "s"}`.replace("  ", " "), body: lines.join("\n") };
}
