-- Apply with: npx wrangler d1 execute tiktok-shop-alerts --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  access_token TEXT NOT NULL,
  access_expires INTEGER NOT NULL,
  refresh_token TEXT NOT NULL,
  refresh_expires INTEGER NOT NULL,
  shop_cipher TEXT,
  shop_name TEXT
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  total REAL,
  currency TEXT,
  created_at INTEGER,
  paid_at INTEGER,
  ship_by INTEGER,
  items_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  notified_new INTEGER NOT NULL DEFAULT 0,
  notified_cancel INTEGER NOT NULL DEFAULT 0,
  materials_json TEXT          -- grams per filament deducted for this order, once
);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS orders_paid ON orders(paid_at);

CREATE TABLE IF NOT EXISTS reminders_sent (
  order_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (order_id, kind)
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);

-- One row per filament a SKU uses. Fill from Flashforge slicer estimates.
CREATE TABLE IF NOT EXISTS materials (
  seller_sku TEXT NOT NULL,
  filament TEXT NOT NULL,
  grams REAL NOT NULL,
  print_minutes INTEGER,
  PRIMARY KEY (seller_sku, filament)
);

CREATE TABLE IF NOT EXISTS spools (
  filament TEXT PRIMARY KEY,
  grams_left REAL NOT NULL,
  low_threshold_g REAL NOT NULL DEFAULT 200
);

-- Cost per product, to fill in later.
CREATE TABLE IF NOT EXISTS product_costs (
  seller_sku TEXT PRIMARY KEY,
  filament_cost REAL,
  other_cost REAL,
  shipping_cost REAL,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
