import express, { Router, type Request, type Response } from "express";
import mysql, {
  type Pool,
  type PoolConnection,
  type ResultSetHeader,
  type RowDataPacket,
} from "mysql2/promise";
import Stripe from "stripe";
import nodemailer from "nodemailer";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
import { markCandleOrderPaidByStripeSessionId } from "./candle-orders";
import { canRemind, reminderText } from "./line-shop-reminders";
import seed from "./public/line-shop-catalog.json";
import { sdk } from "./_core/sdk";
import { getSessionCookieOptions } from "./_core/cookies";
import { hashPassword, verifyPassword } from "./_core/password";
import {
  ShopInputError,
  resolveShopItems,
  shippingQuote,
  orderShippingTwd,
  validPaidSession,
  merchantItemLines,
  donkiStoreHint,
  TERMS_VERSION,
  type MerchantItemHint,
  type ShopItem,
  type ShopProduct,
} from "./line-shop-pricing";

const router = Router();
const origin = () => process.env.LINE_SHOP_ORIGIN || "https://rokaizumi-tw.jp";
// The shop is also reachable on the Render host and on www before the
// canonical redirect, so those same-site origins must be accepted too.
const shopOrigins = () => {
  const allowed = new Set([origin().replace(/\/+$/, "")]);
  try {
    const url = new URL(origin());
    allowed.add(
      `${url.protocol}//${url.hostname.startsWith("www.") ? url.hostname.slice(4) : `www.${url.hostname}`}`
    );
  } catch {}
  if (process.env.RENDER_EXTERNAL_HOSTNAME)
    allowed.add(`https://${process.env.RENDER_EXTERNAL_HOSTNAME}`);
  return allowed;
};
const requestOrigin = (req: Request) =>
  req.get("origin") ||
  (req.get("referer") ? new URL(req.get("referer")!).origin : "");
const live = () => process.env.LINE_SHOP_MODE === "live";
const key = () => process.env.LINE_SHOP_STRIPE_SECRET_KEY || "";
const configured = () =>
  process.env.LINE_SHOP_ENABLED === "true" &&
  Boolean(
    process.env.DATABASE_URL &&
      process.env.LINE_SHOP_STRIPE_WEBHOOK_SECRET &&
      new RegExp("^(sk|rk)_" + (live() ? "live" : "test") + "_").test(key()) &&
      process.env.SMTP_HOST &&
      process.env.SMTP_USER &&
      process.env.SMTP_PASS
  );
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const customerDescriptions = new Map(seed.map(product => [product.id, product.desc]));
const parsed = <T>(value: string | T): T =>
  typeof value === "string" ? JSON.parse(value) : value;
const excluded = new Set([
  "M041",
  "M043",
  "M046",
  "M050",
  "M063",
  "M065",
  "M067",
  "M070",
  "S013",
  ...[
    "93417",
    "587680",
    "71543",
    "96692",
    "76041",
    "58418",
    "516143",
    "87701",
    "511347",
    "76493",
    "93210",
    "10381",
    "63068",
  ].map(id => "COSTCO-" + id),
]);
const STOCK_RESET_MIGRATION = "2026-10-14-stock-10";
const SELF_HOSTED_IMAGES_MIGRATION = "2026-10-30-self-hosted-images";
const FREE_SHIPPING_MIGRATION = "2026-10-31-free-shipping-products";
const BATCH1_FIXES_MIGRATION = "2026-11-12-batch1-fixes";
const BATCH3_CONTENT_MIGRATION = "2026-11-12-batch3-content";
const STOCK_TOPUP_MIGRATION = "2026-11-12-stock-topup-10";
const EXCLUSIVE_DELIST_MIGRATION = "2026-11-12-exclusive-delist";
const DONKI_DEADLINE_MIGRATION = "2026-11-12-donki-deadline-copy";
const DONKI_OFFICIAL_IMAGES_MIGRATION = "2026-11-12-donki-official-images";
const DONKI_OFFICIAL_IMAGES_CYCLE2_MIGRATION =
  "2026-11-16-donki-official-images-cycle2";
const TUNEWAVE_MODEL_MIGRATION = "2026-11-12-tunewave-model-dkod";
const SHIP_OLD_ORDERS_MIGRATION = "2026-11-13-ship-orders-before-today";
const ROMND_FAUX_LASH_MIGRATION = "2026-11-16-romnd-faux-lash-name";
const DONKI_WEEKLY_DELIST_MIGRATION = "2026-11-23-donki-weekly-delist";
const DONKI_CYCLE1_DELIST_MIGRATION = "2026-12-01-donki-cycle1-delist";
const DONKI_XMAS_TEXT_FIXES_MIGRATION = "2026-12-14-donki-xmas-text-fixes";
const DONKI_XMAS_DELIST_MIGRATION = "2026-12-26-donki-xmas-delist";
// 2026-11-12 唐吉訶德商品圖換成官方／原廠圖：新圖放在 -v2 檔名（舊網址
// 有 7 天快取，同名覆寫客人短期內還是看到舊的傳單裁圖），這裡把資料庫
// 兩層的 image 從舊路徑換到 -v2；目前值不等於舊路徑就不動（後台若已
// 自行換圖不會被蓋掉）。種子目錄檔已同步改成 -v2。
const DONKI_OFFICIAL_IMAGE_IDS = [
  "DON-13-003",
  "DON-13-004",
  "DON-13-005",
  "DON-13-007",
  "DON-13-008",
  "DON-13-009",
  "DON-13-010",
  "DON-13-013",
  "DON-13-014",
  "DON-13-015",
  "DON-13-018",
  "DON-13-019",
  "DON-13-021",
  "DON-13-022",
  "DON-13-023",
  "DON-ES-001",
  "DON-ES-002",
  "DON-ES-003",
  "DON-ES-004",
  "DON-ES-005",
  "DON-ES-006",
  "DON-ES-007",
  "DON-ES-008",
  "DON-ES-009",
  "DON-ES-011",
  "DON-ES-012",
  "DON-ES-013",
  "DON-ES-014",
  "DON-ES-015",
];
// 2026-11-16 第二輪：Dstyle 批 DON-ES-016..066 中找到合格官方圖的 30 件
// （清單與保留理由見 ~/workspace/donki/official-img/manifest-cycle2.md），
// 同樣換到 -v2 檔名；其餘 21 件維持傳單裁圖不動。
const DONKI_OFFICIAL_IMAGE_CYCLE2_IDS = [
  "DON-ES-016",
  "DON-ES-017",
  "DON-ES-018",
  "DON-ES-019",
  "DON-ES-020",
  "DON-ES-021",
  "DON-ES-024",
  "DON-ES-027",
  "DON-ES-028",
  "DON-ES-029",
  "DON-ES-030",
  "DON-ES-031",
  "DON-ES-034",
  "DON-ES-039",
  "DON-ES-040",
  "DON-ES-042",
  "DON-ES-045",
  "DON-ES-046",
  "DON-ES-048",
  "DON-ES-049",
  "DON-ES-052",
  "DON-ES-054",
  "DON-ES-055",
  "DON-ES-056",
  "DON-ES-057",
  "DON-ES-058",
  "DON-ES-060",
  "DON-ES-062",
  "DON-ES-063",
  "DON-ES-064",
];
let pool: Pool | undefined;
let initialization: Promise<void> | undefined;
async function database() {
  if (!process.env.DATABASE_URL) throw new Error("Database unavailable");
  if (!pool) {
    const hostname = new URL(process.env.DATABASE_URL).hostname;
    const internal =
      /^(localhost|127\.0\.0\.1|10\..*|192\.168\..*|172\.(1[6-9]|2\d|3[01])\..*)$/.test(
        hostname
      );
    pool = mysql.createPool({
      uri: process.env.DATABASE_URL,
      connectionLimit: 5,
      ...(process.env.DATABASE_SSL === "false" ||
      (!process.env.DATABASE_SSL && internal)
        ? {}
        : { ssl: { minVersion: "TLSv1.2", rejectUnauthorized: true } }),
    });
  }
  initialization ??= initialize(pool).catch(e => {
    initialization = undefined;
    throw e;
  });
  await initialization;
  return pool;
}
async function initialize(db: Pool) {
  await db.query(
    `CREATE TABLE IF NOT EXISTS line_shop_products (id VARCHAR(40) PRIMARY KEY, data_json JSON NOT NULL, stock INT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE)`
  );
  await ensureProductContentColumn(db);
  await db.query(
    `CREATE TABLE IF NOT EXISTS line_shop_orders (id VARCHAR(40) PRIMARY KEY, request_key VARCHAR(64) UNIQUE NOT NULL, request_hash CHAR(64) NOT NULL, token_hash CHAR(64) NOT NULL, items_json JSON NOT NULL, customer_json JSON NOT NULL, subtotal INT NOT NULL, shipping INT NULL, ems_jpy INT NULL, weight_grams INT NULL, mode VARCHAR(10) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'awaiting_quote', session_id VARCHAR(255) UNIQUE NULL, payment_intent VARCHAR(255) NULL, checkout_url TEXT NULL, reserved BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)`
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS line_shop_mail (id BIGINT AUTO_INCREMENT PRIMARY KEY, order_id VARCHAR(40) NOT NULL, kind VARCHAR(30) NOT NULL, recipient VARCHAR(320) NOT NULL, subject VARCHAR(250) NOT NULL, body TEXT NOT NULL, state VARCHAR(20) NOT NULL DEFAULT 'pending', message_id VARCHAR(255) NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE KEY dedupe (order_id,kind))`
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS line_shop_limits (bucket CHAR(64) PRIMARY KEY, hits INT NOT NULL, expires_at BIGINT NOT NULL)`
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS line_shop_fulfillment (order_id VARCHAR(40) PRIMARY KEY, status VARCHAR(20) NOT NULL, tracking_number VARCHAR(100) NOT NULL DEFAULT '', shipped_at TIMESTAMP NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)`
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS line_shop_images (id CHAR(64) PRIMARY KEY, mime VARCHAR(40) NOT NULL, bytes MEDIUMBLOB NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS line_shop_migrations (migration_key VARCHAR(100) PRIMARY KEY, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS line_shop_migration_records (migration_key VARCHAR(100) PRIMARY KEY, detail TEXT NOT NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS line_shop_stores (
      id VARCHAR(40) PRIMARY KEY,
      owner_user_id INT NOT NULL,
      name VARCHAR(120) NOT NULL,
      contact_name VARCHAR(100) NOT NULL,
      phone VARCHAR(40) NOT NULL,
      email VARCHAR(320) NOT NULL,
      line_id VARCHAR(100) NOT NULL DEFAULT '',
      address VARCHAR(500) NOT NULL DEFAULT '',
      tax_id VARCHAR(20) NOT NULL DEFAULT '',
      status VARCHAR(20) NOT NULL DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY store_owner (owner_user_id)
    )`
  );
  await ensureStoreColumn(db);
  const products = seed.filter(p => !excluded.has(p.id));
  if (products.length)
    await db.query(
      "INSERT IGNORE INTO line_shop_products (id,data_json,stock) VALUES ?",
      [products.map(p => [p.id, JSON.stringify(p), p.stock])]
    );
  await runShopMigrations(db);
}
// 後台改過的品名、說明、圖片等放在 admin_json，只有被改到的欄位才蓋掉目錄檔，
// 沒改的仍跟著 line-shop-catalog.json 走。
const CONTENT_FIELDS = ["name", "desc", "spec", "jp", "tag", "image"] as const;
type ProductContent = Partial<
  Record<(typeof CONTENT_FIELDS)[number], string>
> & {
  // 免運是布林值，不放在 CONTENT_FIELDS 裡，才不會被 contentText 當字串驗證。
  freeShipping?: boolean;
};
const CONTENT_LIMITS: Record<(typeof CONTENT_FIELDS)[number], [string, number]> =
  {
    name: ["品名", 120],
    desc: ["說明", 1000],
    spec: ["規格", 60],
    jp: ["日文名", 120],
    tag: ["標籤", 40],
    image: ["圖片網址", 500],
  };
