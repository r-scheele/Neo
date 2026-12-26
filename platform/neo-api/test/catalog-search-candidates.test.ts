import assert from "node:assert/strict";
import test from "node:test";

import { searchPublishedProducts, searchPublishedProductsWithOptions } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";

type Item = { title: string; description?: string; category?: string; name?: string; sku?: string; attributesJson?: string; price?: number };

const KELVIN = String.fromCharCode(0x212a);
const DOTTED_I = String.fromCharCode(0x130);
// Reads as {"note":"plain"}, but its escape makes the row skip the text conditions in SQL.
const ESCAPED = `{"note":"${String.fromCharCode(92)}u0070lain"}`;

test("a search reads the products that can match, not the whole catalogue", async () => {
  await withStore(async (db, storeId) => {
    const lamps = Array.from({ length: 400 }, (_, index) => ({ title: `Desk Lamp ${index}`, attributesJson: '{"color":"black"}', price: 900_00 }));
    await insertItems(db, storeId, [...lamps, { title: "Leather Sandals", attributesJson: '{"color":"red"}', price: 500_00 }]);

    for (const query of ["leather sandals", "red sandals", "red under 600", "sandals under 600"]) {
      const { rows, titles } = await countedSearch(db, query);
      assert.deepEqual(titles, ["Leather Sandals"], query);
      assert.equal(rows, 1, query);
    }
    assert.deepEqual(await countedSearch(db, "zebra"), { rows: 0, titles: [] });
  });
});

test("the database conditions never hide a product that the search rules accept", async () => {
  await withStore(async (db, storeId) => {
    const words = ["Baby", "babies", "Berry", "berries", "Dress", "dresses", "watch", "watches", "Clothing", "cloth", "clothes", "ring", "rings", "jersey", "jerseys", "boxes", "glass", "glasses", "TV", "T-shirt", "navy", "silk", "kids"];
    // Every ending that the search rules cut, on short and long words.
    const endings = ["ca", "bab", "watch", "box", "glass", "jerse"].flatMap((start) => ["", "y", "ies", "ing", "s", "es", "ss", "ches", "shes", "xes", "zes", "sses"].map((end) => start + end));
    const texts = [...words, ...endings, ...words.map((word) => word.toUpperCase()), `${KELVIN}ids`, `S${DOTTED_I}l${KELVIN}`, `${DOTTED_I}stanbul`, "Café", "Ẹ̀wà", "👟shoes", "50%", "snake_case", 'the "best"', "O'Neil"];
    // Each text is stored twice: once under the SQL conditions and once as a copy that always reaches the JavaScript rules.
    await insertItems(db, storeId, texts.flatMap((title, index) => [
      { title: `${title} plain${index}q`, attributesJson: '{"note":"plain"}' },
      { title: `${title} plain${index}q`, attributesJson: ESCAPED },
    ]));

    let found = 0;
    for (const query of [...words, ...endings, "kelvin", "stanbul", "istanbul", "cafe", "caf", "shoes", "50%", "%", "_", "snake case", "snake_case", '"best"', "o'neil", "👟", "", "baby dress", "navy babies", "silk plain", "clothings"]) {
      const titles = (await searchPublishedProducts(db, query, 500)).map((result) => [result.product.title, result.variant.attributes.note, result.product.id.endsWith("-odd")] as const);
      const conditioned = titles.filter(([, , odd]) => !odd).map(([title]) => title).sort();
      const always = titles.filter(([, , odd]) => odd).map(([title]) => title).sort();
      assert.deepEqual(conditioned, always, query);
      found += conditioned.length;
    }
    assert.ok(found >= 50, `only ${found} products were compared`);
  });
});

test("a search still reads attributes that JSON can change", async () => {
  await withStore(async (db, storeId) => {
    await insertItems(db, storeId, [
      { title: "Plate", attributesJson: `{"material":"${String.fromCharCode(92)}u0067old"}` },
      { title: "Bowl", attributesJson: '{ "tags" : ["steel", "large"] }' },
      { title: "Spoon", attributesJson: '{"spec":{"finish":"matte"}}' },
    ]);

    assert.deepEqual((await searchPublishedProducts(db, "gold", 5)).map((result) => result.product.title), ["Plate"]);
    assert.deepEqual((await searchPublishedProducts(db, "steel", 5)).map((result) => result.product.title), ["Bowl"]);
    assert.deepEqual((await searchPublishedProducts(db, "object", 5)).map((result) => result.product.title), ["Spoon"]);
  });
});

