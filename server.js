const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const root = __dirname;
const port = Number(process.env.PORT || 4173);
const dbPath = path.join(root, "shopverse.db");
const db = new DatabaseSync(dbPath);
const liveClients = new Map();

const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml; charset=utf-8",
  ".ico": "image/x-icon"
};

function now() {
  return new Date().toISOString();
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.pbkdf2Sync(password, salt, 120000, 64, "sha512").toString("hex");
  return { salt, hash };
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function initDatabase() {
  db.exec(`
    pragma foreign_keys = on;

    create table if not exists users (
      id integer primary key autoincrement,
      name text not null,
      email text not null unique,
      password_hash text not null,
      salt text not null,
      role text not null check (role in ('customer', 'shopkeeper')),
      created_at text not null
    );

    create table if not exists sessions (
      token_hash text primary key,
      user_id integer not null references users(id) on delete cascade,
      expires_at text not null,
      created_at text not null
    );

    create table if not exists stores (
      id integer primary key autoincrement,
      owner_id integer not null unique references users(id) on delete cascade,
      name text not null,
      address text not null,
      latitude real not null default 12.9716,
      longitude real not null default 77.5946,
      delivery_radius_km real not null default 3.5,
      trust_score integer not null default 82,
      created_at text not null
    );

    create table if not exists categories (
      id integer primary key autoincrement,
      name text not null unique
    );

    create table if not exists products (
      id integer primary key autoincrement,
      store_id integer not null references stores(id) on delete cascade,
      category_id integer not null references categories(id),
      name text not null,
      description text not null default '',
      price real not null check (price >= 0),
      mrp real not null default 0,
      discount real not null default 0,
      specifications text not null default '',
      tags text not null default '',
      image_tag text not null default 'ITEM',
      active integer not null default 1 check (active in (0, 1)),
      created_at text not null,
      updated_at text not null
    );

    create table if not exists inventory (
      product_id integer primary key references products(id) on delete cascade,
      stock integer not null check (stock >= 0),
      low_stock_threshold integer not null default 5 check (low_stock_threshold >= 0),
      updated_at text not null
    );

    create table if not exists cart_items (
      id integer primary key autoincrement,
      customer_id integer not null references users(id) on delete cascade,
      product_id integer not null references products(id) on delete cascade,
      quantity integer not null check (quantity > 0),
      created_at text not null,
      updated_at text not null,
      unique(customer_id, product_id)
    );

    create table if not exists wishlist (
      customer_id integer not null references users(id) on delete cascade,
      product_id integer not null references products(id) on delete cascade,
      created_at text not null,
      primary key (customer_id, product_id)
    );

    create table if not exists orders (
      id integer primary key autoincrement,
      customer_id integer not null references users(id),
      store_id integer not null references stores(id),
      status text not null check (status in ('new', 'accepted', 'rejected', 'processing', 'packed', 'ready_for_pickup', 'out_for_delivery', 'delivered', 'cancelled')),
      subtotal real not null check (subtotal >= 0),
      delivery_charge real not null check (delivery_charge >= 0),
      tax real not null check (tax >= 0),
      grand_total real not null check (grand_total >= 0),
      created_at text not null,
      updated_at text not null
    );

    create table if not exists order_items (
      id integer primary key autoincrement,
      order_id integer not null references orders(id) on delete cascade,
      product_id integer not null references products(id),
      quantity integer not null check (quantity > 0),
      unit_price real not null check (unit_price >= 0)
    );

    create table if not exists reviews (
      id integer primary key autoincrement,
      customer_id integer not null references users(id) on delete cascade,
      product_id integer not null references products(id) on delete cascade,
      rating integer not null check (rating between 1 and 5),
      comment text not null default '',
      review_title text not null default '',
      review_text text not null default '',
      helpful_count integer not null default 0,
      reported_count integer not null default 0,
      created_at text not null,
      updated_at text not null
    );

    create table if not exists product_images (
      id integer primary key autoincrement,
      product_id integer not null references products(id) on delete cascade,
      image_url text not null,
      is_primary integer not null default 0 check (is_primary in (0, 1)),
      display_order integer not null default 0,
      uploaded_by integer not null references users(id) on delete cascade,
      created_at text not null
    );

    create table if not exists notifications (
      id integer primary key autoincrement,
      user_id integer not null references users(id) on delete cascade,
      title text not null,
      body text not null,
      read_at text,
      created_at text not null
    );
  `);

  ensureColumn("products", "discount", "real not null default 0");
  ensureColumn("products", "mrp", "real not null default 0");
  ensureColumn("products", "specifications", "text not null default ''");
  ensureColumn("products", "tags", "text not null default ''");
  ensureColumn("reviews", "review_title", "text not null default ''");
  ensureColumn("reviews", "review_text", "text not null default ''");
  ensureColumn("reviews", "helpful_count", "integer not null default 0");
  ensureColumn("reviews", "reported_count", "integer not null default 0");
  ensureColumn("reviews", "updated_at", "text not null default ''");
  db.prepare("update products set mrp = price where mrp = 0").run();

  const categories = [
    "Electronics",
    "Groceries",
    "Fashion",
    "Books",
    "Stationery",
    "Home Appliances",
    "Sports",
    "Beauty Products",
    "Mobile Accessories"
  ];
  const insertCategory = db.prepare("insert or ignore into categories (name) values (?)");
  categories.forEach((category) => insertCategory.run(category));

  const productCount = db.prepare("select count(*) as total from products").get().total;
  if (productCount > 0) {
    backfillProductPhotosAndDiscounts();
    seedMissingProductImages();
    return;
  }

  const seedPassword = hashPassword(crypto.randomBytes(24).toString("hex"));
  const owner = db
    .prepare("insert into users (name, email, password_hash, salt, role, created_at) values (?, ?, ?, ?, 'shopkeeper', ?)")
    .run("Marketplace Seed Merchant", `seed-${Date.now()}@shopverse.local`, seedPassword.hash, seedPassword.salt, now());
  const store = db
    .prepare("insert into stores (owner_id, name, address, trust_score, created_at) values (?, ?, ?, ?, ?)")
    .run(owner.lastInsertRowid, "ShopVerse Central Demo Store", "MG Road Local Market, Bengaluru", 91, now());

  const seededProducts = [
    ["Electronics", "Coding Laptop i5 16GB", "Reliable laptop for coding, college, and office work.", 48990, "LAP", 8],
    ["Electronics", "Wireless Keyboard", "Compact Bluetooth keyboard with long battery life.", 1199, "KEY", 18],
    ["Electronics", "Gaming Mouse 3200 DPI", "Responsive wired gaming mouse under Rs. 1000.", 899, "MSE", 24],
    ["Groceries", "Amul Taaza Milk 1L", "Fresh toned milk pouch.", 64, "MILK", 60],
    ["Groceries", "Sona Masoori Rice 1kg", "Daily-use rice with clean grains.", 78, "RICE", 50],
    ["Groceries", "Sunflower Cooking Oil 1L", "Refined sunflower oil for everyday cooking.", 178, "OIL", 22],
    ["Groceries", "Fresh Tomatoes 1kg", "Market-fresh tomatoes with dynamic pricing.", 42, "TOM", 30],
    ["Fashion", "Cotton T-Shirt", "Breathable regular-fit cotton tee.", 399, "TEE", 35],
    ["Fashion", "Canvas Sneakers", "Comfortable casual sneakers for daily wear.", 1299, "SHOE", 12],
    ["Books", "Atomic Habits Paperback", "Popular self-improvement book.", 420, "BOOK", 16],
    ["Books", "Class 10 Science Guide", "Exam-focused science reference guide.", 310, "GUIDE", 20],
    ["Stationery", "A4 Notebook Pack", "Five notebooks for school and office use.", 120, "A4", 45],
    ["Stationery", "Gel Pen Set", "Smooth writing assorted pen set.", 85, "PEN", 55],
    ["Home Appliances", "Electric Kettle 1.5L", "Fast-boil stainless steel kettle.", 899, "KTL", 14],
    ["Home Appliances", "LED Desk Lamp", "Adjustable lamp with three brightness modes.", 699, "LAMP", 19],
    ["Sports", "Yoga Mat 6mm", "Anti-slip exercise and yoga mat.", 549, "YOGA", 18],
    ["Sports", "Cricket Tennis Ball Pack", "Pack of six practice balls.", 180, "BALL", 40],
    ["Beauty Products", "Aloe Vera Face Wash", "Gentle face wash for daily skincare.", 145, "FACE", 25],
    ["Beauty Products", "Herbal Shampoo 180ml", "Mild herbal shampoo.", 165, "SHAM", 28],
    ["Mobile Accessories", "Type-C Fast Charger", "20W fast charger with cable.", 699, "USB", 22],
    ["Mobile Accessories", "Tempered Glass Guard", "Scratch-resistant mobile screen guard.", 149, "GLASS", 70],
    ["Mobile Accessories", "Wireless Earbuds", "Compact earbuds with charging case.", 1499, "BUDS", 11]
  ];

  const categoryId = db.prepare("select id from categories where name = ?");
  const insertProduct = db.prepare(`
    insert into products (store_id, category_id, name, description, price, mrp, discount, image_tag, active, created_at, updated_at)
    values (?, ?, ?, ?, ?, ?, 0, ?, 1, ?, ?)
  `);
  const insertInventory = db.prepare("insert into inventory (product_id, stock, low_stock_threshold, updated_at) values (?, ?, ?, ?)");

  seededProducts.forEach(([category, name, description, price, imageTag, stock]) => {
    const product = insertProduct.run(store.lastInsertRowid, categoryId.get(category).id, name, description, price, price, imageTag, now(), now());
    insertInventory.run(product.lastInsertRowid, stock, Math.min(8, Math.max(3, Math.floor(stock / 4))), now());
  });
  backfillProductPhotosAndDiscounts();
  seedMissingProductImages();
}

const productPhotoCatalog = [
  ["laptop", "https://images.unsplash.com/photo-1496181133206-80ce9b88a853?auto=format&fit=crop&w=900&q=80"],
  ["keyboard", "https://images.unsplash.com/photo-1587829741301-dc798b83add3?auto=format&fit=crop&w=900&q=80"],
  ["mouse", "https://images.unsplash.com/photo-1527814050087-3793815479db?auto=format&fit=crop&w=900&q=80"],
  ["milk", "https://images.unsplash.com/photo-1550583724-b2692b85b150?auto=format&fit=crop&w=900&q=80"],
  ["rice", "https://images.unsplash.com/photo-1586201375761-83865001e31c?auto=format&fit=crop&w=900&q=80"],
  ["oil", "https://images.unsplash.com/photo-1474979266404-7eaacbcd87c5?auto=format&fit=crop&w=900&q=80"],
  ["tomato", "https://images.unsplash.com/photo-1546470427-e26264be0b0d?auto=format&fit=crop&w=900&q=80"],
  ["t-shirt", "https://images.unsplash.com/photo-1521572163474-6864f9cf17ab?auto=format&fit=crop&w=900&q=80"],
  ["shirt", "https://images.unsplash.com/photo-1521572163474-6864f9cf17ab?auto=format&fit=crop&w=900&q=80"],
  ["sneaker", "https://images.unsplash.com/photo-1542291026-7eec264c27ff?auto=format&fit=crop&w=900&q=80"],
  ["shoe", "https://images.unsplash.com/photo-1542291026-7eec264c27ff?auto=format&fit=crop&w=900&q=80"],
  ["habits", "https://images.unsplash.com/photo-1544947950-fa07a98d237f?auto=format&fit=crop&w=900&q=80"],
  ["book", "https://images.unsplash.com/photo-1544947950-fa07a98d237f?auto=format&fit=crop&w=900&q=80"],
  ["guide", "https://images.unsplash.com/photo-1544947950-fa07a98d237f?auto=format&fit=crop&w=900&q=80"],
  ["notebook", "https://images.unsplash.com/photo-1517842645767-c639042777db?auto=format&fit=crop&w=900&q=80"],
  ["pen", "https://images.unsplash.com/photo-1585336261022-680e295ce3fe?auto=format&fit=crop&w=900&q=80"],
  ["kettle", "https://images.unsplash.com/photo-1571552879083-e93b6ea70d1d?auto=format&fit=crop&w=900&q=80"],
  ["lamp", "https://images.unsplash.com/photo-1507473885765-e6ed057f782c?auto=format&fit=crop&w=900&q=80"],
  ["yoga", "https://images.unsplash.com/photo-1592432678016-e910b452f9a2?auto=format&fit=crop&w=900&q=80"],
  ["cricket", "https://images.unsplash.com/photo-1531415074968-036ba1b575da?auto=format&fit=crop&w=900&q=80"],
  ["ball", "https://images.unsplash.com/photo-1531415074968-036ba1b575da?auto=format&fit=crop&w=900&q=80"],
  ["face", "https://images.unsplash.com/photo-1556228720-195a672e8a03?auto=format&fit=crop&w=900&q=80"],
  ["shampoo", "https://images.unsplash.com/photo-1535585209827-a15fcdbc4c2d?auto=format&fit=crop&w=900&q=80"],
  ["charger", "https://images.unsplash.com/photo-1583394838336-acd977736f90?auto=format&fit=crop&w=900&q=80"],
  ["type-c", "https://images.unsplash.com/photo-1583394838336-acd977736f90?auto=format&fit=crop&w=900&q=80"],
  ["glass", "https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=900&q=80"],
  ["earbud", "https://images.unsplash.com/photo-1606220945770-b5b6c2c55bf1?auto=format&fit=crop&w=900&q=80"]
];

const seedDiscountRates = {
  Electronics: 0.12,
  Groceries: 0.06,
  Fashion: 0.18,
  Books: 0.1,
  Stationery: 0.08,
  "Home Appliances": 0.14,
  Sports: 0.12,
  "Beauty Products": 0.15,
  "Mobile Accessories": 0.2
};

function photoUrlForProduct(name, category) {
  const lower = `${name} ${category}`.toLowerCase();
  const match = productPhotoCatalog.find(([keyword]) => lower.includes(keyword));
  return match ? match[1] : `https://source.unsplash.com/900x700/?${encodeURIComponent(photoQueryForProduct(name, category))}`;
}

function seedDiscountForProduct(category, mrp) {
  const rate = seedDiscountRates[category] || 0.1;
  return Math.min(Number(mrp), Math.round(Number(mrp) * rate));
}

function photoQueryForProduct(name, category) {
  const lower = `${name} ${category}`.toLowerCase();
  if (lower.includes("laptop")) return "laptop computer product";
  if (lower.includes("keyboard")) return "computer keyboard product";
  if (lower.includes("mouse")) return "gaming mouse product";
  if (lower.includes("milk")) return "milk carton grocery";
  if (lower.includes("rice")) return "rice bag grocery";
  if (lower.includes("oil")) return "cooking oil bottle";
  if (lower.includes("tomato")) return "fresh tomatoes grocery";
  if (lower.includes("t-shirt") || lower.includes("shirt")) return "cotton t shirt fashion";
  if (lower.includes("sneaker") || lower.includes("shoe")) return "canvas sneakers shoes";
  if (lower.includes("book") || lower.includes("habits") || lower.includes("guide")) return "paperback book";
  if (lower.includes("notebook")) return "notebook stationery";
  if (lower.includes("pen")) return "gel pens stationery";
  if (lower.includes("kettle")) return "electric kettle appliance";
  if (lower.includes("lamp")) return "desk lamp product";
  if (lower.includes("yoga")) return "yoga mat product";
  if (lower.includes("cricket") || lower.includes("bat") || lower.includes("ball")) return "cricket sports equipment";
  if (lower.includes("face") || lower.includes("shampoo") || lower.includes("beauty")) return "skincare product bottle";
  if (lower.includes("charger") || lower.includes("type-c")) return "phone charger cable";
  if (lower.includes("glass")) return "phone screen protector";
  if (lower.includes("earbud")) return "wireless earbuds product";
  if (lower.includes("watch")) return "wrist watch product";
  if (lower.includes("almond")) return "almonds grocery";
  return `${name} ${category} product`;
}

function backfillProductPhotosAndDiscounts() {
  const products = db
    .prepare(
      `select products.id, products.name, products.price, products.mrp, products.discount, categories.name as category, stores.owner_id as ownerId
       from products
       join categories on categories.id = products.category_id
       join stores on stores.id = products.store_id`
    )
    .all();
  const updateDiscount = db.prepare("update products set price = ?, mrp = ?, discount = ?, updated_at = ? where id = ?");
  const insertImage = db.prepare(
    "insert into product_images (product_id, image_url, is_primary, display_order, uploaded_by, created_at) values (?, ?, 1, 0, ?, ?)"
  );
  const updateImage = db.prepare("update product_images set image_url = ? where id = ?");
  const imageForProduct = db.prepare("select id, image_url as imageUrl from product_images where product_id = ? order by is_primary desc, display_order asc, id asc limit 1");

  products.forEach((product) => {
    const mrp = Number(product.mrp || product.price || 0);
    if (mrp > 0 && Number(product.discount || 0) <= 0) {
      const discount = seedDiscountForProduct(product.category, mrp);
      updateDiscount.run(Math.round((mrp - discount) * 100) / 100, mrp, discount, now(), product.id);
    }

    const photoUrl = photoUrlForProduct(product.name, product.category);
    const currentImage = imageForProduct.get(product.id);
    if (!currentImage) {
      insertImage.run(product.id, photoUrl, product.ownerId, now());
    } else if (String(currentImage.imageUrl || "").includes("source.unsplash.com")) {
      updateImage.run(photoUrl, currentImage.id);
    }
  });
}

function seedMissingProductImages() {
  const missing = db
    .prepare(
      `select products.id, products.name, categories.name as category, stores.owner_id as ownerId
       from products
       join categories on categories.id = products.category_id
       join stores on stores.id = products.store_id
       where not exists (select 1 from product_images where product_images.product_id = products.id)`
    )
    .all();
  const insert = db.prepare(
    "insert into product_images (product_id, image_url, is_primary, display_order, uploaded_by, created_at) values (?, ?, 1, 0, ?, ?)"
  );
  missing.forEach((product) => {
    insert.run(product.id, photoUrlForProduct(product.name, product.category), product.ownerId, now());
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 8_000_000) req.destroy();
    });
    req.on("end", () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(error);
      }
    });
  });
}

