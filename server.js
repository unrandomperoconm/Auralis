'use strict';
/* Servidor de Auralis: sirve el juego (public/index.html) y guarda el ranking global.
   Sin DATABASE_URL guarda en un archivo JSON (solo para probar en local).
   Con DATABASE_URL (Postgres de Render) los datos persisten entre reinicios. */
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_AURAS = Number(process.env.MAX_AURAS) || 80;                // sube este valor si añades auras
const MAX_PTS_PER_AURA = Number(process.env.MAX_PTS_PER_AURA) || 1200; // puntos máximos que puede dar una sola aura
const MIN_POST_GAP_MS = Number(process.env.MIN_POST_GAP_MS) || 8000;   // mínimo entre envíos del mismo jugador
// ----- Tienda de auras: códigos de activación -----
// SHOP_KEY  = clave secreta del gestor de la tienda (emitir códigos exige esta clave).
// SHOP_DEMO = 1 permite emitir códigos SIN clave (solo para pruebas: cualquiera podría generarse códigos).
// Sin ninguna de las dos, la tienda queda desactivada en el servidor.
const MARKET_MAX_ACTIVE = Number(process.env.MARKET_MAX_ACTIVE) || 10;   // anuncios activos por jugador
const SHOP_KEY = process.env.SHOP_KEY || '';
const SHOP_DEMO = process.env.SHOP_DEMO === '1';
const ADMIN_KEY = process.env.ADMIN_KEY || '';   // clave del creador: eventos globales y regalos para todos
const SHOP_MODE = SHOP_KEY ? 'key' : SHOP_DEMO ? 'demo' : 'off';
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 32 símbolos: sin 0/O/1/I
const newCode = () => { let s = ''; for (const x of crypto.randomBytes(12)) s += ALPH[x % 32]; return s; };   // 12 símbolos = 60 bits
const normCode = v => { const n = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return n.length === 16 && n.startsWith('AURA') ? n.slice(4) : n; };
const validCode = c => /^[A-Z2-9]{12}$/.test(c) && !/[IO]/.test(c);
const validGiftCode = c => /^REG-[A-Z2-9]{12}$/.test(c) && !/[IO]/.test(c.slice(4));
const GIFT_MAX_PER_HOUR = Number(process.env.GIFT_MAX_PER_HOUR) || 20;   // regalos que puede emitir un mismo jugador por hora
const sameKey = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const MIME = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon'};

/* ---------- Validación de lo que envía el cliente ---------- */
const text = (v, max, def = '') => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max) || def;
const int = (v, max) => { v = Number(v); return Number.isFinite(v) && v >= 0 ? Math.min(max, Math.floor(v)) : null; };
function validate(b) {
  if (!b || typeof b !== 'object') return {error: 'cuerpo inválido'};
  const pid = String(b.pid || '');
  if (!/^[a-f0-9]{16,64}$/.test(pid)) return {error: 'id inválido'};
  const p = {pid, name: text(b.name, 16, 'Jugador'), title: text(b.title, 30, 'Novato'), rar: text(b.rar, 30, '—'),
    pts: int(b.pts, 1e7), rolls: int(b.rolls, 1e10), disc: int(b.disc, 1000), play: int(b.play, 1e10), rarO: int(b.rarO, 1e12)};
  if ([p.pts, p.rolls, p.disc, p.play, p.rarO].some(v => v === null)) return {error: 'números inválidos'};
  // Comprobaciones de plausibilidad (el juego corre en el navegador, así que esto solo frena lo más burdo)
  if (p.disc > MAX_AURAS) return {error: 'demasiadas auras'};
  if (p.pts > p.disc * MAX_PTS_PER_AURA + Math.floor(p.rolls / 10) + 50) return {error: 'puntos imposibles'};
  if (p.rolls > p.play * 6 + 100) return {error: 'tiradas imposibles'};
  if (p.rarO > Math.max(50, p.rolls * 50000)) return {error: 'rareza imposible'};
  return p;
}
// Una fila por jugador: se conserva la mejor partida (por puntos) y el aura más rara de todas
function merge(old, inc, now) {
  if (!old) return {...inc, updated: now};
  const best = inc.pts >= old.pts ? inc : old;
  return {pid: inc.pid, name: inc.name, title: inc.title, pts: best.pts, rolls: best.rolls, disc: best.disc, play: best.play,
    rar: inc.rarO > old.rarO ? inc.rar : old.rar, rarO: Math.max(inc.rarO, old.rarO), updated: now};
}
const pub = (r, i, pid) => ({rank: i + 1, name: r.name, title: r.title, pts: r.pts, rolls: r.rolls, disc: r.disc, rar: r.rar, rarO: r.rarO, play: r.play, me: r.pid === pid});