// 後台上傳的商品圖存進資料庫（Render 的檔案系統重開就清空，不能存檔案），
// 由 GET /img/:file 提供。檔名是內容雜湊，換圖就換網址，所以可以永久快取。
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};
// 用檔頭確認副檔名不是隨便填的，免得把非圖片內容當成 image/* 送出去。
function imageMime(bytes: Buffer): string | null {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "image/jpeg";
  if (
    bytes.length > 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return "image/png";
  if (
    bytes.length > 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "image/webp";
  if (bytes.length > 6 && bytes.subarray(0, 4).toString("latin1") === "GIF8")
    return "image/gif";
  return null;
}
function contentText(field: (typeof CONTENT_FIELDS)[number], value: unknown) {
  const [label, max] = CONTENT_LIMITS[field];
  if (typeof value !== "string")
    throw new ShopInputError(`${label}格式不正確`);
  const text = value.trim();
  if (text.length > max) throw new ShopInputError(`${label}不得超過 ${max} 字`);
  if (field === "image" && text && !/^https:\/\//.test(text) && !/^\/(?!\/)/.test(text))
    throw new ShopInputError("圖片網址需以 https:// 或 / 開頭");
  return text;
}
export const MAX_PRODUCT_PRICE_TWD = 100000;
export const MAX_PRODUCT_STOCK = 100000;
// 驗圖並算出存放位置。後台上傳與 Telegram 機器人共用同一套規則，
// 才不會出現只有其中一邊擋得住非圖片的漏洞。
export function shopImage(bytes: Buffer) {
  if (!bytes.length) throw new ShopInputError("圖片是空的，請重新選擇");
  if (bytes.length > MAX_IMAGE_BYTES)
    throw new ShopInputError("圖片不得超過 3MB，請先壓縮再上傳");
  const mime = imageMime(bytes);
  if (!mime || !IMAGE_TYPES[mime])
    throw new ShopInputError("只接受 JPG、PNG、WebP 或 GIF 圖片");
  const id = createHash("sha256").update(bytes).digest("hex");
  return { id, mime, url: `/api/line-shop/img/${id}.${IMAGE_TYPES[mime]}` };
}
// 沒有既有商品要綁圖時（例如機器人上架）先存圖，拿到網址再一起寫進商品。
export async function saveShopImage(bytes: Buffer) {
  const { id, mime, url } = shopImage(bytes);
  const db = await database();
  await db.query(
    "INSERT IGNORE INTO line_shop_images (id,mime,bytes) VALUES (?,?,?)",
    [id, mime, bytes]
  );
  return url;
}
// 商店首頁只認這幾種 catalog，機器人上架時也必須挑其中一個。
export const SHOP_CATALOGS = [
  "shop",
  "supermarket",
  "costco",
  "exclusive",
  "ai",
  "donki",
] as const;
export type ShopCatalog = (typeof SHOP_CATALOGS)[number];
export type NewShopProduct = {
  // 外部系統（拍照雷達）會帶自己的商品編號進來，沒帶才由商店自動產生。
  id?: string;
  name: string;
  price: number;
  stock: number;
  catalog: ShopCatalog;
  desc: string;
  image?: string;
  spec?: string;
  jp?: string;
  tag?: string;
  freeShipping?: boolean;
};
// 外部帶進來的編號要能安全放進網址與 SQL 參數，也必須看得出是哪個系統建的。
const NEW_PRODUCT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/;
function newProductId(input: string | undefined) {
  if (input === undefined) {
    return `TG-${Date.now().toString(36).toUpperCase()}${randomBytes(2)
      .toString("hex")
      .toUpperCase()}`;
  }
  const id = typeof input === "string" ? input.trim() : "";
  if (!NEW_PRODUCT_ID.test(id))
    throw new ShopInputError("商品編號只能用英數、點、底線與減號，長度 2–40");
  return id;
}
// 給 Telegram 機器人與拍照雷達用的新增商品。沒帶 id 時固定用 TG- 開頭，
// 後台一看就知道是從機器人上架的，不是目錄檔帶進來的。
export async function createShopProduct(input: NewShopProduct) {
  const name = contentText("name", input.name);
  if (!name) throw new ShopInputError("請輸入商品名稱");
  const desc = contentText("desc", input.desc ?? "");
  const image = contentText("image", input.image ?? "");
  if (!SHOP_CATALOGS.includes(input.catalog))
    throw new ShopInputError("商品分類不正確");
  if (
    !Number.isSafeInteger(input.price) ||
    input.price < 1 ||
    input.price > MAX_PRODUCT_PRICE_TWD
  )
    throw new ShopInputError(`價格需為 1–${MAX_PRODUCT_PRICE_TWD} 的整數`);
  if (
    !Number.isSafeInteger(input.stock) ||
    input.stock < 0 ||
    input.stock > MAX_PRODUCT_STOCK
  )
    throw new ShopInputError(`庫存需為 0–${MAX_PRODUCT_STOCK} 的整數`);
  const id = newProductId(input.id);
  if (excluded.has(id)) throw new ShopInputError("此商品已封存，不可上架");
  // 目錄檔沒有的欄位一律給空字串，前台才不會把 undefined 印成文字。
  // weight 給 null 是既有慣例（199 項裡有 177 項沒有重量），
  // 前台看到 null 會跳過重量累加，undefined 反而會算出 NaN。
  const product = {
    id,
    name,
    price: input.price,
    catalog: input.catalog,
    spec: contentText("spec", input.spec ?? ""),
    jp: contentText("jp", input.jp ?? ""),
    tag: contentText("tag", input.tag ?? ""),
    category: "",
    desc,
    image,
    weight: null,
    // 免運商品不計入 NT$2,000 門檻，單買也能直接結帳。
    freeShipping: input.freeShipping === true,
  };
  const db = await database();
  // 編號是主鍵，重複時 INSERT 會拋錯；先查一次才能回「編號已存在」而不是 503。
  const [existing] = await db.query<RowDataPacket[]>(
    "SELECT id FROM line_shop_products WHERE id=?",
    [id]
  );
  if (existing.length)
    throw new ShopInputError(`商品編號「${id}」已經存在，請改用 PATCH 更新`);
  await db.query(
    "INSERT INTO line_shop_products (id,data_json,stock,active) VALUES (?,?,?,TRUE)",
    [id, JSON.stringify(product), input.stock]
  );
  return { ...product, stock: input.stock };
}
async function ensureProductContentColumn(db: Pool) {
  const [cols] = await db.query<RowDataPacket[]>(
    "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='line_shop_products' AND COLUMN_NAME='admin_json'"
  );
  if (!cols.length)
    await db.query(
      "ALTER TABLE line_shop_products ADD COLUMN admin_json JSON NULL"
    );
}
async function ensureStoreColumn(db: Pool) {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='line_shop_orders' AND COLUMN_NAME='store_id'"
  );
  if (!Number(rows[0]?.n))
    await db.query(
      "ALTER TABLE line_shop_orders ADD COLUMN store_id VARCHAR(40) NULL"
    );
}
type MigrationConn = Pick<
  PoolConnection,
  "query" | "execute" | "beginTransaction" | "commit" | "rollback"
>;

// 一次性資料修正：先取鎖、確認 migration_key 沒套用過，再在交易裡執行。
// 多個 migration 共用同一條連線，避免開機時把連線池佔滿。
async function onceWithLock(
  conn: MigrationConn,
  lockName: string,
  migrationKey: string,
  run: () => Promise<void>
) {
  const [locks] = await conn.query<RowDataPacket[]>(
    "SELECT GET_LOCK(?,60) AS acquired",
    [lockName]
  );
  if (Number(locks[0]?.acquired) !== 1)
    throw new Error(`Could not acquire LINE shop migration lock ${lockName}`);
  try {
    await conn.beginTransaction();
    const [applied] = await conn.execute<RowDataPacket[]>(
      "SELECT migration_key FROM line_shop_migrations WHERE migration_key=? FOR UPDATE",
      [migrationKey]
    );
    if (!applied.length) {
      await run();
      await conn.execute(
        "INSERT INTO line_shop_migrations (migration_key) VALUES (?)",
        [migrationKey]
      );
    }
    await conn.commit();
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    await conn.query("SELECT RELEASE_LOCK(?)", [lockName]);
  }
}
// 2026-11-12 稽核第三批（內容工程）的資料修正對照表：
// B7 品名中文化、B2 罐頭說明重寫、B3 好市多規格補齊、C6 重量補齊。
// from 為上線當時的現值；migration 只在目前值 === from 時才覆寫，
// 後台（admin_json）若有不同的自訂值不會被蓋掉。
const BATCH3_CHANGES: Record<
  string,
  Partial<
    Record<
      "name" | "desc" | "spec" | "weight",
      { from: unknown; to: unknown }
    >
  >
> = {
 "COSTCO-19367": {
  "name": {
   "from": "クガニ發酵薑黃錠700粒",
   "to": "Kugani 發酵薑黃錠 700粒"
  },
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "700粒"
  }
 },
 "COSTCO-49372": {
  "name": {
   "from": "でん六綜合下酒米果 40袋",
   "to": "Denroku 綜合下酒米果 40袋"
  },
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "40袋"
  }
 },
 "COSTCO-69281": {
  "name": {
   "from": "たいめいけん咖哩仙貝",
   "to": "Taimeiken 咖哩仙貝"
  },
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "410g（小袋約25袋）"
  },
  "weight": {
   "from": null,
   "to": 410
  }
 },
 "COSTCO-73074": {
  "name": {
   "from": "ほりにし戶外萬用調味料",
   "to": "Horinishi 戶外萬用調味料"
  },
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "250g"
  },
  "weight": {
   "from": null,
   "to": 250
  }
 },
 "COSTCO-77863": {
  "name": {
   "from": "ニューモ育髮液75ml",
   "to": "Newmo 育髮液 75ml"
  },
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "75ml"
  },
  "weight": {
   "from": null,
   "to": 75
  }
 },
 "EXC001": {
  "name": {
   "from": "くらしリズム 衣物去漬片 10盒組",
   "to": "Kurashi Rhythm 衣物去漬片 10盒組"
  },
  "desc": {
   "from": "日本製「くらしリズム」衣物去漬片，方便外出攜帶。每盒5包，10盒共50包，單片約100×150mm。使用時可先在污漬背面墊上紙巾，再以去漬片讓液體滲入污漬，輕柔拍拭後夾起帶走。適用於水性與油性污漬的應急處理；效果會因污漬種類與放置時間而異，頑固污漬請交由專業洗衣店處理。請勿用於人體；使用前先在衣物不明顯處測試，使用後請清洗衣物並洗淨手部。詳細注意事項以包裝標示為準。",
   "to": "日本製「Kurashi Rhythm」衣物去漬片，方便外出攜帶。每盒5包，10盒共50包，單片約100×150mm。使用時可先在污漬背面墊上紙巾，再以去漬片讓液體滲入污漬，輕柔拍拭後夾起帶走。適用於水性與油性污漬的應急處理；效果會因污漬種類與放置時間而異，頑固污漬請交由專業洗衣店處理。請勿用於人體；使用前先在衣物不明顯處測試，使用後請清洗衣物並洗淨手部。詳細注意事項以包裝標示為準。"
  }
 },
 "M020": {
  "name": {
   "from": "KOSE Clear Turn｜ごめんね素肌 面膜",
   "to": "KOSE Clear Turn｜對不起素肌面膜"
  },
  "desc": {
   "from": "共7片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "KOSE Clear Turn 對不起素肌面膜，7片裝。潔膚後敷用，適合日常保養；使用方式請以包裝標示為準。"
  }
 },
 "S007": {
  "name": {
   "from": "Calbee じゃがりこ 沙拉口味（57g）",
   "to": "Calbee Jagariko 沙拉口味（57g）"
  },
  "weight": {
   "from": null,
   "to": 57
  }
 },
 "S011": {
  "name": {
   "from": "Bourbon 百邦 ルマンド千層餅（12本）",
   "to": "Bourbon Lumonde 千層餅（12本）"
  }
 },
 "M023": {
  "desc": {
   "from": "共30片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "THE STEM CELL NMN 保濕面膜，30片裝。潔膚後敷用，適合放進日常保養流程；成分與使用方式請以包裝標示為準。"
  }
 },
 "M025": {
  "desc": {
   "from": "共30片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "THE STEM CELL WHITE 保濕面膜，30片裝。潔膚後敷用，適合日常保養；成分與使用方式請以包裝標示為準。"
  }
 },
 "M026": {
  "desc": {
   "from": "共30片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "THE STEM CELL 白玉素肌精華面膜，30片裝。潔膚後敷用，適合日常保養；成分與使用方式請以包裝標示為準。"
  }
 },
 "M027": {
  "desc": {
   "from": "共30片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "美粧 AKARI NMN PREMIUM 保濕面膜，30片裝。潔膚後敷用，適合日常保養；成分與使用方式請以包裝標示為準。"
  }
 },
 "M040": {
  "desc": {
   "from": "共30片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "MDSKIN LABO 穀胱甘肽保濕面膜，30片裝。潔膚後敷用，適合日常保養；成分與使用方式請以包裝標示為準。"
  }
 },
 "M051": {
  "desc": {
   "from": "共30片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "NAVIS ENCHANTÉ 穀胱甘肽面膜，30片裝。潔膚後敷用，適合日常保養；成分與使用方式請以包裝標示為準。"
  }
 },
 "M056": {
  "desc": {
   "from": "共30片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "MDSKIN LABO CICA 保濕面膜，30片裝。潔膚後敷用，適合日常保養；成分與使用方式請以包裝標示為準。"
  }
 },
 "M021": {
  "desc": {
   "from": "共30片，以滋潤保養為主題，適合想在日常流程中加入面膜護理時使用。",
   "to": "THE STEM CELL PDRN 精華面膜，30片裝。潔膚後敷用，偏滋潤的日常保養選擇；成分與使用方式請以包裝標示為準。"
  }
 },
 "M022": {
  "desc": {
   "from": "共30片，以滋潤保養為主題，適合想在日常流程中加入面膜護理時使用。",
   "to": "THE STEM CELL 視黃醇與維他命精華面膜，30片裝。潔膚後敷用；成分與使用方式請以包裝標示為準。"
  }
 },
 "M024": {
  "desc": {
   "from": "共30片，以滋潤保養為主題，適合想在日常流程中加入面膜護理時使用。",
   "to": "THE STEM CELL BIO LIPOSOME 脂質體面膜，30片裝。潔膚後敷用，偏滋潤的日常保養選擇；成分與使用方式請以包裝標示為準。"
  }
 },
 "M057": {
  "desc": {
   "from": "共30片，以滋潤保養為主題，適合想在日常流程中加入面膜護理時使用。",
   "to": "REPAIR PRO 滋潤保養面膜，30片裝。潔膚後敷用；成分與使用方式請以包裝標示為準。"
  }
 },
 "M076": {
  "desc": {
   "from": "共30片，以滋潤保養為主題，適合想在日常流程中加入面膜護理時使用。",
   "to": "SPIRA WHITE HARI 滋潤面膜，30片裝。潔膚後敷用；成分與使用方式請以包裝標示為準。"
  }
 },
 "M004": {
  "desc": {
   "from": "共7片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "LuLuLun HYDRA V 面膜，7片裝、美容液150mL。潔膚後敷用，屬於日常保濕系列；使用方式請以包裝標示為準。"
  },
  "spec": {
   "from": "7片 / エッセンス150mL",
   "to": "7片／美容液150mL"
  }
 },
 "M006": {
  "desc": {
   "from": "共7片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "LuLuLun HYDRA F 面膜，7片裝、美容液114mL。潔膚後敷用，屬於日常保濕系列；使用方式請以包裝標示為準。"
  },
  "spec": {
   "from": "7片 / エッセンス114mL",
   "to": "7片／美容液114mL"
  }
 },
 "M034": {
  "desc": {
   "from": "共7片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "Quality 1st THE DERMA 日常保濕面膜，7片裝。潔膚後敷用；成分與使用方式請以包裝標示為準。"
  }
 },
 "M011": {
  "desc": {
   "from": "共7片，維他命C系列面膜，適合依個人保養習慣搭配使用；實際成分請參閱包裝。",
   "to": "Quality 1st VC100 面膜，7片裝，維他命C系列。潔膚後敷用；實際成分請參閱包裝標示。"
  }
 },
 "M035": {
  "desc": {
   "from": "共7片，維他命C系列面膜，適合依個人保養習慣搭配使用；實際成分請參閱包裝。",
   "to": "Quality 1st THE DERMA VC100 面膜，7片裝，維他命C系列。潔膚後敷用；實際成分請參閱包裝標示。"
  }
 },
 "M059": {
  "desc": {
   "from": "共7片，維他命C系列面膜，適合依個人保養習慣搭配使用；實際成分請參閱包裝。",
   "to": "Re'senza SUPER VC100 面膜，7片裝，維他命C系列。潔膚後敷用；實際成分請參閱包裝標示。"
  }
 },
 "M029": {
  "desc": {
   "from": "單片包裝，單片包裝方便按次使用，也適合旅行或外出時放進隨身行李。",
   "to": "PICOMONTE Dcure+ 視黃醇單片面膜，單片包裝方便按次使用，也適合旅行或外出時放進隨身行李；使用方式請以包裝標示為準。"
  }
 },
 "M030": {
  "desc": {
   "from": "單片包裝，單片包裝方便按次使用，也適合旅行或外出時放進隨身行李。",
   "to": "PICOMONTE Dcure+ CICA 單片面膜，單片包裝方便按次使用，也適合旅行或外出時放進隨身行李；使用方式請以包裝標示為準。"
  }
 },
 "M032": {
  "desc": {
   "from": "單片包裝，單片包裝方便按次使用，也適合旅行或外出時放進隨身行李。",
   "to": "PICOMONTE Dcure+ 維他命與柑橘單片面膜，單片包裝方便按次使用，也適合旅行或外出時放進隨身行李；使用方式請以包裝標示為準。"
  }
 },
 "M001": {
  "desc": {
   "from": "共10片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "毛穴撫子米萃保濕面膜，10片裝。潔膚後敷用，適合放進日常保養流程；使用方式請以包裝標示為準。"
  }
 },
 "M003": {
  "desc": {
   "from": "共10片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "透明白肌保濕面膜 N，10片裝、美容液180mL。潔膚後敷用，適合日常保養；使用方式請以包裝標示為準。"
  }
 },
 "M005": {
  "desc": {
   "from": "共7片，偏向潤澤感的日常面膜，適合依個人膚況安排使用。",
   "to": "LuLuLun HYDRA EX 面膜，7片裝、美容液150mL，偏潤澤感。潔膚後敷用；使用方式請以包裝標示為準。"
  },
  "spec": {
   "from": "7片 / エッセンス150mL",
   "to": "7片／美容液150mL"
  }
 },
 "M013": {
  "desc": {
   "from": "共7片，偏向潤澤感的日常面膜，適合依個人膚況安排使用。",
   "to": "Quality 1st Ceramide100 面膜，7片裝，偏潤澤感的日常面膜。潔膚後敷用；成分與使用方式請以包裝標示為準。"
  }
 },
 "M008": {
  "desc": {
   "from": "共7片，夜間保養取向，請先閱讀包裝上的使用方式與注意事項。",
   "to": "Saborino 晚安面膜 N，7片裝，夜間保養取向。請先閱讀包裝上的使用方式與注意事項。"
  }
 },
 "M014": {
  "desc": {
   "from": "共7片，夜間保養取向，請先閱讀包裝上的使用方式與注意事項。",
   "to": "Quality 1st Retinol100 面膜，7片裝，夜間保養取向。請先閱讀包裝上的使用方式與注意事項。"
  }
 },
 "M012": {
  "desc": {
   "from": "共7片，適合偏好清爽保養感受的人，作為日常面膜使用。",
   "to": "Quality 1st TEATREE100 面膜，7片裝，偏清爽的保養感受，適合作為日常面膜。潔膚後敷用；成分與使用方式請以包裝標示為準。"
  }
 },
 "M017": {
  "desc": {
   "from": "共7片，適合偏好清爽保養感受的人，作為日常面膜使用。",
   "to": "LuLuLun HYDRA AZ 面膜，7片裝，偏清爽的保養感受，適合作為日常面膜。潔膚後敷用；使用方式請以包裝標示為準。"
  }
 },
 "M028": {
  "desc": {
   "from": "共30片，適合搭配日常保養使用，敷後可依包裝建議完成後續保養。",
   "to": "THE STEM CELL FACIAL TREATMENT 保養面膜，30片裝。潔膚後敷用，敷後可依包裝建議完成後續保養。"
  }
 },
 "M058": {
  "desc": {
   "from": "共30片，適合搭配日常保養使用，敷後可依包裝建議完成後續保養。",
   "to": "NAVIS ENCHANTÉ 壬二酸系列面膜，30片裝。潔膚後敷用，敷後可依包裝建議完成後續保養。"
  }
 },
 "M037": {
  "desc": {
   "from": "共50片，維他命C系列面膜，適合依個人保養習慣搭配使用；實際成分請參閱包裝。",
   "to": "VITAme VC200 維他命C面膜，50片裝。潔膚後敷用；實際成分請參閱包裝標示。"
  }
 },
 "M038": {
  "desc": {
   "from": "共50片，維他命C系列面膜，適合依個人保養習慣搭配使用；實際成分請參閱包裝。",
   "to": "VITAme VC100 與穀胱甘肽面膜，50片裝，維他命C系列。潔膚後敷用；實際成分請參閱包裝標示。"
  }
 },
 "M045": {
  "desc": {
   "from": "共31片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "EVERYYOU 薏仁保濕面膜，31片裝。潔膚後敷用，適合放進日常保養流程；使用方式請以包裝標示為準。"
  }
 },
 "M048": {
  "desc": {
   "from": "共31片，適合放進日常保養流程，潔膚後敷用，讓保養多一段輕鬆的補水時間。",
   "to": "EVERYYOU 菸鹼醯胺保濕面膜，31片裝。潔膚後敷用，適合放進日常保養流程；使用方式請以包裝標示為準。"
  }
 },
 "M049": {
  "desc": {
   "from": "共30片，維他命C系列面膜，適合依個人保養習慣搭配使用；實際成分請參閱包裝。",
   "to": "MDSKIN LABO VC-100 保濕面膜，30片裝，維他命C系列。潔膚後敷用；實際成分請參閱包裝標示。"
  }
 },
 "M071": {
  "desc": {
   "from": "共30片，維他命C系列面膜，適合依個人保養習慣搭配使用；實際成分請參閱包裝。",
   "to": "Quality 1st THE DERMA VC100 面膜，30片裝，維他命C系列。潔膚後敷用；實際成分請參閱包裝標示。"
  }
 },
 "M053": {
  "desc": {
   "from": "共10片，維他命C系列面膜，適合依個人保養習慣搭配使用；實際成分請參閱包裝。",
   "to": "i-samu VEGANIA VC-100 保濕面膜，10片裝，維他命C系列。潔膚後敷用；實際成分請參閱包裝標示。"
  }
 },
 "M060": {
  "desc": {
   "from": "共10片，維他命C系列面膜，適合依個人保養習慣搭配使用；實際成分請參閱包裝。",
   "to": "Make.iN VC-300 10Days 面膜，10片裝，維他命C系列。潔膚後敷用；實際成分請參閱包裝標示。"
  }
 },
 "M054": {
  "desc": {
   "from": "共10片，適合搭配日常保養使用，敷後可依包裝建議完成後續保養。",
   "to": "PICOMONTE 維他命與穀胱甘肽面膜，10片裝。潔膚後敷用，敷後可依包裝建議完成後續保養。"
  }
 },
 "M055": {
  "desc": {
   "from": "共10片，適合搭配日常保養使用，敷後可依包裝建議完成後續保養。",
   "to": "i-samu VEGANIA 補骨脂酚與 CICA 面膜，10片裝。潔膚後敷用，敷後可依包裝建議完成後續保養。"
  }
 },
 "M064": {
  "desc": {
   "from": "共60片，眼周或局部貼片可依包裝指示敷用，使用時請避開眼睛與不適部位。",
   "to": "Make.iN NMN 保濕眼膜，60片裝。眼周或局部貼片可依包裝指示敷用，使用時請避開眼睛與不適部位。"
  }
 },
 "M072": {
  "desc": {
   "from": "共60片，眼周或局部貼片可依包裝指示敷用，使用時請避開眼睛與不適部位。",
   "to": "THE EXOSOME 局部保養眼膜，60片裝。眼周或局部貼片可依包裝指示敷用，使用時請避開眼睛與不適部位。"
  }
 },
 "M073": {
  "desc": {
   "from": "共120片，眼周或局部貼片可依包裝指示敷用，使用時請避開眼睛與不適部位。",
   "to": "EVERYYOU CICA 眼膜，120片裝。眼周貼片可依包裝指示敷用，使用時請避開眼睛與不適部位。"
  }
 },
 "M074": {
  "desc": {
   "from": "共120片，眼周或局部貼片可依包裝指示敷用，使用時請避開眼睛與不適部位。",
   "to": "EVERYYOU 菸鹼醯胺眼膜，120片裝。眼周貼片可依包裝指示敷用，使用時請避開眼睛與不適部位。"
  }
 },
 "EXC002": {
  "desc": {
   "from": "日本長野產市田柿，半生タイプ、冷凍品。日本空運來台，11月陸續到貨。限量120包，售完為止。每包300g，單包NT$799含運。成分、保存方式與期限請以實際包裝標示為準。",
   "to": "日本長野產市田柿，半生製法、冷凍品。日本空運來台，11月陸續到貨。限量120包，售完為止。每包300g，單包NT$799含運。成分、保存方式與期限請以實際包裝標示為準。"
  }
 },
 "S064": {
  "desc": {
   "from": "白芝麻粉適合加入和え物、湯品或烘焙配方，使用前可依需要調勻。",
   "to": "白芝麻粉適合加入涼拌菜、湯品或烘焙配方，使用前可依需要調勻。"
  },
  "weight": {
   "from": null,
   "to": 130
  }
 },
 "COSTCO-16097": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "1,410g（47枚×6袋）"
  },
  "weight": {
   "from": null,
   "to": 1410
  }
 },
 "COSTCO-47797": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "410g"
  },
  "weight": {
   "from": null,
   "to": 410
  }
 },
 "COSTCO-48143": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "40g×5袋"
  },
  "weight": {
   "from": null,
   "to": 200
  }
 },
 "COSTCO-51157": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "50個"
  }
 },
 "COSTCO-58476": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "420g"
  },
  "weight": {
   "from": null,
   "to": 420
  }
 },
 "COSTCO-63070": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "85枚"
  }
 },
 "COSTCO-65177": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "13g×20袋"
  },
  "weight": {
   "from": null,
   "to": 260
  }
 },
 "COSTCO-672678": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "2件組"
  }
 },
 "COSTCO-71562": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "910g"
  },
  "weight": {
   "from": null,
   "to": 910
  }
 },
 "COSTCO-75900": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "30g×3條"
  },
  "weight": {
   "from": null,
   "to": 90
  }
 },
 "COSTCO-76143": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "100粒"
  }
 },
 "COSTCO-77179": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "420g"
  },
  "weight": {
   "from": null,
   "to": 420
  }
 },
 "COSTCO-79843": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "378g"
  },
  "weight": {
   "from": null,
   "to": 378
  }
 },
 "COSTCO-80307": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "1,100g"
  },
  "weight": {
   "from": null,
   "to": 1100
  }
 },
 "COSTCO-87306": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "530g"
  },
  "weight": {
   "from": null,
   "to": 530
  }
 },
 "COSTCO-87415": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "37g×10袋"
  },
  "weight": {
   "from": null,
   "to": 370
  }
 },
 "COSTCO-88726": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "10個"
  }
 },
 "COSTCO-90421": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "345g（約84粒）"
  },
  "weight": {
   "from": null,
   "to": 345
  }
 },
 "COSTCO-90437": {
  "spec": {
   "from": "好市多原裝販售單位",
   "to": "360g"
  },
  "weight": {
   "from": null,
   "to": 360
  }
 },
 "S065": {
  "spec": {
   "from": "板のり10枚",
   "to": "10枚"
  }
 },
 "S004": {
  "weight": {
   "from": null,
   "to": 380
  }
 },
 "S005": {
  "weight": {
   "from": null,
   "to": 43
  }
 },
 "S008": {
  "weight": {
   "from": null,
   "to": 55
  }
 },
 "S009": {
  "weight": {
   "from": null,
   "to": 63
  }
 },
 "S012": {
  "weight": {
   "from": null,
   "to": 73
  }
 },
 "S014": {
  "weight": {
   "from": null,
   "to": 65
  }
 },
 "S015": {
  "weight": {
   "from": null,
   "to": 40
  }
 },
 "S016": {
  "weight": {
   "from": null,
   "to": 12
  }
 },
 "S017": {
  "weight": {
   "from": null,
   "to": 15
  }
 },
 "S018": {
  "weight": {
   "from": null,
   "to": 168
  }
 },
 "S019": {
  "weight": {
   "from": null,
   "to": 192
  }
 },
 "S020": {
  "weight": {
   "from": null,
   "to": 40
  }
 },
 "S021": {
  "weight": {
   "from": null,
   "to": 40
  }
 },
 "S022": {
  "weight": {
   "from": null,
   "to": 40
  }
 },
 "S023": {
  "weight": {
   "from": null,
   "to": 300
  }
 },
 "S024": {
  "weight": {
   "from": null,
   "to": 120
  }
 },
 "S025": {
  "weight": {
   "from": null,
   "to": 40
  }
 },
 "S026": {
  "weight": {
   "from": null,
   "to": 40
  }
 },
 "S027": {
  "weight": {
   "from": null,
   "to": 4
  }
 },
 "S028": {
  "weight": {
   "from": null,
   "to": 50
  }
 },
 "S029": {
  "weight": {
   "from": null,
   "to": 175
  }
 },
 "S030": {
  "weight": {
   "from": null,
   "to": 175
  }
 },
 "S031": {
  "weight": {
   "from": null,
   "to": 43
  }
 },
 "S032": {
  "weight": {
   "from": null,
   "to": 227
  }
 },
 "S033": {
  "weight": {
   "from": null,
   "to": 150
  }
 },
 "S034": {
  "weight": {
   "from": null,
   "to": 150
  }
 },
 "S035": {
  "weight": {
   "from": null,
   "to": 300
  }
 },
 "S036": {
  "weight": {
   "from": null,
   "to": 300
  }
 },
 "S037": {
  "weight": {
   "from": null,
   "to": 200
  }
 },
 "S038": {
  "weight": {
   "from": null,
   "to": 135
  }
 },
 "S039": {
  "weight": {
   "from": null,
   "to": 200
  }
 },
 "S040": {
  "weight": {
   "from": null,
   "to": 200
  }
 },
 "S041": {
  "weight": {
   "from": null,
   "to": 60
  }
 },
 "S042": {
  "weight": {
   "from": null,
   "to": 60
  }
 },
 "S043": {
  "weight": {
   "from": null,
   "to": 60
  }
 },
 "S044": {
  "weight": {
   "from": null,
   "to": 80
  }
 },
 "S045": {
  "weight": {
   "from": null,
   "to": 100
  }
 },
 "S046": {
  "weight": {
   "from": null,
   "to": 80
  }
 },
 "S047": {
  "weight": {
   "from": null,
   "to": 120
  }
 },
 "S048": {
  "weight": {
   "from": null,
   "to": 85
  }
 },
 "S050": {
  "weight": {
   "from": null,
   "to": 80
  }
 },
 "S051": {
  "weight": {
   "from": null,
   "to": 50
  }
 },
 "S053": {
  "weight": {
   "from": null,
   "to": 80
  }
 },
 "S054": {
  "weight": {
   "from": null,
   "to": 98
  }
 },
 "S055": {
  "weight": {
   "from": null,
   "to": 120
  }
 },
 "S056": {
  "weight": {
   "from": null,
   "to": 440
  }
 },
 "S057": {
  "weight": {
   "from": null,
   "to": 63
  }
 },
 "S058": {
  "weight": {
   "from": null,
   "to": 120
  }
 },
 "S059": {
  "weight": {
   "from": null,
   "to": 90
  }
 },
 "S060": {
  "weight": {
   "from": null,
   "to": 100
  }
 },
 "S061": {
  "weight": {
   "from": null,
   "to": 11
  }
 },
 "S062": {
  "weight": {
   "from": null,
   "to": 45
  }
 },
 "S063": {
  "weight": {
   "from": null,
   "to": 25
  }
 },
 "S066": {
  "weight": {
   "from": null,
   "to": 200
  }
 },
 "S067": {
  "weight": {
   "from": null,
   "to": 500
  }
 },
 "S068": {
  "weight": {
   "from": null,
   "to": 250
  }
 },
 "S069": {
  "weight": {
   "from": null,
   "to": 290
  }
 },
 "S070": {
  "weight": {
   "from": null,
   "to": 270
  }
 },
 "S071": {
  "weight": {
   "from": null,
   "to": 400
  }
 },
 "S072": {
  "weight": {
   "from": null,
   "to": 180
  }
 },
 "S073": {
  "weight": {
   "from": null,
   "to": 80
  }
 },
 "S074": {
  "weight": {
   "from": null,
   "to": 80
  }
 },
 "S075": {
  "weight": {
   "from": null,
   "to": 80
  }
 },
 "S076": {
  "weight": {
   "from": null,
   "to": 80
  }
 },
 "S077": {
  "weight": {
   "from": null,
   "to": 37
  }
 },
 "S078": {
  "weight": {
   "from": null,
   "to": 28
  }
 },
 "S079": {
  "weight": {
   "from": null,
   "to": 8
  }
 },
 "S080": {
  "weight": {
   "from": null,
   "to": 5
  }
 },
 "S081": {
  "weight": {
   "from": null,
   "to": 12
  }
 },
 "S082": {
  "weight": {
   "from": null,
   "to": 40
  }
 },
 "S083": {
  "weight": {
   "from": null,
   "to": 43
  }
 },
 "S084": {
  "weight": {
   "from": null,
   "to": 40
  }
 },
 "S085": {
  "weight": {
   "from": null,
   "to": 38
  }
 },
 "S086": {
  "weight": {
   "from": null,
   "to": 38
  }
 },
 "S087": {
  "weight": {
   "from": null,
   "to": 38
  }
 },
 "S088": {
  "weight": {
   "from": null,
   "to": 38
  }
 },
 "S089": {
  "weight": {
   "from": null,
   "to": 38
  }
 },
 "S090": {
  "weight": {
   "from": null,
   "to": 20
  }
 },
 "S091": {
  "weight": {
   "from": null,
   "to": 15
  }
 },
 "S092": {
  "weight": {
   "from": null,
   "to": 13
  }
 },
 "S093": {
  "weight": {
   "from": null,
   "to": 24
  }
 },
 "S094": {
  "weight": {
   "from": null,
   "to": 9
  }
 },
 "S095": {
  "weight": {
   "from": null,
   "to": 10
  }
 },
 "S096": {
  "weight": {
   "from": null,
   "to": 12
  }
 },
 "S097": {
  "weight": {
   "from": null,
   "to": 23
  }
 },
 "S098": {
  "weight": {
   "from": null,
   "to": 16
  }
 },
 "S099": {
  "weight": {
   "from": null,
   "to": 14
  }
 },
 "S100": {
  "weight": {
   "from": null,
   "to": 43
  }
 },
 "S101": {
  "weight": {
   "from": null,
   "to": 90
  }
 },
 "S102": {
  "weight": {
   "from": null,
   "to": 43
  }
 }
};
// 唐吉訶德傳單商品的截止提醒文案：依 saleEnd（YYYY-MM-DD）產生。
// 星期以 UTC 計算，避免伺服器時區讓日期位移；「建議下單日」取截止
// 前 2 天，讓「接單後到門市採買」的流程來得及在特價期間內完成。
const DONKI_WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
function donkiDeadlineLine(saleEnd: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(saleEnd);
  if (!m) return null;
  const end = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (Number.isNaN(end.getTime())) return null;
  const early = new Date(end.getTime() - 2 * 86_400_000);
  return (
    `特價至 ${end.getUTCFullYear()}/${end.getUTCMonth() + 1}/${end.getUTCDate()}` +
    `（${DONKI_WEEKDAYS[end.getUTCDay()]}）止，結束即下架；` +
    `建議 ${early.getUTCMonth() + 1}/${early.getUTCDate()} 前下單，確保特價期間內為您採買。`
  );
}
// 訂單建立時間換算成日本（Asia/Tokyo）日期後，是否早於 cutoff
// （YYYY-MM-DD 字串）。created_at 經 mysql2 預設回傳為 Date；若為
// 字串（YYYY-MM-DD HH:mm:ss）則依 UTC 解析。無法解析一律 false，
// 讓範圍判斷寧可少翻、不要誤翻。
const JST_DATE_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export function isCreatedBeforeJstDate(
  value: unknown,
  cutoff: string
): boolean {
  let time: number;
  if (value instanceof Date) time = value.getTime();
  else if (typeof value === "number") time = value;
  else if (typeof value === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(
      value.trim()
    );
    time = m
      ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0))
      : Date.parse(value);
  } else return false;
  if (!Number.isFinite(time)) return false;
  const parts = JST_DATE_PARTS.formatToParts(new Date(time));
  const part = (type: string) =>
    parts.find(p => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}` < cutoff;
}
async function runShopMigrations(db: Pool) {
  const conn = await db.getConnection();
  try {
    await onceWithLock(
      conn,
      "line_shop_stock_reset_2026_10_14",
      STOCK_RESET_MIGRATION,
      async () => {
        await conn.execute(
          "UPDATE line_shop_products SET stock=10 WHERE active=TRUE AND id<>'EXC002'"
        );
      }
    );
    // 商品圖原本外連到別人的測試站，對方關站就會全部失效。圖檔已改放在
    // 本站 /line-shop/img/，但 catalog() 讀的是資料庫的 data_json，而開機
    // 時的 INSERT IGNORE 不會更新既有資料列，所以這裡要一次性換掉舊網址。
    await onceWithLock(
      conn,
      "line_shop_self_hosted_images_2026_10_30",
      SELF_HOSTED_IMAGES_MIGRATION,
      async () => {
        const [rows] = await conn.query<RowDataPacket[]>(
          "SELECT id,data_json FROM line_shop_products"
        );
        const localImages = new Map(seed.map(p => [p.id, p.image]));
        for (const row of rows) {
          const local = localImages.get(row.id);
          if (!local || !local.startsWith("/line-shop/img/")) continue;
          const stored = parsed<ShopProduct>(row.data_json);
          const image = typeof stored.image === "string" ? stored.image : "";
          // 只換掉外部圖床與內嵌 base64，後台自己填的網址不動。
          if (!/chatgpt\.site|^data:image/.test(image)) continue;
          await conn.execute(
            "UPDATE line_shop_products SET data_json=? WHERE id=?",
            [JSON.stringify({ ...stored, image: local }), row.id]
          );
        }
      }
    );
    // freeShipping 只存在 data_json，開機的 INSERT IGNORE 不會更新既有資料列，
    // 所以目錄檔後來才標成免運的商品（AIPC001）要一次性補進去。
    await onceWithLock(
      conn,
      "line_shop_free_shipping_2026_10_31",
      FREE_SHIPPING_MIGRATION,
      async () => {
        const freeIds = seed
          .filter(p => p.freeShipping === true)
          .map(p => p.id);
        for (const id of freeIds) {
          const [rows] = await conn.query<RowDataPacket[]>(
            "SELECT id,data_json FROM line_shop_products WHERE id=?",
            [id]
          );
          const row = rows[0];
          if (!row) continue;
          const stored = parsed<ShopProduct>(row.data_json);
          if (stored.freeShipping === true) continue;
          await conn.execute(
            "UPDATE line_shop_products SET data_json=? WHERE id=?",
            [JSON.stringify({ ...stored, freeShipping: true }), id]
          );
        }
      }
    );
    // 2026-11-12 稽核第一批修正：
    // 1) EXC001 的公開品名混入客戶名「-鳳敏」。data_json 與 admin_json
    //    哪一層有就改哪一層 — catalog() 合併時 admin_json 優先，只改
    //    data_json 會被後台覆寫蓋回來。
    // 2) COSTCO-88665、COSTCO-76872 沒有商品圖，先下架（active=FALSE，
    //    非刪除；補圖後在後台重新上架即可）。
    await onceWithLock(
      conn,
      "line_shop_batch1_fixes_2026_11_12",
      BATCH1_FIXES_MIGRATION,
      async () => {
        const [rows] = await conn.query<RowDataPacket[]>(
          "SELECT data_json,admin_json FROM line_shop_products WHERE id='EXC001'"
        );
        const row = rows[0];
        if (row) {
          const cleanName = "くらしリズム 衣物去漬片 10盒組";
          const stored = parsed<ShopProduct>(row.data_json);
          if (
            typeof stored.name === "string" &&
            stored.name.includes("鳳敏")
          )
            await conn.execute(
              "UPDATE line_shop_products SET data_json=? WHERE id='EXC001'",
              [JSON.stringify({ ...stored, name: cleanName })]
            );
          if (row.admin_json) {
            const admin = parsed<ProductContent>(row.admin_json);
            if (typeof admin.name === "string" && admin.name.includes("鳳敏"))
              await conn.execute(
                "UPDATE line_shop_products SET admin_json=? WHERE id='EXC001'",
                [JSON.stringify({ ...admin, name: cleanName })]
              );
          }
        }
        await conn.execute(
          "UPDATE line_shop_products SET active=FALSE WHERE id IN ('COSTCO-88665','COSTCO-76872')"
        );
      }
    );

    // 2026-11-12 稽核第三批（內容工程）：品名／說明／規格／重量補齊。
    // data_json 與 admin_json 哪一層的值等於 from 就改哪一層，與第一批
    // 相同原則（catalog() 合併時 admin_json 優先，只改一層會被蓋回去）。
    // desc 在前台另有種子目錄（customerDescriptions）優先於 data_json，
    // 種子檔已同步更新；這裡把 DB 兩層也對齊，後台與訂單畫面才一致。
    await onceWithLock(
      conn,
      "line_shop_batch3_content_2026_11_12",
      BATCH3_CONTENT_MIGRATION,
      async () => {
        for (const [id, fields] of Object.entries(BATCH3_CHANGES)) {
          const [rows] = await conn.query<RowDataPacket[]>(
            "SELECT data_json,admin_json FROM line_shop_products WHERE id=?",
            [id]
          );
          const row = rows[0];
          if (!row) continue;
          const applyFields = (obj: Record<string, unknown>) => {
            let changed = false;
            for (const [field, change] of Object.entries(fields)) {
              if (!change) continue;
              const current = obj[field] ?? null;
              if (current === change.from) {
                obj[field] = change.to;
                changed = true;
              }
            }
            return changed;
          };
          const stored = parsed<Record<string, unknown>>(row.data_json);
          if (applyFields(stored))
            await conn.execute(
              "UPDATE line_shop_products SET data_json=? WHERE id=?",
              [JSON.stringify(stored), id]
            );
          if (row.admin_json) {
            const admin = parsed<Record<string, unknown>>(row.admin_json);
            if (applyFields(admin))
              await conn.execute(
                "UPDATE line_shop_products SET admin_json=? WHERE id=?",
                [JSON.stringify(admin), id]
              );
          }
        }
      }
    );

    // 2026-11-12 老闆指示：上架中商品庫存全部補到 10。與 10 月那次不同，
    // 這次不排除任何商品（含 EXC002 與庫存高於 10 的），全部 active 商品
    // 最終都是 10；下架中的商品不動。
    await onceWithLock(
      conn,
      "line_shop_stock_topup_2026_11_12",
      STOCK_TOPUP_MIGRATION,
      async () => {
        await conn.execute(
          "UPDATE line_shop_products SET stock=10 WHERE active=TRUE AND (stock IS NULL OR stock<>10)"
        );
      }
    );

    // 2026-11-12 老闆指示：專屬賣場的兩件指定商品（EXC001、EXC002）先
    // 下架 — 目前沒有指定代購的客人。與第一批好市多下架相同作法：
    // active=FALSE、非刪除，資料完整保留，之後在後台重新上架即可；
    // 分類分頁與區塊由前台依即時商品數自動隱藏／恢復。
    await onceWithLock(
      conn,
      "line_shop_exclusive_delist_2026_11_12",
      EXCLUSIVE_DELIST_MIGRATION,
      async () => {
        await conn.execute(
          "UPDATE line_shop_products SET active=FALSE WHERE id IN ('EXC001','EXC002')"
        );
      }
    );

    // 2026-11-12 唐吉訶德特價截止文案：每件傳單商品的說明最前面補上
    // 依各自 saleEnd 產生的截止提醒（特價至 X 止、結束即下架、建議
    // 提前 2 天下單）。data_json／admin_json 哪一層有 desc 就補哪一
    // 層（與第三批相同原則：catalog() 合併時 admin_json 優先）。
    // 已含該行就跳過，重跑不會重複；種子目錄檔已同步補上同一行
    // （前台 customerDescriptions 讀種子檔，兩邊內容一致）。
    await onceWithLock(
      conn,
      "line_shop_donki_deadline_2026_11_12",
      DONKI_DEADLINE_MIGRATION,
      async () => {
        for (const item of seed) {
          if (item.catalog !== "donki") continue;
          const line = donkiDeadlineLine(
            typeof item.saleEnd === "string" ? item.saleEnd : ""
          );
          if (!line) continue;
          const [rows] = await conn.query<RowDataPacket[]>(
            "SELECT data_json,admin_json FROM line_shop_products WHERE id=?",
            [item.id]
          );
          const row = rows[0];
          if (!row) continue;
          const prepend = (
            obj: Record<string, unknown>
          ): Record<string, unknown> | null => {
            if (typeof obj.desc !== "string" || !obj.desc) return null;
            if (obj.desc.includes(line)) return null;
            return { ...obj, desc: line + obj.desc };
          };
          const stored = parsed<Record<string, unknown>>(row.data_json);
          const nextStored = prepend(stored);
          if (nextStored)
            await conn.execute(
              "UPDATE line_shop_products SET data_json=? WHERE id=?",
              [JSON.stringify(nextStored), item.id]
            );
          if (row.admin_json) {
            const admin = parsed<Record<string, unknown>>(row.admin_json);
            const nextAdmin = prepend(admin);
            if (nextAdmin)
              await conn.execute(
                "UPDATE line_shop_products SET admin_json=? WHERE id=?",
                [JSON.stringify(nextAdmin), item.id]
              );
          }
        }
      }
    );

    // 2026-11-12 唐吉訶德商品圖換官方圖（-v2 檔名，理由見檔案上方
    // DONKI_OFFICIAL_IMAGE_IDS 的註解）。data_json／admin_json 哪一層的
    // image 還等於舊路徑就換哪一層（與第三批相同原則）。
    await onceWithLock(
      conn,
      "line_shop_donki_official_images_2026_11_12",
      DONKI_OFFICIAL_IMAGES_MIGRATION,
      async () => {
        for (const id of DONKI_OFFICIAL_IMAGE_IDS) {
          const from = `/line-shop/img/${id}.webp`;
          const to = `/line-shop/img/${id}-v2.webp`;
          const [rows] = await conn.query<RowDataPacket[]>(
            "SELECT data_json,admin_json FROM line_shop_products WHERE id=?",
            [id]
          );
          const row = rows[0];
          if (!row) continue;
          const stored = parsed<Record<string, unknown>>(row.data_json);
          if (stored.image === from)
            await conn.execute(
              "UPDATE line_shop_products SET data_json=? WHERE id=?",
              [JSON.stringify({ ...stored, image: to }), id]
            );
          if (row.admin_json) {
            const admin = parsed<Record<string, unknown>>(row.admin_json);
            if (admin.image === from)
              await conn.execute(
                "UPDATE line_shop_products SET admin_json=? WHERE id=?",
                [JSON.stringify({ ...admin, image: to }), id]
              );
          }
        }
      }
    );

    // 2026-11-16 唐吉訶德商品圖換官方圖第二輪（Dstyle 批，-v2 檔名，
    // 理由同第一輪）。作法與第一輪完全相同：哪一層的 image 還等於舊
    // 路徑就換哪一層。
    await onceWithLock(
      conn,
      "line_shop_donki_official_images_cycle2_2026_11_16",
      DONKI_OFFICIAL_IMAGES_CYCLE2_MIGRATION,
      async () => {
        for (const id of DONKI_OFFICIAL_IMAGE_CYCLE2_IDS) {
          const from = `/line-shop/img/${id}.webp`;
          const to = `/line-shop/img/${id}-v2.webp`;
          const [rows] = await conn.query<RowDataPacket[]>(
            "SELECT data_json,admin_json FROM line_shop_products WHERE id=?",
            [id]
          );
          const row = rows[0];
          if (!row) continue;
          const stored = parsed<Record<string, unknown>>(row.data_json);
          if (stored.image === from)
            await conn.execute(
              "UPDATE line_shop_products SET data_json=? WHERE id=?",
              [JSON.stringify({ ...stored, image: to }), id]
            );
          if (row.admin_json) {
            const admin = parsed<Record<string, unknown>>(row.admin_json);
            if (admin.image === from)
              await conn.execute(
                "UPDATE line_shop_products SET admin_json=? WHERE id=?",
                [JSON.stringify({ ...admin, image: to }), id]
              );
          }
        }
      }
    );

    // 2026-11-12 DON-13-021（tunewave 耳機）型號更正：種子目錄與傳單
    // 初稿把型號寫成「DKDD-01」，官方型號是「DKOD-01」（傳單印刷與
    // 原廠資料皆為 DKOD-01）。data_json／admin_json 兩層所有字串欄位
    // 逐一掃描替換（name／jp／desc／spec 等哪裡有就改哪裡，與第三批
    // 相同原則）；沒有 DKDD-01 就不寫入，重跑無副作用。種子目錄檔
    // 已同步更正（前台 customerDescriptions 讀種子檔）。只動這一件。
    await onceWithLock(
      conn,
      "line_shop_tunewave_model_2026_11_12",
      TUNEWAVE_MODEL_MIGRATION,
      async () => {
        const id = "DON-13-021";
        const [rows] = await conn.query<RowDataPacket[]>(
          "SELECT data_json,admin_json FROM line_shop_products WHERE id=?",
          [id]
        );
        const row = rows[0];
        if (!row) return;
        const fixLayer = (
          obj: Record<string, unknown>
        ): Record<string, unknown> | null => {
          let changed = false;
          const next: Record<string, unknown> = { ...obj };
          for (const [key, value] of Object.entries(next)) {
            if (typeof value === "string" && value.includes("DKDD-01")) {
              next[key] = value.split("DKDD-01").join("DKOD-01");
              changed = true;
            }
          }
          return changed ? next : null;
        };
        const stored = parsed<Record<string, unknown>>(row.data_json);
        const nextStored = fixLayer(stored);
        if (nextStored)
          await conn.execute(
            "UPDATE line_shop_products SET data_json=? WHERE id=?",
            [JSON.stringify(nextStored), id]
          );
        if (row.admin_json) {
          const admin = parsed<Record<string, unknown>>(row.admin_json);
          const nextAdmin = fixLayer(admin);
          if (nextAdmin)
            await conn.execute(
              "UPDATE line_shop_products SET admin_json=? WHERE id=?",
              [JSON.stringify(nextAdmin), id]
            );
        }
      }
    );

    // 2026-11-13 老闆指示：2026-11-13（日本時間）之前成立的已付款
    // 訂單，實際上都已出貨完畢，只是後台一直掛在未出貨。直接寫入
    // line_shop_fulfillment 補成 shipped，不走後台的狀態更新流程；
    // 後台流程本身也只改 fulfillment、完全不寄信，本 migration
    // 同樣不碰 line_shop_mail，不會寄出任何通知。
    // 範圍：status='paid' 且尚無 fulfillment 列、或 fulfillment 為
    // 'preparing'，且建立時間（換算日本日期）早於 2026-11-13。
    // 今天的訂單 RZ-86213755-… 以 id 明確排除、完全不動；未付款、
    // 已過期、已出貨的訂單不在範圍內。新列的物流單號留空；原本
    // 備貨中的列保留其既有單號（不竄改既有資料）。shipped_at 比照
    // 後台流程記為補登當下時間。翻轉清單（id、建立時間、原出貨
    // 狀態）寫入 line_shop_migration_records 留痕，冪等由
    // onceWithLock 的 migration_key 保證，且翻過的訂單不再符合
    // 範圍條件，重跑也不會重複處理。
    await onceWithLock(
      conn,
      "line_shop_ship_old_orders_2026_11_13",
      SHIP_OLD_ORDERS_MIGRATION,
      async () => {
        const todayOrderId = "RZ-86213755-0a8b-4a07-8dd3-3830fea0f57d";
        const [candidates] = await conn.query<RowDataPacket[]>(
          `SELECT o.id, o.created_at, f.status AS fulfillment_status, f.tracking_number AS tracking_number
           FROM line_shop_orders o
           LEFT JOIN line_shop_fulfillment f ON f.order_id = o.id
           WHERE o.status = 'paid' AND o.id <> ? AND (f.status IS NULL OR f.status = 'preparing')
           ORDER BY o.created_at, o.id`,
          [todayOrderId]
        );
        const flipped: Array<Record<string, unknown>> = [];
        for (const row of candidates) {
          if (!isCreatedBeforeJstDate(row.created_at, "2026-11-13"))
            continue;
          const tracking =
            typeof row.tracking_number === "string"
              ? row.tracking_number
              : "";
          await conn.execute(
            "INSERT INTO line_shop_fulfillment (order_id,status,tracking_number,shipped_at) VALUES (?,?,?,CURRENT_TIMESTAMP) ON DUPLICATE KEY UPDATE status='shipped', shipped_at=COALESCE(shipped_at,CURRENT_TIMESTAMP)",
            [row.id, "shipped", tracking]
          );
          flipped.push({
            id: row.id,
            createdAt:
              row.created_at instanceof Date
                ? row.created_at.toISOString()
                : String(row.created_at),
            previousFulfillmentStatus:
              row.fulfillment_status ?? "awaiting_preparation",
            trackingNumber: tracking,
          });
        }
        await conn.execute(
          "INSERT INTO line_shop_migration_records (migration_key, detail) VALUES (?, ?)",
          [
            SHIP_OLD_ORDERS_MIGRATION,
            JSON.stringify({ count: flipped.length, orders: flipped }),
          ]
        );
        console.log(
          `[line-shop] ${SHIP_OLD_ORDERS_MIGRATION}: marked ${flipped.length} pre-2026-11-13 paid order(s) as shipped`
        );
      }
    );

    // 2026-11-16 DON-ES-030（rom&nd 睫毛膏）品名更正：種子目錄把品名
    // 寫成「Han All Fix」，實際商品（日文名「ハンオール フォックス
    // ラッシュ」、傳單與已上線的官方圖皆然）是 Han All Faux Lash。
    // data_json／admin_json 兩層所有字串欄位逐一掃描替換（name／desc
    // 等哪裡有就改哪裡，與 tunewave 型號更正相同原則）；沒有
    // 「Han All Fix」就不寫入，重跑無副作用。種子目錄檔已同步更正
    // （前台 customerDescriptions 讀種子檔）。只動這一件。
    await onceWithLock(
      conn,
      "line_shop_romnd_faux_lash_2026_11_16",
      ROMND_FAUX_LASH_MIGRATION,
      async () => {
        const id = "DON-ES-030";
        const [rows] = await conn.query<RowDataPacket[]>(
          "SELECT data_json,admin_json FROM line_shop_products WHERE id=?",
          [id]
        );
        const row = rows[0];
        if (!row) return;
        const fixLayer = (
          obj: Record<string, unknown>
        ): Record<string, unknown> | null => {
          let changed = false;
          const next: Record<string, unknown> = { ...obj };
          for (const [key, value] of Object.entries(next)) {
            if (typeof value === "string" && value.includes("Han All Fix")) {
              next[key] = value.split("Han All Fix").join("Han All Faux Lash");
              changed = true;
            }
          }
          return changed ? next : null;
        };
        const stored = parsed<Record<string, unknown>>(row.data_json);
        const nextStored = fixLayer(stored);
        if (nextStored)
          await conn.execute(
            "UPDATE line_shop_products SET data_json=? WHERE id=?",
            [JSON.stringify(nextStored), id]
          );
        if (row.admin_json) {
          const admin = parsed<Record<string, unknown>>(row.admin_json);
          const nextAdmin = fixLayer(admin);
          if (nextAdmin)
            await conn.execute(
              "UPDATE line_shop_products SET admin_json=? WHERE id=?",
              [JSON.stringify(nextAdmin), id]
            );
        }
      }
    );

    // 2026-11-23 唐吉訶德第 1 期週替品項到期下架：DON-13-015／016／017
    // 的特價期間（11/16–11/22）已結束。比照專屬賣場下架作法：
    // active=FALSE、非刪除，資料完整保留，之後在後台重新上架即可；
    // 種子目錄不動（開機 INSERT IGNORE 不會把已停用列改回上架）。
    await onceWithLock(
      conn,
      "line_shop_donki_weekly_delist_2026_11_23",
      DONKI_WEEKLY_DELIST_MIGRATION,
      async () => {
        await conn.execute(
          "UPDATE line_shop_products SET active=FALSE WHERE id IN ('DON-13-015','DON-13-016','DON-13-017')"
        );
      }
    );

    // 2026-12-01 唐吉訶德第 1 期到期下架：DON-13-001～014／018～023 與
    // DON-ES-001～015 的特價期間已於 2026-11-30 結束（正式站 API 核對
    // saleEnd 皆為 2026-11-30）。Dstyle 批次 DON-ES-016～066 的
    // saleEnd 為 2026-12-31，不在此列。比照週替下架作法：
    // active=FALSE、非刪除，資料完整保留，之後在後台重新上架即可；
    // 種子目錄不動（開機 INSERT IGNORE 不會把已停用列改回上架）。
    await onceWithLock(
      conn,
      "line_shop_donki_cycle1_delist_2026_12_01",
      DONKI_CYCLE1_DELIST_MIGRATION,
      async () => {
        await conn.execute(
          "UPDATE line_shop_products SET active=FALSE WHERE id IN ('DON-13-001','DON-13-002','DON-13-003','DON-13-004','DON-13-005','DON-13-006','DON-13-007','DON-13-008','DON-13-009','DON-13-010','DON-13-011','DON-13-012','DON-13-013','DON-13-014','DON-13-018','DON-13-019','DON-13-020','DON-13-021','DON-13-022','DON-13-023','DON-ES-001','DON-ES-002','DON-ES-003','DON-ES-004','DON-ES-005','DON-ES-006','DON-ES-007','DON-ES-008','DON-ES-009','DON-ES-010','DON-ES-011','DON-ES-012','DON-ES-013','DON-ES-014','DON-ES-015')"
        );
      }
    );

    // 2026-12-14 唐吉訶德 1201 聖誕目錄文字更正：12/03 上架時誤讀
    // 原圖小字，12/14 逐項放大核對並經羅核准。只更新下列 26 件的
    // 受影響文字欄位；價格、庫存、期限、圖片與分類不動。data_json
    // 直接套用，admin_json 僅在已有同欄位時同步，避免後台覆寫蓋回
    // 舊值，也不洗掉其他後台設定。seed catalog 已同步。
    await onceWithLock(
      conn,
      "line_shop_donki_xmas_text_fixes_2026_12_14",
      DONKI_XMAS_TEXT_FIXES_MIGRATION,
      async () => {
        const fixes: Record<string, Record<string, string>> =
        {
          "DON-13-024": {
            "name": "BRiOSS｜Charm Lift 美容儀 BR-CA01",
            "jp": "BRiOSS チャームリフト BR-CA01A／BR-CA01C／BR-CA01P",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。BRiOSS Charm Lift 美容儀，一台從臉部到身體全方位護理，有藍、象牙白、粉紅 3 色可選。下單後會以 LINE 與您確認想要的款式／顏色；若指定款式售完，會先與您確認再出貨。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-026": {
            "name": "BRAUN 百靈｜Series 7 電鬍刀（附自動清洗座）73-S85010CC",
            "jp": "BRAUN シリーズ7 自動洗浄器付きモデル 73-S85010CC",
            "spec": "73-S85010CC"
          },
          "DON-13-031": {
            "name": "KINUJO 絹女｜捲髮器 KC26N／KC32N／KC38N",
            "jp": "KINUJO 絹女 カールアイロン KC26N／KC32N／KC38N"
          },
          "DON-13-032": {
            "name": "KINUJO 絹女｜無線直髮夾 LuxeJewel LX001",
            "jp": "KINUJO コードレスアイロン LuxeJewel LX001",
            "spec": "LX001",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。KINUJO 無線直髮夾 LuxeJewel LX001，充電式無線設計，外出補妝造型方便。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-034": {
            "jp": "KINUJO 2wayアイロン 2W01 26mm／2W02 32mm"
          },
          "DON-13-036": {
            "name": "KOIZUMI 小泉｜BLDC 高速負離子吹風機 KHDB200",
            "jp": "KOIZUMI BLDCハイスピード マイナスイオンドライヤー KHDB200PC／KHDB200PH／KHDB200PP",
            "spec": "KHDB200PC／KHDB200PH／KHDB200PP",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。KOIZUMI BLDC 高速負離子吹風機 KHDB200，輕量好握，有 KHDB200PC、KHDB200PH、KHDB200PP 可選。下單後會以 LINE 與您確認想要的款式／顏色；若指定款式售完，會先與您確認再出貨。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-037": {
            "name": "KOIZUMI 小泉｜BLDC 高速吹風機 KHDM700",
            "jp": "KOIZUMI BLDCハイスピードドライヤー KHDM700A／KHDM700P",
            "spec": "KHDM700A／KHDM700P",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。KOIZUMI BLDC 高速吹風機 KHDM700，大風量快速吹乾。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-038": {
            "name": "KOIZUMI 小泉｜Salon Sense 離子平衡吹風機 KHDB400",
            "jp": "KOIZUMI サロンセンス イオンバランスドライヤー KHDB400PC／KHDB400PK",
            "spec": "KHDB400PC／KHDB400PK",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。KOIZUMI Salon Sense 離子平衡吹風機 KHDB400，正負離子平衡，吹出柔順光澤。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-039": {
            "name": "MiCOLA｜快速離子吹風機 HDR-M301",
            "jp": "MiCOLA クイックイオンドライヤー HDR-M301-H／HDR-M301-V",
            "spec": "HDR-M301-H／HDR-M301-V",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。MiCOLA 快速離子吹風機 HDR-M301，強風速乾，對髮質溫和。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-040": {
            "name": "SALONIA｜Smooth Shine 智慧吹風機 SAL25120",
            "jp": "サロニア スムースシャイン スマートドライヤー SAL25120GR／SAL25120AW",
            "spec": "SAL25120GR／SAL25120AW",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。SALONIA Smooth Shine 智慧吹風機，3WAY 使用方式，短時間吹出柔亮秀髮。每人限購 1 件。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-041": {
            "name": "KOIZUMI 小泉｜負離子無線直髮夾 KHS8670K",
            "jp": "KOIZUMI マイナスイオン コードレス アイロン KHS8670K",
            "spec": "KHS8670K",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。KOIZUMI 負離子無線直髮夾 KHS8670K，充電式無線設計，在家外出都好用。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-042": {
            "jp": "mod's hair スタイリッシュ カーリングアイロン38mm MHI-3847-MG",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。mod's hair 捲髮器 38mm，矽膠塗層捲筒，打造自然大波浪捲度。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-044": {
            "name": "KOIZUMI 小泉｜USB 充電式 5 枚刃電鬍刀 KMC0800",
            "jp": "KOIZUMI USB充電式 5枚刃シェーバー KMC0800H／KMC0800S",
            "spec": "KMC0800H／KMC0800S",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。KOIZUMI USB 充電式 5 枚刃電鬍刀 KMC0800，高速馬達，深剃乾淨。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-045": {
            "name": "アピックス BEAUM｜6 枚刃電鬍刀 ASV-B06",
            "jp": "アピックス 6枚刃シェーバー BEAUM ASV-B06",
            "spec": "ASV-B06",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。アピックス BEAUM 6 枚刃電鬍刀 ASV-B06，小巧機身，隨時保持清爽。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-046": {
            "name": "IZUMI｜修容電鬍刀 IZF-VD45R-K",
            "jp": "IZUMI グルーミングシェーバー IZF-VD45R-K",
            "spec": "IZF-VD45R-K",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。IZUMI 修容電鬍刀 IZF-VD45R-K，日本製刀頭，修整鬍鬚俐落乾淨。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-047": {
            "name": "Laifen｜二重振動式電動牙刷",
            "jp": "Laifen 二重振動式電動牙刷 LFTB01SEP／LFTB01SEW",
            "spec": "LFTB01SEP／LFTB01SEW",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。Laifen 二重振動式電動牙刷。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-048": {
            "name": "BRAUN 百靈｜Oral-B io2 電動牙刷 IOS21C90FG",
            "jp": "BRAUN オーラルB io2 IOS21C90FG",
            "spec": "IOS21C90FG"
          },
          "DON-13-050": {
            "name": "PPIT｜聖誕老人服裝 5 件組",
            "jp": "PPIT サンタクロース 5点セット",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。PPIT 聖誕老人服裝 5 件組：上衣、褲子、帽子、鬍子、腰帶，聖誕派對一次到位。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-051": {
            "name": "イトウ｜蓄熱式湯婆子｜羊／兔／貓造型",
            "jp": "イトウ 蓄熱式湯たんぽ HDL-AHW-001S／001R／001C",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。蓄熱式湯婆子，蓄熱時間 7～15 分、連續使用 6 小時，有羊、兔、貓 3 款造型可選，冬天抱著溫暖又療癒。下單後會以 LINE 與您確認想要的款式／顏色；若指定款式售完，會先與您確認再出貨。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-052": {
            "name": "KNOT｜雙麥克風卡拉OK喇叭 KKM-S0512",
            "jp": "KNOT ツインマイク KARAOKEスピーカー KKM-S0512-WH／KKM-S0512-BK",
            "spec": "KKM-S0512-WH 白／KKM-S0512-BK 黑"
          },
          "DON-13-053": {
            "name": "MIATONE｜MagBoom Mini 防水藍牙喇叭 C03",
            "jp": "MIATONE MagBoom Mini C03(BK)／C03(Si)",
            "spec": "C03(BK) 黑／C03(Si) 銀（2 色）；90g；防水機能",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。MIATONE MagBoom Mini 防水藍牙喇叭，磁吸設計、防水機能，90g 輕巧好帶，有黑、銀 2 色可選。下單後會以 LINE 與您確認想要的款式／顏色；若指定款式售完，會先與您確認再出貨。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-054": {
            "name": "MIATONE｜MagPop 磁吸藍牙小喇叭 C02",
            "jp": "MIATONE MagPop C02(WH)／C02(PL)／C02(PK)",
            "spec": "C02（白／紫／粉 3 色）；約 74g"
          },
          "DON-13-060": {
            "spec": "Nintendo Switch 2 軟體",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。《ぽこあ ポケモン》Nintendo Switch 2 軟體。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-063": {
            "jp": "ANKER Soundcore P42i D1205N11／D1205N21／D1205N31／D1205NQ1",
            "spec": "4 色（黑／米白／海軍藍／紫）",
            "desc": "特價至 2026/12/25（五）止，結束即下架；建議 12/23 前下單，確保特價期間內為您採買。ANKER Soundcore P42i 真無線耳機，長續航與高音質兼備，有 4 色可選。下單後會以 LINE 與您確認想要的款式／顏色；若指定款式售完，會先與您確認再出貨。此為唐吉訶德「1201号家電 クリスマスカタログ」傳單商品，原則為訂購制（お取り寄せ），接單後至十三店／江坂店採買，採買時間較長，數量有限；規格與使用方式請以包裝標示為準。"
          },
          "DON-13-064": {
            "jp": "ANKER Soundcore Liberty 5 A3957N11／N21／N31／N51／NB1"
          },
          "DON-13-065": {
            "jp": "ANKER Soundcore Space One A3035011／A3035021／A3035031"
          }
        };
        for (const [id, fields] of Object.entries(fixes)) {
          const [rows] = await conn.query<RowDataPacket[]>(
            "SELECT data_json,admin_json FROM line_shop_products WHERE id=?",
            [id]
          );
          const row = rows[0];
          if (!row) continue;
          const stored = parsed<Record<string, unknown>>(row.data_json);
          await conn.execute(
            "UPDATE line_shop_products SET data_json=? WHERE id=?",
            [JSON.stringify({ ...stored, ...fields }), id]
          );
          if (row.admin_json) {
            const admin = parsed<Record<string, unknown>>(row.admin_json);
            let changed = false;
            for (const [field, value] of Object.entries(fields)) {
              if (field in admin && admin[field] !== value) {
                admin[field] = value;
                changed = true;
              }
            }
            if (changed)
              await conn.execute(
                "UPDATE line_shop_products SET admin_json=? WHERE id=?",
                [JSON.stringify(admin), id]
              );
          }
        }
      }
    );

    // 2026-12-26 唐吉訶德「1201号家電 クリスマスカタログ」到期下架：
    // DON-13-024～065 共 42 件的特價期間已於 2026-12-25 結束。
    // Dstyle 批次 DON-ES-016～066 的 saleEnd 為 2026-12-31，不在此列
    // （由 2027-01-01 下架排程處理）。比照先前下架作法：
    // active=FALSE、非刪除，資料完整保留，之後在後台重新上架即可；
    // 種子目錄不動（開機 INSERT IGNORE 不會把已停用列改回上架）。
    await onceWithLock(
      conn,
      "line_shop_donki_xmas_delist_2026_12_26",
      DONKI_XMAS_DELIST_MIGRATION,
      async () => {
        await conn.execute(
          "UPDATE line_shop_products SET active=FALSE WHERE id IN ('DON-13-024','DON-13-025','DON-13-026','DON-13-027','DON-13-028','DON-13-029','DON-13-030','DON-13-031','DON-13-032','DON-13-033','DON-13-034','DON-13-035','DON-13-036','DON-13-037','DON-13-038','DON-13-039','DON-13-040','DON-13-041','DON-13-042','DON-13-043','DON-13-044','DON-13-045','DON-13-046','DON-13-047','DON-13-048','DON-13-049','DON-13-050','DON-13-051','DON-13-052','DON-13-053','DON-13-054','DON-13-055','DON-13-056','DON-13-057','DON-13-058','DON-13-059','DON-13-060','DON-13-061','DON-13-062','DON-13-063','DON-13-064','DON-13-065')"
        );
      }
    );
  } finally {
    conn.release();
  }
}
const MARKETPLACE_SOURCE_SUFFIXES = ["rakuten.co.jp", "shopping.yahoo.co.jp"];
function isMarketplaceSource(url: string) {
  try {
    const host = new URL(url).hostname;
    return MARKETPLACE_SOURCE_SUFFIXES.some(
      suffix => host === suffix || host.endsWith("." + suffix)
    );
  } catch {
    return false;
  }
}
async function catalog(db: Pool | PoolConnection) {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT id,data_json,stock,admin_json FROM line_shop_products WHERE active=TRUE ORDER BY id"
  );
  return rows
    .filter(r => !excluded.has(r.id))
    .map(r => {
      const stored = parsed<ShopProduct>(r.data_json);
      const admin: ProductContent = r.admin_json
        ? parsed<ProductContent>(r.admin_json)
        : {};
      const product: ShopProduct = { ...stored, ...admin };
      const publicProduct: ShopProduct = {
        id: product.id,
        name: product.name,
        price: product.price,
        stock: r.stock,
        catalog: product.catalog,
        // Costco's Japanese label is sourced from receipts and can contain
        // internal shorthand. Keep it out of every customer-facing surface.
        jp: product.catalog === "costco" ? "" : product.jp,
        spec: product.spec,
        weight: product.weight,
        tag: product.tag,
        category: product.category,
        // 後台改過的說明優先；沒改過才用目錄檔（資料庫那份可能較舊）。
        desc:
          admin.desc ?? customerDescriptions.get(product.id) ?? product.desc,
        jan: product.jan,
        image: product.image,
        imageCrop: product.imageCrop,
        source: product.source,
        ingredients: product.ingredients,
        storage: product.storage,
        freeShipping: product.freeShipping === true,
      };
      if (product.catalog === "costco") {
        delete publicProduct.jan;
        delete publicProduct.source;
      }
      if (product.id === "EXC002") delete publicProduct.source;
      // 唐吉訶德傳單品的特價截止日是給客人看的資訊：前台卡片標籤與
      // 分類介紹都由 saleEnd 產生。來源店家、傳單價等進貨資訊仍只
      // 送後台（見 /admin/products），不放進前台 payload。
      if (
        product.catalog === "donki" &&
        typeof product.saleEnd === "string" &&
        product.saleEnd
      )
        publicProduct.saleEnd = product.saleEnd;
      // 「查看原廠商品資料」只連原廠官網；樂天、Yahoo 購物等通路賣場
      // 會讓客人直接比價，前台不送出（原始連結保留在資料庫供後台參考）。
      if (
        typeof publicProduct.source === "string" &&
        isMarketplaceSource(publicProduct.source)
      )
        delete publicProduct.source;
      return publicProduct;
    });
}
async function orderById(db: Pool | PoolConnection, id: string, lock = false) {
  const [rows] = await db.execute<RowDataPacket[]>(
    "SELECT * FROM line_shop_orders WHERE id=?" + (lock ? " FOR UPDATE" : ""),
    [id]
  );
  return rows[0];
}
async function enqueue(
  db: Pool | PoolConnection,
  id: string,
  kind: string,
  recipient: string,
  subject: string,
  body: string
) {
  await db.execute(
    "INSERT IGNORE INTO line_shop_mail (order_id,kind,recipient,subject,body) VALUES (?,?,?,?,?)",
    [id, kind, recipient, subject, body]
  );
}
/**
 * 賣家通知／後台訂單要顯示唐吉訶德商品的採買分店、日文名與商品圖。
 * 來源是商品資料裡的 flyerStores／jp／image（只存在 data_json），合併
 * 規則比照 catalog()：admin_json 蓋過的欄位優先。訂單本身有存 productId，
 * 這裡只是把它翻成賣家看貨、找貨用的提示。日文名與圖片只給賣家，
 * 不進客戶版通知與前台 payload。
 */
async function orderItemHints(
  db: Pool | PoolConnection,
  items: ShopItem[]
): Promise<Map<string, MerchantItemHint>> {
  const hints = new Map<string, MerchantItemHint>();
  const ids = Array.from(new Set(items.map(i => i.productId)));
  if (!ids.length) return hints;
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id,data_json,admin_json FROM line_shop_products WHERE id IN (${ids
      .map(() => "?")
      .join(",")})`,
    ids
  );
  for (const row of rows) {
    const stored = parsed<Record<string, unknown>>(row.data_json);
    const admin = row.admin_json
      ? parsed<Record<string, unknown>>(row.admin_json)
      : {};
    const product = { ...stored, ...admin };
    hints.set(String(row.id), {
      catalog:
        typeof product.catalog === "string" ? product.catalog : undefined,
      flyerStores:
        typeof product.flyerStores === "string"
          ? product.flyerStores
          : undefined,
      jp:
        typeof product.jp === "string" && product.jp.trim()
          ? product.jp
          : undefined,
      image:
        typeof product.image === "string" && product.image
          ? product.image
          : undefined,
    });
  }
  return hints;
}
async function queuePaymentReminders(db: Pool) {
  const [orders] = await db.query<RowDataPacket[]>(
    `SELECT o.* FROM line_shop_orders o
     INNER JOIN line_shop_mail original ON original.order_id=o.id AND original.kind='payment_ready'
     WHERE o.status='pending' AND o.mode='live' AND o.session_id IS NOT NULL
       AND original.created_at<=CURRENT_TIMESTAMP-INTERVAL 12 HOUR
       AND original.created_at>CURRENT_TIMESTAMP-INTERVAL 24 HOUR
       AND NOT EXISTS (SELECT 1 FROM line_shop_mail reminder WHERE reminder.order_id=o.id AND reminder.kind='payment_reminder_12h')
     ORDER BY original.created_at LIMIT 20`
  );
  const stripe = new Stripe(key());
  for (const order of orders) {
    try {
      const session = await stripe.checkout.sessions.retrieve(order.session_id);
      if (!canRemind(order as any, session)) continue;
      const customer = parsed<any>(order.customer_json);
      await enqueue(
        db,
        order.id,
        "payment_reminder_12h",
        customer.email,
        `ROKA IZUMI｜付款提醒 ${order.id}`,
        reminderText(order as any, session)
      );
    } catch {
      console.error("LINE shop payment reminder check will retry");
    }
  }
}
let draining = false;
export async function drainShopMail() {
  if (draining || !configured() || !live()) return;
  draining = true;
  try {
    const db = await database();
    // Runs on the existing one-minute mail timer, including after restarts.
    try {
      await queuePaymentReminders(db);
    } catch {
      console.error("LINE shop payment reminder queue will retry");
    }
    const [rows] = await db.query<RowDataPacket[]>(
      "SELECT * FROM line_shop_mail WHERE state='pending' ORDER BY id LIMIT 10"
    );
    const port = Number(process.env.SMTP_PORT || 587);
    const transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465 || process.env.SMTP_SECURE === "true",
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 10000,
      socketTimeout: 15000,
    });
    for (const mail of rows) {
      const [claimed] = await db.execute<mysql.ResultSetHeader>(
        "UPDATE line_shop_mail SET state='sending' WHERE id=? AND state='pending'",
        [mail.id]
      );
      if (!claimed.affectedRows) continue;
      try {
        if (mail.kind === "payment_reminder_12h") {
          const order = await orderById(db, mail.order_id);
          if (!order || order.status !== "pending" || order.mode !== "live") {
            await db.execute(
              "UPDATE line_shop_mail SET state='cancelled' WHERE id=?",
              [mail.id]
            );
            continue;
          }
          // Check Stripe again immediately before sending: payment webhooks may be delayed.
          let session: Stripe.Checkout.Session;
          try {
            session = await new Stripe(key()).checkout.sessions.retrieve(
              order.session_id
            );
          } catch {
            // No SMTP attempt occurred, so this check can safely retry on the next tick.
            await db.execute(
              "UPDATE line_shop_mail SET state='pending' WHERE id=?",
              [mail.id]
            );
            continue;
          }
          if (!canRemind(order as any, session)) {
            await db.execute(
              "UPDATE line_shop_mail SET state='cancelled' WHERE id=?",
              [mail.id]
            );
            continue;
          }
        }
        const sent = await transport.sendMail({
          from: process.env.EMAIL_FROM || "ROKA IZUMI <info@rokaizumi-tw.jp>",
          to: mail.recipient,
          subject: mail.subject,
          text: mail.body,
          messageId: `<line-shop-${mail.id}@rokaizumi-tw.jp>`,
        });
        if (!sent.accepted?.length) throw new Error("No accepted recipient");
        await db.execute(
          "UPDATE line_shop_mail SET state='sent',message_id=? WHERE id=?",
          [sent.messageId, mail.id]
        );
      } catch {
        // Timeout may happen after acceptance. Do not automatically send a duplicate.
        await db.execute(
          "UPDATE line_shop_mail SET state='review' WHERE id=?",
          [mail.id]
        );
      }
    }
    transport.close();
  } catch {
    console.error("LINE shop notification queue unavailable");
  } finally {
    draining = false;
  }
}
function customerInput(value: any) {
  const text = (s: unknown, max: number) =>
    typeof s === "string" && s.trim().length > 0 && s.trim().length <= max
      ? s.trim()
      : null;
  const customer = {
    name: text(value?.name, 100),
    email: text(value?.email, 320),
    phone: text(value?.phone, 40),
    address: text(value?.address, 500),
    postalCode: text(value?.postalCode, 6),
  };
  if (
    !customer.name ||
    !customer.email ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email) ||
    !customer.phone ||
    !/^[+\d ()-]{8,40}$/.test(customer.phone) ||
    !customer.address ||
    !customer.postalCode ||
    !/^\d{3}(\d{2,3})?$/.test(customer.postalCode)
  )
    throw new ShopInputError(
      "請完整填寫台灣收件姓名、Email、電話、地址與郵遞區號"
    );
  return customer;
}
function merchantCustomerDetails(customer: any) {
  return `收件姓名：${customer.name}\n聯絡Email：${customer.email}\n電話：${customer.phone}\n郵遞區號：${customer.postalCode}\n收件地址：${customer.address}`;
}
function summary(order: RowDataPacket) {
  return {
    id: order.id,
    status: order.status,
    mode: order.mode,
    items: parsed(order.items_json),
    subtotalTwd: order.subtotal,
    shippingTwd: order.shipping,
    totalTwd: order.shipping === null ? null : order.subtotal + order.shipping,
    checkoutUrl: order.status === "pending" ? order.checkout_url : null,
  };
}
function handled(fn: (req: Request, res: Response) => Promise<any>) {
  return async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      await fn(req, res);
    } catch (e) {
      res.status(e instanceof ShopInputError ? 400 : 503).json({
        error:
          e instanceof ShopInputError
            ? e.message
            : "服務暫時無法使用，請稍後再試",
      });
    }
  };
}
router.use((_req, res, next) => {
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});
router.get("/config", (_req, res) =>
  res.json({
    enabled: configured(),
    mode: live() ? "live" : "test",
    termsVersion: TERMS_VERSION,
  })
);
// 商品清單：公開唯讀，給瀏覽器快取（max-age=60 + stale-while-revalidate），
// 並用「內容雜湊」當 ETag。ETag 每次都由當下查到的目錄現算，所以後台
// 改價／改庫存／換圖、開機資料修正、訂單扣庫存——任何一處變動，下一次
// 驗證就會拿到新 ETag，不需要另外做快取失效；內容沒變時瀏覽器送
// If-None-Match 就能換回 304，不必重抓整包 JSON。刻意不在伺服器端留
// 目錄副本：後台的既有約定是「改完立即生效」，留副本會打破這個保證。
// 不走 handled()，因為它會把 Cache-Control 強制設成 no-store。
router.get("/products", async (req, res) => {
  res.setHeader(
    "Cache-Control",
    "public, max-age=60, stale-while-revalidate=300"
  );
  try {
    const body = JSON.stringify({
      products: await catalog(await database()),
    });
    const etag = `"${hash(body)}"`;
    res.setHeader("ETag", etag);
    if (req.headers["if-none-match"] === etag) {
      res.status(304).end();
      return;
    }
    res.type("application/json").send(body);
  } catch {
    res.setHeader("Cache-Control", "no-store");
    res.status(503).json({ error: "服務暫時無法使用，請稍後再試" });
  }
});
// 後台上傳的商品圖。公開可讀（前台 <img> 要用），檔名是內容雜湊，
// 同一張圖永遠是同一個網址，所以可以永久快取。
router.get("/img/:file", async (req, res) => {
  const file = String(req.params.file);
  const id = file.replace(/\.[a-z]+$/, "");
  if (!/^[0-9a-f]{64}$/.test(id)) {
    res.status(404).type("text/plain").send("Not found");
    return;
  }
  try {
    const db = await database();
    const [rows] = await db.query<RowDataPacket[]>(
      "SELECT mime, bytes FROM line_shop_images WHERE id=?",
      [id]
    );
    const row = rows[0];
    if (!row) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    res.setHeader("Content-Type", String(row.mime));
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(row.bytes);
  } catch {
    res.status(503).type("text/plain").send("Service unavailable");
  }
});
router.use((req, res, next) => {
  if (req.method === "GET") return next();
  let submitted = "";
  try {
    submitted = requestOrigin(req);
  } catch {
    submitted = "";
  }
  if (!shopOrigins().has(submitted))
    return res.status(403).json({ error: "請從商店頁面提交" });
  next();
});
router.post(
  "/orders",
  handled(async (req, res) => {
    if (!configured())
      return res.status(503).json({ error: "刷卡設定尚未完成，暫未開放下單" });
    if (
      req.body?.termsVersion !== TERMS_VERSION ||
      req.body?.consent !== true ||
      !/^[A-Za-z0-9_-]{16,64}$/.test(req.body?.idempotencyKey || "") ||
      !/^[a-f0-9]{64}$/.test(req.body?.token || "")
    )
      throw new ShopInputError("請重新整理並確認購物說明");
    const customer = customerInput(req.body.customer);
    const db = await database();
    const [existing] = await db.execute<RowDataPacket[]>(
      "SELECT * FROM line_shop_orders WHERE request_key=?",
      [req.body.idempotencyKey]
    );
    const products = existing[0]
      ? parsed<ShopItem[]>(existing[0].items_json).map(i => ({
          id: i.productId,
          name: i.name,
          price: i.unitPriceTwd,
          stock: i.quantity,
          catalog: "existing",
        }))
      : await catalog(db);
    const resolved = resolveShopItems(req.body.items, products);
    const fingerprint = hash(
      JSON.stringify({ resolved, customer, mode: live() ? "live" : "test" })
    );
    if (existing[0]) {
      if (
        existing[0].request_hash !== fingerprint ||
        existing[0].token_hash !== hash(req.body.token)
      )
        return res.status(409).json({ error: "提交識別碼已使用，請重新整理" });
      return res.json(await preparePayment(existing[0].id));
    }
    // Render appends the source address; use its last proxy entry only.
    const sourceIp = process.env.RENDER
      ? req.get("x-forwarded-for")?.split(",").at(-1)?.trim() || req.ip
      : req.ip;
    const bucket = hash(
      (process.env.JWT_SECRET || key()) +
        sourceIp +
        Math.floor(Date.now() / 900000)
    );
    await db.execute(
      "INSERT INTO line_shop_limits (bucket,hits,expires_at) VALUES (?,1,?) ON DUPLICATE KEY UPDATE hits=hits+1",
      [bucket, Date.now() + 900000]
    );
    const [limits] = await db.execute<RowDataPacket[]>(
      "SELECT hits FROM line_shop_limits WHERE bucket=?",
      [bucket]
    );
    if (limits[0].hits > 10)
      return res.status(429).json({ error: "提交次數過多，請稍後再試" });
    await db.execute("DELETE FROM line_shop_limits WHERE expires_at<?", [
      Date.now(),
    ]);
    const conn = await db.getConnection();
    const id = "RZ-" + randomUUID();
    const storeId = await primaryStoreId(db);
    try {
      await conn.beginTransaction();
      await conn.execute(
        "INSERT INTO line_shop_orders (id,request_key,request_hash,token_hash,items_json,customer_json,subtotal,mode,store_id) VALUES (?,?,?,?,?,?,?,?,?)",
        [
          id,
          req.body.idempotencyKey,
          fingerprint,
          hash(req.body.token),
          JSON.stringify(resolved.items),
          JSON.stringify(customer),
          resolved.subtotalTwd,
          live() ? "live" : "test",
          storeId,
        ]
      );
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
    res.status(201).json(await preparePayment(id));
  })
);
router.get(
  "/orders/:id",
  handled(async (req, res) => {
    const order = await orderById(await database(), String(req.params.id));
    if (
      !order ||
      typeof req.query.token !== "string" ||
      order.token_hash !== hash(req.query.token)
    )
      return res.status(404).json({ error: "找不到訂單" });
    res.json(summary(order));
  })
);
// ========== 商店登錄與後台登入 ==========

function storeText(
  value: unknown,
  max: number,
  label: string,
  required = true
) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    if (required) throw new ShopInputError(`請填寫${label}`);
    return "";
  }
  if (text.length > max) throw new ShopInputError(`${label}不得超過 ${max} 字`);
  return text;
}