function getAuthUser(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return null;
  return db
    .prepare(
      `select users.* from sessions
       join users on users.id = sessions.user_id
       where sessions.token_hash = ? and sessions.expires_at > ?`
    )
    .get(tokenHash(token), now());
}

function requireAuth(req, res, role) {
  const user = getAuthUser(req);
  if (!user) {
    sendJson(res, 401, { error: "Authentication required." });
    return null;
  }
  if (role && user.role !== role) {
    sendJson(res, 403, { error: "You do not have permission for this action." });
    return null;
  }
  return user;
}

function ensureColumn(table, column, definition) {
  const exists = db.prepare(`pragma table_info(${table})`).all().some((item) => item.name === column);
  if (!exists) db.exec(`alter table ${table} add column ${column} ${definition}`);
}

function productRows(where = "", params = [], orderBy = "products.updated_at desc, products.id desc") {
  return db
    .prepare(
      `select products.id, products.name, products.description, products.price, products.mrp, products.discount,
              case when products.mrp > 0 and products.discount > 0 then round((products.discount / products.mrp) * 100) else 0 end as discountPercent,
              products.specifications, products.tags,
              products.image_tag as imageTag,
              products.active, products.store_id as storeId, stores.name as storeName, stores.address,
              stores.trust_score as shopRating, categories.name as category, inventory.stock, inventory.low_stock_threshold as lowStockThreshold,
              coalesce((select image_url from product_images where product_images.product_id = products.id order by is_primary desc, display_order asc, id asc limit 1), '') as imageUrl,
              coalesce((select avg(rating) from reviews where reviews.product_id = products.id), 0) as averageRating,
              coalesce((select count(*) from reviews where reviews.product_id = products.id), 0) as totalReviews,
              coalesce((select sum(order_items.quantity) from order_items where order_items.product_id = products.id), 0) as soldCount
       from products
       join inventory on inventory.product_id = products.id
       join stores on stores.id = products.store_id
       join categories on categories.id = products.category_id
       ${where}
       order by ${orderBy}`
    )
    .all(...params);
}

