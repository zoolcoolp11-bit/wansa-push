// Wansa push - GitHub Actions job (every 5 minutes)
// Reads Firebase and sends FCM push to each device.
const crypto = require("crypto");
const SA = JSON.parse(process.env.WANSA_SA || "{}");
const PR = "http" + "s:" + "//";
const DB = PR + "wansa-a8e37-default-rtdb.firebaseio.com";
const PROJECT = "wansa-a8e37";
const CHANNEL_ID = "wansa_msgs3";
const SCOPE = PR + "www.googleapis.com/auth/firebase.database " + PR + "www.googleapis.com/auth/firebase.messaging";

function b64(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function token() {
  const now = Math.floor(Date.now() / 1000);
  const header = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64(JSON.stringify({ iss: SA.client_email, scope: SCOPE, aud: PR + "oauth2.googleapis.com/token", iat: now, exp: now + 3500 }));
  const input = header + "." + claim;
  const sig = crypto.createSign("RSA-SHA256").update(input).sign(SA.private_key);
  const jwt = input + "." + b64(sig);
  const res = await fetch(PR + "oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=" + jwt
  });
  const j = await res.json();
  if (!j.access_token) throw new Error("token failed: " + JSON.stringify(j));
  return j.access_token;
}

async function dbGet(path, t) {
  const r = await fetch(DB + path + ".json?access_token=" + t);
  if (!r.ok) return null;
  return await r.json();
}

async function push(t, fcmToken, title, body, extra) {
  try {
    const data = Object.assign({ channel_id: CHANNEL_ID }, extra || {});
    const msg = { message: { token: fcmToken, notification: { title: title, body: body }, android: { priority: "HIGH", notification: { channel_id: CHANNEL_ID } }, data: data } };
    const r = await fetch(PR + "fcm.googleapis.com/v1/projects/" + PROJECT + "/messages:send", {
      method: "POST",
      headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" },body: JSON.stringify(msg)
    });
    if (!r.ok) console.log("push failed", await r.text());
  } catch (e) {}
}

async function run() {
  const t = await token();
  const st = (await dbGet("/_wansa_push/state", t)) || {};
  let dirty = false;
  const tokenCache = {};

  async function fcmOf(uid) {
    if (uid in tokenCache) return tokenCache[uid];
    const v = await dbGet("/users/" + uid + "/fcm", t);
    tokenCache[uid] = v || "";
    return tokenCache[uid];
  }
  async function nameOf(uid) {
    const n = await dbGet("/users/" + uid + "/name", t);
    return n || "ونسة";
  }

  const chats = (await dbGet("/userChats", t)) || {};
  for (const uid of Object.keys(chats)) {
    for (const ck of Object.keys(chats[uid] || {})) {
      const v = chats[uid][ck] || {};
      const at = Number(v.at || 0);
      const key = "c:" + uid + ":" + ck;
      if (st[key] === undefined) { st[key] = at; dirty = true; continue; }
      if (at > st[key]) {
        st[key] = at; dirty = true;
        const from = String(v.from || "");
        if (from && from !== uid) {
          const tk = await fcmOf(uid);
          if (tk) await push(t, tk, await nameOf(from), String(v.last || "رسالة جديدة"), { uid: from });
        }
      }
    }
  }

  const groups = (await dbGet("/userGroups", t)) || {};
  for (const uid of Object.keys(groups)) {
    for (const gid of Object.keys(groups[uid] || {})) {
      const v = groups[uid][gid] || {};
      const at = Number(v.at || 0);
      const key = "g:" + uid + ":" + gid;
      if (st[key] === undefined) { st[key] = at; dirty = true; continue; }
      if (at > st[key]) {
        st[key] = at; dirty = true;
        const from = String(v.from || "");
        if (from && from !== uid) {
          const tk = await fcmOf(uid);
          if (tk) {
            const gname = (await dbGet("/groups/" + gid + "/name", t)) || "مجموعة";
            await push(t, tk, gname, (await nameOf(from)) + ": " + String(v.last || "رسالة جديدة"), { gid: gid });}
        }
      }
    }
  }

  // channel posts: chanSubs/<cid>/<uid> = true (subscribers), chanPosts/<cid>/<postId> = { at, text, by }
  const chanSubs = (await dbGet("/chanSubs", t)) || {};
  for (const cid of Object.keys(chanSubs)) {
    const members = chanSubs[cid] || {};
    const subsList = Object.keys(members).filter(function (u) { return members[u]; });
    if (!subsList.length) continue;
    const posts = (await dbGet("/chanPosts/" + cid, t)) || {};
    let latest = 0, lastPost = null;
    for (const pid of Object.keys(posts)) {
      const p = posts[pid] || {};
      const at = Number(p.at || 0);
      if (at > latest) { latest = at; lastPost = p; }
    }
    if (!lastPost || latest <= 0) continue;
    const cname = (await dbGet("/channels/" + cid + "/name", t)) || "قناة";
    const by = String(lastPost.by || "");
    const preview = String(lastPost.text || "").trim() || (lastPost.img ? "صورة" : "منشور جديد");
    for (const uid of subsList) {
      const key = "ch:" + uid + ":" + cid;
      if (st[key] === undefined) { st[key] = latest; dirty = true; continue; }
      if (latest > st[key]) {
        st[key] = latest; dirty = true;
        if (by && by !== uid) {
          const tk = await fcmOf(uid);
          if (tk) await push(t, tk, cname, preview, { cid: cid });
        }
      }
    }
  }

  // friend requests: socialLinks/<target uid>/<requester uid> = "pending"
  const links = (await dbGet("/socialLinks", t)) || {};
  for (const uid of Object.keys(links)) {
    const mine = links[uid] || {};
    for (const who of Object.keys(mine)) {
      const key = "f:" + uid + ":" + who;
      const pending = mine[who] === "pending";
      if (!pending) {
        if (st[key] !== undefined) { delete st[key]; dirty = true; }
        continue;
      }
      if (st[key] === undefined) {
        st[key] = 1; dirty = true;
        if (who && who !== uid) {
          const tk = await fcmOf(uid);
          if (tk) await push(t, tk, "طلب صداقة", (await nameOf(who)) + " أرسل ليك طلب صداقة", { page: "friends" });
        }
      }
    }
  }

  const notices = (await dbGet("/socialNotices", t)) || {};
  for (const uid of Object.keys(notices)) {
    let mx = Number(st["s:" + uid] || 0), top = mx, hits = [];
    for (const who of Object.keys(notices[uid] || {})) {
      for (const nid of Object.keys(notices[uid][who] || {})) {
        const n = notices[uid][who][nid] || {};
        const ts = Number(n.at || 0);
        if (ts > top) top = ts;
        if (ts > mx) hits.push({ who, type: String(n.type || ""), ts, post: String(n.post || "") });
      }
    }
    if (top > mx) {
      st["s:" + uid] = top; dirty = true;
      const tk = await fcmOf(uid);
      if (tk && hits.length) {
        const h = hits[hits.length - 1];
        const title = h.type === "comment" ? "علق على منشورك" : "أعجب بمنشورك";
        await push(t, tk, "ونسة", (await nameOf(h.who)) + " " + title, h.post ? { post: h.post } : {});
      }
    }
  }

  if (dirty) {
    await fetch(DB + "/_wansa_push/state.json?access_token=" + t, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(st)
    });
  }
  console.log("done");
}

run().catch(function (e) { console.error(e); process.exit(1); }); 