function storeInput(body: any) {
  const name = storeText(body?.name, 120, "商店名稱");
  const contactName = storeText(body?.contactName, 100, "聯絡人");
  const phone = storeText(body?.phone, 40, "聯絡電話");
  if (!/^[+\d ()-]{8,40}$/.test(phone))
    throw new ShopInputError("請填寫有效的聯絡電話");
  const email = storeText(body?.email, 320, "聯絡 Email").toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new ShopInputError("請填寫有效的聯絡 Email");
  const lineId = storeText(body?.lineId, 100, "LINE ID", false);
  const address = storeText(body?.address, 500, "商店地址", false);
  const taxId = storeText(body?.taxId, 20, "統一編號", false);
  if (taxId && !/^\d{8}$/.test(taxId))
    throw new ShopInputError("統一編號為 8 位數字");
  return { name, contactName, phone, email, lineId, address, taxId };
}

function storeView(row: RowDataPacket) {
  return {
    id: row.id,
    name: row.name,
    contactName: row.contact_name,
    phone: row.phone,
    email: row.email,
    lineId: row.line_id,
    address: row.address,
    taxId: row.tax_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function storeByOwner(db: Pool | PoolConnection, ownerId: number) {
  const [rows] = await db.execute<RowDataPacket[]>(
    "SELECT * FROM line_shop_stores WHERE owner_user_id=?",
    [ownerId]
  );
  return rows[0] || null;
}

/** 目前商店後台預設服務的商店：最早成立且啟用中的一間。 */
async function primaryStoreId(db: Pool | PoolConnection) {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT id FROM line_shop_stores WHERE status='active' ORDER BY created_at,id LIMIT 1"
  );
  return rows[0]?.id ? String(rows[0].id) : null;
}

async function shopUser(req: Request) {
  try {
    return await sdk.authenticateRequest(req);
  } catch {
    return null;
  }
}

async function setShopSession(
  req: Request,
  res: Response,
  openId: string,
  name: string
) {
  const token = await sdk.createSessionToken(openId, {
    name: name || "",
    expiresInMs: ONE_YEAR_MS,
  });
  res.cookie(COOKIE_NAME, token, {
    ...getSessionCookieOptions(req),
    maxAge: ONE_YEAR_MS,
  });
}

/** 後台登入/註冊的嘗試次數限制，避免被用來暴力猜密碼。 */
async function allowAuthAttempt(
  db: Pool,
  req: Request,
  action: string,
  max: number
) {
  const sourceIp = process.env.RENDER
    ? req.get("x-forwarded-for")?.split(",").at(-1)?.trim() || req.ip
    : req.ip;
  const bucket = hash(
    (process.env.JWT_SECRET || key() || "line-shop") +
      action +
      sourceIp +
      Math.floor(Date.now() / 900000)
  );
  await db.execute(
    "INSERT INTO line_shop_limits (bucket,hits,expires_at) VALUES (?,1,?) ON DUPLICATE KEY UPDATE hits=hits+1",
    [bucket, Date.now() + 900000]
  );
  const [rows] = await db.execute<RowDataPacket[]>(
    "SELECT hits FROM line_shop_limits WHERE bucket=?",
    [bucket]
  );
  await db.execute("DELETE FROM line_shop_limits WHERE expires_at<?", [
    Date.now(),
  ]);
  return Number(rows[0]?.hits || 0) <= max;
}

async function ordersPayload(db: Pool, storeId?: string) {
  const params = storeId ? [storeId] : [];
  const [orders] = await db.query<RowDataPacket[]>(
    `SELECT o.*, f.status AS fulfillment_status, f.tracking_number, f.shipped_at FROM line_shop_orders o LEFT JOIN line_shop_fulfillment f ON f.order_id=o.id${
      storeId ? " WHERE o.store_id=?" : ""
    } ORDER BY o.created_at DESC LIMIT 100`,
    params
  );
  const [mail] = await db.query<RowDataPacket[]>(
    storeId
      ? "SELECT m.id,m.order_id,m.kind,m.state,m.created_at FROM line_shop_mail m INNER JOIN line_shop_orders o ON o.id=m.order_id WHERE o.store_id=? ORDER BY m.id DESC LIMIT 200"
      : "SELECT id,order_id,kind,state,created_at FROM line_shop_mail ORDER BY id DESC LIMIT 200",
    params
  );
  const payloadOrders = orders.map(o => ({
    ...summary(o),
    customer: parsed(o.customer_json),
    createdAt: o.created_at,
    weightGrams: o.weight_grams,
    fulfillmentStatus:
      o.status === "paid"
        ? o.fulfillment_status || "awaiting_preparation"
        : "unpaid",
    trackingNumber: o.tracking_number || "",
    shippedAt: o.shipped_at,
  }));
  // 後台訂單明細要帶唐吉訶德採買分店、日文名與商品圖（賣家專用欄位，
  // 前台訂單查詢不經過這裡）。商品列已不存在時 jp／image 留空字串，
  // 前端會自動不顯示日文名與縮圖。
  const hints = await orderItemHints(
    db,
    payloadOrders.flatMap(o => o.items as ShopItem[])
  );
  for (const o of payloadOrders)
    o.items = (o.items as ShopItem[]).map(i => ({
      ...i,
      flyerStores: donkiStoreHint(i.productId, hints.get(i.productId)) ?? "",
      jp: hints.get(i.productId)?.jp ?? "",
      image: hints.get(i.productId)?.image ?? "",
    }));
  return {
    orders: payloadOrders,
    mail,
  };
}

/** 出貨狀態更新。storeId 有值時，只能操作該商店自己的訂單。 */
async function applyFulfillment(
  req: Request,
  res: Response,
  storeId?: string
) {
  const status = req.body?.status;
  const tracking = req.body?.trackingNumber ?? "";
  if (
    !["preparing", "shipped"].includes(status) ||
    typeof tracking !== "string" ||
    tracking.length > 100 ||
    /[\r\n]/.test(tracking)
  )
    throw new ShopInputError("請選擇備貨中或已出貨，物流單號不得超過100字");
  const db = await database();
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const order = await orderById(conn, String(req.params.id), true);
    if (!order || (storeId && order.store_id !== storeId)) {
      await conn.rollback();
      return res.status(404).json({ error: "找不到訂單" });
    }
    if (order.status !== "paid") {
      await conn.rollback();
      return res.status(409).json({ error: "尚未確認付款，無法安排出貨" });
    }
    const [rows] = await conn.execute<RowDataPacket[]>(
      "SELECT * FROM line_shop_fulfillment WHERE order_id=?",
      [order.id]
    );
    const current = rows[0];
    if (current?.status === "shipped" && status !== "shipped") {
      await conn.rollback();
      return res.status(409).json({ error: "已出貨訂單不能改回備貨中" });
    }
    if (status === "shipped" && !current) {
      await conn.rollback();
      return res.status(409).json({ error: "請先將訂單設為備貨中" });
    }
    await conn.execute(
      "INSERT INTO line_shop_fulfillment (order_id,status,tracking_number,shipped_at) VALUES (?,?,?,IF(?='shipped',CURRENT_TIMESTAMP,NULL)) ON DUPLICATE KEY UPDATE status=VALUES(status),tracking_number=VALUES(tracking_number),shipped_at=IF(VALUES(status)='shipped',COALESCE(shipped_at,CURRENT_TIMESTAMP),NULL)",
      [order.id, status, tracking.trim(), status]
    );
    await conn.commit();
    res.json({
      id: order.id,
      fulfillmentStatus: status,
      trackingNumber: tracking.trim(),
    });
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

router.get(
  "/auth/me",
  handled(async (req, res) => {
    const user = await shopUser(req);
    if (!user) return res.json({ user: null, store: null });
    const db = await database();
    const store = await storeByOwner(db, user.id);
    res.json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
      store: store ? storeView(store) : null,
    });
  })
);