function radarForQuery(query) {
  const normalized = String(query || "").trim().toLowerCase();
  const words = normalized
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !["for", "the", "and", "near", "need", "want"].includes(word));
  const urgentWords = ["sos", "urgent", "emergency", "medicine", "insulin", "baby", "formula", "fever", "pain"];
  const urgent = urgentWords.some((word) => normalized.includes(word));
  const allProducts = productRows("where products.active = 1 and inventory.stock > 0");
  const matches = allProducts
    .map((product) => {
      const text = `${product.name} ${product.description} ${product.category} ${product.storeName}`.toLowerCase();
      const wordScore = words.reduce((sum, word) => sum + (text.includes(word) ? 4 : 0), 0);
      const categoryBoost =
        (normalized.includes("grocery") || normalized.includes("milk") || normalized.includes("rice")) && product.category === "Groceries"
          ? 5
          : 0;
      const emergencyBoost = urgent && ["Groceries", "Beauty Products"].includes(product.category) ? 2 : 0;
      const pseudoDistance = 0.35 + ((product.id * 37 + product.storeId * 17) % 32) / 10;
      const eta = Math.max(4, Math.round(5 + pseudoDistance * (urgent ? 1.4 : 2.2)));
      const score = wordScore + categoryBoost + emergencyBoost + product.stock / 25 + Math.max(0, 4 - pseudoDistance);
      return {
        ...product,
        distanceKm: Math.round(pseudoDistance * 10) / 10,
        etaMinutes: eta,
        matchScore: Math.round(score * 10) / 10,
        sosReady: urgent && eta <= 10,
        bridgeProfit: Math.max(12, Math.round(product.price * 0.04))
      };
    })
    .filter((product) => product.matchScore > 1 || !words.length)
    .sort((a, b) => b.matchScore - a.matchScore || a.etaMinutes - b.etaMinutes)
    .slice(0, 6);

  const best = matches[0] || null;
  const bridge = matches
    .filter((product) => best && product.storeId !== best.storeId)
    .slice(0, 3);
  const pulse = allProducts
    .reduce((items, product) => {
      const key = product.category;
      const current = items.find((item) => item.category === key);
      const demand = Math.max(8, Math.round((product.lowStockThreshold + 2) * 9 + (60 - Math.min(product.stock, 60))));
      if (current) {
        current.demand += demand;
        current.stock += product.stock;
      } else {
        items.push({ category: key, demand, stock: product.stock });
      }
      return items;
    }, [])
    .sort((a, b) => b.demand - a.demand)
    .slice(0, 5);

  return {
    query: query || "nearby essentials",
    urgent,
    best,
    matches,
    bridge,
    pulse,
    summary: best
      ? `${best.name} is available at ${best.storeName}, ${best.distanceKm} km away with ${best.stock} in stock.`
      : "No live inventory matched this radar scan."
  };
}

function cartSummary(customerId) {
  const items = db
    .prepare(
      `select cart_items.id as cartItemId, cart_items.quantity, products.id as productId, products.name,
              products.price, products.mrp, products.discount, products.image_tag as imageTag, inventory.stock, stores.id as storeId,
              inventory.low_stock_threshold as lowStockThreshold, stores.name as storeName, categories.name as category
       from cart_items
       join products on products.id = cart_items.product_id
       join inventory on inventory.product_id = products.id
       join stores on stores.id = products.store_id
       join categories on categories.id = products.category_id
       where cart_items.customer_id = ? and products.active = 1
       order by cart_items.updated_at desc`
    )
    .all(customerId);
  const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const totalSavings = items.reduce((sum, item) => sum + Number(item.discount || 0) * item.quantity, 0);
  const deliveryCharge = items.length ? 35 : 0;
  const tax = Math.round(subtotal * 0.05 * 100) / 100;
  return {
    items,
    totals: {
      subtotal,
      totalSavings,
      deliveryCharge,
      tax,
      grandTotal: Math.round((subtotal + deliveryCharge + tax) * 100) / 100
    }
  };
}

function createNotification(userId, title, body) {
  db.prepare("insert into notifications (user_id, title, body, created_at) values (?, ?, ?, ?)").run(userId, title, body, now());
}

function broadcast(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  liveClients.forEach((client) => {
    if (!event.userId && !event.role) client.res.write(data);
    else if (event.userId === client.user.id || event.role === client.user.role) client.res.write(data);
  });
}

function storeForOwner(ownerId) {
  return db.prepare("select * from stores where owner_id = ?").get(ownerId);
}

function userOwnsPurchasedProduct(userId, productId) {
  if (!userId) return false;
  return Boolean(
    db
      .prepare(
        `select 1 from orders
         join order_items on order_items.order_id = orders.id
         where orders.customer_id = ? and order_items.product_id = ? and orders.status = 'delivered'
         limit 1`
      )
      .get(userId, productId)
  );
}

