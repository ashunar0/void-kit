// D1 のマイグレーションで PRAGMA foreign_keys=OFF が効くかを、適用の仕方ごとに試す。
// node run.mjs （Node 22.12 以上。better-sqlite3 と miniflare を使う）
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { getPlatformProxy } from 'wrangler';

const read = (f) => readFileSync(new URL(`./sql/${f}`, import.meta.url), 'utf8');
const BASE = read('0001_base.sql');
const BASE_CASCADE = BASE.replace('ON DELETE no action', 'ON DELETE cascade');
const OFF = read('0002_rebuild_foreign_keys_off.sql');
const DEFER = read('0002_rebuild_defer.sql');
const WORKAROUND = read('0002_rebuild_workaround.sql');
const split = (sql) => sql.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);

const results = [];
async function tryCase(name, fn) {
  try {
    const after = await fn();
    results.push({ case: name, result: 'OK', after });
  } catch (e) {
    results.push({ case: name, result: 'NG', error: e.message.split('\n')[0] });
  }
}

// ---- SQLite そのもの（better-sqlite3）----
function sqlite() {
  const db = new Database(':memory:');
  return db;
}
const state = (db) => ({
  foreign_keys: db.pragma('foreign_keys', { simple: true }),
  child: db.prepare('SELECT count(*) AS n FROM child').get().n,
  fk_violations: db.pragma('foreign_key_check').length,
});

await tryCase('sqlite: トランザクションの外で exec（foreign_keys=OFF）', () => {
  const db = sqlite(); db.exec(BASE); db.exec(OFF); return state(db);
});
await tryCase('sqlite: トランザクションの中で exec（foreign_keys=OFF）＝Void の vp dev / void db migrate と同じ形', () => {
  const db = sqlite(); db.exec(BASE);
  db.transaction(() => db.exec(OFF)).immediate(); return state(db);
});
await tryCase('sqlite: トランザクションの中で exec（defer_foreign_keys=ON）', () => {
  const db = sqlite(); db.exec(BASE);
  db.transaction(() => db.exec(DEFER)).immediate(); return state(db);
});
await tryCase('sqlite: トランザクションの中で exec（defer_foreign_keys=ON、子が ON DELETE CASCADE）', () => {
  const db = sqlite(); db.exec(BASE_CASCADE);
  db.transaction(() => db.exec(DEFER)).immediate(); return state(db);
});

await tryCase('sqlite: トランザクションの中で exec（子を写して消してから作り直す回避策）', () => {
  const db = sqlite(); db.exec(BASE);
  db.transaction(() => db.exec(WORKAROUND)).immediate(); return state(db);
});

// ---- D1（miniflare のローカル D1）----
// wrangler の getPlatformProxy でローカルの D1（miniflare）を使う。ケースごとに作り直す
async function d1(base = BASE) {
  const persist = mkdtempSync(join(tmpdir(), 'd1-'));
  const proxy = await getPlatformProxy({ persist: { path: persist } });
  const db = proxy.env.DB;
  for (const s of split(base)) await db.prepare(s).run();
  return { mf: proxy, db };
}
async function d1State(db) {
  return {
    foreign_keys: (await db.prepare('PRAGMA foreign_keys').first()).foreign_keys,
    child: (await db.prepare('SELECT count(*) AS n FROM child').first()).n,
  };
}
async function d1Case(name, fn, base) {
  await tryCase(name, async () => {
    const { mf, db } = await d1(base);
    try { await fn(db); return await d1State(db); } finally { await mf.dispose(); }
  });
}

await d1Case('D1: PRAGMA foreign_keys=OFF を単独で送ったあとの値', async (db) => {
  await db.prepare('PRAGMA foreign_keys=OFF').run();
});
await d1Case('D1: 1 文ずつ prepare().run()（foreign_keys=OFF）', async (db) => {
  for (const s of split(OFF)) await db.prepare(s).run();
});
await d1Case('D1: batch（foreign_keys=OFF）＝Void のデプロイ（d1-handler）・drizzle の D1 migrator と同じ形', async (db) => {
  await db.batch(split(OFF).map((s) => db.prepare(s)));
});
await d1Case('D1: batch（defer_foreign_keys=ON）', async (db) => {
  await db.batch(split(DEFER).map((s) => db.prepare(s)));
});

await d1Case('D1: batch（defer_foreign_keys=ON、子が ON DELETE CASCADE）', async (db) => {
  await db.batch(split(DEFER).map((s) => db.prepare(s)));
}, BASE_CASCADE);
await d1Case('D1: batch（defer_foreign_keys=ON、子のほうを作り直す）', async (db) => {
  await db.batch([
    'PRAGMA defer_foreign_keys=ON',
    "INSERT INTO child VALUES ('c2', 'p2')",
    "INSERT INTO parent VALUES ('p2', 'two')",
  ].map((s) => db.prepare(s)));
});
await d1Case('D1: batch（子を写して消してから作り直す回避策）', async (db) => {
  await db.batch(split(WORKAROUND).map((s) => db.prepare(s)));
});

// ---- Void のローカル用ランナーそのもの（void 1.12.1 の dist）----
const VOID_RUNNER = process.env.VOID_RUNNER;
if (VOID_RUNNER) {
  // dist は名前を縮めて export している（runner-*.mjs では runMigrations が `a`）
  const mod = await import(VOID_RUNNER);
  const runMigrations = mod.runMigrations ?? mod[process.env.VOID_RUNNER_EXPORT ?? "a"];
  for (const [label, file] of [['foreign_keys=OFF', '0002_rebuild_foreign_keys_off.sql'], ['defer_foreign_keys=ON', '0002_rebuild_defer.sql'], ['回避策', '0002_rebuild_workaround.sql']]) {
    await tryCase(`Void runMigrations（${label}）`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'void-mig-'));
      mkdirSync(join(dir, 'migrations'));
      copyFileSync(new URL('./sql/0001_base.sql', import.meta.url), join(dir, 'migrations', '0001_base.sql'));
      copyFileSync(new URL(`./sql/${file}`, import.meta.url), join(dir, 'migrations', '0002_rebuild.sql'));
      const dbPath = join(dir, 'local.sqlite');
      await runMigrations(join(dir, 'migrations'), dbPath);
      const db = new Database(dbPath); const s = state(db); db.close(); return s;
    });
  }
}

for (const r of results) console.log(JSON.stringify(r));