router.post(
  "/auth/register",
  handled(async (req, res) => {
    const db = await database();
    if (!(await allowAuthAttempt(db, req, "register", 10)))
      return res.status(429).json({ error: "註冊次數過多，請稍後再試" });
    const email = String(req.body?.email ?? "")
      .trim()
      .toLowerCase();
    const password = String(req.body?.password ?? "");
    const name = String(req.body?.name ?? "")
      .trim()
      .slice(0, 100);
    if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new ShopInputError("請填寫有效的 Email");
    if (password.length < 8 || password.length > 100)
      throw new ShopInputError("密碼至少 8 個字");
    const [existing] = await db.execute<RowDataPacket[]>(
      "SELECT id FROM users WHERE email=? LIMIT 1",
      [email]
    );
    if (existing.length)
      return res.status(409).json({ error: "此 Email 已註冊，請直接登入" });
    const openId = "local:" + randomBytes(12).toString("hex");
    const [created] = await db.execute<mysql.ResultSetHeader>(
      "INSERT INTO users (openId,name,email,loginMethod,role,passwordHash) VALUES (?,?,?,?,?,?)",
      [openId, name || null, email, "local", "user", hashPassword(password)]
    );
    await setShopSession(req, res, openId, name);
    res.status(201).json({
      ok: true,
      user: { id: created.insertId, name: name || null, email, role: "user" },
      store: null,
    });
  })
);