test("a word is found in every field that the search rules read", async () => {
  await withStore(async (db, storeId) => {
    await insertItems(db, storeId, [
      { title: "Alpha", category: "zebraware" }, { title: "Bravo", description: "made of rattan" }, { title: "Charlie", name: "Velvet edition" },
      { title: "Delta", sku: "QUARTZ-9" }, { title: "Echo", attributesJson: '{"paisley":"yes"}' }, { title: "Foxtrot", attributesJson: '{"pattern":"tartan"}' },
      { title: `TAX${DOTTED_I}` },
    ]);
    for (const [query, title] of [["zebraware", "Alpha"], ["rattan", "Bravo"], ["velvet", "Charlie"], ["quartz", "Delta"], ["paisley", "Echo"], ["tartan", "Foxtrot"], ["taxi", `TAX${DOTTED_I}`]] as const) {
      assert.deepEqual((await searchPublishedProducts(db, query, 5)).map((result) => result.product.title), [title], query);
    }
  });
});

test("filters keep their edges and accept unusual values", async () => {
  await withStore(async (db, storeId) => {
    await insertItems(db, storeId, [{ title: "Navy Bag", price: 1_000_00 }, { title: "Blue Bag", price: 2_000_00 }]);
    const titles = async (filters: Parameters<typeof searchPublishedProductsWithOptions>[2]) =>
      (await searchPublishedProductsWithOptions(db, "bag", filters)).map((result) => result.product.title);

    assert.deepEqual(await titles({ filters: { minimumPrice: 1_000_00, maximumPrice: 1_000_00 } }), ["Navy Bag"]);
    assert.deepEqual(await titles({ filters: { minimumPrice: 1_000_00.5 } }), ["Blue Bag"]);
    assert.deepEqual(await titles({ filters: { minimumPrice: Number.NaN, maximumPrice: Number.POSITIVE_INFINITY } }), ["Navy Bag", "Blue Bag"]);
    assert.deepEqual(await titles({ filters: { colors: ["navy blue"] } }), ["Navy Bag"]);
    assert.deepEqual(await titles({ filters: { colors: ["%"] } }), []);
    assert.deepEqual(await titles({ filters: { colors: ["navy", "red"] } }), ["Navy Bag"], "any of the colours is enough");
    assert.deepEqual(await titles({ filters: { verifiedOnly: true } }), []);
    await db.execute("UPDATE merchants SET verification_status = 'verified'");
    assert.deepEqual(await titles({ filters: { verifiedOnly: true } }), ["Navy Bag", "Blue Bag"]);
  });
});

async function countedSearch(db: AppDatabase, query: string): Promise<{ rows: number; titles: string[] }> {
  let rows = 0;
  const counted = new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property === "query") return async (sql: string, params?: unknown[]) => { const result = await target.query(sql, params); rows += result.length; return result; };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const titles = (await searchPublishedProducts(counted, query, 5)).map((result) => result.product.title);
  return { rows, titles };
}

async function insertItems(db: AppDatabase, storeId: string, items: Item[]): Promise<void> {
  const now = "2026-12-20T10:00:00.000Z";
  await db.transaction(async (transaction) => {
    for (const [index, item] of items.entries()) {
      const id = `item-${index}${item.attributesJson === ESCAPED ? "-odd" : ""}`;
      const price = item.price ?? 1_000_00;
      await transaction.execute(
        `INSERT INTO products (id, store_id, title, description, category, images_json, base_price, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, '[]', $6, 'published', $7, $7)`,
        [id, storeId, item.title, item.description ?? null, item.category ?? "general", price, now],
      );
      await transaction.execute(
        `INSERT INTO product_variants (id, product_id, sku, name, attributes_json, price, quantity_available, reserved_quantity, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 5, 0, 'active', $7, $7)`,
        [`${id}-v`, id, item.sku ?? `SKU-${index}`, item.name ?? "Default", item.attributesJson ?? "{}", price, now],
      );
    }
  });
}

async function withStore(fn: (db: AppDatabase, storeId: string) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348012345678", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Ada Store", category: "general", whatsappNumber: owner.phoneNumber });
    const store = await createStore(db, { merchantId: merchant.id, name: "Ada Store", slug: "ada-store" });
    await fn(db, store.id);
  } finally {
    await db.close();
  }
}