function replaceProductImages(productId, uploadedBy, imageUrls = []) {
  const cleanImages = imageUrls
    .map((image) => String(image || "").trim())
    .filter((image) => image.startsWith("data:image/") || image.startsWith("http://") || image.startsWith("https://"))
    .slice(0, 10);
  if (!cleanImages.length) return;
  db.prepare("delete from product_images where product_id = ?").run(productId);
  const insert = db.prepare(
    "insert into product_images (product_id, image_url, is_primary, display_order, uploaded_by, created_at) values (?, ?, ?, ?, ?, ?)"
  );
  cleanImages.forEach((image, index) => insert.run(productId, image, index === 0 ? 1 : 0, index, uploadedBy, now()));
}

function pricingFromBody(body) {
  const mrp = Number(body.mrp ?? body.price ?? 0);
  const discount = Math.max(0, Number(body.discount || 0));
  if (!Number.isFinite(mrp) || mrp < 0 || !Number.isFinite(discount) || discount > mrp) return null;
  return {
    mrp,
    discount,
    price: Math.round((mrp - discount) * 100) / 100
  };
}

function tokenizeText(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 2 && !["and", "the", "for", "with", "from", "near", "under", "below", "want", "need"].includes(word));
}

function productSearchScore(product, words, budget) {
  const text = `${product.name} ${product.description} ${product.category} ${product.storeName} ${product.tags || ""}`.toLowerCase();
  let score = words.reduce((sum, word) => sum + (text.includes(word) ? 4 : 0), 0);
  if (budget && product.price <= budget) score += 3;
  if (product.discount > 0) score += Math.min(3, product.discount / Math.max(product.mrp || product.price, 1) * 10);
  score += Math.min(2, Number(product.averageRating || 0) / 2.5);
  score += Math.min(2, Number(product.soldCount || 0) / 8);
  if (product.stock <= product.lowStockThreshold) score -= 1;
  return Math.round(score * 10) / 10;
}

function customerAiInsights(customerId) {
  const allProducts = productRows("where products.active = 1 and inventory.stock > 0");
  const cart = cartSummary(customerId);
  const wishlist = db
    .prepare(
      `select products.id, products.name, products.category_id as categoryId
       from wishlist join products on products.id = wishlist.product_id
       where wishlist.customer_id = ? and products.active = 1`
    )
    .all(customerId);
  const history = db
    .prepare(
      `select products.id, products.name, categories.name as category, sum(order_items.quantity) as quantity, max(orders.created_at) as lastOrdered
       from orders
       join order_items on order_items.order_id = orders.id
       join products on products.id = order_items.product_id
       join categories on categories.id = products.category_id
       where orders.customer_id = ? and orders.status != 'cancelled' and orders.status != 'rejected'
       group by products.id
       order by lastOrdered desc`
    )
    .all(customerId);
  const cartCategories = new Set(cart.items.map((item) => item.category));
  const historyCategories = new Set(history.map((item) => item.category));
  const wishlistIds = new Set(wishlist.map((item) => item.id));
  const cartIds = new Set(cart.items.map((item) => item.productId));

  const picks = allProducts
    .filter((product) => !cartIds.has(product.id))
    .map((product) => {
      let score = productSearchScore(product, [], null);
      if (cartCategories.has(product.category)) score += 5;
      if (historyCategories.has(product.category)) score += 4;
      if (wishlistIds.has(product.id)) score += 3;
      if (product.discount > 0) score += 2;
      return { ...product, score: Math.round(score * 10) / 10 };
    })
    .sort((a, b) => b.score - a.score || a.price - b.price)
    .slice(0, 6);

  const bundleProducts = allProducts
    .filter((product) => !cartIds.has(product.id))
    .sort((a, b) => b.discount - a.discount || a.price - b.price);
  const bundle = [];
  const preferredCategories = Array.from(new Set(["Groceries", ...cartCategories, ...historyCategories]));
  for (const category of preferredCategories) {
    const product = bundleProducts.find((item) => item.category === category && !bundle.some((selected) => selected.id === item.id));
    if (product) bundle.push(product);
    if (bundle.length >= 4) break;
  }
  while (bundle.length < 4 && bundleProducts.length) {
    const product = bundleProducts.find((item) => !bundle.some((selected) => selected.id === item.id));
    if (!product) break;
    bundle.push(product);
  }
  const bundleTotal = bundle.reduce((sum, product) => sum + product.price, 0);
  const bundleSavings = bundle.reduce((sum, product) => sum + Number(product.discount || 0), 0);

  const reorder = history
    .map((item) => {
      const replacement = allProducts.find((product) => product.name === item.name) || allProducts.find((product) => product.category === item.category);
      if (!replacement) return null;
      const daysSince = Math.max(1, Math.round((Date.now() - new Date(item.lastOrdered).getTime()) / 86400000));
      const urgency = item.category === "Groceries" ? Math.min(99, 55 + daysSince * 4) : Math.min(99, 35 + daysSince * 2);
      return { ...replacement, daysSince, urgency };
    })
    .filter(Boolean)
    .slice(0, 3);

  const cartNudges = [];
  if (cart.items.length) {
    const savings = cart.totals.totalSavings || 0;
    cartNudges.push(`Cart value is Rs. ${Math.round(cart.totals.grandTotal).toLocaleString("en-IN")} with Rs. ${Math.round(savings).toLocaleString("en-IN")} discount already applied.`);
    const lowStockItem = cart.items.find((item) => item.stock <= item.lowStockThreshold || item.stock <= 3);
    if (lowStockItem) cartNudges.push(`${lowStockItem.name} is moving fast with ${lowStockItem.stock} left.`);
  } else {
    cartNudges.push("Start with the smart bundle or a radar scan to build a quick cart.");
  }
  if (bundleSavings > 0) cartNudges.push(`Smart bundle saves about Rs. ${Math.round(bundleSavings).toLocaleString("en-IN")} before delivery and tax.`);

  return {
    picks,
    bundle: { products: bundle, total: Math.round(bundleTotal), savings: Math.round(bundleSavings) },
    reorder,
    cartNudges
  };
}

function shopkeeperAiInsights(ownerId) {
  const store = storeForOwner(ownerId);
  if (!store) return { actions: [], demandForecast: [], pricing: [], segments: [], orderRisks: [] };
  const products = productRows("where products.store_id = ? and products.active = 1", [store.id]);
  const salesRows = db
    .prepare(
      `select products.id, products.name, categories.name as category,
              coalesce(sum(case when orders.id is not null then order_items.quantity else 0 end), 0) as units,
              coalesce(sum(case when orders.id is not null then order_items.quantity * order_items.unit_price else 0 end), 0) as revenue,
              count(distinct orders.customer_id) as customers
       from products
       join categories on categories.id = products.category_id
       left join order_items on order_items.product_id = products.id
       left join orders on orders.id = order_items.order_id and orders.status not in ('cancelled', 'rejected')
       where products.store_id = ? and products.active = 1
       group by products.id`
    )
    .all(store.id);
  const salesById = new Map(salesRows.map((row) => [row.id, row]));
  const pendingOrders = db
    .prepare(
      `select orders.id, orders.grand_total as grandTotal, users.name as customerName, count(order_items.id) as itemCount
       from orders
       join users on users.id = orders.customer_id
       join order_items on order_items.order_id = orders.id
       where orders.store_id = ? and orders.status = 'new'
       group by orders.id
       order by orders.created_at asc`
    )
    .all(store.id);

  const demandForecast = products
    .map((product) => {
      const sales = salesById.get(product.id) || { units: 0, customers: 0 };
      const velocity = Number(sales.units || 0) * 1.4 + Number(product.soldCount || 0);
      const ratingBoost = Number(product.averageRating || 0) * 2;
      const demand = Math.max(8, Math.round(velocity * 8 + ratingBoost + (product.lowStockThreshold + 1) * 5));
      const daysLeft = velocity > 0 ? Math.max(1, Math.round(product.stock / Math.max(1, velocity / 7))) : product.stock <= product.lowStockThreshold ? 3 : 21;
      return { ...product, demand, daysLeft, customers: sales.customers || 0 };
    })
    .sort((a, b) => b.demand - a.demand)
    .slice(0, 6);

  const pricing = products
    .map((product) => {
      const sales = salesById.get(product.id) || { units: 0 };
      const discountPercent = product.mrp > 0 ? Math.round((product.discount / product.mrp) * 100) : 0;
      let suggestedDiscount = Number(product.discount || 0);
      let reason = "Keep current price.";
      if (product.stock > product.lowStockThreshold * 4 && Number(sales.units || 0) <= 2) {
        suggestedDiscount = Math.min(product.mrp * 0.25, product.discount + product.mrp * 0.06);
        reason = "High stock and slow movement. Increase offer to unlock demand.";
      } else if (product.stock <= product.lowStockThreshold && Number(sales.units || 0) > 0) {
        suggestedDiscount = Math.max(0, product.discount - product.mrp * 0.04);
        reason = "Low stock with demand. Protect margin until restocked.";
      } else if (discountPercent < 8) {
        suggestedDiscount = product.mrp * 0.08;
        reason = "Small visible offer can improve conversion.";
      }
      suggestedDiscount = Math.round(suggestedDiscount);
      return {
        id: product.id,
        name: product.name,
        currentPrice: product.price,
        currentDiscount: product.discount,
        suggestedPrice: Math.max(0, Math.round((product.mrp - suggestedDiscount) * 100) / 100),
        suggestedDiscount,
        reason
      };
    })
    .filter((item) => item.suggestedDiscount !== item.currentDiscount)
    .slice(0, 5);

  const segments = db
    .prepare(
      `select users.name, count(distinct orders.id) as orders, coalesce(sum(orders.grand_total), 0) as spend,
              max(orders.created_at) as lastOrder
       from orders
       join users on users.id = orders.customer_id
       where orders.store_id = ? and orders.status not in ('cancelled', 'rejected')
       group by users.id
       order by spend desc
       limit 5`
    )
    .all(store.id)
    .map((customer) => ({
      ...customer,
      label: Number(customer.spend || 0) > 2500 ? "VIP" : Number(customer.orders || 0) > 1 ? "Repeat" : "New"
    }));

  const orderRisks = pendingOrders.map((order) => {
    const risk = order.grandTotal > 5000 ? "High value" : order.itemCount >= 4 ? "Multi-item" : "Normal";
    const action = risk === "Normal" ? "Accept quickly to improve SLA." : "Review stock and confirm before accepting.";
    return { ...order, risk, action };
  });

  const actions = [];
  const urgentStock = demandForecast.filter((item) => item.daysLeft <= 3).slice(0, 3);
  if (urgentStock.length) actions.push(`Restock ${urgentStock.map((item) => item.name).join(", ")} within 3 days.`);
  if (pricing.length) actions.push(`Apply ${pricing.length} AI pricing suggestion${pricing.length === 1 ? "" : "s"} to improve margin or conversion.`);
  if (pendingOrders.length) actions.push(`${pendingOrders.length} new order${pendingOrders.length === 1 ? "" : "s"} need triage.`);
  if (!actions.length) actions.push("Store is stable. Keep catalog photos, stock, and offers fresh.");

  return { actions, demandForecast, pricing, segments, orderRisks };
}