router.post(
  "/auth/login",
  handled(async (req, res) => {
    const db = await database();
    if (!(await allowAuthAttempt(db, req, "login", 10)))
      return res.status(429).json({ error: "登入次數過多，請 15 分鐘後再試" });
    const email = String(req.body?.email ?? "")
      .trim()
      .toLowerCase();
    const password = String(req.body?.password ?? "");
    if (!email || !password) throw new ShopInputError("請輸入 Email 與密碼");
    const [rows] = await db.execute<RowDataPacket[]>(
      "SELECT id,openId,name,email,role,passwordHash FROM users WHERE email=? LIMIT 1",
      [email]
    );
    const user = rows[0];
    if (!user || !verifyPassword(password, user.passwordHash))
      return res.status(401).json({ error: "Email 或密碼錯誤" });
    await db.execute(
      "UPDATE users SET lastSignedIn=CURRENT_TIMESTAMP WHERE id=?",
      [user.id]
    );
    await setShopSession(req, res, user.openId, user.name || "");
    const store = await storeByOwner(db, user.id);
    res.json({
      ok: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
      store: store ? storeView(store) : null,
    });
  })
);

router.post(
  "/auth/logout",
  handled(async (req, res) => {
    res.clearCookie(COOKIE_NAME, getSessionCookieOptions(req));
    res.json({ ok: true });
  })
);

