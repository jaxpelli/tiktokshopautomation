import { describe, expect, it } from "vitest";
import { dueReminder, materialUsage, newOrderMessage, newlyLowSpools, summarizeItems } from "../src/logic";
import { hmacSha256Hex, signRequest, verifyWebhook } from "../src/tiktok";
import type { TikTokOrder } from "../src/types";

const order: TikTokOrder = {
  id: "576000000000000001",
  status: "AWAITING_SHIPMENT",
  rts_sla_time: 1_000_000 + 30 * 3600,
  payment: { total_amount: "24.98", currency: "USD" },
  line_items: [
    { id: "1", product_name: "Meme Frog", sku_name: "Green", seller_sku: "FROG-GRN" },
    { id: "2", product_name: "Meme Frog", sku_name: "Green", seller_sku: "FROG-GRN" },
    { id: "3", product_name: "Mystery Cat", sku_name: "Black", seller_sku: "CAT-BLK" },
  ],
};

const materials = [
  { seller_sku: "FROG-GRN", filament: "PLA Green", grams: 40, print_minutes: 90 },
  { seller_sku: "FROG-GRN", filament: "PLA White", grams: 5, print_minutes: null },
];

describe("summarizeItems", () => {
  it("groups one-unit line items into quantities", () => {
    expect(summarizeItems(order)).toEqual([
      { name: "Meme Frog", variant: "Green", sku: "FROG-GRN", qty: 2 },
      { name: "Mystery Cat", variant: "Black", sku: "CAT-BLK", qty: 1 },
    ]);
  });
});

describe("materialUsage", () => {
  it("adds grams per filament and flags SKUs with no materials", () => {
    const u = materialUsage(summarizeItems(order), materials);
    expect(u.byFilament).toEqual({ "PLA Green": 80, "PLA White": 10 });
    expect(u.printMinutes).toBe(180);
    expect(u.unknownSkus).toEqual(["CAT-BLK"]);
  });
});

describe("newlyLowSpools", () => {
  it("alerts only when a spool crosses its threshold", () => {
    const spools = [
      { filament: "PLA Green", grams_left: 250, low_threshold_g: 200 },
      { filament: "PLA White", grams_left: 150, low_threshold_g: 200 },
    ];
    expect(newlyLowSpools(spools, { "PLA Green": 80, "PLA White": 10 }).map((s) => s.filament)).toEqual(["PLA Green"]);
  });
});

describe("dueReminder", () => {
  const d = 100_000;
  it("sends nothing more than 24h out", () => expect(dueReminder(d - 25 * 3600, d, new Set())).toBeNull());
  it("sends 24h, then 4h, then overdue, once each", () => {
    expect(dueReminder(d - 20 * 3600, d, new Set())).toBe("24h");
    expect(dueReminder(d - 20 * 3600, d, new Set(["24h"]))).toBeNull();
    expect(dueReminder(d - 3 * 3600, d, new Set(["24h"]))).toBe("4h");
    expect(dueReminder(d + 60, d, new Set(["24h", "4h"]))).toBe("overdue");
    expect(dueReminder(d + 60, d, new Set(["overdue"]))).toBeNull();
  });
  it("skips straight to the urgent one if the server was down", () => {
    expect(dueReminder(d - 3600, d, new Set())).toBe("4h");
  });
});

describe("newOrderMessage", () => {
  it("lists contents, deadline and filament", () => {
    const items = summarizeItems(order);
    const m = newOrderMessage(order, items, materialUsage(items, materials), 1_000_000);
    expect(m.title).toBe("New order $24.98 · 3 items");
    expect(m.body).toContain("2x Meme Frog (Green)");
    expect(m.body).toContain("(1d 6h left)");
    expect(m.body).toContain("Filament: PLA Green 80g, PLA White 10g");
    expect(m.body).toContain("No materials set for: CAT-BLK");
  });
});

describe("signatures", () => {
  it("signs requests with sorted params, ignoring sign and access_token", async () => {
    const q = { timestamp: "1700000000", app_key: "key", shop_cipher: "c", access_token: "x" };
    const expected = await hmacSha256Hex("secret", "secret/order/202309/ordersapp_keykeyshop_cipherctimestamp1700000000secret");
    expect(await signRequest("/order/202309/orders", q, undefined, "secret")).toBe(expected);
  });
  it("verifies webhooks and rejects tampered bodies", async () => {
    const body = '{"type":1,"data":{"order_id":"1"}}';
    const sig = await hmacSha256Hex("secret", "key" + body);
    expect(await verifyWebhook("key", "secret", body, sig)).toBe(true);
    expect(await verifyWebhook("key", "secret", body + " ", sig)).toBe(false);
    expect(await verifyWebhook("key", "secret", body, null)).toBe(false);
  });
});