async function handleApi(req, res, url) {
  try {
    if (req.method === "POST" && url.pathname === "/api/register") {
      const body = await readJson(req);
      const name = String(body.name || "").trim();
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const role = body.role === "shopkeeper" ? "shopkeeper" : "customer";
      if (!name || !email || password.length < 6) {
        sendJson(res, 400, { error: "Name, valid email, and 6+ character password are required." });
        return;
      }
      if (db.prepare("select id from users where email = ?").get(email)) {
        sendJson(res, 409, { error: "An account with this email already exists." });
        return;
      }
      const passwordData = hashPassword(password);
      db.exec("begin");
      const user = db
        .prepare("insert into users (name, email, password_hash, salt, role, created_at) values (?, ?, ?, ?, ?, ?)")
        .run(name, email, passwordData.hash, passwordData.salt, role, now());
      if (role === "shopkeeper") {
        const storeName = String(body.storeName || `${name}'s Store`).trim();
        db.prepare("insert into stores (owner_id, name, address, created_at) values (?, ?, ?, ?)")
          .run(user.lastInsertRowid, storeName, String(body.address || "Local Market").trim(), now());
      }
      db.exec("commit");
      sendJson(res, 201, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/login") {
      const body = await readJson(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const user = db.prepare("select * from users where email = ?").get(email);
      if (!user || hashPassword(password, user.salt).hash !== user.password_hash) {
        sendJson(res, 401, { error: "Invalid email or password." });
        return;
      }
      const token = crypto.randomBytes(32).toString("hex");
      db.prepare("insert into sessions (token_hash, user_id, expires_at, created_at) values (?, ?, ?, ?)")
        .run(tokenHash(token), user.id, new Date(Date.now() + 7 * 86400000).toISOString(), now());
      sendJson(res, 200, { token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/me") {
      const user = requireAuth(req, res);
      if (!user) return;
      sendJson(res, 200, { user: { id: user.id, name: user.name, email: user.email, role: user.role }, store: storeForOwner(user.id) || null });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      const token = url.searchParams.get("token");
      const fakeReq = { headers: { authorization: token ? `Bearer ${token}` : "" } };
      const user = getAuthUser(fakeReq);
      if (!user) {
        res.writeHead(401);
        res.end("Authentication required");
        return;
      }
      const id = crypto.randomUUID();
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      });
      liveClients.set(id, { res, user });
      res.write(`data: ${JSON.stringify({ type: "connected", at: now() })}\n\n`);
      req.on("close", () => liveClients.delete(id));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/categories") {
      sendJson(res, 200, { categories: db.prepare("select * from categories order by name").all() });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/products") {
      const search = `%${(url.searchParams.get("search") || "").trim()}%`;
      const category = url.searchParams.get("category") || "";
      const minPrice = Number(url.searchParams.get("minPrice") || "");
      const maxPrice = Number(url.searchParams.get("maxPrice") || "");
      const minRating = Number(url.searchParams.get("minRating") || "");
      const availability = url.searchParams.get("availability") || "";
      const sort = url.searchParams.get("sort") || "newest";
      const params = [];
      let where = "where products.active = 1";
      if (url.searchParams.get("search")) {
        where += " and (products.name like ? or products.description like ? or categories.name like ? or stores.name like ?)";
        params.push(search, search, search, search);
      }
      if (category) {
        where += " and categories.name = ?";
        params.push(category);
      }
      if (Number.isFinite(minPrice) && minPrice >= 0) {
        where += " and products.price >= ?";
        params.push(minPrice);
      }
      if (Number.isFinite(maxPrice) && maxPrice > 0) {
        where += " and products.price <= ?";
        params.push(maxPrice);
      }
      if (availability === "in") where += " and inventory.stock > 0";
      if (availability === "out") where += " and inventory.stock = 0";
      if (Number.isFinite(minRating) && minRating > 0) {
        where += " and coalesce((select avg(rating) from reviews where reviews.product_id = products.id), 0) >= ?";
        params.push(minRating);
      }
      const orders = {
        price_asc: "products.price asc, products.name asc",
        price_desc: "products.price desc, products.name asc",
        rating_desc: "averageRating desc, totalReviews desc",
        rating_asc: "averageRating asc, totalReviews desc",
        reviewed_desc: "totalReviews desc, averageRating desc",
        best_selling: "soldCount desc, products.updated_at desc",
        newest: "products.created_at desc, products.id desc",
        oldest: "products.created_at asc, products.id asc",
        az: "products.name asc",
        za: "products.name desc"
      };
      sendJson(res, 200, { products: productRows(where, params, orders[sort] || orders.newest) });
      return;
    }

    const productDetailMatch = url.pathname.match(/^\/api\/products\/(\d+)$/);
    if (productDetailMatch && req.method === "GET") {
      const productId = Number(productDetailMatch[1]);
      const product = productRows("where products.id = ? and products.active = 1", [productId])[0];
      if (!product) {
        sendJson(res, 404, { error: "Product not found." });
        return;
      }
      const images = db
        .prepare("select id, image_url as imageUrl, is_primary as isPrimary, display_order as displayOrder from product_images where product_id = ? order by is_primary desc, display_order asc, id asc")
        .all(productId);
      const reviewSort = url.searchParams.get("reviewSort") || "recent";
      const reviewRating = Number(url.searchParams.get("reviewRating") || 0);
      const reviewOrders = {
        recent: "reviews.created_at desc",
        oldest: "reviews.created_at asc",
        highest: "reviews.rating desc, reviews.created_at desc",
        lowest: "reviews.rating asc, reviews.created_at desc",
        helpful: "reviews.helpful_count desc, reviews.created_at desc"
      };
      const reviewParams = [productId];
      let reviewWhere = "where reviews.product_id = ?";
      if (reviewRating >= 1 && reviewRating <= 5) {
        reviewWhere += " and reviews.rating = ?";
        reviewParams.push(reviewRating);
      }
      const reviews = db
        .prepare(
          `select reviews.id, reviews.customer_id as customerId, users.name as customerName, reviews.rating,
                  coalesce(nullif(reviews.review_title, ''), 'Product review') as title,
                  coalesce(nullif(reviews.review_text, ''), reviews.comment) as text,
                  reviews.helpful_count as helpfulCount, reviews.reported_count as reportedCount,
                  reviews.created_at as createdAt, reviews.updated_at as updatedAt,
                  exists (
                    select 1 from orders
                    join order_items on order_items.order_id = orders.id
                    where orders.customer_id = reviews.customer_id and order_items.product_id = reviews.product_id and orders.status = 'delivered'
                  ) as verifiedPurchase
           from reviews
           join users on users.id = reviews.customer_id
           ${reviewWhere}
           order by ${reviewOrders[reviewSort] || reviewOrders.recent}`
        )
        .all(...reviewParams);
      const breakdown = [5, 4, 3, 2, 1].map((rating) => ({ rating, count: reviews.filter((review) => review.rating === rating).length }));
      const similar = productRows("where products.active = 1 and products.id != ? and categories.name = ?", [productId, product.category], "products.updated_at desc").slice(0, 4);
      const purchased = userOwnsPurchasedProduct(getAuthUser(req)?.id, productId);
      sendJson(res, 200, { product, images, reviews, breakdown, similar, canReview: Boolean(purchased) });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/radar") {
      const user = requireAuth(req, res, "customer");
      if (!user) return;
      sendJson(res, 200, { radar: radarForQuery(url.searchParams.get("query") || "") });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/shopkeeper/products") {
      const user = requireAuth(req, res, "shopkeeper");
      if (!user) return;
      const store = storeForOwner(user.id);
      sendJson(res, 200, { products: productRows("where products.store_id = ?", [store.id]), store });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/products") {
      const user = requireAuth(req, res, "shopkeeper");
      if (!user) return;
      const body = await readJson(req);
      const store = storeForOwner(user.id);
      const category = db.prepare("select id from categories where name = ?").get(body.category);
      const images = Array.isArray(body.images) ? body.images : [];
      const pricing = pricingFromBody(body);
      if (!store || !category || !body.name || !pricing || Number(body.stock) < 0 || !images.length) {
        sendJson(res, 400, { error: "Valid product name, category, MRP, discount, stock, and at least one product image are required." });
        return;
      }
      db.exec("begin");
      const product = db
        .prepare(
          `insert into products (store_id, category_id, name, description, price, mrp, discount, specifications, tags, image_tag, active, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          store.id,
          category.id,
          String(body.name).trim(),
          String(body.description || ""),
          pricing.price,
          pricing.mrp,
          pricing.discount,
          String(body.specifications || ""),
          String(body.tags || ""),
          String(body.imageTag || "ITEM").slice(0, 8).toUpperCase(),
          now(),
          now()
        );
      db.prepare("insert into inventory (product_id, stock, low_stock_threshold, updated_at) values (?, ?, ?, ?)")
        .run(product.lastInsertRowid, Number(body.stock), Number(body.lowStockThreshold || 5), now());
      replaceProductImages(product.lastInsertRowid, user.id, images);
      db.exec("commit");
      broadcast({ type: "products", role: "customer" });
      broadcast({ type: "products", userId: user.id });
      sendJson(res, 201, { ok: true, id: product.lastInsertRowid });
      return;
    }

    const productMatch = url.pathname.match(/^\/api\/products\/(\d+)$/);
    if (productMatch && (req.method === "PUT" || req.method === "DELETE")) {
      const user = requireAuth(req, res, "shopkeeper");
      if (!user) return;
      const store = storeForOwner(user.id);
      const productId = Number(productMatch[1]);
      const product = db.prepare("select * from products where id = ? and store_id = ?").get(productId, store.id);
      if (!product) {
        sendJson(res, 404, { error: "Product not found." });
        return;
      }
      if (req.method === "DELETE") {
        db.prepare("update products set active = 0, updated_at = ? where id = ?").run(now(), productId);
      } else {
        const body = await readJson(req);
        const category = db.prepare("select id from categories where name = ?").get(body.category);
        const pricing = pricingFromBody(body);
        if (!category || !body.name || !pricing || Number(body.stock) < 0) {
          sendJson(res, 400, { error: "Valid product name, category, MRP, discount, and stock are required." });
          return;
        }
        db.prepare("update products set category_id = ?, name = ?, description = ?, price = ?, mrp = ?, discount = ?, specifications = ?, tags = ?, image_tag = ?, active = 1, updated_at = ? where id = ?")
          .run(
            category.id,
            String(body.name).trim(),
            String(body.description || ""),
            pricing.price,
            pricing.mrp,
            pricing.discount,
            String(body.specifications || ""),
            String(body.tags || ""),
            String(body.imageTag || "ITEM").slice(0, 8).toUpperCase(),
            now(),
            productId
          );
        db.prepare("update inventory set stock = ?, low_stock_threshold = ?, updated_at = ? where product_id = ?")
          .run(Number(body.stock), Number(body.lowStockThreshold || 5), now(), productId);
        if (Array.isArray(body.images) && body.images.length) replaceProductImages(productId, user.id, body.images);
      }
      broadcast({ type: "products" });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (url.pathname === "/api/cart") {
      const user = requireAuth(req, res, "customer");
      if (!user) return;
      if (req.method === "GET") {
        sendJson(res, 200, cartSummary(user.id));
        return;
      }
      if (req.method === "POST") {
        const body = await readJson(req);
        const product = db.prepare("select products.id, inventory.stock from products join inventory on inventory.product_id = products.id where products.id = ? and products.active = 1").get(Number(body.productId));
        if (!product || product.stock <= 0) {
          sendJson(res, 400, { error: "Product is out of stock." });
          return;
        }
        db.prepare(
          `insert into cart_items (customer_id, product_id, quantity, created_at, updated_at)
           values (?, ?, 1, ?, ?)
           on conflict(customer_id, product_id) do update set quantity = quantity + 1, updated_at = excluded.updated_at`
        ).run(user.id, product.id, now(), now());
        sendJson(res, 200, cartSummary(user.id));
        return;
      }
      if (req.method === "DELETE") {
        db.prepare("delete from cart_items where customer_id = ?").run(user.id);
        sendJson(res, 200, cartSummary(user.id));
        return;
      }
    }

    if (url.pathname === "/api/wishlist") {
      const user = requireAuth(req, res, "customer");
      if (!user) return;
      if (req.method === "GET") {
        const items = db
          .prepare(
            `select wishlist.product_id as productId, products.name, products.price, products.image_tag as imageTag,
                    stores.name as storeName, categories.name as category
             from wishlist
             join products on products.id = wishlist.product_id
             join stores on stores.id = products.store_id
             join categories on categories.id = products.category_id
             where wishlist.customer_id = ? and products.active = 1
             order by wishlist.created_at desc`
          )
          .all(user.id);
        sendJson(res, 200, { items });
        return;
      }
      if (req.method === "POST") {
        const body = await readJson(req);
        const product = db.prepare("select id from products where id = ? and active = 1").get(Number(body.productId));
        if (!product) {
          sendJson(res, 404, { error: "Product not found." });
          return;
        }
        db.prepare("insert or ignore into wishlist (customer_id, product_id, created_at) values (?, ?, ?)")
          .run(user.id, product.id, now());
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    const wishlistMatch = url.pathname.match(/^\/api\/wishlist\/(\d+)$/);
    if (wishlistMatch && req.method === "DELETE") {
      const user = requireAuth(req, res, "customer");
      if (!user) return;
      db.prepare("delete from wishlist where customer_id = ? and product_id = ?").run(user.id, Number(wishlistMatch[1]));
      sendJson(res, 200, { ok: true });
      return;
    }

    const cartMatch = url.pathname.match(/^\/api\/cart\/(\d+)$/);
    if (cartMatch && (req.method === "PATCH" || req.method === "DELETE")) {
      const user = requireAuth(req, res, "customer");
      if (!user) return;
      const cartItemId = Number(cartMatch[1]);
      if (req.method === "DELETE") {
        db.prepare("delete from cart_items where id = ? and customer_id = ?").run(cartItemId, user.id);
      } else {
        const body = await readJson(req);
        const quantity = Number(body.quantity);
        if (quantity <= 0) db.prepare("delete from cart_items where id = ? and customer_id = ?").run(cartItemId, user.id);
        else db.prepare("update cart_items set quantity = ?, updated_at = ? where id = ? and customer_id = ?").run(quantity, now(), cartItemId, user.id);
      }
      sendJson(res, 200, cartSummary(user.id));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/orders") {
      const user = requireAuth(req, res, "customer");
      if (!user) return;
      const cart = cartSummary(user.id);
      if (!cart.items.length) {
        sendJson(res, 400, { error: "Cart is empty." });
        return;
      }
      for (const item of cart.items) {
        if (item.quantity > item.stock) {
          sendJson(res, 400, { error: `${item.name} has only ${item.stock} units left.` });
          return;
        }
      }

      db.exec("begin");
      const ordersByStore = new Map();
      for (const item of cart.items) {
        if (!ordersByStore.has(item.storeId)) ordersByStore.set(item.storeId, []);
        ordersByStore.get(item.storeId).push(item);
      }
      const orderIds = [];
      for (const [storeId, items] of ordersByStore.entries()) {
        const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
        const deliveryCharge = 35;
        const tax = Math.round(subtotal * 0.05 * 100) / 100;
        const grandTotal = Math.round((subtotal + deliveryCharge + tax) * 100) / 100;
        const order = db.prepare(
          `insert into orders (customer_id, store_id, status, subtotal, delivery_charge, tax, grand_total, created_at, updated_at)
           values (?, ?, 'new', ?, ?, ?, ?, ?, ?)`
        ).run(user.id, storeId, subtotal, deliveryCharge, tax, grandTotal, now(), now());
        orderIds.push(order.lastInsertRowid);
        for (const item of items) {
          db.prepare("insert into order_items (order_id, product_id, quantity, unit_price) values (?, ?, ?, ?)")
            .run(order.lastInsertRowid, item.productId, item.quantity, item.price);
          db.prepare("update inventory set stock = stock - ?, updated_at = ? where product_id = ?")
            .run(item.quantity, now(), item.productId);
          const updatedInventory = db
            .prepare(
              `select inventory.stock, inventory.low_stock_threshold, products.name, stores.owner_id
               from inventory
               join products on products.id = inventory.product_id
               join stores on stores.id = products.store_id
               where inventory.product_id = ?`
            )
            .get(item.productId);
          if (updatedInventory.stock <= updatedInventory.low_stock_threshold) {
            createNotification(updatedInventory.owner_id, "Low stock warning", `${updatedInventory.name} has ${updatedInventory.stock} units left.`);
            broadcast({ type: "notifications", userId: updatedInventory.owner_id });
          }
        }
        const owner = db.prepare("select owner_id from stores where id = ?").get(storeId);
        createNotification(owner.owner_id, "New order received", `Order #${order.lastInsertRowid} is waiting for action.`);
        broadcast({ type: "orders", userId: owner.owner_id });
      }
      db.prepare("delete from cart_items where customer_id = ?").run(user.id);
      createNotification(user.id, "Order placed", `Your order${orderIds.length > 1 ? "s are" : " is"} now live.`);
      db.exec("commit");
      broadcast({ type: "products" });
      broadcast({ type: "cart", userId: user.id });
      broadcast({ type: "orders", userId: user.id });
      broadcast({ type: "notifications", userId: user.id });
      sendJson(res, 201, { ok: true, orderIds });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/orders") {
      const user = requireAuth(req, res);
      if (!user) return;
      const where =
        user.role === "customer"
          ? "where orders.customer_id = ?"
          : "join stores owned_store on owned_store.id = orders.store_id where owned_store.owner_id = ?";
      const orders = db
        .prepare(
          `select orders.*, users.name as customerName, stores.name as storeName
           from orders
           join users on users.id = orders.customer_id
           join stores on stores.id = orders.store_id
           ${where}
           order by orders.updated_at desc`
        )
        .all(user.id);
      const itemStatement = db.prepare(
        `select order_items.*, products.name
         from order_items join products on products.id = order_items.product_id
         where order_items.order_id = ?`
      );
      sendJson(res, 200, { orders: orders.map((order) => ({ ...order, items: itemStatement.all(order.id) })) });
      return;
    }

    const orderStatusMatch = url.pathname.match(/^\/api\/orders\/(\d+)\/status$/);
    if (orderStatusMatch && req.method === "PATCH") {
      const user = requireAuth(req, res);
      if (!user) return;
      const orderId = Number(orderStatusMatch[1]);
      const body = await readJson(req);
      const status = String(body.status || "");
      const order = db.prepare("select * from orders where id = ?").get(orderId);
      if (!order) {
        sendJson(res, 404, { error: "Order not found." });
        return;
      }
      if (user.role === "customer") {
        if (order.customer_id !== user.id || order.status !== "new" || status !== "cancelled") {
          sendJson(res, 403, { error: "Orders can only be cancelled before shopkeeper acceptance." });
          return;
        }
      } else {
        const store = storeForOwner(user.id);
        if (!store || order.store_id !== store.id) {
          sendJson(res, 403, { error: "This order belongs to another store." });
          return;
        }
        if (!["accepted", "rejected", "processing", "packed", "ready_for_pickup", "out_for_delivery", "delivered"].includes(status)) {
          sendJson(res, 400, { error: "Invalid status update." });
          return;
        }
      }
      db.prepare("update orders set status = ?, updated_at = ? where id = ?").run(status, now(), orderId);
      const owner = db.prepare("select owner_id from stores where id = ?").get(order.store_id);
      const label = status.replaceAll("_", " ");
      createNotification(order.customer_id, `Order #${orderId} ${label}`, `Your order status changed to ${label}.`);
      if (status === "cancelled") createNotification(owner.owner_id, "Order cancelled", `Customer cancelled order #${orderId}.`);
      broadcast({ type: "orders", userId: order.customer_id });
      broadcast({ type: "notifications", userId: order.customer_id });
      broadcast({ type: "orders", userId: owner.owner_id });
      sendJson(res, 200, { ok: true });
      return;
    }

    const productReviewMatch = url.pathname.match(/^\/api\/products\/(\d+)\/reviews$/);
    if (productReviewMatch && req.method === "POST") {
      const user = requireAuth(req, res, "customer");
      if (!user) return;
      const productId = Number(productReviewMatch[1]);
      if (!userOwnsPurchasedProduct(user.id, productId)) {
        sendJson(res, 403, { error: "You can review this product after a delivered purchase." });
        return;
      }
      const body = await readJson(req);
      const rating = Number(body.rating);
      if (rating < 1 || rating > 5) {
        sendJson(res, 400, { error: "Rating must be between 1 and 5 stars." });
        return;
      }
      const existing = db.prepare("select id from reviews where customer_id = ? and product_id = ?").get(user.id, productId);
      if (existing) {
        db.prepare("update reviews set rating = ?, review_title = ?, review_text = ?, comment = ?, updated_at = ? where id = ? and customer_id = ?")
          .run(rating, String(body.title || "").trim(), String(body.text || "").trim(), String(body.text || "").trim(), now(), existing.id, user.id);
      } else {
        db.prepare(
          "insert into reviews (customer_id, product_id, rating, comment, review_title, review_text, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(user.id, productId, rating, String(body.text || "").trim(), String(body.title || "").trim(), String(body.text || "").trim(), now(), now());
      }
      const owner = db
        .prepare("select stores.owner_id from products join stores on stores.id = products.store_id where products.id = ?")
        .get(productId);
      if (owner) broadcast({ type: "products", userId: owner.owner_id });
      broadcast({ type: "products", role: "customer" });
      sendJson(res, 200, { ok: true });
      return;
    }

    const reviewMatch = url.pathname.match(/^\/api\/reviews\/(\d+)(?:\/(helpful|report))?$/);
    if (reviewMatch && ["PUT", "DELETE", "POST"].includes(req.method)) {
      const user = requireAuth(req, res);
      if (!user) return;
      const reviewId = Number(reviewMatch[1]);
      const action = reviewMatch[2] || "";
      const review = db.prepare("select * from reviews where id = ?").get(reviewId);
      if (!review) {
        sendJson(res, 404, { error: "Review not found." });
        return;
      }
      if (req.method === "POST" && action === "helpful") {
        db.prepare("update reviews set helpful_count = helpful_count + 1 where id = ?").run(reviewId);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && action === "report") {
        db.prepare("update reviews set reported_count = reported_count + 1 where id = ?").run(reviewId);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (user.role !== "customer" || review.customer_id !== user.id) {
        sendJson(res, 403, { error: "You can only edit or delete your own reviews." });
        return;
      }
      if (req.method === "DELETE") {
        db.prepare("delete from reviews where id = ? and customer_id = ?").run(reviewId, user.id);
      } else {
        const body = await readJson(req);
        const rating = Number(body.rating);
        if (rating < 1 || rating > 5) {
          sendJson(res, 400, { error: "Rating must be between 1 and 5 stars." });
          return;
        }
        db.prepare("update reviews set rating = ?, review_title = ?, review_text = ?, comment = ?, updated_at = ? where id = ? and customer_id = ?")
          .run(rating, String(body.title || "").trim(), String(body.text || "").trim(), String(body.text || "").trim(), now(), reviewId, user.id);
      }
      broadcast({ type: "products" });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/notifications") {
      const user = requireAuth(req, res);
      if (!user) return;
      sendJson(res, 200, {
        notifications: db.prepare("select * from notifications where user_id = ? order by created_at desc limit 20").all(user.id)
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/customer/ai-insights") {
      const user = requireAuth(req, res, "customer");
      if (!user) return;
      sendJson(res, 200, customerAiInsights(user.id));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/shopkeeper/ai-insights") {
      const user = requireAuth(req, res, "shopkeeper");
      if (!user) return;
      sendJson(res, 200, shopkeeperAiInsights(user.id));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/shopkeeper/analytics") {
      const user = requireAuth(req, res, "shopkeeper");
      if (!user) return;
      const store = storeForOwner(user.id);
      const summary = db
        .prepare(
          `select count(*) as orderCount, coalesce(sum(grand_total), 0) as revenue
           from orders where store_id = ? and status != 'rejected' and status != 'cancelled'`
        )
        .get(store.id);
      const lowStock = db
        .prepare(
          `select products.name, inventory.stock from inventory
           join products on products.id = inventory.product_id
           where products.store_id = ? and products.active = 1 and inventory.stock <= inventory.low_stock_threshold`
        )
        .all(store.id);
      const reviewSummary = db
        .prepare(
          `select coalesce(avg(reviews.rating), 0) as averageRating, count(reviews.id) as totalReviews
           from products left join reviews on reviews.product_id = products.id
           where products.store_id = ? and products.active = 1`
        )
        .get(store.id);
      const topRated = db
        .prepare(
          `select products.name, coalesce(avg(reviews.rating), 0) as averageRating, count(reviews.id) as totalReviews
           from products left join reviews on reviews.product_id = products.id
           where products.store_id = ? and products.active = 1
           group by products.id
           order by averageRating desc, totalReviews desc
           limit 4`
        )
        .all(store.id);
      sendJson(res, 200, { store, summary, lowStock, reviewSummary, topRated });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/assistant") {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req);
      const prompt = String(body.message || "").trim();
      if (!prompt) {
        sendJson(res, 400, { error: "Ask the assistant a question." });
        return;
      }

      const lower = prompt.toLowerCase();
      const budgetMatch = lower.match(/(?:under|below|less than|budget|rs\.?|inr)\s*(?:rs\.?|inr)?\s*([0-9,]+)/i);
      const budget = budgetMatch ? Number(budgetMatch[1].replace(/,/g, "")) : null;

      if (user.role === "customer") {
        const insights = customerAiInsights(user.id);
        if (lower.includes("bundle") || lower.includes("cart") || lower.includes("reorder") || lower.includes("next step")) {
          const products = lower.includes("reorder") && insights.reorder.length ? insights.reorder : insights.bundle.products;
          const productNames = products.map((product) => product.name).join(", ");
          const nudgeLine = insights.cartNudges.join(" ");
          sendJson(res, 200, {
            role: "customer",
            reply: productNames
              ? `Smart plan: ${productNames}. Bundle total is Rs. ${insights.bundle.total.toLocaleString("en-IN")} with Rs. ${insights.bundle.savings.toLocaleString("en-IN")} savings. ${nudgeLine}`
              : `Your cart coach is ready. ${nudgeLine}`,
            products,
            actions: products.length ? [{ type: "add_products_to_cart", label: "Add AI bundle", productIds: products.map((product) => product.id) }] : []
          });
          return;
        }

        const allProducts = productRows("where products.active = 1 and inventory.stock > 0");
        const words = lower
          .split(/[^a-z0-9]+/)
          .filter((word) => word.length > 2 && !["under", "below", "near", "need", "find", "want", "with", "for", "and", "the"].includes(word));
        const scored = allProducts
          .map((product) => {
            let score = productSearchScore(product, words, budget);
            if (lower.includes("cheap") || lower.includes("cheapest")) score += Math.max(0, 4 - product.price / 500);
            if (lower.includes("grocery") || lower.includes("groceries")) score += product.category === "Groceries" ? 4 : 0;
            if (lower.includes("laptop") || lower.includes("coding")) score += product.name.toLowerCase().includes("laptop") ? 8 : 0;
            return { ...product, score };
          })
          .filter((product) => product.score > 0 || !words.length)
          .sort((a, b) => b.score - a.score || a.price - b.price)
          .slice(0, 5);

        const fallback = scored.length ? scored : allProducts.slice(0, 5);
        const total = fallback.reduce((sum, product) => sum + product.price, 0);
        const names = fallback.map((product) => product.name).join(", ");
        const budgetLine = budget
          ? total <= budget
            ? `The suggested set is within your ${budget.toLocaleString("en-IN")} budget.`
            : `The full set is ${Math.round(total - budget).toLocaleString("en-IN")} above your budget, so add selectively.`
          : "You can add these directly to your cart.";
        sendJson(res, 200, {
          role: "customer",
          reply: `I found ${fallback.length} live product option${fallback.length === 1 ? "" : "s"}: ${names}. Estimated total ${Math.round(total).toLocaleString("en-IN")}. ${budgetLine}`,
          products: fallback,
          actions: fallback.length ? [{ type: "add_products_to_cart", label: "Add suggested items", productIds: fallback.map((product) => product.id) }] : []
        });
        return;
      }

      const store = storeForOwner(user.id);
      const insights = shopkeeperAiInsights(user.id);
      const summary = db
        .prepare(
          `select count(*) as orderCount, coalesce(sum(grand_total), 0) as revenue
           from orders where store_id = ? and status != 'rejected' and status != 'cancelled'`
        )
        .get(store.id);
      const lowStock = db
        .prepare(
          `select products.id, products.name, inventory.stock, inventory.low_stock_threshold as lowStockThreshold
           from inventory
           join products on products.id = inventory.product_id
           where products.store_id = ? and products.active = 1 and inventory.stock <= inventory.low_stock_threshold
           order by inventory.stock asc`
        )
        .all(store.id);
      const pendingOrders = db
        .prepare("select count(*) as total from orders where store_id = ? and status = 'new'")
        .get(store.id).total;
      const topProducts = db
        .prepare(
          `select products.name, coalesce(sum(order_items.quantity), 0) as units
           from products
           left join order_items on order_items.product_id = products.id
           where products.store_id = ? and products.active = 1
           group by products.id
           order by units desc, products.updated_at desc
           limit 4`
        )
        .all(store.id);
      const lowStockLine = lowStock.length
        ? `Low stock: ${lowStock.map((item) => `${item.name} (${item.stock})`).join(", ")}.`
        : "No low-stock products right now.";
      const topLine = topProducts.length ? `Top products: ${topProducts.map((item) => `${item.name} (${item.units} sold)`).join(", ")}.` : "";
      const aiLine = insights.actions.join(" ");
      const pricingLine = insights.pricing.length
        ? ` Pricing: ${insights.pricing.map((item) => `${item.name} -> Rs. ${Math.round(item.suggestedPrice).toLocaleString("en-IN")}`).join(", ")}.`
        : "";
      sendJson(res, 200, {
        role: "shopkeeper",
        reply: `Store pulse for ${store.name}: ${summary.orderCount} active orders worth ${Math.round(summary.revenue).toLocaleString("en-IN")}, ${pendingOrders} new order${pendingOrders === 1 ? "" : "s"} waiting. ${lowStockLine} ${topLine} AI actions: ${aiLine}.${pricingLine}`,
        products: [],
        actions: pendingOrders ? [{ type: "review_orders", label: "Review new orders" }] : []
      });
      return;
    }

    sendJson(res, 404, { error: "API route not found." });
  } catch (error) {
    try {
      db.exec("rollback");
    } catch (_) {}
    sendJson(res, 500, { error: error.message || "Server error." });
  }
}

function serveStatic(req, res, url) {
  const cleanPath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const target = cleanPath === "" ? "index.html" : cleanPath;
  const filePath = path.normalize(path.join(root, target));
  if (!filePath.startsWith(root)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": mime[path.extname(filePath).toLowerCase()] || "application/octet-stream" });
    res.end(data);
  });
}

initDatabase();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith("/api/")) {
    handleApi(req, res, url);
    return;
  }
  serveStatic(req, res, url);
});

server.listen(port, () => {
  console.log(`ShopVerse AI running at http://localhost:${port}`);
  console.log(`SQLite database: ${dbPath}`);
});
