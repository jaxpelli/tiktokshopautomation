export interface Env {
  DB: D1Database;
  /** TikTok Shop app key (Partner Center > your app > Credentials). */
  TIKTOK_APP_KEY: string;
  /** TikTok Shop app secret. Set with `wrangler secret put TIKTOK_APP_SECRET`. */
  TIKTOK_APP_SECRET: string;
  /** Secret ntfy topic name the iPhone app subscribes to. Treat it like a password. */
  NTFY_TOPIC: string;
  /** ntfy server, defaults to https://ntfy.sh */
  NTFY_SERVER?: string;
  /** Authorization link for your app, copied from Partner Center. /oauth/start redirects here. */
  TIKTOK_AUTH_URL?: string;
  /** Bearer token for the /admin and /stats endpoints. */
  ADMIN_TOKEN: string;
}

/** The parts of a TikTok Shop order (API version 202309) that this app uses. */
export interface TikTokOrder {
  id: string;
  status: string;
  create_time?: number;
  paid_time?: number;
  update_time?: number;
  /** Ready-to-ship deadline (unix seconds). */
  rts_sla_time?: number;
  shipping_due_time?: number;
  buyer_message?: string;
  payment?: { total_amount?: string; currency?: string };
  line_items?: TikTokLineItem[];
}

export interface TikTokLineItem {
  id: string;
  product_name?: string;
  sku_name?: string;
  seller_sku?: string;
  sale_price?: string;
  /** Not in the docs we've seen; each line item is assumed to be one unit unless this is present. */
  quantity?: number;
}

export interface MaterialRow {
  seller_sku: string;
  filament: string;
  grams: number;
  print_minutes: number | null;
}

export interface SpoolRow {
  filament: string;
  grams_left: number;
  low_threshold_g: number;
}