router.get(
  "/store",
  handled(async (req, res) => {
    const user = await shopUser(req);
    if (!user) return res.status(401).json({ error: "請先登入" });
    const db = await database();
    const store = await storeByOwner(db, user.id);
    res.json({ store: store ? storeView(store) : null });
  })
);

router.post(
  "/store",
  handled(async (req, res) => {
    const user = await shopUser(req);
    if (!user) return res.status(401).json({ error: "請先登入" });
    const input = storeInput(req.body);
    const db = await database();
    if (await storeByOwner(db, user.id))
      return res
        .status(409)
        .json({ error: "此帳號已登錄商店，請直接編輯商店資料" });
    // 一般帳號登錄的商店需由管理員審核；管理員自己登錄則直接啟用。
    const status = user.role === "admin" ? "active" : "pending";
    const [counts] = await db.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM line_shop_stores WHERE status='active'"
    );
    const firstActive = status === "active" && Number(counts[0]?.n || 0) === 0;
    const id = "ST-" + randomUUID();
    await db.execute(
      "INSERT INTO line_shop_stores (id,owner_user_id,name,contact_name,phone,email,line_id,address,tax_id,status) VALUES (?,?,?,?,?,?,?,?,?,?)",
      [
        id,
        user.id,
        input.name,
        input.contactName,
        input.phone,
        input.email,
        input.lineId,
        input.address,
        input.taxId,
        status,
      ]
    );
    // 第一間啟用中的商店成立時，把先前沒有歸屬的訂單接過來，避免舊訂單消失。
    if (firstActive)
      await db.execute(
        "UPDATE line_shop_orders SET store_id=? WHERE store_id IS NULL",
        [id]
      );
    const [rows] = await db.execute<RowDataPacket[]>(
      "SELECT * FROM line_shop_stores WHERE id=?",
      [id]
    );
    res.status(201).json({ store: storeView(rows[0]) });
  })
);

