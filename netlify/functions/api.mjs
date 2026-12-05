// CloverChess backend: one Netlify Function + Netlify Blobs (a tiny built-in database).
import crypto from 'node:crypto';

const NAME_RE = /^[a-zA-Z0-9_]{3,16}$/;
const DEV_NAME = 'clover'; // whoever registers this name first becomes DEV
const hash = (pass, salt) => crypto.scryptSync(pass, salt, 32).toString('hex');
const J = (status, json) => ({ status, json });
const err = (status, error) => J(status, { error });

const pub = u => ({
  name: u.name, rating: u.rating, created: u.created, bio: u.bio || '',
  icons: u.icons || [], icon: u.icon || null, pfp: u.pfp || null,
  dev: !!u.dev, banned: !!u.banned, tempBanUntil: u.tempBanUntil || 0, lbBan: !!u.lbBan,
});
const getUser = (store, name) => store.get('u:' + String(name).toLowerCase(), { type: 'json' });
const putUser = (store, u) => store.setJSON('u:' + u.name.toLowerCase(), u);

async function auth(store, token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return null;
  const s = await store.get('s:' + token, { type: 'json' });
  if (!s) return null;
  const u = await getUser(store, s.name);
  return u && u.uid === s.uid ? u : null;
}
async function newSession(store, u) {
  const token = crypto.randomBytes(24).toString('hex');
  await store.setJSON('s:' + token, { name: u.name, uid: u.uid });
  return token;
}
async function listJson(store, prefix) {
  const { blobs } = await store.list({ prefix });
  const all = await Promise.all(blobs.map(b => store.get(b.key, { type: 'json' })));
  return all.filter(Boolean);
}

const SQ = /^[a-h][1-8]$/;
const GID = /^[a-f0-9]{12}$/;
const rid = () => crypto.randomBytes(6).toString('hex');

async function activeOf(store, u, now) {
  if (!u.activeGid) return null;
  const g = await store.get('g:' + u.activeGid, { type: 'json' });
  const limit = String((g && g.time) || '').includes('day') ? 3 * 864e5 : 2 * 36e5;
  if (!g || g.result || now - (g.lastMoveAt || g.created) > limit) { u.activeGid = null; await putUser(store, u); return null; }
  return g;
}
async function finishGame(store, g, result, now) {
  g.result = { ...result, at: now };
  g.drawOffer = null;
  await store.setJSON('g:' + g.id, g);
  for (const n of [g.white, g.black]) {
    const u = await getUser(store, n);
    if (u && u.activeGid === g.id) { u.activeGid = null; await putUser(store, u); }
  }
}
async function makeFriends(store, aName, bName) {
  const a = await getUser(store, aName), b = await getUser(store, bName);
  if (!a || !b) return;
  a.friends = [...new Set([...(a.friends || []), b.name])];
  b.friends = [...new Set([...(b.friends || []), a.name])];
  await putUser(store, a); await putUser(store, b);
}
async function myGame(store, gid, me) {
  if (!GID.test(String(gid))) return null;
  const g = await store.get('g:' + gid, { type: 'json' });
  return g && (g.white === me.name || g.black === me.name) ? g : null;
}