/* ---------- Almacenamiento ---------- */
function createFileStore(file) {
  let db = {players: {}, codes: {}, market: {}}, timer = null;
  try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* archivo nuevo */ }
  if (!db.players) db.players = {};
  if (!db.codes) db.codes = {};
  if (!db.market) db.market = {};
  if (!db.kv) db.kv = {};
  if (!db.gifts) db.gifts = {};
  const sched = () => { if (!timer) timer = setTimeout(flush, 300); };
  const flush = () => { timer = null; try { fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file + '.tmp', JSON.stringify(db)); fs.renameSync(file + '.tmp', file); } catch (e) { console.error('No se pudo guardar:', e.message); } };
  process.on('SIGTERM', () => { if (timer) flush(); process.exit(0); });
  return {
    kind: 'archivo JSON (' + file + ')',
    ephemeral: true,
    async ping() { return true; },
    async get(pid) { return db.players[pid] || null; },
    async kvGet(k) { return db.kv[k] || null; },
    async kvSet(k, v) { db.kv[k] = v; sched(); },
    async put(p) { db.players[p.pid] = p; if (!timer) timer = setTimeout(flush, 2000); },
    // ----- Mercado de jugadores (monedas del juego) -----
    async mActive(limit) { return Object.values(db.market).filter(r => r.status === 'active').sort((a, b) => b.created - a.created).slice(0, limit); },
    async mMine(pid) { return Object.values(db.market).filter(r => r.seller === pid && r.status === 'active'); },
    async mCreate(r) {
      const d = Object.values(db.market).find(x => x.seller === r.seller && x.cid === r.cid); if (d) return {s: 'dup', r: d};
      if (Object.values(db.market).filter(x => x.seller === r.seller && x.status === 'active').length >= MARKET_MAX_ACTIVE) return {s: 'full'};
      db.market[r.id] = r; sched(); return {s: 'ok', r};
    },
    // Compra atómica: solo una persona puede pasar el anuncio de "active" a "sold"
    async mBuy(id, pid, now) {
      const r = db.market[id]; if (!r) return {s: 'none'}; if (r.seller === pid) return {s: 'own'};
      if (r.status === 'active') { r.status = 'sold'; r.buyer = pid; r.soldAt = now; sched(); return {s: 'ok', r}; }
      return {s: r.status === 'sold' && r.buyer === pid ? 'again' : 'gone', r};
    },
    async mCancel(id, pid) {
      const r = db.market[id]; if (!r || r.seller !== pid) return {s: 'none'};
      if (r.status === 'active') { r.status = 'cancelled'; sched(); return {s: 'ok'}; }
      return {s: r.status === 'cancelled' ? 'again' : 'sold'};
    },
    async mClaimList(pid) { return Object.values(db.market).filter(r => r.seller === pid && !r.claimed && (r.status === 'sold' || r.status === 'cancelled')); },
    async mAdminCancel(id) {
      const r = db.market[id]; if (!r) return {s: 'none'};
      if (r.status === 'active') { r.status = 'cancelled'; sched(); return {s: 'ok'}; }
      return {s: r.status === 'cancelled' ? 'again' : 'sold'};
    },
    async mAdminList(limit) { return Object.values(db.market).filter(r => r.status === 'active').sort((a, b) => b.price - a.price).slice(0, limit); },
    async playerStats() { const all = Object.values(db.players), now = Date.now(); return {total: all.length, active24h: all.filter(p => now - p.updated < 86400e3).length}; },
    async marketStats() {
      const all = Object.values(db.market), act = all.filter(r => r.status === 'active'), sold = all.filter(r => r.status === 'sold');
      const byAura = {}; for (const r of sold) { const k = byAura[r.aura] || (byAura[r.aura] = {aura: r.aura, count: 0, volume: 0}); k.count++; k.volume += r.price; }
      return {active: act.length, avgPriceActive: act.length ? Math.round(act.reduce((s, r) => s + r.price, 0) / act.length) : 0, maxPriceActive: act.length ? Math.max(...act.map(r => r.price)) : 0,
        soldTotal: sold.length, volumeTotal: sold.reduce((s, r) => s + r.price, 0), topAuras: Object.values(byAura).sort((a, b) => b.count - a.count).slice(0, 5)};
    },
    async codeStats() { const all = Object.values(db.codes); return {issued: all.length, redeemed: all.filter(r => r.status === 'redeemed').length}; },
    async giftStats() { const all = Object.values(db.gifts); return {issued: all.length, redeemed: all.filter(r => r.status === 'redeemed').length}; },
    async mAck(pid, ids) { let n = 0; for (const id of ids) { const r = db.market[id]; if (r && r.seller === pid && !r.claimed && r.status !== 'active') { r.claimed = true; n++; } } if (n) sched(); return n; },
    async codeIssue(r) { db.codes[r.code] = r; sched(); },
    async giftIssue(r) { db.gifts[r.code] = r; sched(); },
    async giftGet(c) { return db.gifts[c] || null; },
    async giftCountSince(sender, since) { return Object.values(db.gifts).filter(g => g.sender === sender && g.created >= since).length; },
    async giftRedeem(c, pid, now) {
      const r = db.gifts[c]; if (!r) return {s: 'none'};
      if (r.status === 'active') { r.status = 'redeemed'; r.redeemedAt = now; r.redeemedBy = pid; sched(); return {s: 'ok', r}; }
      return {s: r.redeemedBy === pid ? 'again' : 'used', r};
    },
    async codeGet(c) { return db.codes[c] || null; },
    // Canje atómico: un código solo puede pasar de "active" a "redeemed" una vez
    async codeRedeem(c, pid, now) {
      const r = db.codes[c]; if (!r) return {s: 'none'};
      if (r.status === 'active') { r.status = 'redeemed'; r.redeemedAt = now; r.redeemedBy = pid; sched(); return {s: 'ok', r}; }
      return {s: r.redeemedBy === pid ? 'again' : 'used', r};
    },
    async boards(limit, pid) {
      const all = Object.values(db.players);
      const byPts = [...all].sort((a, b) => b.pts - a.pts || a.updated - b.updated);
      const byRare = [...all].sort((a, b) => b.rarO - a.rarO || a.updated - b.updated);
      const mi = byPts.findIndex(r => r.pid === pid);
      return {total: all.length, byPts: byPts.slice(0, limit).map((r, i) => pub(r, i, pid)), byRare: byRare.slice(0, limit).map((r, i) => pub(r, i, pid)),
        me: mi >= 0 ? {rank: mi + 1, pts: byPts[mi].pts} : null};
    }
  };
}
const mRow = r => ({id: r.id, seller: r.seller, name: r.seller_name, aura: r.aura, price: Number(r.price), rolled: r.rolled, status: r.status, buyer: r.buyer, created: Number(r.created), soldAt: Number(r.sold_at), claimed: r.claimed, cid: r.cid});
const codeRow = r => ({code: r.code, aura: r.aura, no: r.no, price: r.price, status: r.status, created: Number(r.created), redeemedAt: Number(r.redeemed_at), redeemedBy: r.redeemed_by});
const giftRow = r => ({code: r.code, aura: r.aura, from: r.from_name, sender: r.sender, status: r.status, created: Number(r.created), redeemedAt: Number(r.redeemed_at), redeemedBy: r.redeemed_by});
function createPgStore(rawUrl) {
  let Pool;
  try { ({Pool} = require('pg')); } catch (e) { throw new Error('Falta el módulo "pg". Ejecuta npm install.'); }
  // El SSL se configura aquí; se quita "sslmode" de la URL para que no lo pise (Neon y Supabase lo incluyen)
  let url = rawUrl; try { const u = new URL(rawUrl); u.searchParams.delete('sslmode'); u.searchParams.delete('ssl'); url = u.toString(); } catch (e) { /* se usa tal cual */ }
  const ssl = process.env.PGSSL === 'disable' || /localhost|127\.0\.0\.1/.test(url) ? false : {rejectUnauthorized: false};
  const pool = new Pool({connectionString: url, ssl, max: 5, idleTimeoutMillis: 10000, connectionTimeoutMillis: 20000});
  pool.on('error', e => console.error('Error en una conexión inactiva de la base de datos:', e.message));   // evita que el servidor se caiga
  // La tabla se crea al primer uso (con reintento), así el servidor arranca aunque la base tarde en despertar
  let ready = null;
  const ensure = () => ready || (ready = (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS players (
      pid TEXT PRIMARY KEY, name TEXT NOT NULL, title TEXT NOT NULL, pts INTEGER NOT NULL, rolls BIGINT NOT NULL,
      disc INTEGER NOT NULL, play BIGINT NOT NULL, rar TEXT NOT NULL, rar_o DOUBLE PRECISION NOT NULL, updated BIGINT NOT NULL)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS shop_codes (
      code TEXT PRIMARY KEY, aura TEXT NOT NULL, no TEXT NOT NULL, price INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      created BIGINT NOT NULL, redeemed_at BIGINT NOT NULL DEFAULT 0, redeemed_by TEXT NOT NULL DEFAULT '')`);
    await pool.query(`CREATE TABLE IF NOT EXISTS market (
      id TEXT PRIMARY KEY, cid TEXT NOT NULL, seller TEXT NOT NULL, seller_name TEXT NOT NULL, aura TEXT NOT NULL, price BIGINT NOT NULL, rolled BOOLEAN NOT NULL DEFAULT false,
      status TEXT NOT NULL DEFAULT 'active', buyer TEXT NOT NULL DEFAULT '', created BIGINT NOT NULL, sold_at BIGINT NOT NULL DEFAULT 0, claimed BOOLEAN NOT NULL DEFAULT false)`);
    await pool.query('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    await pool.query(`CREATE TABLE IF NOT EXISTS gift_codes (
      code TEXT PRIMARY KEY, aura TEXT NOT NULL, from_name TEXT NOT NULL, sender TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', created BIGINT NOT NULL, redeemed_at BIGINT NOT NULL DEFAULT 0, redeemed_by TEXT NOT NULL DEFAULT '')`);
    await pool.query('CREATE INDEX IF NOT EXISTS gift_sender_idx ON gift_codes (sender, created)');
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS market_cid_idx ON market (seller, cid)');
    await pool.query('CREATE INDEX IF NOT EXISTS market_status_idx ON market (status, created DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS players_pts_idx ON players (pts DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS players_rar_idx ON players (rar_o DESC)');
    // Supabase expone por defecto las tablas del esquema public a través de su API pública. Activar RLS sin políticas
    // la bloquea; este servidor es el dueño de las tablas y no se ve afectado. En otras bases (Neon...) no cambia nada.
    for (const t of ['players', 'shop_codes', 'market', 'kv', 'gift_codes']) await pool.query('ALTER TABLE ' + t + ' ENABLE ROW LEVEL SECURITY').catch(e => console.warn('No se pudo activar RLS en ' + t + ':', e.message));
  })().catch(e => { ready = null; throw e; }));
  const row = r => ({pid: r.pid, name: r.name, title: r.title, pts: r.pts, rolls: Number(r.rolls), disc: r.disc, play: Number(r.play), rar: r.rar, rarO: r.rar_o, updated: Number(r.updated)});
  return {
    kind: 'PostgreSQL',
    ensure,
    async ping() { await ensure(); await pool.query('SELECT 1'); return true; },
    async kvGet(k) { await ensure(); const q = await pool.query('SELECT v FROM kv WHERE k=$1', [k]); return q.rows[0] ? JSON.parse(q.rows[0].v) : null; },
    async kvSet(k, v) { await ensure(); await pool.query('INSERT INTO kv (k,v) VALUES ($1,$2) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v', [k, JSON.stringify(v)]); },
    async get(pid) { await ensure(); const r = await pool.query('SELECT * FROM players WHERE pid=$1', [pid]); return r.rows[0] ? row(r.rows[0]) : null; },
    async put(p) {
      await ensure();
      await pool.query(`INSERT INTO players (pid,name,title,pts,rolls,disc,play,rar,rar_o,updated) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (pid) DO UPDATE SET name=$2,title=$3,pts=$4,rolls=$5,disc=$6,play=$7,rar=$8,rar_o=$9,updated=$10`,
        [p.pid, p.name, p.title, p.pts, p.rolls, p.disc, p.play, p.rar, p.rarO, p.updated]);
    },
    async mActive(limit) { await ensure(); const q = await pool.query("SELECT * FROM market WHERE status='active' ORDER BY created DESC LIMIT $1", [limit]); return q.rows.map(mRow); },
    async mMine(pid) { await ensure(); const q = await pool.query("SELECT * FROM market WHERE seller=$1 AND status='active'", [pid]); return q.rows.map(mRow); },
    async mCreate(r) {
      await ensure();
      const d = await pool.query('SELECT * FROM market WHERE seller=$1 AND cid=$2', [r.seller, r.cid]); if (d.rows[0]) return {s: 'dup', r: mRow(d.rows[0])};
      const n = await pool.query("SELECT count(*)::int AS n FROM market WHERE seller=$1 AND status='active'", [r.seller]); if (n.rows[0].n >= MARKET_MAX_ACTIVE) return {s: 'full'};
      await pool.query('INSERT INTO market (id,cid,seller,seller_name,aura,price,rolled,status,created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING', [r.id, r.cid, r.seller, r.name, r.aura, r.price, !!r.rolled, 'active', r.created]);
      return {s: 'ok', r};
    },
    async mBuy(id, pid, now) {
      await ensure();
      const u = await pool.query("UPDATE market SET status='sold', buyer=$2, sold_at=$3 WHERE id=$1 AND status='active' AND seller<>$2 RETURNING *", [id, pid, now]);
      if (u.rows[0]) return {s: 'ok', r: mRow(u.rows[0])};
      const q = await pool.query('SELECT * FROM market WHERE id=$1', [id]); if (!q.rows[0]) return {s: 'none'};
      const r = mRow(q.rows[0]); if (r.seller === pid) return {s: 'own'};
      return {s: r.status === 'sold' && r.buyer === pid ? 'again' : 'gone', r};
    },
    async mCancel(id, pid) {
      await ensure();
      const u = await pool.query("UPDATE market SET status='cancelled' WHERE id=$1 AND seller=$2 AND status='active' RETURNING id", [id, pid]);
      if (u.rows[0]) return {s: 'ok'};
      const q = await pool.query('SELECT status FROM market WHERE id=$1 AND seller=$2', [id, pid]); if (!q.rows[0]) return {s: 'none'};
      return {s: q.rows[0].status === 'cancelled' ? 'again' : 'sold'};
    },
    async mClaimList(pid) { await ensure(); const q = await pool.query("SELECT * FROM market WHERE seller=$1 AND claimed=false AND status IN ('sold','cancelled')", [pid]); return q.rows.map(mRow); },
    async mAdminCancel(id) {
      await ensure();
      const u = await pool.query("UPDATE market SET status='cancelled' WHERE id=$1 AND status='active' RETURNING id", [id]);
      if (u.rows[0]) return {s: 'ok'};
      const q = await pool.query('SELECT status FROM market WHERE id=$1', [id]); if (!q.rows[0]) return {s: 'none'};
      return {s: q.rows[0].status === 'cancelled' ? 'again' : 'sold'};
    },
    async mAdminList(limit) { await ensure(); const q = await pool.query("SELECT * FROM market WHERE status='active' ORDER BY price DESC LIMIT $1", [limit]); return q.rows.map(mRow); },
    async playerStats() {
      await ensure();
      const q = await pool.query('SELECT count(*)::int AS total, count(*) FILTER (WHERE updated > $1)::int AS active FROM players', [Date.now() - 86400e3]);
      return {total: q.rows[0].total, active24h: q.rows[0].active};
    },
    async marketStats() {
      await ensure();
      const a = await pool.query("SELECT count(*)::int AS n, COALESCE(round(avg(price)),0)::bigint AS avg, COALESCE(max(price),0)::bigint AS mx FROM market WHERE status='active'");
      const s = await pool.query("SELECT count(*)::int AS n, COALESCE(sum(price),0)::bigint AS vol FROM market WHERE status='sold'");
      const t = await pool.query("SELECT aura, count(*)::int AS count, sum(price)::bigint AS volume FROM market WHERE status='sold' GROUP BY aura ORDER BY count DESC LIMIT 5");
      return {active: a.rows[0].n, avgPriceActive: Number(a.rows[0].avg), maxPriceActive: Number(a.rows[0].mx), soldTotal: s.rows[0].n, volumeTotal: Number(s.rows[0].vol),
        topAuras: t.rows.map(r => ({aura: r.aura, count: r.count, volume: Number(r.volume)}))};
    },
    async codeStats() { await ensure(); const q = await pool.query("SELECT count(*)::int AS total, count(*) FILTER (WHERE status='redeemed')::int AS red FROM shop_codes"); return {issued: q.rows[0].total, redeemed: q.rows[0].red}; },
    async giftStats() { await ensure(); const q = await pool.query("SELECT count(*)::int AS total, count(*) FILTER (WHERE status='redeemed')::int AS red FROM gift_codes"); return {issued: q.rows[0].total, redeemed: q.rows[0].red}; },
    async mAck(pid, ids) { await ensure(); const q = await pool.query("UPDATE market SET claimed=true WHERE seller=$1 AND claimed=false AND status<>'active' AND id = ANY($2::text[])", [pid, ids]); return q.rowCount; },
    async codeIssue(r) { await ensure(); await pool.query('INSERT INTO shop_codes (code,aura,no,price,status,created) VALUES ($1,$2,$3,$4,$5,$6)', [r.code, r.aura, r.no, r.price, 'active', r.created]); },
    async giftIssue(r) { await ensure(); await pool.query('INSERT INTO gift_codes (code,aura,from_name,sender,status,created) VALUES ($1,$2,$3,$4,$5,$6)', [r.code, r.aura, r.from, r.sender, 'active', r.created]); },
    async giftGet(c) { await ensure(); const q = await pool.query('SELECT * FROM gift_codes WHERE code=$1', [c]); return q.rows[0] ? giftRow(q.rows[0]) : null; },
    async giftCountSince(sender, since) { await ensure(); const q = await pool.query('SELECT count(*)::int AS n FROM gift_codes WHERE sender=$1 AND created>=$2', [sender, since]); return q.rows[0].n; },
    async giftRedeem(c, pid, now) {
      await ensure();
      const u = await pool.query("UPDATE gift_codes SET status='redeemed', redeemed_at=$2, redeemed_by=$3 WHERE code=$1 AND status='active' RETURNING *", [c, now, pid]);
      if (u.rows[0]) return {s: 'ok', r: giftRow(u.rows[0])};
      const q = await pool.query('SELECT * FROM gift_codes WHERE code=$1', [c]); if (!q.rows[0]) return {s: 'none'};
      const r = giftRow(q.rows[0]); return {s: r.redeemedBy === pid ? 'again' : 'used', r};
    },
    async codeGet(c) { await ensure(); const q = await pool.query('SELECT * FROM shop_codes WHERE code=$1', [c]); return q.rows[0] ? codeRow(q.rows[0]) : null; },
    async codeRedeem(c, pid, now) {
      await ensure();
      const u = await pool.query("UPDATE shop_codes SET status='redeemed', redeemed_at=$2, redeemed_by=$3 WHERE code=$1 AND status='active' RETURNING *", [c, now, pid]);
      if (u.rows[0]) return {s: 'ok', r: codeRow(u.rows[0])};
      const q = await pool.query('SELECT * FROM shop_codes WHERE code=$1', [c]); if (!q.rows[0]) return {s: 'none'};
      const r = codeRow(q.rows[0]); return {s: r.redeemedBy === pid ? 'again' : 'used', r};
    },
    async boards(limit, pid) {
      await ensure();
      const [a, b, t, m] = await Promise.all([
        pool.query('SELECT * FROM players ORDER BY pts DESC, updated ASC LIMIT $1', [limit]),
        pool.query('SELECT * FROM players ORDER BY rar_o DESC, updated ASC LIMIT $1', [limit]),
        pool.query('SELECT count(*)::int AS n FROM players'),
        pid ? pool.query('SELECT pts, (SELECT count(*)::int + 1 FROM players WHERE pts > p.pts) AS rank FROM players p WHERE pid=$1', [pid]) : Promise.resolve({rows: []})
      ]);
      return {total: t.rows[0].n, byPts: a.rows.map((r, i) => pub(row(r), i, pid)), byRare: b.rows.map((r, i) => pub(row(r), i, pid)),
        me: m.rows[0] ? {rank: m.rows[0].rank, pts: m.rows[0].pts} : null};
    }
  };
}