router.put(
  "/store",
  handled(async (req, res) => {
    const user = await shopUser(req);
    if (!user) return res.status(401).json({ error: "請先登入" });
    const input = storeInput(req.body);
    const db = await database();
    const store = await storeByOwner(db, user.id);
    if (!store) return res.status(404).json({ error: "尚未登錄商店" });
    await db.execute(
      "UPDATE line_shop_stores SET name=?,contact_name=?,phone=?,email=?,line_id=?,address=?,tax_id=? WHERE id=?",
      [
        input.name,
        input.contactName,
        input.phone,
        input.email,
        input.lineId,
        input.address,
        input.taxId,
        store.id,
      ]
    );
    const [rows] = await db.execute<RowDataPacket[]>(
      "SELECT * FROM line_shop_stores WHERE id=?",
      [store.id]
    );
    res.json({ store: storeView(rows[0]) });
  })
);

router.get(
  "/store/orders",
  handled(async (req, res) => {
    const user = await shopUser(req);
    if (!user) return res.status(401).json({ error: "請先登入" });
    const db = await database();
    const store = await storeByOwner(db, user.id);
    if (!store) return res.status(403).json({ error: "請先登錄商店" });
    if (store.status !== "active")
      return res.status(403).json({ error: "商店仍在審核中，請稍後再試" });
    res.json(await ordersPayload(db, store.id));
  })
);

router.post(
  "/store/orders/:id/fulfillment",
  handled(async (req, res) => {
    const user = await shopUser(req);
    if (!user) return res.status(401).json({ error: "請先登入" });
    const db = await database();
    const store = await storeByOwner(db, user.id);
    if (!store) return res.status(403).json({ error: "請先登錄商店" });
    if (store.status !== "active")
      return res.status(403).json({ error: "商店仍在審核中，請稍後再試" });
    return applyFulfillment(req, res, store.id);
  })
);

router.post(
  "/store/orders/:id/quote",
  handled(async (req, res) => {
    const user = await shopUser(req);
    if (!user) return res.status(401).json({ error: "請先登入" });
    const db = await database();
    const store = await storeByOwner(db, user.id);
    if (!store) return res.status(403).json({ error: "請先登錄商店" });
    if (store.status !== "active")
      return res.status(403).json({ error: "商店仍在審核中，請稍後再試" });
    if (!configured())
      return res.status(503).json({ error: "Stripe 設定尚未完成" });
    if (
      req.body?.supplyConfirmed !== true ||
      req.body?.shippingAllowedConfirmed !== true
    )
      throw new ShopInputError("請先確認供貨與寄送條件");
    res.json(
      await preparePayment(
        String(req.params.id),
        req.body.packedWeightGrams,
        store.id
      )
    );
  })
);

router.use("/admin", async (req, res, next) => {
  try {
    const user = await sdk.authenticateRequest(req);
    if (user.role === "admin") return next();
  } catch {}
  res.status(401).json({ error: "請先以管理員帳號登入" });
});

// 商品上架管理。價格與庫存改資料庫，商店頁直接讀同一份資料，改完立即生效。
router.post(
  "/admin/products",
  handled(async (req, res) => {
    const body = req.body ?? {};
    const editable = [
      "id",
      "catalog",
      "price",
      "stock",
      "freeShipping",
      ...CONTENT_FIELDS,
    ];
    const keys = Object.keys(body);
    if (!keys.length || keys.some(k => !editable.includes(k)))
      throw new ShopInputError(
        "只能指定商品編號、分類、價格、庫存與商品內容"
      );
    const product = await createShopProduct({
      id: body.id,
      name: body.name,
      desc: body.desc,
      spec: body.spec,
      jp: body.jp,
      tag: body.tag,
      image: body.image,
      catalog: body.catalog,
      price: body.price,
      stock: body.stock,
      freeShipping: body.freeShipping,
    });
    res.status(201).json({
      ...product,
      active: true,
      overridden: [],
      blocked: false,
    });
  })
);

router.get(
  "/admin/products",
  handled(async (_req, res) => {
    const db = await database();
    const [rows] = await db.query<RowDataPacket[]>(
      "SELECT id,data_json,stock,active,admin_json FROM line_shop_products ORDER BY id"
    );
    res.json({
      products: rows.map(r => {
        const stored = parsed<ShopProduct>(r.data_json);
        const admin: ProductContent = r.admin_json
          ? parsed<ProductContent>(r.admin_json)
          : {};
        const product: ShopProduct = { ...stored, ...admin };
        return {
          id: r.id,
          name: product.name,
          jp: typeof product.jp === "string" ? product.jp : "",
          spec: typeof product.spec === "string" ? product.spec : "",
          tag: typeof product.tag === "string" ? product.tag : "",
          desc:
            admin.desc ??
            customerDescriptions.get(product.id) ??
            (typeof product.desc === "string" ? product.desc : ""),
          catalog: product.catalog,
          price: product.price,
          stock: Number(r.stock),
          active: Boolean(r.active),
          image: typeof product.image === "string" ? product.image : "",
          freeShipping: product.freeShipping === true,
          // 傳單特價商品的來源與期限只存在 data_json（前台 catalog() 不送出），
          // 後台列表要看得到，老闆才知道去哪家店買、特價到哪天。
          flyerSource:
            typeof product.flyerSource === "string" ? product.flyerSource : "",
          flyerStores:
            typeof product.flyerStores === "string" ? product.flyerStores : "",
          flyerPriceJPY:
            typeof product.flyerPriceJPY === "number"
              ? product.flyerPriceJPY
              : null,
          saleEnd: typeof product.saleEnd === "string" ? product.saleEnd : "",
          overridden: Object.keys(admin),
          // 封存名單寫在程式碼裡（法規或供貨問題），不可用介面重新上架。
          blocked: excluded.has(r.id),
        };
      }),
    });
  })
);