export async function handle(body, store) {
  const { action, token } = body || {};
  const now = Date.now();

  if (action === 'state') {
    const me = await auth(store, token);
    const users = {};
    (await listJson(store, 'u:')).forEach(u => { users[u.name] = pub(u); });
    const friends = me ? (me.friends || []).filter(n => users[n]) : [];
    const duels = me ? (await listJson(store, 'd:')).filter(d => d.to === me.name || d.from === me.name) : [];
    return J(200, { users, me: me ? me.name : null, friends, duels });
  }

  if (action === 'register') {
    const name = String(body.name || '').trim(), pass = String(body.pass || '');
    if (!NAME_RE.test(name)) return err(400, 'Use 3–16 letters, numbers, or underscores.');
    if (pass.length < 4 || pass.length > 100) return err(400, 'Password must be at least 4 characters.');
    if (await getUser(store, name)) return err(409, 'That username is already taken.');
    const salt = crypto.randomBytes(16).toString('hex');
    const u = { name, uid: crypto.randomBytes(8).toString('hex'), salt, hash: hash(pass, salt), rating: 100, created: now, friends: [], dev: name.toLowerCase() === DEV_NAME };
    await putUser(store, u);
    return J(200, { token: await newSession(store, u), name: u.name });
  }

  if (action === 'login') {
    const u = await getUser(store, String(body.name || '').trim());
    if (!u) return err(401, 'Username or password is incorrect.');
    if (u.lockUntil > now) return err(429, 'Too many attempts. Try again in a few minutes.');
    const ok = crypto.timingSafeEqual(Buffer.from(hash(String(body.pass || ''), u.salt), 'hex'), Buffer.from(u.hash, 'hex'));
    if (!ok) {
      u.fails = (u.fails || 0) + 1;
      if (u.fails >= 8) { u.fails = 0; u.lockUntil = now + 5 * 60000; }
      await putUser(store, u);
      return err(401, 'Username or password is incorrect.');
    }
    if (u.fails) { u.fails = 0; await putUser(store, u); }
    return J(200, { token: await newSession(store, u), name: u.name });
  }

  if (action === 'logout') {
    if (typeof token === 'string' && /^[a-f0-9]{48}$/.test(token)) await store.delete('s:' + token);
    return J(200, { ok: true });
  }

  if (action === 'history') {
    const u = await getUser(store, body.name);
    return J(200, { history: u ? (u.history || []) : [] });
  }

  const me = await auth(store, token);
  if (!me) return err(401, 'Please sign in again.');

  if (action === 'save') {
    const p = body.patch || {};
    if (typeof p.rating === 'number' && isFinite(p.rating)) {
      const r = Math.round(p.rating);
      if (Math.abs(r - me.rating) <= 40) me.rating = Math.max(100, Math.min(3500, r)); // one game can't move it more than that
    }
    if (typeof p.bio === 'string') me.bio = p.bio.slice(0, 120);
    if (Array.isArray(p.icons)) me.icons = p.icons.filter(x => typeof x === 'string' && x.length <= 12).slice(0, 3);
    if ('icon' in p) me.icon = typeof p.icon === 'string' ? p.icon.slice(0, 8) : null;
    if ('pfp' in p) me.pfp = typeof p.pfp === 'string' && p.pfp.startsWith('data:image/') && p.pfp.length < 60000 ? p.pfp : null;
    if (Array.isArray(p.friends)) {
      const want = new Set(p.friends.filter(x => typeof x === 'string').map(x => x.toLowerCase()));
      const cur = me.friends || [];
      const removed = cur.filter(f => !want.has(f.toLowerCase()));
      me.friends = cur.filter(f => want.has(f.toLowerCase()));
      for (const n of removed) {
        const o = await getUser(store, n);
        if (o) { o.friends = (o.friends || []).filter(x => x !== me.name); await putUser(store, o); }
      }
    }
    await putUser(store, me);
    return J(200, { user: pub(me) });
  }

  if (action === 'duelAdd') {
    const to = await getUser(store, body.to);
    if (!to || to.uid === me.uid) return err(400, 'No such player.');
    for (const d of await listJson(store, 'd:')) if (d.from === me.name && d.to === to.name) await store.delete('d:' + d.id);
    const id = crypto.randomBytes(6).toString('hex');
    await store.setJSON('d:' + id, { id, from: me.name, to: to.name, mode: String(body.mode || '').slice(0, 20), time: String(body.time || '').slice(0, 20), created: now });
    return J(200, { ok: true });
  }

  if (action === 'duelRemove') {
    const id = String(body.id || '');
    if (!/^[a-f0-9]{12}$/.test(id)) return err(400, 'Bad id.');
    const d = await store.get('d:' + id, { type: 'json' });
    if (d && (d.to === me.name || d.from === me.name)) await store.delete('d:' + id);
    return J(200, { ok: true });
  }

  if (action === 'poll') {
    const stale = now - 10 * 60000;
    const reqs = (await listJson(store, 'r:')).filter(r => r.to === me.name).map(r => ({ id: r.id, from: r.from }));
    const duelsIn = [];
    for (const d of await listJson(store, 'd:')) {
      if (d.created < stale) { await store.delete('d:' + d.id); continue; }
      if (d.to === me.name) duelsIn.push({ id: d.id, from: d.from, mode: d.mode, time: d.time });
    }
    const g = await activeOf(store, me, now);
    return J(200, { me: me.name, friends: me.friends || [], reqs, duelsIn, activeGid: g ? g.id : null, now });
  }

  if (action === 'friendReq') {
    const to = await getUser(store, body.to);
    if (!to) return err(404, 'No player found with that username.');
    if (to.uid === me.uid) return err(400, 'You cannot add yourself.');
    if ((me.friends || []).includes(to.name)) return err(400, 'You are already friends.');
    const all = await listJson(store, 'r:');
    const theirs = all.find(r => r.from === to.name && r.to === me.name);
    if (theirs) { await makeFriends(store, me.name, to.name); await store.delete('r:' + theirs.id); return J(200, { ok: true, accepted: true }); }
    if (all.find(r => r.from === me.name && r.to === to.name)) return J(200, { ok: true, already: true });
    const id = rid();
    await store.setJSON('r:' + id, { id, from: me.name, to: to.name, created: now });
    return J(200, { ok: true });
  }

  if (action === 'friendRespond') {
    const id = String(body.id || '');
    if (!GID.test(id)) return err(400, 'Bad id.');
    const r = await store.get('r:' + id, { type: 'json' });
    if (!r || r.to !== me.name) return err(404, 'Request expired.');
    await store.delete('r:' + id);
    if (body.accept) await makeFriends(store, r.from, r.to);
    return J(200, { ok: true });
  }

  if (action === 'duelRespond') {
    const id = String(body.id || '');
    if (!GID.test(id)) return err(400, 'Bad id.');
    const d = await store.get('d:' + id, { type: 'json' });
    if (!d || d.to !== me.name) return err(404, 'That duel invite expired.');
    await store.delete('d:' + id);
    if (!body.accept) return J(200, { ok: true });
    const from = await getUser(store, d.from);
    if (!from) return err(404, 'That player no longer exists.');
    if (await activeOf(store, me, now)) return err(409, 'You are already in a game.');
    if (await activeOf(store, from, now)) return err(409, from.name + ' is already in a game.');
    const meWhite = crypto.randomInt(2) === 0; // the 50/50 coin flip
    const g = { id: rid(), white: meWhite ? me.name : from.name, black: meWhite ? from.name : me.name, mode: d.mode, time: d.time, moves: [], result: null, drawOffer: null, drawLast: null, created: now, lastMoveAt: now };
    await store.setJSON('g:' + g.id, g);
    me.activeGid = g.id; from.activeGid = g.id;
    await putUser(store, me); await putUser(store, from);
    return J(200, { game: g, now });
  }

  if (action === 'gameGet') {
    const g = await myGame(store, body.gid, me);
    if (!g) return err(404, 'Game not found.');
    const since = Math.max(0, parseInt(body.since) || 0);
    return J(200, { game: { ...g, moves: g.moves.slice(since) }, total: g.moves.length, now });
  }

  if (action === 'gameMove') {
    const g = await myGame(store, body.gid, me);
    if (!g) return err(404, 'Game not found.');
    if (g.result) return err(409, 'Game is over.');
    if ((g.moves.length % 2 === 0 ? g.white : g.black) !== me.name) return err(409, 'Not your turn.');
    if (+body.idx !== g.moves.length) return err(409, 'Out of sync.');
    const { from, to } = body, pr = body.promotion;
    if (!SQ.test(from) || !SQ.test(to) || (pr && !/^[qrbn]$/.test(pr))) return err(400, 'Bad move.');
    const clamp = v => Math.max(0, Math.min(864000, +v || 0));
    g.moves.push({ from, to, promotion: pr || null, w: clamp(body.w), b: clamp(body.b) });
    g.lastMoveAt = now; g.drawOffer = null;
    await store.setJSON('g:' + g.id, g);
    return J(200, { n: g.moves.length });
  }

  if (action === 'gameEnd') {
    const g = await myGame(store, body.gid, me);
    if (!g) return err(404, 'Game not found.');
    if (g.result) return J(200, { result: g.result });
    const winner = body.winner, reason = String(body.reason || '');
    if (!['w', 'b', 'draw'].includes(winner) || !['checkmate', 'resign', 'timeout', 'stalemate', 'draw', 'agreed'].includes(reason)) return err(400, 'Bad result.');
    const mine = g.white === me.name ? 'w' : 'b';
    if (reason === 'resign' && winner === mine) return err(400, 'Bad result.');
    if (reason === 'agreed' && g.drawOffer == null) return err(400, 'No draw was agreed.');
    await finishGame(store, g, { winner, reason }, now);
    return J(200, { result: g.result });
  }

  if (action === 'gameDraw') {
    const g = await myGame(store, body.gid, me);
    if (!g || g.result) return err(404, 'Game not found.');
    const mine = g.white === me.name ? 'w' : 'b', theirs = mine === 'w' ? 'b' : 'w';
    if (body.op === 'offer') {
      if (g.drawOffer === theirs) { await finishGame(store, g, { winner: 'draw', reason: 'agreed' }, now); return J(200, { result: g.result }); }
      g.drawOffer = mine;
    } else if (body.op === 'accept') {
      if (g.drawOffer !== theirs) return err(409, 'No draw offer to accept.');
      await finishGame(store, g, { winner: 'draw', reason: 'agreed' }, now);
      return J(200, { result: g.result });
    } else if (body.op === 'decline') {
      if (g.drawOffer !== theirs) return J(200, { ok: true });
      g.drawLast = { by: theirs, res: 'declined', n: ((g.drawLast && g.drawLast.n) || 0) + 1 };
      g.drawOffer = null;
    } else return err(400, 'Bad op.');
    await store.setJSON('g:' + g.id, g);
    return J(200, { ok: true });
  }

  if (action === 'historyAdd') {
    const e = body.entry || {};
    const str = (v, n) => String(v == null ? '' : v).slice(0, n);
    const num = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(+v) || 0));
    const entry = {
      id: str(e.id, 30), opp: str(e.opp, 16), oppElo: num(e.oppElo, 0, 4000),
      color: e.color === 'b' ? 'b' : 'w', result: ['win', 'loss', 'draw'].includes(e.result) ? e.result : 'draw',
      reason: str(e.reason, 12), moves: num(e.moves, 0, 500), mode: str(e.mode, 12), time: str(e.time, 12),
      vs: e.vs === 'online' ? 'online' : 'bot', delta: num(e.delta, -100, 100), date: now, pgn: str(e.pgn, 4000),
    };
    if (!entry.id) return err(400, 'Bad entry.');
    me.history = [entry, ...(me.history || []).filter(h => h.id !== entry.id)].slice(0, 100);
    await putUser(store, me);
    return J(200, { ok: true });
  }

  if (action === 'admin') {
    if (!me.dev) return err(403, 'Not allowed.');
    const t = await getUser(store, body.name);
    if (!t) return err(404, 'No such player.');
    const act = body.act;
    if (t.dev && act !== 'elo') return err(403, 'Cannot do that to a DEV account.');
    let msg;
    if (act === 'ban') { t.banned = !t.banned; msg = t.banned ? 'banned' : 'unbanned'; }
    else if (act === 'lb') { t.lbBan = !t.lbBan; msg = t.lbBan ? 'removed from the leaderboard' : 'back on the leaderboard'; }
    else if (act === 'elo') { const v = parseInt(body.value); if (isNaN(v)) return err(400, 'Type an Elo number'); t.rating = Math.max(100, Math.min(3500, v)); msg = 'Elo set to ' + t.rating; }
    else if (act === 'temp') {
      if (t.tempBanUntil > now) { t.tempBanUntil = 0; msg = 'temp ban lifted'; }
      else { const h = Math.max(1, Math.min(24 * 30, +body.value || 1)); t.tempBanUntil = now + h * 36e5; msg = 'temporarily banned'; }
    }
    else if (act === 'delete') {
      await store.delete('u:' + t.name.toLowerCase());
      for (const d of await listJson(store, 'd:')) if (d.to === t.name || d.from === t.name) await store.delete('d:' + d.id);
      for (const u of await listJson(store, 'u:')) if ((u.friends || []).includes(t.name)) { u.friends = u.friends.filter(x => x !== t.name); await putUser(store, u); }
      return J(200, { msg: 'deleted' });
    }
    else return err(400, 'Unknown action.');
    await putUser(store, t);
    return J(200, { msg });
  }

  return err(400, 'Unknown action.');
}

export default async (req) => {
  if (req.method !== 'POST') return Response.json({ error: 'POST only' }, { status: 405 });
  let body;
  try { body = await req.json(); } catch { return Response.json({ error: 'Bad request' }, { status: 400 }); }
  try {
    const { getStore } = await import('@netlify/blobs');
    const r = await handle(body, getStore({ name: 'clover', consistency: 'strong' }));
    return Response.json(r.json, { status: r.status });
  } catch (e) {
    console.error(e);
    return Response.json({ error: 'Server error' }, { status: 500 });
  }
};