/* ---------- HTTP ---------- */
const lastPost = new Map(), ipHits = new Map(), cache = new Map();
setInterval(() => { const t = Date.now(); for (const [k, v] of lastPost) if (t - v > 3600e3) lastPost.delete(k); for (const [k, v] of ipHits) if (!v.some(x => t - x < 60e3)) ipHits.delete(k); }, 600e3).unref();
const CORS = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type'};
function send(res, code, obj, extra = {}) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...CORS, ...extra});
  res.end(body);
}
function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > limit) { if (n - c.length <= limit) reject(Object.assign(new Error('demasiado grande'), {status: 413})); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(new Error('JSON inválido')); } });
    req.on('error', reject);
  });
}
function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }

function makeApp(store) {
  async function api(req, res, url) {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (url.pathname === '/api/health') {
      let db = true; try { await store.ping(); } catch (e) { db = false; console.error('Base de datos no disponible:', e.message); }
      return send(res, 200, {ok: true, storage: store.kind, db, persistent: !store.ephemeral, shop: SHOP_MODE, admin: !!ADMIN_KEY});
    }
    if (url.pathname === '/api/leaderboard' && req.method === 'GET') {
      const limit = Math.max(1, Math.min(100, parseInt(url.searchParams.get('limit')) || 50));
      const pid = /^[a-f0-9]{16,64}$/.test(url.searchParams.get('pid') || '') ? url.searchParams.get('pid') : '';
      const key = limit + ':' + pid, hit = cache.get(key);
      if (hit && Date.now() - hit.t < 5000) return send(res, 200, hit.v);
      const v = await store.boards(limit, pid); cache.set(key, {t: Date.now(), v}); if (cache.size > 500) cache.clear();
      return send(res, 200, v);
    }
    if (url.pathname === '/api/score' && req.method === 'POST') {
      const ip = clientIp(req), now = Date.now(), hits = (ipHits.get(ip) || []).filter(x => now - x < 60e3);
      if (hits.length >= 40) return send(res, 429, {error: 'demasiadas peticiones'});
      hits.push(now); ipHits.set(ip, hits);
      let body; try { body = await readBody(req); } catch (e) { return send(res, e.status || 400, {error: e.message}, e.status ? {Connection: 'close'} : {}); }
      const p = validate(body); if (p.error) return send(res, 422, {error: p.error});
      if (now - (lastPost.get(p.pid) || 0) < MIN_POST_GAP_MS) return send(res, 429, {error: 'espera unos segundos'});
      lastPost.set(p.pid, now);
      const merged = merge(await store.get(p.pid), p, now); await store.put(merged); cache.clear();
      return send(res, 200, {ok: true, pts: merged.pts});
    }
    // ---------- Tienda ----------
    if (url.pathname.startsWith('/api/shop/')) return await shopApi(req, res, url);
    if (url.pathname.startsWith('/api/market/')) return await marketApi(req, res, url);
    if (url.pathname.startsWith('/api/admin/')) return await adminApi(req, res, url);
    if (url.pathname.startsWith('/api/gift/')) return await giftApi(req, res, url);
    return send(res, 404, {error: 'no existe'});
  }
  const shopHits = new Map();
  function limited(ip, kind, max) {
    const k = kind + ':' + ip, now = Date.now(), h = (shopHits.get(k) || []).filter(x => now - x < 60e3);
    if (h.length >= max) return true; h.push(now); shopHits.set(k, h); if (shopHits.size > 5000) shopHits.clear(); return false;
  }
  // ---------- Regalos entre jugadores: el servidor emite y canjea el código ----------
  // Antes el código lo "firmaba" el propio navegador con una sal fija escrita en el juego: cualquiera podía
  // fabricar uno para cualquier aura sin servidor, y un mismo código se podía canjear en varios dispositivos
  // porque "ya canjeado" solo se recordaba en cada navegador. Ahora el código lo genera y recuerda el servidor.
  async function giftApi(req, res, url) {
    const ip = clientIp(req), pidOk = v => /^[a-f0-9]{16,64}$/.test(String(v || ''));
    if (req.method !== 'POST') return send(res, 405, {error: 'método no permitido'});
    let b; try { b = await readBody(req); } catch (e) { return send(res, e.status || 400, {error: e.message}, e.status ? {Connection: 'close'} : {}); }
    if (!pidOk(b.pid)) return send(res, 422, {error: 'id de jugador inválido'});
    if (limited(ip, 'gift', 60)) return send(res, 429, {error: 'Demasiadas peticiones. Espera un minuto.'});
    if (url.pathname === '/api/gift/issue') {
      const aura = String(b.aura || '');
      if (!/^[a-z0-9-]{2,60}$/.test(aura)) return send(res, 422, {error: 'aura no válida'});
      const since = Date.now() - 3600e3, n = await store.giftCountSince(b.pid, since);
      if (n >= GIFT_MAX_PER_HOUR) return send(res, 429, {error: 'Has regalado demasiadas auras esta hora. Espera un poco.'});
      const code = 'REG-' + newCode();
      await store.giftIssue({code, aura, from: text(b.from, 16, 'Alguien'), sender: b.pid, status: 'active', created: Date.now(), redeemedAt: 0, redeemedBy: ''});
      return send(res, 200, {code});
    }
    if (url.pathname === '/api/gift/redeem') {
      const code = String(b.code || '').trim().toUpperCase();
      if (!validGiftCode(code)) return send(res, 422, {error: 'Ese código no tiene el formato de un regalo (REG-…).'});
      const r = await store.giftRedeem(code, b.pid, Date.now());
      if (r.s === 'none') return send(res, 404, {error: 'Ese código no existe.'});
      if (r.s === 'used') return send(res, 409, {error: 'Este regalo ya lo canjeó otra persona.'});
      return send(res, 200, {aura: r.r.aura, from: r.r.from, again: r.s === 'again'});
    }
    return send(res, 404, {error: 'no existe'});
  }
  // ---------- Modo creador: eventos globales y regalos para todos ----------
  // /api/admin/feed es público (los juegos lo leen). Crear o borrar exige ADMIN_KEY.
  async function adminApi(req, res, url) {
    const ip = clientIp(req), now = Date.now(), pidOk = v => /^[a-f0-9]{16,64}$/.test(String(v || ''));
    const load = async () => { const d = (await store.kvGet('admin')) || {}; return {events: (d.events || []).filter(e => e.end > now), gifts: (d.gifts || []).filter(g => g.expires > now), msgs: (d.msgs || []).filter(m => m.end > now)}; };
    const giftPub = g => ({id: g.id, aura: g.aura, msg: g.msg, created: g.created, expires: g.expires, max: g.max || 0, left: g.max ? Math.max(0, g.max - (g.claimedBy || []).length) : null});
    if (url.pathname === '/api/admin/feed' && req.method === 'GET') { const d = await load(); return send(res, 200, {now, events: d.events, gifts: d.gifts.map(giftPub), msgs: d.msgs}); }
    if (req.method !== 'POST') return send(res, 405, {error: 'método no permitido'});
    let b; try { b = await readBody(req); } catch (e) { return send(res, e.status || 400, {error: e.message}, e.status ? {Connection: 'close'} : {}); }
    // Reclamar un regalo con cupo limitado (lo llama cualquier jugador al recibirlo; no exige la clave de creador).
    if (url.pathname === '/api/admin/gift/claim') {
      if (!pidOk(b.pid)) return send(res, 422, {error: 'id de jugador inválido'});
      if (limited(ip, 'gclaim', 60)) return send(res, 429, {error: 'demasiadas peticiones'});
      const d = await load(), g = d.gifts.find(x => x.id === String(b.id || ''));
      if (!g) return send(res, 404, {error: 'Ese regalo ya no está disponible.'});
      g.claimedBy = g.claimedBy || [];
      if (g.claimedBy.includes(b.pid)) return send(res, 200, {ok: true, again: true, left: g.max ? Math.max(0, g.max - g.claimedBy.length) : null});
      if (g.max && g.claimedBy.length >= g.max) return send(res, 409, {error: 'Este regalo ya se ha agotado.'});
      g.claimedBy.push(b.pid); await store.kvSet('admin', d);
      return send(res, 200, {ok: true, left: g.max ? Math.max(0, g.max - g.claimedBy.length) : null});
    }
    if (!ADMIN_KEY) return send(res, 503, {error: 'El modo creador no está activado en el servidor (define ADMIN_KEY en Render).'});
    if (limited(ip, 'adm', 15)) return send(res, 429, {error: 'Demasiados intentos. Espera un minuto.'});
    if (!sameKey(b.key || '', ADMIN_KEY)) return send(res, 403, {error: 'Clave de creador incorrecta.'});
    // Estadísticas del servidor (solo lectura).
    if (url.pathname === '/api/admin/stats') {
      const [pl, mk, sc, gc] = await Promise.all([store.playerStats(), store.marketStats(), store.codeStats(), store.giftStats()]);
      return send(res, 200, {players: pl, market: mk, shop: sc, gifts: gc});
    }
    // Quitar un anuncio del mercado (precio desorbitado, abuso…). Al vendedor se le devuelve el aura, no monedas.
    if (url.pathname === '/api/admin/market/list') {
      const items = (await store.mAdminList(200)).map(r => ({id: r.id, name: r.name, aura: r.aura, price: r.price, created: r.created}));
      return send(res, 200, {items});
    }
    if (url.pathname === '/api/admin/market/remove') {
      const r = await store.mAdminCancel(String(b.id || ''));
      if (r.s === 'none') return send(res, 404, {error: 'Ese anuncio ya no existe.'});
      if (r.s === 'sold') return send(res, 409, {error: 'Justo se acaba de vender.'});
      return send(res, 200, {ok: true});
    }
    const d = await load(), id = crypto.randomBytes(6).toString('hex');
    if (url.pathname === '/api/admin/check') return send(res, 200, {ok: true});
    if (url.pathname === '/api/admin/event') {
      const luck = Number(b.luck), sec = int(b.seconds, 604800);
      if (!(luck >= 1 && luck <= 1000) || !sec || sec < 1) return send(res, 422, {error: 'Luck entre 1 y 1000 y duración entre 1 segundo y 7 días.'});
      if (d.events.length >= 10) return send(res, 409, {error: 'Ya hay 10 eventos activos. Borra alguno.'});
      d.events.push({id, title: text(b.title, 40, 'Evento'), msg: text(b.msg, 120), luck: Math.round(luck * 100) / 100, start: now, end: now + sec * 1000});
    } else if (url.pathname === '/api/admin/gift') {
      const aura = String(b.aura || ''), min = int(b.minutes, 43200), max = int(b.max, 100000);
      if (!/^[a-z0-9-]{2,60}$/.test(aura) || !min || min < 1) return send(res, 422, {error: 'Elige un aura y entre 1 minuto y 30 días de plazo.'});
      if (d.gifts.length >= 30) return send(res, 409, {error: 'Ya hay 30 regalos activos. Borra alguno.'});
      d.gifts.push({id, aura, msg: text(b.msg, 120), created: now, expires: now + min * 60e3, max: max || 0, claimedBy: []});
    } else if (url.pathname === '/api/admin/msg') {
      const tx = text(b.text, 200), min = int(b.minutes, 1440);
      if (!tx || !min || min < 1) return send(res, 422, {error: 'Escribe un mensaje y una duración entre 1 y 1440 minutos.'});
      if (d.msgs.length >= 10) return send(res, 409, {error: 'Ya hay 10 mensajes activos. Quita alguno.'});
      d.msgs.push({id, text: tx, created: now, end: now + min * 60e3});
    } else if (url.pathname === '/api/admin/remove') {
      const rid = String(b.id || ''); d.events = d.events.filter(e => e.id !== rid); d.gifts = d.gifts.filter(g => g.id !== rid); d.msgs = d.msgs.filter(m => m.id !== rid);
    } else return send(res, 404, {error: 'no existe'});
    await store.kvSet('admin', d);
    return send(res, 200, {ok: true, id, events: d.events, gifts: d.gifts.map(giftPub), msgs: d.msgs});
  }
  // ---------- Mercado de jugadores: se paga con monedas del juego ----------
  // El servidor solo hace de intermediario: guarda los anuncios y garantiza que cada uno se compre UNA vez.
  // Las monedas y el inventario viven en el navegador de cada jugador (como todo el juego).
  async function marketApi(req, res, url) {
    const ip = clientIp(req), pidOk = v => /^[a-f0-9]{16,64}$/.test(String(v || ''));
    const body = async () => { try { return [await readBody(req)]; } catch (e) { send(res, e.status || 400, {error: e.message}, e.status ? {Connection: 'close'} : {}); return null; } };
    const pub = (r, pid) => ({id: r.id, name: r.name, aura: r.aura, price: r.price, created: r.created, mine: r.seller === pid, cid: r.seller === pid ? r.cid : undefined});
    if (url.pathname === '/api/market/list' && req.method === 'GET') {
      if (limited(ip, 'mlist', 120)) return send(res, 429, {error: 'demasiadas peticiones'});
      const pid = pidOk(url.searchParams.get('pid')) ? url.searchParams.get('pid') : '';
      const items = (await store.mActive(300)).map(r => pub(r, pid));
      if (pid) { const mine = await store.mMine(pid); for (const r of mine) if (!items.some(x => x.id === r.id)) items.push(pub(r, pid)); }
      return send(res, 200, {items});
    }
    if (url.pathname === '/api/market/claim' && req.method === 'GET') {      // lo que me han comprado / anuncios cancelados, pendiente de cobrar
      if (limited(ip, 'mlist', 120)) return send(res, 429, {error: 'demasiadas peticiones'});
      const pid = url.searchParams.get('pid'); if (!pidOk(pid)) return send(res, 422, {error: 'jugador no válido'});
      const rows = await store.mClaimList(pid);
      return send(res, 200, {items: rows.map(r => ({id: r.id, type: r.status, aura: r.aura, price: r.price, rolled: !!r.rolled, soldAt: r.soldAt || 0}))});
    }
    if (req.method !== 'POST') return send(res, 404, {error: 'no existe'});
    if (limited(ip, 'mwrite', 40)) return send(res, 429, {error: 'demasiadas peticiones, espera un momento'});
    const bb = await body(); if (!bb) return; const b = bb[0], pid = String(b.pid || '');
    if (!pidOk(pid)) return send(res, 422, {error: 'jugador no válido'});
    if (url.pathname === '/api/market/sell') {
      const aura = String(b.aura || ''), price = Math.floor(Number(b.price)), cid = String(b.cid || '');
      if (!/^[a-z0-9-]{2,60}$/.test(aura) || !(price >= 1 && price <= 1e15) || !/^[a-zA-Z0-9]{8,40}$/.test(cid)) return send(res, 422, {error: 'datos del anuncio no válidos'});
      const r = await store.mCreate({id: crypto.randomBytes(8).toString('hex'), cid, seller: pid, name: text(b.name, 16, 'Jugador'), aura, price, rolled: !!b.rolled, status: 'active', buyer: '', soldAt: 0, claimed: false, created: Date.now()});
      if (r.s === 'full') return send(res, 409, {error: 'Ya tienes ' + MARKET_MAX_ACTIVE + ' anuncios activos. Cancela alguno o espera a que se vendan.'});
      return send(res, 200, {ok: true, id: r.r.id, dup: r.s === 'dup'});
    }
    if (url.pathname === '/api/market/buy') {
      const r = await store.mBuy(String(b.id || ''), pid, Date.now());
      if (r.s === 'none') return send(res, 404, {error: 'Ese anuncio ya no existe.'});
      if (r.s === 'own') return send(res, 403, {error: 'No puedes comprar tu propia aura.'});
      if (r.s === 'gone') return send(res, 409, {error: 'Alguien se te ha adelantado: ya no está disponible.'});
      return send(res, 200, {ok: true, aura: r.r.aura, price: r.r.price, sellerName: r.r.name, again: r.s === 'again'});
    }
    if (url.pathname === '/api/market/cancel') {
      const r = await store.mCancel(String(b.id || ''), pid);
      if (r.s === 'none') return send(res, 404, {error: 'Ese anuncio no es tuyo o no existe.'});
      if (r.s === 'sold') return send(res, 409, {error: 'Ya se ha vendido: tus monedas te llegarán enseguida.'});
      return send(res, 200, {ok: true});
    }
    if (url.pathname === '/api/market/ack') {
      const ids = Array.isArray(b.ids) ? b.ids.slice(0, 100).map(String) : [];
      return send(res, 200, {ok: true, n: await store.mAck(pid, ids)});
    }
    return send(res, 404, {error: 'no existe'});
  }
  async function shopApi(req, res, url) {
    const ip = clientIp(req);
    // Emitir un código (lo llama la tienda tras confirmar el pago)
    if (url.pathname === '/api/shop/issue' && req.method === 'POST') {
      if (SHOP_MODE === 'off') return send(res, 503, {error: 'La tienda no está activada en el servidor (falta SHOP_KEY).'});
      if (limited(ip, 'issue', SHOP_MODE === 'key' ? 60 : 10)) return send(res, 429, {error: 'demasiadas peticiones'});
      let b; try { b = await readBody(req); } catch (e) { return send(res, e.status || 400, {error: e.message}, e.status ? {Connection: 'close'} : {}); }
      if (SHOP_MODE === 'key' && !sameKey(b.key || '', SHOP_KEY)) return send(res, 403, {error: 'Clave de la tienda incorrecta.'});
      const aura = String(b.aura || ''), no = text(b.no, 24), price = int(b.price, 1e6);
      if (!/^[a-z0-9-]{2,60}$/.test(aura) || price === null || !no) return send(res, 422, {error: 'datos del pedido no válidos'});
      let code; for (let i = 0; i < 5; i++) { code = newCode(); if (!await store.codeGet(code)) break; code = null; }
      if (!code) return send(res, 500, {error: 'no se pudo generar un código'});
      await store.codeIssue({code, aura, no, price, status: 'active', created: Date.now()});
      return send(res, 200, {ok: true, code: 'AURA-' + code.slice(0, 4) + '-' + code.slice(4, 8) + '-' + code.slice(8), no});
    }
    // Consultar el estado de un código (no lo gasta)
    if (url.pathname === '/api/shop/status' && req.method === 'GET') {
      if (limited(ip, 'status', 60)) return send(res, 429, {error: 'demasiadas peticiones'});
      const c = normCode(url.searchParams.get('code')); if (!validCode(c)) return send(res, 200, {status: 'none'});
      const r = await store.codeGet(c); if (!r) return send(res, 200, {status: 'none'});
      return send(res, 200, {status: r.status, aura: r.aura, no: r.no, redeemedAt: r.redeemedAt || 0});
    }
    // Canjear un código (lo llama Auralis). Solo funciona una vez.
    if (url.pathname === '/api/shop/redeem' && req.method === 'POST') {
      if (limited(ip, 'redeem', 15)) return send(res, 429, {error: 'demasiados intentos, espera un minuto'});
      let b; try { b = await readBody(req); } catch (e) { return send(res, e.status || 400, {error: e.message}, e.status ? {Connection: 'close'} : {}); }
      const c = normCode(b.code), pid = String(b.pid || '');
      if (!validCode(c)) return send(res, 404, {error: 'Código no válido.'});
      if (!/^[a-f0-9]{16,64}$/.test(pid)) return send(res, 422, {error: 'jugador no válido'});
      const r = await store.codeRedeem(c, pid, Date.now());
      if (r.s === 'none') return send(res, 404, {error: 'Código no válido.'});
      if (r.s === 'used') return send(res, 409, {error: 'Este código ya fue canjeado.'});
      return send(res, 200, {ok: true, aura: r.r.aura, no: r.r.no, again: r.s === 'again'});
    }
    return send(res, 404, {error: 'no existe'});
  }
  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    let rel = decodeURIComponent(url.pathname); if (rel === '/') rel = '/index.html';
    const file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'}); return res.end('No encontrado'); }
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, {'Content-Type': MIME[ext] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'});
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  }
  return async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      return serveStatic(req, res, url);
    } catch (e) { console.error(e); if (!res.headersSent) send(res, 500, {error: 'error del servidor'}); }
  };
}

async function main() {
  const store = process.env.DATABASE_URL ? createPgStore(process.env.DATABASE_URL)
    : createFileStore(process.env.DATA_FILE || path.join(__dirname, 'data', 'players.json'));
  console.log('Tienda de auras: ' + (SHOP_MODE === 'key' ? 'activada (con SHOP_KEY)' : SHOP_MODE === 'demo' ? 'modo DEMO sin clave (solo pruebas)' : 'desactivada (define SHOP_KEY para activarla)'));
  if (store.ephemeral) console.warn('AVISO: sin DATABASE_URL los datos se guardan en un archivo y se pierden cuando Render apaga o redespliega el servicio.');
  if (store.ensure) store.ensure().catch(e => console.error('No se pudo preparar la base de datos (se reintentará):', e.message));
  http.createServer(makeApp(store)).listen(PORT, '0.0.0.0', () => console.log(`Auralis en el puerto ${PORT} · almacenamiento: ${store.kind}`));
}
main().catch(e => { console.error(e); process.exit(1); });
