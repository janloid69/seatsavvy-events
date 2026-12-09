// SeatSavvy on Cloudflare Workers.
//
// - Serves the website (public/index.html, og-image.png) as static assets.
// - Clients with Discord log in with Discord, get added to the server, and a private
//   ticket channel opens with their request.
// - Clients without Discord send their request from the site; a staff-only channel opens
//   and they get a reference code to send on Messenger.
// - The "Close ticket" button works through Discord's Interactions Endpoint URL
//   (https://<site>/interactions), so no always-on bot connection is needed.
// - Ticket numbers, pending logins and rate limits live in one Durable Object (SeatSavvyStore).
//
// Settings (Cloudflare dashboard > Workers > seatsavvy > Settings > Variables and Secrets):
//   DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET (secret), DISCORD_BOT_TOKEN (secret),
//   DISCORD_PUBLIC_KEY, DISCORD_GUILD_ID, TICKET_CATEGORY_ID, STAFF_ROLE_ID,
//   NO_DISCORD_CATEGORY_ID, MESSENGER_URL, and optionally TICKET_START.

import { DurableObject } from "cloudflare:workers";

const DEFAULT_DISCORD_API = "https://discord.com/api/v10";
const DEFAULT_EVENTS_URL = "https://raw.githubusercontent.com/janloid69/seatsavvy-events/main/events.json";
const TICKET_COLOR = 0xef5a4c;
const MESSENGER_COLOR = 0x0866ff;
const REQUEST_TTL_MS = 30 * 60 * 1000; // a submitted request waits this long for Discord login
const CLOSE_ID = "seatsavvy:close";

// Discord permission bits
const P = {
  CREATE_INSTANT_INVITE: 1n << 0n,
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MENTION_EVERYONE: 1n << 17n,
};

// ------------------------------------------------------------------ config
function id(value) {
  const v = String(value ?? "").trim();
  return /^\d{15,22}$/.test(v) ? v : "";
}

function config(env) {
  const messenger = String(env.MESSENGER_URL ?? "").trim();
  const eventsUrl = String(env.EVENTS_URL ?? "").trim() || DEFAULT_EVENTS_URL;
  return {
    clientId: id(env.DISCORD_CLIENT_ID),
    clientSecret: String(env.DISCORD_CLIENT_SECRET ?? "").trim(),
    botToken: String(env.DISCORD_BOT_TOKEN ?? "").trim(),
    publicKey: String(env.DISCORD_PUBLIC_KEY ?? "").trim().toLowerCase(),
    guildId: id(env.DISCORD_GUILD_ID),
    ticketCategoryId: id(env.TICKET_CATEGORY_ID),
    staffRoleId: id(env.STAFF_ROLE_ID),
    messengerCategoryId: id(env.NO_DISCORD_CATEGORY_ID) || id(env.NO_DISCORD_CHANNEL_ID),
    messengerUrl: messenger.startsWith("https://") ? messenger : "",
    eventsUrl,
    feesUrl: String(env.FEES_URL ?? "").trim() || eventsUrl.replace(/[^/]+$/, "fees.json"),
    ticketStart: Math.max(1, parseInt(env.TICKET_START, 10) || 1),
    api: String(env.DISCORD_API ?? "").trim() || DEFAULT_DISCORD_API,
  };
}

// ------------------------------------------------------------------ helpers
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });

const redirect = (url) => new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store" } });
const fail = (origin, message) => redirect(`${origin}/?error=${encodeURIComponent(message)}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...args) => console.log("[seatsavvy]", ...args);

function manilaToday() {
  // YYYY-MM-DD in Asia/Manila
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date());
}

const peso = (n) => "₱" + Math.trunc(Number(n)).toLocaleString("en-US");
const pad4 = (n) => String(n).padStart(4, "0");
const ref = (n) => `SS-${pad4(n)}`;
const slug = (text) => (String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20)) || "client";

// Same idea as discord.py's escape_markdown + escape_mentions.
function clean(text) {
  let t = String(text ?? "").trim();
  if (!t) return "—";
  t = t.replace(/([\\*_`~|])/g, "\\$1"); // bold, italics, code, strike, spoiler
  t = t.replace(/^(\s*)([>#-])/gm, "$1\\$2"); // quotes, headings, lists at a line start
  t = t.replace(/\[([^\]]*)\]\(/g, "\\[$1\\](");     // masked links
  t = t.replace(/@(everyone|here|[!&]?\d{15,22})/g, "@​$1");
  t = t.replace(/<(@[!&]?|#)(\d{15,22})>/g, "<$1​$2>");
  return t;
}

// ------------------------------------------------------------------ events + fees
const memo = { events: null, fees: undefined, at: 0, status: { at: null, events: null, via: null, error: null } };
const MEMO_MS = 60 * 1000;
const LAST_GOOD = "https://seatsavvy.internal/last-good/";

function githubApiUrl(url) {
  const m = url.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
  return m ? `https://api.github.com/repos/${m[1]}/${m[2]}/contents/${m[4]}?ref=${m[3]}` : null;
}

async function fetchJson(url) {
  const routes = [[url, {}]];
  const api = githubApiUrl(url);
  if (api) routes.push([api, { Accept: "application/vnd.github.raw+json" }]);
  const problems = [];
  for (const [target, extra] of routes) {
    const host = new URL(target).host;
    try {
      const res = await fetch(target, {
        headers: { "User-Agent": "SeatSavvy", ...extra },
        cf: { cacheTtl: 60, cacheEverything: true },
      });
      if (res.status === 404) return { status: 404, via: host };
      if (res.status !== 200) { problems.push(`${host} answered ${res.status}`); continue; }
      try { return { status: 200, data: await res.json(), via: host }; }
      catch { problems.push(`${host}: not valid JSON`); }
    } catch (err) {
      problems.push(`${host}: ${err && err.message ? err.message : err}`);
    }
  }
  return { status: null, problem: problems.join("; ") || "unknown error" };
}

function validEvents(data) {
  return data && typeof data === "object" && Array.isArray(data.events) &&
    data.events.every((e) => e && typeof e === "object" && "dates" in e && "name" in e);
}

async function cacheGet(name) {
  try {
    if (typeof caches === "undefined") return null;
    const hit = await caches.default.match(LAST_GOOD + name);
    return hit ? await hit.json() : null;
  } catch { return null; }
}

async function cachePut(name, data) {
  try {
    if (typeof caches === "undefined") return;
    await caches.default.put(LAST_GOOD + name, new Response(JSON.stringify(data), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=2592000" },
    }));
  } catch { /* best effort */ }
}

async function refreshSources(cfg, ctx) {
  if (memo.events && Date.now() - memo.at < MEMO_MS) return;
  const [ev, fe] = await Promise.all([fetchJson(cfg.eventsUrl), fetchJson(cfg.feesUrl)]);
  const now = new Date().toISOString();
  if (ev.status === 200 && validEvents(ev.data)) {
    memo.events = ev.data;
    memo.status = { at: now, events: ev.data.events.length, via: ev.via, error: null };
    ctx.waitUntil(cachePut("events", ev.data));
  } else {
    memo.status = { ...memo.status, error: ev.problem || `event list answered ${ev.status} or was invalid` };
    if (!memo.events) memo.events = await cacheGet("events");
  }
  if (fe.status === 200 && fe.data && typeof fe.data === "object") {
    memo.fees = fe.data;
    ctx.waitUntil(cachePut("fees", fe.data));
  } else if (fe.status === 404) {
    memo.fees = null; // fees.json removed: hide fees
  } else if (memo.fees === undefined) {
    memo.fees = await cacheGet("fees");
  }
  memo.at = Date.now();
}

function feeFor(eventId, fees) {
  if (!fees || typeof fees !== "object") return null;
  const fee = (fees.events && fees.events[eventId]) || fees.default;
  if (!fee || typeof fee !== "object") return null;
  const lo = parseInt(fee.min, 10);
  const hi = parseInt(fee.max ?? fee.min, 10);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  const per = fee.per || "ticket";
  const amount = lo === hi ? peso(lo) : `${peso(lo)}–${peso(hi)}`;
  return { min: lo, max: hi, per, label: `${amount} per ${per}`, note: fee.note || "" };
}

function feeEstimate(fee, quantity) {
  if (!fee || fee.per !== "ticket" || quantity < 2) return "";
  const lo = fee.min * quantity, hi = fee.max * quantity;
  return `est. ${lo === hi ? peso(lo) : `${peso(lo)}–${peso(hi)}`} for ${quantity} tickets`;
}

async function loadEvents(cfg, ctx) {
  await refreshSources(cfg, ctx);
  const data = memo.events;
  if (!data) return { updated: null, events: [] };
  const today = manilaToday();
  const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
  const keep = [];
  for (const raw of data.events || []) {
    const end = String(raw.dates || "").split("|").pop();
    const sale = raw.sale || "TBA";
    if (!isDate(end) || (sale !== "TBA" && !isDate(sale))) continue;
    if (end < today || (sale !== "TBA" && sale < today)) continue;
    keep.push({ ...raw, fee: feeFor(raw.id || "", memo.fees) });
  }
  return { updated: data.updated ?? null, events: keep };
}

// ------------------------------------------------------------------ request validation
function str(body, key, max, { required = false, label = key } = {}) {
  const v = typeof body[key] === "string" ? body[key].trim() : body[key] == null ? "" : null;
  if (v === null) throw new Error(`Please check the ${label} field.`);
  if (required && !v) throw new Error(`Please fill in ${label}.`);
  if (v.length > max) throw new Error(`${label[0].toUpperCase() + label.slice(1)} is too long (max ${max} characters).`);
  return v;
}

function validateRequest(body, messenger) {
  if (!body || typeof body !== "object") throw new Error("Please check your details and try again.");
  const req = {
    event_id: str(body, "event_id", 80, { required: true, label: "the event" }),
    other_event: str(body, "other_event", 200, { label: "event name" }),
    show_date: str(body, "show_date", 60, { label: "show date" }),
    name: str(body, "name", 80, { required: true, label: "your name" }),
    accounts: [],
    quantity: Number(body.quantity),
    preferred: str(body, "preferred", 120, { required: true, label: "preferred seats" }),
    backup1: str(body, "backup1", 120, { label: "backup seats 1" }),
    backup2: str(body, "backup2", 120, { label: "backup seats 2" }),
    presale_code: str(body, "presale_code", 100, { label: "presale code" }),
    notes: str(body, "notes", 500, { label: "notes" }),
  };
  if (!Number.isInteger(req.quantity) || req.quantity < 1 || req.quantity > 8) {
    throw new Error("Number of tickets must be between 1 and 8.");
  }
  const accounts = Array.isArray(body.accounts) ? body.accounts : [];
  if (accounts.length < 1 || accounts.length > 3) throw new Error("Please add 1 to 3 ticketing accounts.");
  if (typeof accounts[0] !== "string" || !accounts[0].trim()) throw new Error("Account 1 is required.");
  req.accounts = accounts.filter((a) => typeof a === "string" && a.trim()).map((a) => a.trim().slice(0, 80));
  if (messenger) {
    req.fb_name = str(body, "fb_name", 80, { required: true, label: "your Facebook name" });
    req.mobile = str(body, "mobile", 20, { label: "mobile number" });
    if (!/^[0-9+()\- ]*$/.test(req.mobile)) throw new Error("Mobile number can only have digits, spaces, +, - and ( ).");
  }
  return req;
}

async function resolveEvent(req, cfg, ctx) {
  if (req.event_id === "other") {
    if (!req.other_event) return { error: "Please enter the event name." };
    return { ev: null };
  }
  const { events } = await loadEvents(cfg, ctx);
  const ev = events.find((e) => e.id === req.event_id);
  return ev ? { ev } : { error: "That event is no longer available. Please pick another one." };
}

const eventName = (req, ev) => (ev ? ev.name : req.other_event);
const eventKey = (req, ev) => (ev ? ev.id : "other:" + req.other_event.toLowerCase());

// ------------------------------------------------------------------ discord REST
async function discord(cfg, method, path, { body, form, bearer, basic, reason } = {}) {
  const headers = { "User-Agent": "DiscordBot (https://seatsavvy.site, 2.0) SeatSavvy" };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  else if (basic) headers.Authorization = `Basic ${btoa(basic)}`;
  else headers.Authorization = `Bot ${cfg.botToken}`;
  if (reason) headers["X-Audit-Log-Reason"] = encodeURIComponent(reason);
  let payload;
  if (form) { headers["Content-Type"] = "application/x-www-form-urlencoded"; payload = new URLSearchParams(form).toString(); }
  else if (body !== undefined) { headers["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(cfg.api + path, { method, headers, body: payload });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (res.status === 429 && attempt < 2) {
      const wait = Math.min(5, Number(data && data.retry_after) || 1);
      await sleep(wait * 1000);
      continue;
    }
    return { ok: res.ok, status: res.status, data, text };
  }
}

async function botUserId(cfg) {
  if (memo.botId) return memo.botId;
  const me = await discord(cfg, "GET", "/users/@me");
  if (me.ok && me.data && me.data.id) memo.botId = me.data.id;
  return memo.botId || cfg.clientId;
}

function overwrites(cfg, botId, memberId) {
  const allow = (...bits) => String(bits.reduce((a, b) => a | b, 0n));
  const ov = [
    { id: cfg.guildId, type: 0, allow: "0", deny: allow(P.VIEW_CHANNEL) }, // @everyone
    { id: botId, type: 1, deny: "0",
      allow: allow(P.VIEW_CHANNEL, P.SEND_MESSAGES, P.READ_MESSAGE_HISTORY, P.EMBED_LINKS, P.MANAGE_CHANNELS) },
  ];
  if (cfg.staffRoleId) {
    ov.push({ id: cfg.staffRoleId, type: 0, deny: "0",
      allow: allow(P.VIEW_CHANNEL, P.SEND_MESSAGES, P.READ_MESSAGE_HISTORY, P.ATTACH_FILES) });
  }
  if (memberId) {
    ov.push({ id: memberId, type: 1, deny: "0",
      allow: allow(P.VIEW_CHANNEL, P.SEND_MESSAGES, P.READ_MESSAGE_HISTORY, P.ATTACH_FILES, P.EMBED_LINKS) });
  }
  return ov;
}

const closeButton = [{ type: 1, components: [{ type: 2, style: 4, label: "Close ticket", custom_id: CLOSE_ID }] }];

function buildEmbed(title, client, req, ev, footer, color = TICKET_COLOR) {
  const fields = [];
  const add = (name, value, inline) => fields.push({ name, value: String(value).slice(0, 1024), inline });
  const dateText = req.show_date || (ev ? ev.label : "");
  if (dateText) add("Date", clean(dateText), true);
  if (ev) {
    add("Venue", clean(ev.venue), true);
    add("Seller", clean(ev.seller), true);
    add("Ticket sale", clean(ev.saleLabel || "TBA"), false);
    const fee = ev.fee;
    if (fee) {
      const est = feeEstimate(fee, req.quantity);
      add("Assistance fee", `${fee.label}${est ? ` (${est})` : ""} · only if successful` +
        (fee.note ? `\n*${clean(fee.note)}*` : ""), false);
    }
  }
  add("Client", client, false);
  add("Ticketing accounts", req.accounts.map((a, i) => `**Account ${i + 1}:** ${clean(a)}`).join("\n") || "—", false);
  if (req.presale_code) add("Presale code", clean(req.presale_code), false);
  add("Tickets", req.quantity, true);
  add("Preferred seats", clean(req.preferred), true);
  if (req.backup1) add("Backup seats 1", clean(req.backup1), true);
  if (req.backup2) add("Backup seats 2", clean(req.backup2), true);
  if (req.notes) add("Notes", clean(req.notes), false);
  return { title: title.slice(0, 256), color, timestamp: new Date().toISOString(), fields, footer: { text: footer } };
}

async function createChannel(cfg, name, parentId, ov, topic, reason) {
  const body = { name, type: 0, topic, permission_overwrites: ov };
  if (parentId) body.parent_id = parentId;
  const res = await discord(cfg, "POST", `/guilds/${cfg.guildId}/channels`, { body, reason });
  if (!res.ok) throw new Error(`Creating channel failed: ${res.status} ${res.text.slice(0, 300)}`);
  return res.data;
}

async function sendMessage(cfg, channelId, message) {
  const res = await discord(cfg, "POST", `/channels/${channelId}/messages`, { body: message });
  if (!res.ok) throw new Error(`Sending message failed: ${res.status} ${res.text.slice(0, 300)}`);
  return res.data;
}

async function openTicket(cfg, store, user, pending) {
  const { req, event: ev } = pending;
  const key = eventKey(req, ev);
  const mention = `<@${user.id}>`;
  const allowed = { parse: [], users: [user.id], roles: cfg.staffRoleId ? [cfg.staffRoleId] : [] };
  const client = `${mention} · ${clean(req.name)}`;
  const footer = "Submitted through the SeatSavvy website";

  // Same client, same event, ticket still open: post the new details there.
  const open = await store.findOpen(user.id, key);
  if (open && open.channel_id) {
    const check = await discord(cfg, "GET", `/channels/${open.channel_id}`);
    if (check.ok) {
      await sendMessage(cfg, open.channel_id, {
        content: `${mention} sent an updated request.`,
        embeds: [buildEmbed(`🎟️ ${ref(open.number)} · ${clean(eventName(req, ev))}`, client, req, ev, footer)],
        allowed_mentions: allowed,
      });
      return open.channel_id;
    }
    if (check.status === 404) await store.closeChannel(open.channel_id);
  }

  const number = await store.reserve({ user_id: user.id, username: user.username, event_key: key, request: req, event: ev });
  const code = ref(number);
  const staffPing = cfg.staffRoleId ? ` <@&${cfg.staffRoleId}>` : "";
  const welcome = `Hi ${mention}! Your request is in, and our team will reply here. If we need to arrange account ` +
    `access, we'll coordinate it with you privately in this channel.${staffPing}`;
  try {
    const botId = await botUserId(cfg);
    const channel = await createChannel(cfg, `web-${pad4(number)}-${slug(user.username)}`, cfg.ticketCategoryId,
      overwrites(cfg, botId, user.id), `SeatSavvy request ${code} from ${user.username} (${user.id})`,
      "SeatSavvy website request");
    await sendMessage(cfg, channel.id, {
      content: welcome,
      embeds: [buildEmbed(`🎟️ ${code} · ${clean(eventName(req, ev))}`, client, req, ev, footer)],
      components: closeButton,
      allowed_mentions: allowed,
    });
    await store.markOpen(number, channel.id);
    log(`Opened ticket ${code} for ${user.username} in #${channel.name}`);
    return channel.id;
  } catch (err) {
    await store.markFailed(number);
    throw err;
  }
}

async function openMessengerTicket(cfg, store, req, ev) {
  const number = await store.reserve({ user_id: "", username: req.fb_name, event_key: eventKey(req, ev), request: req, event: ev });
  const code = ref(number);
  let client = `${clean(req.fb_name)} (Facebook)\nName: ${clean(req.name)}`;
  if (req.mobile) client += `\nMobile: ${clean(req.mobile)}`;
  const staffPing = cfg.staffRoleId ? ` <@&${cfg.staffRoleId}>` : "";
  const content = `New Messenger request **${code}** from ${clean(req.fb_name)}. This client has no Discord — ` +
    `reply to them on Messenger. They were given the code ${code}.${staffPing}`;
  try {
    const botId = await botUserId(cfg);
    const channel = await createChannel(cfg, `msg-${pad4(number)}-${slug(req.fb_name)}`, cfg.messengerCategoryId,
      overwrites(cfg, botId, null), `SeatSavvy Messenger request ${code} from ${req.fb_name}`,
      "SeatSavvy website request (Messenger)");
    await sendMessage(cfg, channel.id, {
      content,
      embeds: [buildEmbed(`📨 ${code} · ${clean(eventName(req, ev))}`, client, req, ev,
        "No Discord account · reply to this client on Messenger", MESSENGER_COLOR)],
      components: closeButton,
      allowed_mentions: { parse: [], roles: cfg.staffRoleId ? [cfg.staffRoleId] : [] },
    });
    await store.markOpen(number, channel.id);
    log(`Opened Messenger ticket ${code} from ${req.fb_name} in #${channel.name}`);
    return code;
  } catch (err) {
    await store.markFailed(number);
    throw err;
  }
}

// ------------------------------------------------------------------ interactions (Close ticket button)
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

async function verifyDiscord(request, publicKey, body) {
  const sig = request.headers.get("X-Signature-Ed25519");
  const ts = request.headers.get("X-Signature-Timestamp");
  if (!/^[0-9a-f]{64}$/.test(publicKey)) {
    log("Interactions: DISCORD_PUBLIC_KEY is missing or not a 64-character key. Add it in Cloudflare settings.");
    return false;
  }
  if (!sig || !ts || !/^[0-9a-f]{128}$/i.test(sig)) return false;
  const data = new TextEncoder().encode(ts + body);
  // Standard name first; older Workers runtimes only know the NODE-ED25519 name.
  for (const alg of [{ name: "Ed25519" }, { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }]) {
    try {
      const key = await crypto.subtle.importKey("raw", hexToBytes(publicKey), alg, false, ["verify"]);
      return await crypto.subtle.verify(alg, key, hexToBytes(sig), data);
    } catch (err) {
      log(`Interactions: ${alg.name} verify unavailable (${err && err.message}), trying next`);
    }
  }
  return false;
}

async function handleInteraction(request, cfg, store, ctx) {
  const body = await request.text();
  if (!(await verifyDiscord(request, cfg.publicKey, body))) return new Response("Bad signature", { status: 401 });
  const i = JSON.parse(body);
  if (i.type === 1) return json({ type: 1 }); // PING from Discord when saving the endpoint URL
  if (i.type === 3 && i.data && i.data.custom_id === CLOSE_ID) {
    const member = i.member;
    let perms = 0n;
    try { perms = BigInt(member && member.permissions ? member.permissions : "0"); } catch { /* keep 0 */ }
    const isStaff = (perms & P.ADMINISTRATOR) !== 0n || (perms & P.MANAGE_CHANNELS) !== 0n ||
      (cfg.staffRoleId && member && Array.isArray(member.roles) && member.roles.includes(cfg.staffRoleId));
    if (!isStaff) {
      return json({ type: 4, data: { content: "Only the SeatSavvy team can close tickets.", flags: 64 } });
    }
    const channelId = i.channel_id || (i.channel && i.channel.id);
    const who = (member && member.user && member.user.username) || "staff";
    ctx.waitUntil((async () => {
      await sleep(5000);
      await store.closeChannel(channelId);
      const res = await discord(cfg, "DELETE", `/channels/${channelId}`, { reason: `Ticket closed by ${who}` });
      if (!res.ok) log(`Deleting channel ${channelId} failed: ${res.status} ${res.text.slice(0, 200)}`);
    })());
    return json({ type: 4, data: { content: "Closing this ticket in 5 seconds…" } });
  }
  return json({ type: 4, data: { content: "That button isn't supported anymore.", flags: 64 } });
}

// ------------------------------------------------------------------ setup check (/api/status)
function basePermissions(guild, member) {
  const roles = new Map((guild.roles || []).map((r) => [r.id, r]));
  let perms = BigInt((roles.get(guild.id) || {}).permissions || "0");
  for (const rid of member.roles || []) perms |= BigInt((roles.get(rid) || {}).permissions || "0");
  return perms;
}

function channelPermissions(base, channel, guild, member, memberId) {
  if ((base & P.ADMINISTRATOR) !== 0n) return ~0n;
  let perms = base;
  const ows = channel.permission_overwrites || [];
  const everyone = ows.find((o) => o.id === guild.id);
  if (everyone) perms = (perms & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n, deny = 0n;
  for (const o of ows) {
    if (o.type === 0 && (member.roles || []).includes(o.id)) { allow |= BigInt(o.allow); deny |= BigInt(o.deny); }
  }
  perms = (perms & ~deny) | allow;
  const own = ows.find((o) => o.type === 1 && o.id === memberId);
  if (own) perms = (perms & ~BigInt(own.deny)) | BigInt(own.allow);
  return perms;
}

async function setupProblems(cfg) {
  const problems = [];
  const missing = [];
  if (!cfg.clientId) missing.push("DISCORD_CLIENT_ID");
  if (!cfg.clientSecret) missing.push("DISCORD_CLIENT_SECRET");
  if (!cfg.botToken) missing.push("DISCORD_BOT_TOKEN");
  if (!cfg.guildId) missing.push("DISCORD_GUILD_ID");
  if (!/^[0-9a-f]{64}$/.test(cfg.publicKey)) missing.push("DISCORD_PUBLIC_KEY");
  if (missing.length) problems.push(`Missing or invalid settings in Cloudflare: ${missing.join(", ")}.`);
  if (!cfg.clientId || !cfg.botToken || !cfg.guildId) return { ready: false, problems };

  const oauth = await discord(cfg, "POST", "/oauth2/token", {
    basic: `${cfg.clientId}:${cfg.clientSecret}`, form: { grant_type: "client_credentials", scope: "identify" },
  });
  if (oauth.status === 401 || /invalid_client/.test(oauth.text)) {
    problems.push("DISCORD_CLIENT_SECRET (or DISCORD_CLIENT_ID) doesn't match the Developer Portal. " +
      "Reset the secret under OAuth2 and update it in Cloudflare.");
  }
  const me = await discord(cfg, "GET", "/users/@me");
  if (!me.ok) return { ready: false, problems: [...problems, "DISCORD_BOT_TOKEN doesn't work. Reset it under Bot and update it in Cloudflare."] };
  memo.botId = me.data.id;
  const guild = await discord(cfg, "GET", `/guilds/${cfg.guildId}`);
  if (!guild.ok) return { ready: false, problems: [...problems, `The bot is not in server ${cfg.guildId}.`] };
  const member = await discord(cfg, "GET", `/guilds/${cfg.guildId}/members/${me.data.id}`);
  const channels = await discord(cfg, "GET", `/guilds/${cfg.guildId}/channels`);
  if (!member.ok || !channels.ok) return { ready: true, problems: [...problems, "Couldn't read the server's channels."] };
  const base = basePermissions(guild.data, member.data);
  const has = (perms, bit) => (perms & P.ADMINISTRATOR) !== 0n || (perms & bit) !== 0n;
  if (!has(base, P.CREATE_INSTANT_INVITE)) problems.push("The bot needs the Create Invite permission to add clients to the server.");
  if (!has(base, P.MANAGE_CHANNELS)) problems.push("The bot needs the Manage Channels permission to open tickets.");
  const byId = new Map(channels.data.map((c) => [c.id, c]));
  const checkCategory = (cid, label) => {
    const cat = byId.get(cid);
    if (!cat) problems.push(`${label} (id ${cid}) isn't in this server. Right-click the category > Copy Category ID.`);
    else if (cat.type !== 4) problems.push(`${label} (id ${cid}) is not a category. Use a category's ID.`);
    else {
      const perms = channelPermissions(base, cat, guild.data, member.data, me.data.id);
      if (!has(perms, P.VIEW_CHANNEL) || !has(perms, P.MANAGE_CHANNELS)) {
        problems.push(`Add the bot's role to the ${label} category (View Channel, Manage Channels).`);
      }
    }
  };
  if (cfg.ticketCategoryId) checkCategory(cfg.ticketCategoryId, "TICKET_CATEGORY_ID");
  if (cfg.messengerCategoryId) checkCategory(cfg.messengerCategoryId, "NO_DISCORD_CATEGORY_ID");
  if (cfg.staffRoleId) {
    const role = (guild.data.roles || []).find((r) => r.id === cfg.staffRoleId);
    if (!role) problems.push(`STAFF_ROLE_ID ${cfg.staffRoleId} is not a role in this server.`);
    else if (!role.mentionable && !has(base, P.MENTION_EVERYONE)) {
      problems.push("Staff won't get pinged. Give the bot's role the 'Mention @everyone, @here, and All Roles' permission.");
    }
  }
  return { ready: true, problems };
}

// ------------------------------------------------------------------ routes
function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const origin = url.origin;
  const cfg = config(env);
  const store = env.STORE.get(env.STORE.idFromName("main"));
  const path = url.pathname;

  if (path === "/interactions" && request.method === "POST") return handleInteraction(request, cfg, store, ctx);

  if (path === "/api/events" && request.method === "GET") return json(await loadEvents(cfg, ctx));

  if (path === "/api/config" && request.method === "GET") {
    return json({ messenger_enabled: Boolean(cfg.messengerCategoryId), messenger_url: cfg.messengerUrl });
  }

  if (path === "/api/status" && request.method === "GET") {
    await refreshSources(cfg, ctx);
    if (!memo.setup || Date.now() - memo.setup.at > 60 * 1000) {
      memo.setup = { at: Date.now(), ...(await setupProblems(cfg)) };
    }
    return json({ bot_ready: memo.setup.ready, problems: memo.setup.problems, events_refresh: memo.status,
      host: "cloudflare-worker" });
  }

  if (path === "/api/request" && request.method === "POST") {
    if (await store.hit(`discord:${clientIp(request)}`, 10)) {
      return json({ error: "Too many requests. Please try again in a few minutes." }, 429);
    }
    let req;
    try { req = validateRequest(await readJson(request), false); } catch (e) { return json({ error: e.message }, 400); }
    const { ev, error } = await resolveEvent(req, cfg, ctx);
    if (error) return json({ error }, 400);
    const state = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    await store.putPending(state, { req, event: ev });
    const authorize = "https://discord.com/oauth2/authorize?" + new URLSearchParams({
      client_id: cfg.clientId, response_type: "code", redirect_uri: `${origin}/callback`,
      scope: "identify guilds.join", state,
    }).toString();
    return json({ next: authorize });
  }

  if (path === "/api/request-messenger" && request.method === "POST") {
    if (!cfg.messengerCategoryId) {
      return json({ error: "This option isn't available right now. Please message us on Facebook." }, 404);
    }
    if (await store.hit(`messenger:${clientIp(request)}`, 5)) {
      return json({ error: "Too many requests. Please try again in a few minutes." }, 429);
    }
    let req;
    try { req = validateRequest(await readJson(request), true); } catch (e) { return json({ error: e.message }, 400); }
    const { ev, error } = await resolveEvent(req, cfg, ctx);
    if (error) return json({ error }, 400);
    try {
      const code = await openMessengerTicket(cfg, store, req, ev);
      return json({ ref: code, messenger_url: cfg.messengerUrl });
    } catch (err) {
      log("Opening Messenger ticket failed:", err.message);
      return json({ error: "We couldn't send your request. Please message us on Facebook directly." }, 502);
    }
  }

  if (path === "/callback" && request.method === "GET") {
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    const pending = state ? await store.takePending(state) : null;
    if (url.searchParams.get("error")) return fail(origin, "Discord login was cancelled. Your request wasn't sent.");
    if (!pending || !code) return fail(origin, "Your request expired. Please fill it in again.");

    const token = await discord(cfg, "POST", "/oauth2/token", {
      basic: `${cfg.clientId}:${cfg.clientSecret}`,
      form: { grant_type: "authorization_code", code, redirect_uri: `${origin}/callback` },
    });
    if (!token.ok || !token.data || !token.data.access_token) {
      log("Token exchange failed:", token.status, token.text.slice(0, 300));
      if (/redirect_uri/.test(token.text)) log(`Fix: add exactly ${origin}/callback under OAuth2 > Redirects.`);
      return fail(origin, "We couldn't connect your Discord account. Please try again.");
    }
    const access = token.data.access_token;
    const me = await discord(cfg, "GET", "/users/@me", { bearer: access });
    if (!me.ok || !me.data || !me.data.id) {
      log("Fetching user failed:", me.status, me.text.slice(0, 300));
      return fail(origin, "We couldn't read your Discord account. Please try again.");
    }
    const user = { id: me.data.id, username: me.data.username || "client" };
    const join = await discord(cfg, "PUT", `/guilds/${cfg.guildId}/members/${user.id}`, { body: { access_token: access } });
    if (join.status !== 201 && join.status !== 204) {
      log("Adding member failed:", join.status, join.text.slice(0, 300));
      return fail(origin, "We couldn't add you to our Discord server. Please message us on Facebook.");
    }
    try {
      const channelId = await openTicket(cfg, store, user, pending);
      return redirect(`https://discord.com/channels/${cfg.guildId}/${channelId}`);
    } catch (err) {
      log("Opening ticket failed:", err.message);
      return fail(origin, "We couldn't open your ticket. Please message us on Facebook.");
    }
  }

  // Anything else: the static site (index.html, og-image.png).
  if (env.ASSETS) return env.ASSETS.fetch(request);
  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      log("Unexpected error:", err && err.stack ? err.stack : err);
      return json({ error: "Something went wrong on our side. Please try again." }, 500);
    }
  },
};

// ------------------------------------------------------------------ storage (Durable Object)
// One instance ("main") keeps ticket numbers, which client has which open ticket,
// pending Discord logins and simple per-IP rate limits.
export class SeatSavvyStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rate = new Map();
  }

  async hit(key, limit, windowMs = 10 * 60 * 1000) {
    const now = Date.now();
    const hits = (this.rate.get(key) || []).filter((t) => now - t < windowMs);
    hits.push(now);
    this.rate.set(key, hits);
    if (this.rate.size > 5000) this.rate.clear();
    return hits.length > limit;
  }

  async putPending(state, data) {
    await this.ctx.storage.put(`p:${state}`, { exp: Date.now() + REQUEST_TTL_MS, ...data });
    // Clean up logins that were never finished.
    if (Math.random() < 0.1) {
      const old = await this.ctx.storage.list({ prefix: "p:" });
      const stale = [...old].filter(([, v]) => !v || v.exp < Date.now()).map(([k]) => k);
      if (stale.length) await this.ctx.storage.delete(stale.slice(0, 128));
    }
  }

  async takePending(state) {
    const key = `p:${state}`;
    const data = await this.ctx.storage.get(key);
    if (data) await this.ctx.storage.delete(key);
    return data && data.exp >= Date.now() ? data : null;
  }

  async findOpen(userId, eventKey) {
    const number = await this.ctx.storage.get(`open:${userId}:${eventKey}`);
    if (!number) return null;
    const t = await this.ctx.storage.get(`t:${number}`);
    return t && t.status === "open" ? { number, channel_id: t.channel_id } : null;
  }

  async #firstNumber() {
    // Continue after the highest web-/msg- channel number that's still in the server.
    const cfg = config(this.env);
    let highest = 0;
    try {
      const res = await discord(cfg, "GET", `/guilds/${cfg.guildId}/channels`);
      if (res.ok && Array.isArray(res.data)) {
        for (const c of res.data) {
          const m = /^(?:web|msg)-(\d{1,6})(?:-|$)/.exec(c.name || "");
          if (m) highest = Math.max(highest, parseInt(m[1], 10));
        }
      }
    } catch { /* fall back to TICKET_START */ }
    return Math.max(cfg.ticketStart, highest + 1);
  }

  async reserve(meta) {
    let next = await this.ctx.storage.get("next");
    if (!next) next = await this.#firstNumber();
    await this.ctx.storage.put("next", next + 1);
    await this.ctx.storage.put(`t:${next}`, {
      created_at: new Date().toISOString(), status: "opening", channel_id: null, ...meta,
    });
    return next;
  }

  async markOpen(number, channelId) {
    const t = await this.ctx.storage.get(`t:${number}`);
    if (!t) return;
    t.status = "open";
    t.channel_id = channelId;
    const puts = { [`t:${number}`]: t, [`chan:${channelId}`]: number };
    if (t.user_id) puts[`open:${t.user_id}:${t.event_key}`] = number;
    await this.ctx.storage.put(puts);
  }

  async markFailed(number) {
    const t = await this.ctx.storage.get(`t:${number}`);
    if (t) { t.status = "failed"; await this.ctx.storage.put(`t:${number}`, t); }
  }

  async closeChannel(channelId) {
    const number = await this.ctx.storage.get(`chan:${channelId}`);
    if (!number) return;
    const t = await this.ctx.storage.get(`t:${number}`);
    if (t) {
      t.status = "closed";
      await this.ctx.storage.put(`t:${number}`, t);
      if (t.user_id) await this.ctx.storage.delete(`open:${t.user_id}:${t.event_key}`);
    }
    await this.ctx.storage.delete(`chan:${channelId}`);
  }
}