router.patch(
  "/admin/products/:id",
  handled(async (req, res) => {
    const body = req.body ?? {};
    const keys = Object.keys(body);
    const editable = [
      "active",
      "price",
      "stock",
      "freeShipping",
      ...CONTENT_FIELDS,
    ];
    if (!keys.length || keys.some(k => !editable.includes(k)))
      throw new ShopInputError("只能修改上架狀態、價格、庫存與商品內容");

    const id = String(req.params.id);
    const db = await database();
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.execute<RowDataPacket[]>(
        "SELECT id,data_json,stock,active,admin_json FROM line_shop_products WHERE id=? FOR UPDATE",
        [id]
      );
      const row = rows[0];
      if (!row) {
        await conn.rollback();
        return res.status(404).json({ error: "找不到商品" });
      }
      const stored = parsed<ShopProduct>(row.data_json);
      const admin: ProductContent = row.admin_json
        ? parsed<ProductContent>(row.admin_json)
        : {};

      const active = body.active === undefined ? Boolean(row.active) : body.active;
      if (typeof active !== "boolean")
        throw new ShopInputError("上架狀態格式不正確");
      if (active && excluded.has(id))
        throw new ShopInputError("此商品已封存，不可上架");
      const price = body.price === undefined ? stored.price : body.price;
      if (
        !Number.isSafeInteger(price) ||
        price < 1 ||
        price > MAX_PRODUCT_PRICE_TWD
      )
        throw new ShopInputError(
          `價格需為 1–${MAX_PRODUCT_PRICE_TWD} 的整數`
        );
      const stock = body.stock === undefined ? Number(row.stock) : body.stock;
      if (
        !Number.isSafeInteger(stock) ||
        stock < 0 ||
        stock > MAX_PRODUCT_STOCK
      )
        throw new ShopInputError(`庫存需為 0–${MAX_PRODUCT_STOCK} 的整數`);

      if ("freeShipping" in body) {
        if (typeof body.freeShipping !== "boolean")
          throw new ShopInputError("免運設定格式不正確");
        // 與目錄檔一致時不留下覆寫，之後改目錄檔還能生效。
        if (body.freeShipping === (stored.freeShipping === true))
          delete admin.freeShipping;
        else admin.freeShipping = body.freeShipping;
      }

      // 留空代表還原成目錄檔的原始值，所以是把覆寫刪掉而不是存空字串。
      for (const field of CONTENT_FIELDS) {
        if (!(field in body)) continue;
        const text = contentText(field, body[field]);
        if (text) admin[field] = text;
        else delete admin[field];
      }

      await conn.execute(
        "UPDATE line_shop_products SET data_json=?, stock=?, active=?, admin_json=? WHERE id=?",
        [
          JSON.stringify({ ...stored, price }),
          stock,
          active,
          Object.keys(admin).length ? JSON.stringify(admin) : null,
          id,
        ]
      );
      await conn.commit();
      const product: ShopProduct = { ...stored, ...admin, price };
      res.json({
        id,
        name: product.name,
        spec: typeof product.spec === "string" ? product.spec : "",
        jp: typeof product.jp === "string" ? product.jp : "",
        tag: typeof product.tag === "string" ? product.tag : "",
        desc:
          admin.desc ??
          customerDescriptions.get(id) ??
          (typeof product.desc === "string" ? product.desc : ""),
        image: typeof product.image === "string" ? product.image : "",
        price,
        stock,
        active,
        freeShipping: product.freeShipping === true,
        overridden: Object.keys(admin),
      });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  })
);

// 刪除商品。只給「建錯了要收回」用；正常下架請改 active=false，
// 這樣已成立的訂單與歷史都還查得到商品資料。
router.delete(
  "/admin/products/:id",
  handled(async (req, res) => {
    const id = String(req.params.id);
    const db = await database();
    const [result] = await db.query<ResultSetHeader>(
      "DELETE FROM line_shop_products WHERE id=?",
      [id]
    );
    if (!result.affectedRows) {
      res.status(404).json({ error: "找不到商品" });
      return;
    }
    res.json({ id, deleted: true });
  })
);

router.post(
  "/admin/products/:id/image",
  handled(async (req, res) => {
    const data = req.body?.data;
    const match =
      typeof data === "string"
        ? /^data:([a-z/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(data)
        : null;
    if (!match) throw new ShopInputError("請選擇 JPG、PNG、WebP 或 GIF 圖片");
    const bytes = Buffer.from(match[2], "base64");
    const { id, mime, url } = shopImage(bytes);
    const productId = String(req.params.id);
    const db = await database();
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.execute<RowDataPacket[]>(
        "SELECT id,admin_json FROM line_shop_products WHERE id=? FOR UPDATE",
        [productId]
      );
      const row = rows[0];
      if (!row) {
        await conn.rollback();
        return res.status(404).json({ error: "找不到商品" });
      }
      // 內容雜湊當主鍵，重複上傳同一張圖不會長出第二份。
      await conn.execute(
        "INSERT IGNORE INTO line_shop_images (id,mime,bytes) VALUES (?,?,?)",
        [id, mime, bytes]
      );
      const admin: ProductContent = row.admin_json
        ? parsed<ProductContent>(row.admin_json)
        : {};
      admin.image = url;
      await conn.execute(
        "UPDATE line_shop_products SET admin_json=? WHERE id=?",
        [JSON.stringify(admin), productId]
      );
      await conn.commit();
      res.json({ id: productId, image: url });
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
  })
);

router.get(
  "/admin/orders",
  handled(async (_req, res) => {
    res.json(await ordersPayload(await database()));
  })
);
router.get(
  "/admin/stores",
  handled(async (_req, res) => {
    const db = await database();
    const [rows] = await db.query<RowDataPacket[]>(
      "SELECT s.*, u.email AS owner_email FROM line_shop_stores s LEFT JOIN users u ON u.id=s.owner_user_id ORDER BY s.created_at"
    );
    res.json({
      stores: rows.map(row => ({
        ...storeView(row),
        ownerEmail: row.owner_email,
      })),
    });
  })
);
router.post(
  "/admin/stores/:id/status",
  handled(async (req, res) => {
    const status = req.body?.status;
    if (!["active", "suspended"].includes(status))
      throw new ShopInputError("請選擇啟用或停用");
    const db = await database();
    const [rows] = await db.execute<RowDataPacket[]>(
      "SELECT * FROM line_shop_stores WHERE id=?",
      [String(req.params.id)]
    );
    const store = rows[0];
    if (!store) return res.status(404).json({ error: "找不到商店" });
    await db.execute("UPDATE line_shop_stores SET status=? WHERE id=?", [
      status,
      store.id,
    ]);
    if (status === "active" && store.status !== "active") {
      const [active] = await db.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM line_shop_stores WHERE status='active' AND id<>?",
        [store.id]
      );
      if (Number(active[0]?.n || 0) === 0)
        await db.execute(
          "UPDATE line_shop_orders SET store_id=? WHERE store_id IS NULL",
          [store.id]
        );
    }
    res.json({ store: { ...storeView(store), status } });
  })
);
router.post(
  "/admin/orders/:id/fulfillment",
  handled(async (req, res) => applyFulfillment(req, res))
);
async function preparePayment(
  id: string,
  packedWeightGrams?: unknown,
  storeId?: string
) {
  let quote: {
    shippingTwd: number;
    emsJpy: number | null;
    packedWeightGrams: number | null;
  };
  const db = await database();
  const conn = await db.getConnection();
  let order: RowDataPacket;
  try {
    await conn.beginTransaction();
    order = (await orderById(conn, id, true))!;
    if (
      !order ||
      order.mode !== (live() ? "live" : "test") ||
      (storeId && order.store_id !== storeId)
    )
      throw new ShopInputError("找不到相同模式的訂單");
    if (
      ["pending", "paid", "expired"].includes(order.status) &&
      order.session_id
    ) {
      await conn.commit();
      return summary(order);
    }
    const orderItems = parsed<ShopItem[]>(order.items_json);
    const shippingSubtotalTwd = orderItems.reduce(
      (n, item) => n + (item.freeShipping ? 0 : item.unitPriceTwd * item.quantity),
      0
    );
    quote =
      packedWeightGrams === undefined
        ? {
            shippingTwd: shippingSubtotalTwd > 0 ? orderShippingTwd(shippingSubtotalTwd) : 0,
            emsJpy: order.ems_jpy ?? null,
            packedWeightGrams: order.weight_grams ?? null,
          }
        : shippingQuote(packedWeightGrams, shippingSubtotalTwd || 1);
    if (order.status !== "awaiting_quote" && order.status !== "quoting")
      throw new ShopInputError("此訂單不能再次建立付款");
    if (
      order.status === "quoting" &&
      order.weight_grams !== quote.packedWeightGrams
    )
      throw new ShopInputError("此訂單已保留原報價，請沿用原重量重試");
    if (!order.reserved) {
      for (const item of parsed<ShopItem[]>(order.items_json).sort((a, b) =>
        a.productId.localeCompare(b.productId)
      )) {
        const [r] = await conn.execute<mysql.ResultSetHeader>(
          "UPDATE line_shop_products SET stock=stock-? WHERE id=? AND active=TRUE AND stock>=?",
          [item.quantity, item.productId, item.quantity]
        );
        if (!r.affectedRows) throw new ShopInputError(`${item.name} 庫存不足`);
      }
    }
    await conn.execute(
      "UPDATE line_shop_orders SET shipping=?,ems_jpy=?,weight_grams=?,reserved=TRUE,status='quoting' WHERE id=?",
      [quote.shippingTwd, quote.emsJpy, quote.packedWeightGrams, order.id]
    );
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
  // A timeout retains the same order and idempotency key. Retry the identical quote.
  const stripe = new Stripe(key());
  const customer = parsed<any>(order!.customer_json);
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      payment_method_types: ["card"],
      locale: "zh-TW",
      customer_email: customer.email,
      client_reference_id: order!.id,
      metadata: { line_shop_order: order!.id },
      line_items: [
        ...parsed<ShopItem[]>(order!.items_json).map(i => ({
          price_data: {
            currency: "twd",
            unit_amount: i.unitPriceTwd * 100,
            product_data: { name: i.name },
          },
          quantity: i.quantity,
        })),
        ...(quote.shippingTwd > 0 ? [{
          price_data: {
            currency: "twd" as const,
            unit_amount: quote.shippingTwd * 100,
            product_data: { name: "EMS 運費（一般商品運費規則）" },
          },
          quantity: 1,
        }] : []),
      ],
      success_url: `${origin()}/line-shop/payment-result.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin()}/line-shop/payment-result.html?cancelled=1`,
      custom_text: {
        submit: {
          message:
            "下單後七個工作天內從日本寄出。商品滿NT$2,000運費NT$220，滿NT$5,000免運。",
        },
      },
    },
    { idempotencyKey: "line-shop-" + order!.id }
  );
  if (!session.url || session.livemode !== live())
    throw new Error("Unexpected Stripe session");
  await db.execute(
    "UPDATE line_shop_orders SET session_id=?,checkout_url=?,status='pending' WHERE id=? AND status='quoting'",
    [session.id, session.url, order!.id]
  );
  if (live()) {
    await enqueue(
      db,
      order!.id,
      "payment_ready",
      customer.email,
      `ROKA IZUMI｜請付款 ${order!.id}`,
      `訂單：${order!.id}\n商品小計：NT$${order!.subtotal}\n運費：NT${quote.shippingTwd}（商品免運則不另收；一般商品滿NT$2,000運費NT$220，滿NT$5,000免運）\n總額：NT$${order!.subtotal + quote.shippingTwd}\nStripe 安全付款（24小時內有效）：${session.url}\n下單後七個工作天內從日本寄出。`
    );
    const requestItems = parsed<ShopItem[]>(order!.items_json);
    await enqueue(
      db,
      order!.id,
      "request_merchant",
      process.env.LINE_SHOP_NOTIFY_EMAIL || "rokaizumi@gmail.com",
      `ROKA IZUMI｜新訂單待付款 ${order!.id}`,
      `訂單：${order!.id}\n尚未付款\n商品小計：NT$${order!.subtotal}\n運費：NT$${quote.shippingTwd}\n總額：NT$${order!.subtotal + quote.shippingTwd}\n${merchantItemLines(
        requestItems,
        await orderItemHints(db, requestItems)
      )}\n\n${merchantCustomerDetails(customer)}\n付款完成後會另寄通知。`
    );
  }
  void drainShopMail();
  return summary((await orderById(db, order!.id))!);
}

router.post(
  "/admin/orders/:id/quote",
  handled(async (req, res) => {
    if (!configured())
      return res.status(503).json({ error: "Stripe 設定尚未完成" });
    if (
      req.body?.supplyConfirmed !== true ||
      req.body?.shippingAllowedConfirmed !== true
    )
      throw new ShopInputError("請先確認供貨與寄送條件");
    res.json(
      await preparePayment(String(req.params.id), req.body.packedWeightGrams)
    );
  })
);
router.get(
  "/session/:id",
  handled(async (req, res) => {
    const [orders] = await (
      await database()
    ).execute<RowDataPacket[]>(
      "SELECT id,status,subtotal,shipping,mode FROM line_shop_orders WHERE session_id=?",
      [req.params.id]
    );
    if (!orders[0])
      return res.status(404).json({ error: "付款結果仍在確認中" });
    const o = orders[0];
    res.json({
      id: o.id,
      status: o.status,
      totalTwd: o.subtotal + Number(o.shipping),
      mode: o.mode,
    });
  })
);
export async function lineShopWebhook(req: Request, res: Response) {
  if (!key() || !process.env.LINE_SHOP_STRIPE_WEBHOOK_SECRET)
    return res.status(503).json({ error: "Webhook not configured" });
  let event: Stripe.Event;
  try {
    event = new Stripe(key()).webhooks.constructEvent(
      req.body,
      req.get("stripe-signature") || "",
      process.env.LINE_SHOP_STRIPE_WEBHOOK_SECRET
    );
  } catch {
    return res.status(400).json({ error: "Invalid signature" });
  }
  if (event.livemode !== live())
    return res.status(400).json({ error: "Wrong payment mode" });
  if (
    ![
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
      "checkout.session.expired",
    ].includes(event.type)
  )
    return res.json({ received: true });
  const session = event.data.object as Stripe.Checkout.Session;
  if (session.metadata?.candleOrderId) {
    try {
      if (
        event.type !== "checkout.session.expired" &&
        session.payment_status === "paid"
      )
        await markCandleOrderPaidByStripeSessionId(session);
      return res.json({ received: true });
    } catch {
      console.error("Candle payment confirmation needs retry");
      return res
        .status(500)
        .json({ error: "Candle payment confirmation pending" });
    }
  }
  if (!session.metadata?.line_shop_order) return res.json({ received: true });
  let conn: PoolConnection | undefined;
  try {
    const db = await database();
    conn = await db.getConnection();
    await conn.beginTransaction();
    const order = await orderById(conn, session.metadata.line_shop_order, true);
    if (
      !order ||
      !["quoting", "pending", "paid", "expired"].includes(order.status)
    )
      throw new Error("Unknown order");
    if (order.session_id && order.session_id !== session.id)
      throw new Error("Session mismatch");
    if (event.type === "checkout.session.expired") {
      if (order.status !== "paid" && order.status !== "expired") {
        if (order.reserved)
          for (const i of parsed<ShopItem[]>(order.items_json))
            await conn.execute(
              "UPDATE line_shop_products SET stock=stock+? WHERE id=?",
              [i.quantity, i.productId]
            );
        await conn.execute(
          "UPDATE line_shop_orders SET status='expired',reserved=FALSE,session_id=? WHERE id=?",
          [session.id, order.id]
        );
      }
    } else if (session.payment_status === "paid") {
      if (
        !validPaidSession(session, order as any) ||
        order.status === "expired"
      )
        throw new Error("Payment amount or state mismatch");
      await conn.execute(
        "UPDATE line_shop_orders SET status='paid',session_id=?,payment_intent=? WHERE id=?",
        [
          session.id,
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : session.payment_intent?.id || null,
          order.id,
        ]
      );
      if (live()) {
        const customer = parsed<any>(order.customer_json);
        const paidItems = parsed<ShopItem[]>(order.items_json);
        const paidHeader = `訂單：${order.id}\n已付款 NT$${order.subtotal + order.shipping}（商品 NT$${order.subtotal}＋運費 NT${order.shipping}）`;
        const paidFooter = `下單後七個工作天內從日本寄出，送達時間另計。\n客服：info@rokaizumi-tw.jp`;
        // 客戶版：只有品名，保持乾淨。
        const text = `${paidHeader}\n${paidItems
          .map(i => `${i.name} × ${i.quantity}`)
          .join("\n")}\n${paidFooter}`;
        // 賣家版：另外組裝，明細帶商品編號，唐吉訶德商品再附採買分店。
        const merchantText = `${paidHeader}\n${merchantItemLines(
          paidItems,
          await orderItemHints(conn, paidItems)
        )}\n${paidFooter}`;
        await enqueue(
          conn,
          order.id,
          "paid_customer",
          customer.email,
          `ROKA IZUMI｜付款成功 ${order.id}`,
          text
        );
        await enqueue(
          conn,
          order.id,
          "paid_merchant",
          process.env.LINE_SHOP_NOTIFY_EMAIL || "rokaizumi@gmail.com",
          `ROKA IZUMI｜已付款・待備貨 ${order.id}`,
          merchantText +
            `\n\n${merchantCustomerDetails(customer)}\n請到管理頁安排出貨：${origin()}/line-shop/admin.html`
        );
      }
    }
    await conn.commit();
    res.json({ received: true });
    void drainShopMail();
  } catch {
    if (conn) await conn.rollback();
    console.error("LINE shop payment confirmation needs retry");
    res.status(500).json({ error: "Payment confirmation pending" });
  } finally {
    conn?.release();
  }
}
export function registerLineShop(app: express.Express) {
  app.post(
    "/api/line-shop/stripe/webhook",
    express.raw({ type: "application/json", limit: "1mb" }),
    lineShopWebhook
  );
}
export default router;
