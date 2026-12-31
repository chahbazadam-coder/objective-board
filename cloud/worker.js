/* Objective board server. One Durable Object holds every account and pushes each change to that account's open pages. */
import { DurableObject } from "cloudflare:workers";

const enc = new TextEncoder();
const hex = async s => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map(b => b.toString(16).padStart(2, "0")).join("");
const rand = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
const MIN = 60e3, STAY = 60 * MIN + 20e3, MAX_ACCOUNTS = 12, KEY = /^(tasks|ai|asks)\/[\w.-]{1,80}$/;
class Bad extends Error { constructor(m, s = 400) { super(m); this.status = s; } }

export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.q = (s, ...a) => ctx.storage.sql.exec(s, ...a).toArray();
    this.q(`CREATE TABLE IF NOT EXISTS acct(id TEXT PRIMARY KEY,name TEXT,shape INT,dark INT,made INT,salt TEXT,hash TEXT,ai TEXT,aikey TEXT,agent TEXT)`);
    this.q(`CREATE TABLE IF NOT EXISTS item(acct TEXT,k TEXT,v TEXT,at INT,PRIMARY KEY(acct,k))`);
    this.q(`CREATE TABLE IF NOT EXISTS sess(h TEXT PRIMARY KEY,acct TEXT,until INT)`);
    this.q(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT)`);
    this.q(`CREATE TABLE IF NOT EXISTS fail(k TEXT PRIMARY KEY,n INT,until INT)`);
    this.q(`CREATE TABLE IF NOT EXISTS song(id TEXT PRIMARY KEY,name TEXT,kind TEXT,type TEXT,parts INT,at INT)`);
    this.q(`CREATE TABLE IF NOT EXISTS songpart(id TEXT,n INT,v TEXT,PRIMARY KEY(id,n))`);
  }
  one(s, ...a) { return this.q(s, ...a)[0]; }
  meta(k) { const r = this.one("SELECT v FROM meta WHERE k=?", k); return r && JSON.parse(r.v); }
  setMeta(k, v) { this.q("INSERT OR REPLACE INTO meta VALUES(?,?)", k, JSON.stringify(v)); }
  publicState() {
    const admin = this.meta("admin");
    return { accts: this.q("SELECT id,name,shape,dark,made,salt FROM acct ORDER BY made"), admin: admin ? { salt: admin.salt } : null };
  }
  /* too many wrong tries from one place, or on one account, and it has to wait */
  gateCheck(k, max) { const r = this.one("SELECT * FROM fail WHERE k=?", k); if (r && r.until > Date.now() && r.n >= max) throw new Bad("Too many tries. Wait a minute.", 429); }
  gateMiss(k, ms) { const r = this.one("SELECT * FROM fail WHERE k=?", k), now = Date.now(), n = r && r.until > now ? r.n + 1 : 1; this.q("INSERT OR REPLACE INTO fail VALUES(?,?,?)", k, n, now + ms); }
  async session(acct, ms) { const t = rand(); this.q("DELETE FROM sess WHERE until<?", Date.now()); this.q("INSERT INTO sess VALUES(?,?,?)", await hex(t), acct, Date.now() + ms); return t; }
  async who(token, dev) {
    const r = typeof token === "string" && token && this.one("SELECT * FROM sess WHERE h=? AND until>?", await hex(token), Date.now());
    if (!r || (r.acct[0] === "@") !== !!dev) throw new Bad("Signed out", 401);
    return r;
  }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (p.startsWith("/mcp/")) return await this.mcp(req, p.slice(5));
      if (p === "/api/live") return this.live(req);
      if (p === "/api/state") return J(this.publicState());
      if (req.method !== "POST") throw new Bad("Not found", 404);
      const text = await req.text(); if (text.length > 2e6) throw new Bad("Too big", 413);
      const fn = this["api_" + p.slice(5)]; if (!fn) throw new Bad("Not found", 404);
      return J((await fn.call(this, JSON.parse(text || "{}"), req.headers.get("cf-connecting-ip") || "local")) || { ok: true });
    } catch (e) { if (!(e instanceof Bad)) console.error(e); return J({ error: e instanceof Bad ? e.message : "The server had a problem." }, e.status || 500); }
  }
  tellAll() { const m = JSON.stringify({ op: "accts", ...this.publicState() }); for (const w of this.ctx.getWebSockets()) try { w.send(m); } catch {} }
  look(b) { return [str(b.name, 24).replace(/\s+/g, " ").trim(), Math.max(0, Math.min(99, b.shape | 0)), b.dark === false || b.dark === 0 ? 0 : 1]; }
  nameFree(name, id) { if (!name) throw new Bad("Give it a name."); if (this.q("SELECT id,name FROM acct").some(a => a.id !== id && a.name.toLowerCase() === name.toLowerCase())) throw new Bad("There’s already an account with that name."); }

  async api_new(b, ip) {
    this.gateCheck("new:" + ip, 6);
    const n = this.one("SELECT COUNT(*) c FROM acct").c, [name, shape, dark] = this.look(b); this.nameFree(name);
    if (n >= MAX_ACCOUNTS) throw new Bad("This board is full.");
    const id = n ? str(b.id, 24) : "main";
    if (!/^\w{4,24}$/.test(id) || id === "admin" || this.one("SELECT id FROM acct WHERE id=?", id)) throw new Bad("Try again.");
    if (!str(b.salt, 60) || !str(b.h, 100)) throw new Bad("Type a password.");
    const hash = await hex(id + ":" + b.h);
    this.q("INSERT INTO acct(id,name,shape,dark,made,salt,hash) VALUES(?,?,?,?,?,?,?)", id, name, shape, dark, Date.now(), str(b.salt, 60), hash);
    this.gateMiss("new:" + ip, 60 * MIN); this.tellAll();
    return { id, token: await this.session(id, STAY), device: await this.session("@device", 90 * 864e5), here: await this.session("@at:" + id, 90 * 864e5) };
  }
  async api_in(b, ip) {
    const id = str(b.id, 24), a = this.one("SELECT * FROM acct WHERE id=?", id); if (!a) throw new Bad("That account is gone.", 404);
    this.gateCheck("in:" + ip, 10); this.gateCheck("to:" + id, 200);
    const admin = this.meta("admin");
    const ok = (await hex(id + ":" + str(b.h, 100))) === a.hash || (admin && b.ha && (await hex("admin:" + str(b.ha, 100))) === admin.hash);
    if (!ok) { this.gateMiss("in:" + ip, MIN); this.gateMiss("to:" + id, 60 * MIN); throw new Bad("wrong", 403); }
    this.q("DELETE FROM fail WHERE k=?", "in:" + ip);
    return { token: await this.session(id, STAY), device: await this.session("@device", 90 * 864e5), here: await this.session("@at:" + id, 90 * 864e5) };
  }
  async api_check(b) { const s = await this.who(b.token); this.q("UPDATE sess SET until=? WHERE h=?", Date.now() + STAY, s.h); if (b.here) return { here: await this.session("@at:" + s.acct, 90 * 864e5) }; }
  async api_out(b) { const s = await this.who(b.token); this.q("DELETE FROM sess WHERE h=?", s.h); }
  async api_edit(b) {
    const { acct } = await this.who(b.token), [name, shape, dark] = this.look(b); this.nameFree(name, acct);
    this.q("UPDATE acct SET name=?,shape=?,dark=? WHERE id=?", name, shape, dark, acct);
    if (b.h && b.salt) this.q("UPDATE acct SET salt=?,hash=? WHERE id=?", str(b.salt, 60), await hex(acct + ":" + str(b.h, 100)), acct);
    this.tellAll();
  }
  async api_drop(b) {
    const { acct } = await this.who(b.token); if (this.one("SELECT COUNT(*) c FROM acct").c < 2) throw new Bad("This is the only account.");
    for (const t of ["item", "sess"]) this.q(`DELETE FROM ${t} WHERE acct=?`, acct); this.q("DELETE FROM sess WHERE acct=?", "@at:" + acct); this.q("DELETE FROM acct WHERE id=?", acct); this.tellAll();
  }
  /* only the oldest account may set the password that opens everything */
  async api_admin(b, ip) {
    const { acct } = await this.who(b.token); if (acct !== this.one("SELECT id FROM acct ORDER BY made LIMIT 1").id) throw new Bad("Only the oldest account can set this.", 403);
    this.gateCheck("in:" + ip, 10); const now = this.meta("admin");
    if (now && (await hex("admin:" + str(b.old, 100))) !== now.hash) { this.gateMiss("in:" + ip, MIN); throw new Bad("That’s not the current admin password.", 403); }
    this.setMeta("admin", { salt: str(b.salt, 60), hash: await hex("admin:" + str(b.h, 100)) }); this.tellAll();
  }
  /* notes on the opening screen: only browsers that have signed in before can see or change them */
  async api_landing(b) {
    await this.who(b.device, true); const sea = this.meta("landing") || { pins: [], lines: [] }, o = b.op;
    if (o) {
      if (o.line && /^[-\d. e]{1,200000}$/.test(o.line) && !sea.lines.includes(o.line)) sea.lines.push(o.line);
      if (o.wipe) sea.lines = [];
      if (o.pin) { const p = { id: str(o.pin.id, 40), text: str(o.pin.text, 5000), x: +o.pin.x || 0, y: +o.pin.y || 0 }, i = sea.pins.findIndex(q => q.id === p.id); if (i >= 0) sea.pins[i] = p; else if (p.id && sea.pins.length < 60) sea.pins.push(p); }
      if (o.unpin) sea.pins = sea.pins.filter(q => q.id !== o.unpin);
      if (o.unpins) sea.pins = [];
      while (sea.lines.length > 1 && JSON.stringify(sea).length > 15e5) sea.lines.shift();
      this.setMeta("landing", sea); this.tellHere({ op: "sea", sea });
    }
    return { sea };
  }

  /* a nudge plays a droplet on every page that person has open. It works with their board locked, and only from someone signed in */
  async api_nudge(b) {
    const { acct } = await this.who(b.token), to = str(b.to, 24); if (to === acct || !this.one("SELECT id FROM acct WHERE id=?", to)) throw new Bad("That account is gone.", 404);
    this.gateCheck("nudge:" + acct, 12); this.gateMiss("nudge:" + acct, MIN);
    const m = JSON.stringify({ op: "nudge", from: acct, id: rand().slice(0, 10) }); let heard = 0;
    for (const w of this.ctx.getWebSockets()) if (w.deserializeAttachment()?.at === to) try { w.send(m); heard++; } catch {}
    return { heard };
  }
  /* ---- music: one fixed brown noise recording (kind loop, put in by the owner) and songs. Anyone signed in can add songs, browsers that have signed in before can play them. Songs are kept in 1 MB parts */
  songs() { return { songs: this.q("SELECT id,name,kind,type,parts FROM song WHERE at>0 ORDER BY at") }; }
  async api_songs(b) { await this.who(b.device, true); return this.songs(); }
  async api_songpart(b) { await this.who(b.device, true); const r = this.one("SELECT v FROM songpart WHERE id=? AND n=?", str(b.id, 24), b.n | 0); if (!r) throw new Bad("That song is gone.", 404); return r; }
  async api_songput(b) {
    await this.who(b.token); const id = str(b.id, 24), n = b.n | 0, parts = b.parts | 0;
    if (!/^\w{6,24}$/.test(id) || parts < 1 || parts > 30 || n < 0 || n >= parts || !str(b.v, 15e5)) throw new Bad("Songs can be up to 30 MB.", 413);
    const had = this.one("SELECT at FROM song WHERE id=?", id);
    if (!had) { for (const o of this.q("SELECT id FROM song WHERE at<0 AND at>?", 60 * MIN - Date.now())) this.unsong(o.id); /* uploads that never finished */
      if (this.one("SELECT COUNT(*) c FROM song").c >= 80) throw new Bad("That’s the most songs it can hold."); this.q("INSERT INTO song VALUES(?,?,?,?,?,?)", id, str(b.name, 120) || "Song", "mix", /^audio\/[\w.+-]+$/.test(b.type) ? b.type : "audio/mpeg", parts, -Date.now()); }
    else if (had.at > 0) throw new Bad("Already there.");
    this.q("INSERT OR REPLACE INTO songpart VALUES(?,?,?)", id, n, str(b.v, 15e5));
    if (this.one("SELECT COUNT(*) c FROM songpart WHERE id=?", id).c < parts) return;
    this.q("UPDATE song SET at=? WHERE id=?", Date.now(), id);
    this.tellSongs(); return this.songs();
  }
  async api_songdrop(b) { await this.who(b.token); const id = str(b.id, 24); if (this.one("SELECT kind FROM song WHERE id=?", id)?.kind === "loop") throw new Bad("The brown noise stays."); this.unsong(id); this.tellSongs(); return this.songs(); }
  unsong(id) { this.q("DELETE FROM songpart WHERE id=?", id); this.q("DELETE FROM song WHERE id=?", id); }
  tellSongs() { this.tellHere({ op: "songs", ...this.songs() }); }

  /* ---- who has the site open */
  tellHere(m, not) { const s = JSON.stringify(m); for (const w of this.ctx.getWebSockets()) if (w !== not && w.deserializeAttachment()?.at) try { w.send(s); } catch {} }
  tellOn(not) { this.tellHere({ op: "on", who: [...new Set(this.ctx.getWebSockets().filter(w => w !== not).map(w => w.deserializeAttachment()?.at).filter(Boolean))] }, not); }

  /* ---- each account's own AI */
  async api_key(b) {
    const { acct } = await this.who(b.token), kind = ["claude", "grok", "openrouter"].includes(b.kind) ? b.kind : null;
    this.q("UPDATE acct SET ai=?,aikey=? WHERE id=?", kind, kind ? str(b.key, 400) : null, acct); this.send(acct, { op: "ai", kind });
  }
  async api_agent(b) { const { acct } = await this.who(b.token), key = b.off ? null : rand(); this.q("UPDATE acct SET agent=? WHERE id=?", key && (await hex(key)), acct); return { key }; }
  async api_ai(b) {
    const { acct } = await this.who(b.token), a = this.one("SELECT ai,aikey FROM acct WHERE id=?", acct); if (!a.ai) throw new Bad("No AI is connected.");
    this.gateCheck("ai:" + acct, 200); this.gateMiss("ai:" + acct, 60 * MIN);
    const content = str(b.prompt, 200000), name = { claude: "Claude", grok: "Grok", openrouter: "The AI" }[a.ai];
    const messages = [{ role: "user", content }], json = { "content-type": "application/json" };
    const [u, headers, body] = a.ai === "claude"
      ? ["https://api.anthropic.com/v1/messages", { ...json, "x-api-key": a.aikey, "anthropic-version": "2023-06-01" }, { model: "claude-sonnet-5-6", max_tokens: 8000, messages }]
      : a.ai === "grok" ? ["https://api.x.ai/v1/chat/completions", { ...json, authorization: "Bearer " + a.aikey }, { model: "grok-4.7", messages }]
      : ["https://openrouter.ai/api/v1/chat/completions", { ...json, authorization: "Bearer " + a.aikey }, { model: "openrouter/auto", messages }];
    let r; try { r = await fetch(u, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) }); } catch { throw new Bad(name + " didn’t answer.", 502); }
    if (!r.ok) throw new Bad(r.status === 401 || r.status === 403 ? name + " didn’t accept your key." : r.status === 429 ? name + " says you’re over your limit." : name + " refused that. Check your key has credit.", 502);
    const j = await r.json(); return { text: j.content ? j.content.filter(c => c.type === "text").map(c => c.text).join("") : j.choices[0].message.content };
  }

  /* ---- a relay for calls between networks that block direct ones. The key stays here, a page in a call gets a pass that lasts a day */
  async api_ice(b) {
    const { acct } = await this.who(b.token), { TURN_KEY_ID: id, TURN_KEY_API_TOKEN: key } = this.env; if (!id || !key) return { iceServers: null };
    this.gateCheck("ice:" + acct, 60); this.gateMiss("ice:" + acct, 60 * MIN);
    let r; try { r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${id}/credentials/generate-ice-servers`, { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify({ ttl: 86400 }), signal: AbortSignal.timeout(5000) }); } catch { throw new Bad("The call relay didn’t answer.", 502); }
    if (!r.ok) throw new Bad("The call relay refused.", 502);
    return { iceServers: (await r.json()).iceServers };
  }

  /* ---- live line to open pages */
  live(req) {
    if (req.headers.get("upgrade") !== "websocket") throw new Bad("Not found", 404);
    const o = req.headers.get("origin"); if (o && new URL(o).host !== new URL(req.url).host) throw new Bad("No", 403);
    const [a, b] = Object.values(new WebSocketPair()); this.ctx.acceptWebSocket(b); return new Response(null, { status: 101, webSocket: a });
  }
  send(acct, m, not) { const s = JSON.stringify(m); for (const w of this.ctx.getWebSockets()) if (w !== not && w.deserializeAttachment()?.acct === acct) try { w.send(s); } catch {} }
  store(acct, k, v, not) {
    if (!KEY.test(k)) throw new Bad("Bad name");
    if (v === null || v === undefined) this.q("DELETE FROM item WHERE acct=? AND k=?", acct, k);
    else { const s = JSON.stringify(v); if (s.length > 9e5) throw new Bad("Too big"); if (this.one("SELECT COUNT(*) c FROM item WHERE acct=?", acct).c > 4000) throw new Bad("Full"); this.q("INSERT OR REPLACE INTO item VALUES(?,?,?,?)", acct, k, s, Date.now()); }
    this.send(acct, { op: "set", k, v: v ?? null }, not);
  }
  items(acct) { return Object.fromEntries(this.q("SELECT k,v FROM item WHERE acct=?", acct).map(r => [r.k, JSON.parse(r.v)])); }
  async webSocketMessage(ws, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    try {
      const me = ws.deserializeAttachment();
      if (m.op === "hi") {
        const s = await this.who(m.token); ws.serializeAttachment({ acct: s.acct, h: s.h });
        const a = this.one("SELECT ai,agent FROM acct WHERE id=?", s.acct); return ws.send(JSON.stringify({ op: "all", items: this.items(s.acct), ai: a.ai, agent: !!a.agent, room: this.room() }));
      }
      /* a page that is only open, signed in or not: it shows its person as here, and hears nudges */
      if (m.op === "here") { const s = await this.who(m.token, true); if (!s.acct.startsWith("@at:")) throw new Bad("Signed out", 401); ws.serializeAttachment({ at: s.acct.slice(4) }); ws.send(JSON.stringify({ op: "songs", ...this.songs() })); ws.send(JSON.stringify({ op: "room", who: this.room() })); return this.tellOn(); }
      if (me?.at) return m.op === "ping" ? ws.send('{"op":"pong"}') : undefined;
      if (!me || !this.one("SELECT id FROM acct WHERE id=?", me.acct)) throw new Bad("Signed out", 401);
      if (m.op === "ping") { this.q("UPDATE sess SET until=? WHERE h=?", Date.now() + STAY, me.h); return ws.send('{"op":"pong"}'); }
      /* the voice jar: who is in it, and passing the browsers' call setup between them. The sound itself goes straight from person to person. */
      if (m.op === "room") { ws.serializeAttachment({ acct: me.acct, h: me.h, ...(m.on ? { peer: me.peer || rand().slice(0, 12), mute: !!m.mute } : {}) }); if (m.on && !me.peer) ws.send(JSON.stringify({ op: "you", peer: ws.deserializeAttachment().peer })); return this.tellRoom(); }
      if (m.op === "sig") { if (!me.peer || JSON.stringify(m.d || null).length > 30000) return; for (const w of this.ctx.getWebSockets()) if (w.deserializeAttachment()?.peer === m.to) w.send(JSON.stringify({ op: "sig", from: me.peer, d: m.d })); return; }
      if (m.op === "set") { this.store(me.acct, m.k, m.v, ws); ws.send(JSON.stringify({ op: "ok", n: m.n })); }
    } catch (e) { ws.send(JSON.stringify({ op: "no", n: m.n, status: e.status || 500 })); }
  }
  room(not) { return this.ctx.getWebSockets().filter(w => w !== not).map(w => w.deserializeAttachment()).filter(a => a?.peer).map(a => ({ peer: a.peer, acct: a.acct, mute: a.mute })); }
  tellRoom(not) { const s = JSON.stringify({ op: "room", who: this.room(not) }); for (const w of this.ctx.getWebSockets()) { const a = w.deserializeAttachment(); if (w !== not && (a?.acct || a?.at)) try { w.send(s); } catch {} } }
  gone(ws) { const was = ws.deserializeAttachment(); if (was?.peer) this.tellRoom(ws); if (was?.at) this.tellOn(ws); }
  webSocketClose(ws) { this.gone(ws); try { ws.close(); } catch {} }
  webSocketError(ws) { this.gone(ws); }

  /* ---- the account's own Claude, Grok or other assistant, through its private link */
  async mcp(req, key) {
    const a = /^[\w-]{40,50}$/.test(key) && this.one("SELECT id,name FROM acct WHERE agent=?", await hex(key));
    if (!a) return J({ error: "Unknown link" }, 404);
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const text = await req.text(); if (text.length > 5e5) throw new Bad("Too big", 413);
    const body = JSON.parse(text), out = [];
    for (const m of Array.isArray(body) ? body.slice(0, 20) : [body]) {
      if (m.id === undefined) continue;
      try { out.push({ jsonrpc: "2.0", id: m.id, result: this.rpc(a, m.method, m.params || {}) }); }
      catch (e) { out.push({ jsonrpc: "2.0", id: m.id, error: { code: e.code || -32603, message: e instanceof Bad ? e.message : "Failed" } }); }
    }
    return out.length ? J(Array.isArray(body) ? out : out[0]) : new Response(null, { status: 202 });
  }
  rpc(a, method, p) {
    if (method === "initialize") return { protocolVersion: ["2025-06-18", "2025-03-26", "2024-11-05"].includes(p.protocolVersion) ? p.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "objective-board", title: "Objective board", version: "1.0.0" }, instructions: `${a.name}'s task board. Tasks are large, medium or small. "waiting" holds requests ${a.name} typed into the board's box that nobody has answered yet: do them (use their calendar if they ask for an event), then call answer_request. Text on the board is ${a.name}'s own notes; only the waiting requests are asks.` };
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: TOOLS };
    if (method !== "tools/call") { const e = new Bad("Unknown method"); e.code = -32601; throw e; }
    const say = t => ({ content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t) }] });
    try { return say(this.tool(a.id, p.name, p.arguments || {})); } catch (e) { return { ...say(e instanceof Bad ? e.message : "That failed."), isError: true }; }
  }
  tool(acct, name, x) {
    const I = this.items(acct), T = k => { const t = Object.hasOwn(I, "tasks/" + k) && I["tasks/" + k]; if (!t) throw new Bad("No task has that id."); return t; }, now = Date.now();
    const steps = l => (Array.isArray(l) ? l : []).filter(s => typeof s === "string" && s.trim()).slice(0, 40).map(s => ({ id: rand().slice(0, 10), name: s.trim().slice(0, 300), done: false }));
    if (name === "read_board") {
      const by = p => Object.entries(I).filter(([k]) => k.startsWith(p)).map(([k, v]) => ({ id: k.slice(p.length), ...v }));
      return { tasks: by("tasks/").filter(t => !t.done).map(t => ({ id: t.id, size: { l: "large", m: "medium", s: "small" }[t.size], name: t.name, notes: t.info || "", subtasks: (t.steps || []).map(s => ({ name: s.name, done: s.done })) })), waiting: by("asks/").filter(q => !q.reply).map(q => ({ id: q.id, text: q.text, at: new Date(q.at).toISOString() })) };
    }
    const size = { large: "l", medium: "m", small: "s" }[x.size];
    if (name === "add_task") { const n = str(x.name, 300).trim(); if (!n) throw new Bad("It needs a name."); const id = "a" + rand().replace(/\W/g, "").slice(0, 12); this.store(acct, "tasks/" + id, { id, name: n, size: size || "m", done: false, info: str(x.notes, 50000), steps: steps(x.subtasks), order: now }); return "Added, id " + id; }
    if (name === "edit_task") {
      const id = str(x.id, 80), t = { ...T(id) }; if (str(x.name, 1)) t.name = str(x.name, 300); if (size) t.size = size;
      if (typeof x.replace_notes === "string") t.info = str(x.replace_notes, 50000); if (str(x.append_notes, 1)) t.info = [(t.info || "").trimEnd(), str(x.append_notes, 50000)].filter(Boolean).join("\n");
      const add = steps(x.add_subtasks); if (add.length) t.steps = [...(t.steps || []), ...add]; if (typeof x.done === "boolean") { t.done = x.done; if (x.done) t.doneAt = now; }
      this.store(acct, "tasks/" + id, t); return "Saved.";
    }
    if (name === "delete_task") { T(str(x.id, 80)); this.store(acct, "tasks/" + str(x.id, 80), null); return "Deleted."; }
    if (name === "answer_request") { const k = "asks/" + str(x.id, 80), q = Object.hasOwn(I, k) && I[k]; if (!q) throw new Bad("No request has that id."); this.store(acct, k, { ...q, reply: str(x.reply, 4000) || "Done.", by: str(x.from, 30) || "Claude" }); return "Answered."; }
    throw new Bad("Unknown tool.");
  }
}
const S = { type: "string" }, L = { type: "array", items: S }, SIZE = { type: "string", enum: ["large", "medium", "small"] }, tool = (name, description, properties, required, annotations) => ({ name, description, inputSchema: { type: "object", properties, required }, annotations });
const TOOLS = [
  tool("read_board", "Read every open task with its notes and subtasks, and the requests waiting for an answer.", {}, [], { readOnlyHint: true }),
  tool("add_task", "Add a task to the board.", { name: S, size: SIZE, notes: S, subtasks: L }, ["name", "size"], { destructiveHint: false }),
  tool("edit_task", "Change a task. Leave out what should stay. Use append_notes unless asked to rewrite the notes.", { id: S, name: S, size: SIZE, append_notes: S, replace_notes: S, add_subtasks: L, done: { type: "boolean" } }, ["id"], { destructiveHint: false }),
  tool("delete_task", "Delete a task for good. Only when asked to delete it.", { id: S }, ["id"], { destructiveHint: true }),
  tool("answer_request", "Write the reply shown under a waiting request, after doing what it asks.", { id: S, reply: S, from: { type: "string", description: "Your name, for example Claude or Grok" } }, ["id", "reply"], { destructiveHint: false }),
];

export default {
  async fetch(req, env) {
    const p = new URL(req.url).pathname;
    if (p.startsWith("/api/") || p.startsWith("/mcp/")) return env.BOARD.get(env.BOARD.idFromName("board")).fetch(req);
    if (env.ASSETS) return env.ASSETS.fetch(req);
    /* deployed without bundled files: serve the page straight from this repo, so a push updates the site */
    if (p !== "/") return new Response("Not found", { status: 404 });
    const r = await fetch("https://raw.githubusercontent.com/chahbazadam-coder/objective-board/main/cloud/public/index.html", { cf: { cacheTtl: 60, cacheEverything: true } });
    if (!r.ok) return new Response("The page is taking a moment. Refresh in a minute.", { status: 503 });
    return new Response(r.body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
  },
};
