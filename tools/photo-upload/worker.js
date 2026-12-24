// Raavanaa Bowling photo & video drop box.
// Members open the link from WhatsApp, type their name and add photos/videos.
// Files land in the private R2 bucket (inbox/...). Nothing is public: the admin
// page (needs ADMIN_KEY) lists them so they can be checked before any reach the site.

const PART = 10 * 1024 * 1024;          // 10 MB chunks (R2 needs >= 5 MB except the last)
const MAX_FILE = 2 * 1024 * 1024 * 1024; // 2 GB per file
const OK_EXT = /\.(jpe?g|png|heic|heif|webp|gif|mp4|mov|m4v|3gp|webm|avi|mkv)$/i;

const json = (d, s = 200) => new Response(JSON.stringify(d), {
  status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

const clean = (s, n = 60) => String(s || "").normalize("NFC")
  .replace(/[\u0000-\u001f\/\\:*?"<>|#%{}^~\[\]`]+/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const slug = s => clean(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "member";

const eq = (a, b) => { a = String(a || ""); b = String(b || ""); if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,100}\.[a-z]{2,24}$/i;
async function sign(env, email) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode("member|" + env.ADMIN_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const b = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(email));
  return [...new Uint8Array(b)].slice(0, 16).map(x => x.toString(16).padStart(2, "0")).join("");
}
async function sha(s) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, "0")).join(""); }

export default {
  async fetch(req, env) {
    try { return await handle(req, env); }
    catch (e) { return json({ error: "Something went wrong. Please try again.", detail: String(e).slice(0, 200) }, 500); }
  }
};

async function handle(req, env) {
  const url = new URL(req.url), p = url.pathname, q = url.searchParams;
  const B = env.BUCKET;

  if (req.method === "GET" && (p === "/" || p === "/index.html")) {
    return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
  }
  if (req.method === "GET" && (p === "/og.jpg" || p === "/hero.jpg")) {
    const o = await B.get("site" + p);
    if (!o) return new Response("not found", { status: 404 });
    return new Response(o.body, { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=86400" } });
  }
  if (p === "/favicon.ico") return new Response(null, { status: 204 });

  // ---------- member uploads (need the club code from the WhatsApp link) ----------
  if (p.startsWith("/api/")) {
    const club = req.headers.get("x-club") || q.get("c") || q.get("x-club") || "";
    const isAdmin = eq(req.headers.get("x-admin") || q.get("k"), env.ADMIN_KEY);
    if (!isAdmin && !eq(club, env.CLUB_CODE)) return json({ error: "This link isn't right. Please use the link from the WhatsApp group." }, 403);
    if (p === "/api/check") return json({ ok: true, open: env.OPEN !== "0", partSize: PART });
    if (env.OPEN === "0" && !isAdmin) return json({ error: "Uploads are closed for now." }, 403);

    // One-time sign-up: name + email. Returns a member pass the phone keeps.
    if (p === "/api/signup" && req.method === "POST") {
      const b = await req.json();
      const name = clean(b.name, 40), email = String(b.email || "").trim().toLowerCase().slice(0, 120);
      if (name.length < 2) return json({ error: "Please type your name." }, 400);
      if (!EMAIL_RE.test(email)) return json({ error: "Please type a real email address." }, 400);
      const k = "signups/" + (await sha(email)).slice(0, 32) + ".json";
      const old = await B.get(k); const prev = old ? await old.json() : null;
      await B.put(k, JSON.stringify({ name, email, phone: clean(b.phone, 30), first: prev?.first || new Date().toISOString(), last: new Date().toISOString(), visits: (prev?.visits || 0) + 1 }),
        { httpMetadata: { contentType: "application/json" } });
      return json({ ok: true, name, email, pass: await sign(env, email), back: !!prev });
    }
    let member = null;
    if (["/api/start", "/api/part", "/api/done", "/api/abort", "/api/mine", "/api/myfile", "/api/remove"].includes(p) && !isAdmin) {
      const email = String(req.headers.get("x-email") || q.get("x-email") || "").trim().toLowerCase();
      if (!email || !eq(req.headers.get("x-pass") || q.get("x-pass"), await sign(env, email))) return json({ error: "Please sign up first (name and email).", signup: true }, 401);
      member = email;
    }

    if (p === "/api/start" && req.method === "POST") {
      const b = await req.json();
      const name = clean(b.name, 40), file = clean(b.file, 80), size = +b.size || 0;
      if (name.length < 2) return json({ error: "Please type your name." }, 400);
      if (!OK_EXT.test(file) && !/^(image|video)\//.test(b.type || "")) return json({ error: "Only photos and videos, please." }, 415);
      if (!size || size > MAX_FILE) return json({ error: "That file is too big (2 GB max)." }, 413);
      // Same person + same file name + same size = the same file: don't store it twice.
      const key = `inbox/${slug(name)}/${size}-${file.replace(/\s+/g, "_")}`;
      const have = await B.head(key);
      if (have && have.size === size) return json({ exists: true, key });
      const meta = { name, email: member || "", note: clean(b.note, 300), file, at: new Date().toISOString(),
        taken: String(b.lastModified ? new Date(+b.lastModified).toISOString() : "") };
      const mpu = await B.createMultipartUpload(key, {
        httpMetadata: { contentType: (b.type || "application/octet-stream").slice(0, 60) }, customMetadata: meta });
      return json({ key, uploadId: mpu.uploadId, partSize: PART });
    }
    if (p === "/api/part" && req.method === "PUT") {
      const key = q.get("key"), id = q.get("id"), n = +q.get("n");
      if (!key || !key.startsWith("inbox/") || !id || !(n >= 1 && n <= 10000)) return json({ error: "bad part" }, 400);
      const part = await B.resumeMultipartUpload(key, id).uploadPart(n, req.body);
      return json({ partNumber: part.partNumber, etag: part.etag });
    }
    if (p === "/api/done" && req.method === "POST") {
      const b = await req.json();
      if (!b.key || !b.key.startsWith("inbox/")) return json({ error: "bad key" }, 400);
      const o = await B.resumeMultipartUpload(b.key, b.uploadId).complete(b.parts || []);
      return json({ ok: true, key: o.key, size: o.size });
    }

    // A member can see and remove only their own files.
    const own = async key => { if (!String(key || "").startsWith("inbox/")) return null;
      const h = await B.head(key); return h && (isAdmin || (h.customMetadata?.email || "") === member) ? h : null; };
    if (p === "/api/abort" && req.method === "POST") {
      const b = await req.json(); if (!String(b.key).startsWith("inbox/")) return json({ error: "bad key" }, 400);
      try { await B.resumeMultipartUpload(b.key, b.uploadId).abort(); } catch (e) {}
      return json({ ok: true });
    }
    if (p === "/api/remove" && req.method === "POST") {
      const b = await req.json(); const h = await own(b.key);
      if (!h) return json({ error: "That file isn't yours or is already gone." }, 404);
      await B.delete(b.key); return json({ ok: true });
    }
    if (p === "/api/mine") {
      const items = []; let cursor;
      do {
        const r = await B.list({ prefix: "inbox/", cursor, include: ["customMetadata", "httpMetadata"] });
        for (const o of r.objects) if ((o.customMetadata?.email || "") === member)
          items.push({ key: o.key, size: o.size, uploaded: o.uploaded, type: o.httpMetadata?.contentType || "", file: o.customMetadata?.file || "" });
        cursor = r.truncated ? r.cursor : undefined;
      } while (cursor);
      items.sort((a, b) => String(b.uploaded).localeCompare(String(a.uploaded)));
      return json({ items });
    }
    if (p === "/api/myfile") {
      const key = q.get("key"); if (!(await own(key))) return new Response("not found", { status: 404 });
      const o = await B.get(key); const h = new Headers(); o.writeHttpMetadata(h); h.set("cache-control", "private, max-age=3600");
      return new Response(o.body, { headers: h });
    }

    // ---------- admin ----------
    if (!isAdmin) return json({ error: "admin only" }, 403);
    if (p === "/api/list") {
      const items = []; let cursor;
      do {
        const r = await B.list({ prefix: "inbox/", cursor, include: ["customMetadata", "httpMetadata"] });
        for (const o of r.objects) items.push({ key: o.key, size: o.size, uploaded: o.uploaded,
          type: o.httpMetadata?.contentType || "", ...(o.customMetadata || {}) });
        cursor = r.truncated ? r.cursor : undefined;
      } while (cursor);
      items.sort((a, b) => String(b.uploaded).localeCompare(String(a.uploaded)));
      return json({ count: items.length, bytes: items.reduce((s, i) => s + i.size, 0), items });
    }
    if (p === "/api/signups") {
      const out = []; let cursor;
      do {
        const r = await B.list({ prefix: "signups/", cursor });
        for (const o of r.objects) { const g = await B.get(o.key); if (g) out.push(await g.json()); }
        cursor = r.truncated ? r.cursor : undefined;
      } while (cursor);
      out.sort((a, b) => String(a.first).localeCompare(String(b.first)));
      return json({ count: out.length, members: out });
    }
    if (p === "/api/file") {
      const key = q.get("key") || "";
      const range = req.headers.get("range");
      const o = await B.get(key, range ? { range: req.headers } : undefined);
      if (!o) return new Response("not found", { status: 404 });
      const h = new Headers(); o.writeHttpMetadata(h); h.set("etag", o.httpEtag); h.set("accept-ranges", "bytes");
      h.set("cache-control", "private, max-age=3600");
      if (q.get("dl")) h.set("content-disposition", `attachment; filename="${(o.customMetadata?.file || key.split("/").pop()).replace(/"/g, "")}"`);
      if (range && o.range) {
        const s = o.range.offset ?? 0, len = o.range.length ?? (o.size - s);
        h.set("content-range", `bytes ${s}-${s + len - 1}/${o.size}`); h.set("content-length", String(len));
        return new Response(o.body, { status: 206, headers: h });
      }
      return new Response(o.body, { headers: h });
    }
    if (p === "/api/delete" && req.method === "POST") {
      const b = await req.json(); if (!String(b.key).startsWith("inbox/")) return json({ error: "bad key" }, 400);
      await B.delete(b.key); return json({ ok: true });
    }
  }

  if (req.method === "GET" && p === "/admin") {
    return new Response(ADMIN, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
  }
  return new Response("Not found", { status: 404 });
}

// ======================================================================
const PAGE = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Share your bowling photos · Raavanaa Bowling</title>
<meta name="robots" content="noindex">
<meta property="og:title" content="Share your bowling photos & videos 📸🎳">
<meta property="og:description" content="Raavanaa Bowling Season 1 — add every photo and video you took, straight from your phone. No app, no sign-in.">
<meta property="og:image" content="https://raw.githubusercontent.com/Raavanaapost/raavanaa-bowling/main/img/upload/og.jpg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:type" content="website"><meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#7a1420">
<style>
:root{--red:#b3202e;--deep:#7a1420;--gold:#e9b33c;--cream:#fbf6ec;--ink:#2a1a14;--muted:#6f625a;--green:#1f7a4a}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--cream);color:var(--ink)}
.hero{position:relative;color:#fff;padding:34px 20px 30px;text-align:center;background:linear-gradient(180deg,rgba(60,8,14,.55),rgba(60,8,14,.88)),url(https://raw.githubusercontent.com/Raavanaapost/raavanaa-bowling/main/img/upload/hero.jpg) center/cover}
.hero small{letter-spacing:.18em;font-weight:700;color:var(--gold);font-size:12px}
.hero h1{margin:8px 0 6px;font-family:Georgia,serif;font-size:30px;line-height:1.15}
.hero p{margin:0;opacity:.92;font-size:15px}
main{max-width:520px;margin:-14px auto 40px;padding:0 14px;position:relative}
.card{background:#fff;border-radius:18px;box-shadow:0 6px 24px rgba(60,20,10,.12);padding:20px}
label{display:block;font-weight:700;margin:4px 0 6px;font-size:15px}
input[type=text],textarea{width:100%;font:inherit;font-size:17px;padding:12px 14px;border:1.5px solid #e2d6c6;border-radius:12px;background:#fffdf9}
textarea{min-height:58px;resize:vertical;font-size:15px}
.hint{color:var(--muted);font-size:13px;margin:6px 0 14px}
.pick{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;border:0;border-radius:14px;padding:18px;font:inherit;font-size:19px;font-weight:800;color:#fff;background:var(--red);box-shadow:0 4px 0 var(--deep);cursor:pointer;margin-top:6px}
.pick:active{transform:translateY(2px);box-shadow:0 2px 0 var(--deep)}
.pick[disabled]{opacity:.5}
#files{display:none}
.pick.post{background:var(--green);box-shadow:0 4px 0 #14532d;margin-top:12px}
.done.bad{background:#fff3f3;border-color:#f0c2c2;color:#8a1c1c}
.sum{margin:16px 0 4px;font-weight:700;font-size:15px}
.list{list-style:none;margin:0;padding:0}
.list li{display:flex;align-items:center;gap:10px;padding:9px 0;border-top:1px solid #f0e6d8;font-size:14px}
.list .th{width:44px;height:44px;border-radius:8px;object-fit:cover;background:#eee;flex:none;display:flex;align-items:center;justify-content:center;font-size:20px}
.list .mid{flex:1;min-width:0}.list .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar{height:6px;background:#f0e6d8;border-radius:4px;margin-top:5px;overflow:hidden}.bar i{display:block;height:100%;width:0;background:var(--gold);transition:width .2s}
.st{font-size:12px;color:var(--muted);flex:none;min-width:54px;text-align:right}
.ok .bar i{background:var(--green)}.ok .st{color:var(--green);font-weight:700}.bad .st{color:var(--red);font-weight:700}
.done{display:none;text-align:center;background:#eef8f1;border:1.5px solid #b6dfc4;color:#14532d;border-radius:14px;padding:14px;margin-top:14px;font-weight:700}
.warn{display:none;background:#fff3f3;border:1.5px solid #f0c2c2;color:#8a1c1c;border-radius:12px;padding:12px;margin-bottom:14px;font-size:14px}
.notes{color:var(--muted);font-size:13px;line-height:1.5;margin-top:18px;padding:0 6px}
.notes b{color:var(--ink)}
.x{flex:none;width:34px;height:34px;border-radius:50%;border:1.5px solid #e2d6c6;background:#fff;color:#8a1c1c;font-size:16px;font-weight:800;cursor:pointer;padding:0}
.x:active{background:#fff3f3}.x[disabled]{opacity:.4}
#mine{display:none;margin-top:18px}#mine summary{font-weight:700;font-size:15px;cursor:pointer}
input[type=email]{width:100%;font:inherit;font-size:17px;padding:12px 14px;border:1.5px solid #e2d6c6;border-radius:12px;background:#fffdf9}
.step{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--red);font-weight:800;margin-bottom:10px}
.who{background:#eef8f1;border:1.5px solid #b6dfc4;color:#14532d;border-radius:12px;padding:10px 12px;font-size:14px}.who a{color:#14532d}
</style></head><body>
<div class="hero"><small>RAAVANAA BOWLING · SEASON 1</small><h1>Share your bowling<br>photos &amp; videos</h1><p>Every strike, every laugh, every team photo 🎳</p></div>
<main><div class="card">
 <div class="warn" id="warn"></div>
 <div id="join">
 <div class="step">Step 1 of 2 · Sign up once</div>
 <label for="nm">Your name</label>
 <input type="text" id="nm" autocomplete="name" placeholder="e.g. Myooran" maxlength="40">
 <label for="em" style="margin-top:14px">Your email</label>
 <input type="email" id="em" autocomplete="email" inputmode="email" placeholder="you@example.com" maxlength="120">
 <div class="hint">You only do this once on this phone. Your email tells us who sent each photo. It stays with the club and isn't shared.</div>
 <button class="pick" id="joinBtn" type="button">✅ Sign up &amp; continue</button>
 </div>
 <div id="up" style="display:none">
 <div class="step">Step 2 of 2 · Add your photos</div>
 <div class="who">✓ Signed up as <b id="whoN"></b><br><span id="whoE"></span> · <a href="#" id="notMe">not you?</a></div>
 <label for="note" style="margin-top:14px">Anything to tell us? <span style="font-weight:400;color:var(--muted)">(optional)</span></label>
 <textarea id="note" maxlength="300" placeholder="Which week, who's in it, Christmas party…"></textarea>
 <div class="hint">Pick as many as you like, check them, then tap the green <b>Post</b> button. Nothing is sent until you tap Post.</div>
 <button class="pick" id="pickBtn" type="button">📷 Choose photos &amp; videos</button>
 <input type="file" id="files" multiple accept="image/*,video/*">
 <button class="pick post" id="postBtn" type="button" style="display:none">⬆️ Post</button>
 <div class="sum" id="sum"></div>
 <ul class="list" id="list"></ul>
 <div class="done" id="done"></div>
 <details id="mine" open><summary>Already sent (<span id="mineN">0</span>) · tap ✕ to remove</summary><ul class="list" id="mineList"></ul></details>
 </div>
</div>
<div class="notes">
 After you tap Post, <b>keep this page open</b> until it says ✅ Posted. Big videos can take a few minutes.<br>
 Photos are checked before anything goes on <b>raavanaabowling.com</b>, so nothing is posted straight away. Repeats are skipped automatically.<br>
 Please don't share photos of children here.
</div></main>
<script>
const $=s=>document.querySelector(s);
const club=new URLSearchParams(location.search).get("c")||localStorage.getItem("rbClub")||"";
if(club)localStorage.setItem("rbClub",club);
$("#nm").value=localStorage.getItem("rbName")||"";$("#em").value=localStorage.getItem("rbEmail")||"";
function view(){const ok=localStorage.getItem("rbPass");$("#join").style.display=ok?"none":"block";$("#up").style.display=ok?"block":"none";
 if(ok){$("#whoN").textContent=localStorage.getItem("rbName");$("#whoE").textContent=localStorage.getItem("rbEmail")}}
view();
$("#notMe").onclick=e=>{e.preventDefault();localStorage.removeItem("rbPass");view()};
$("#joinBtn").onclick=async()=>{const n=$("#nm").value.trim(),m=$("#em").value.trim();
 if(n.length<2){warn("Please type your name.");$("#nm").focus();return}
 if(!/^[^\\s@]+@[^\\s@]+\\.[a-z]{2,}$/i.test(m)){warn("Please type a real email address.");$("#em").focus();return}
 const b=$("#joinBtn");b.disabled=true;b.textContent="Signing up…";
 try{const r=await fetch("/api/signup",{method:"POST",headers:{"content-type":"application/json","x-club":club},body:JSON.stringify({name:n,email:m})});const d=await r.json();
  if(!r.ok)throw new Error(d.error||"Sign-up failed");
  localStorage.setItem("rbName",d.name);localStorage.setItem("rbEmail",d.email);localStorage.setItem("rbPass",d.pass);warn("");view();window.scrollTo(0,0);loadMine()}
 catch(e){warn(e.message)}finally{b.disabled=false;b.innerHTML="✅ Sign up &amp; continue"}};
function warn(t){const w=$("#warn");w.textContent=t;w.style.display=t?"block":"none"}
fetch("/api/check",{headers:{"x-club":club}}).then(r=>r.json()).then(d=>{if(d.error)warn(d.error);else if(!d.open)warn("Uploads are closed for now.")}).catch(()=>{});
$("#pickBtn").onclick=()=>{warn("");$("#done").style.display="none";$("#files").click()};
$("#postBtn").onclick=()=>{warn("");post()};
$("#files").onchange=e=>{const fs=[...e.target.files];e.target.value="";if(fs.length)queue(fs)};
let Q=[],P=[],busy=0,total=0,good=0,skipped=0,failed=0,posting=false;
const fmt=b=>b>1048576?(b/1048576).toFixed(1)+" MB":Math.max(1,Math.round(b/1024))+" KB";
const isVid=(t,n)=>(t||"").startsWith("video")||/\\.(mp4|mov|m4v|3gp|webm|avi|mkv)$/i.test(n||"");
function row(name,size,thumb,isV){const li=document.createElement("li");let th;
 if(thumb){th=document.createElement("img");th.className="th";th.src=thumb}else{th=document.createElement("div");th.className="th";th.textContent=isV?"🎬":"🖼️"}
 li.innerHTML='<div class="mid"><div class="nm"></div><div class="bar"><i></i></div></div><div class="st">waiting</div><button class="x" type="button" aria-label="Remove">✕</button>';li.prepend(th);
 li.querySelector(".nm").textContent=name+" · "+fmt(size);return li}
function queue(fs){$("#done").style.display="none";for(const f of fs){const isV=isVid(f.type,f.name);
 const li=row(f.name,f.size,!isV&&/^image\\/(jpeg|png|webp|gif)/.test(f.type)?URL.createObjectURL(f):"",isV);
 const j={f,li,state:"wait"};li.querySelector(".x").onclick=e=>{e.stopPropagation();removeJob(j)};
 li.querySelector(".st").textContent="attached";$("#list").append(li);P.push(j)}
 attachUI()}
// Attached files wait here until the member taps Post.
function attachUI(){const b=$("#postBtn"),n=P.length;b.style.display=n?"flex":"none";
 b.textContent="⬆️ Post "+n+" file"+(n==1?"":"s");$("#pickBtn").innerHTML=n||busy||Q.length?"➕ Add more photos &amp; videos":"📷 Choose photos &amp; videos";
 if(!posting)$("#sum").textContent=n?n+" attached · check them, tap ✕ to drop one, then Post":""}
function post(){if(!P.length)return;posting=true;for(const j of P){Q.push(j);total++;j.li.querySelector(".st").textContent="waiting"}P=[];attachUI();summary();pump()}
async function removeJob(j){const li=j.li,st=li.querySelector(".st");
 if(P.includes(j)){P=P.filter(x=>x!==j);li.remove();attachUI();return}
 if(j.state==="wait"||j.state==="bad"){Q=Q.filter(x=>x!==j);if(j.state==="bad")failed--;total--;li.remove()}
 else if(j.state==="up"){j.cancel=true;st.textContent="removing…";return}
 else if(j.state==="ok"){st.textContent="removing…";li.querySelector(".x").disabled=true;
  try{if(!j.had)await api("/api/remove",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({key:j.key})});
   j.had?skipped--:good--;total--;li.remove()}catch(e){st.textContent="✓";li.querySelector(".x").disabled=false;warn("Couldn't remove it: "+e.message)}}
 summary();finish()}
function summary(){if(!posting)return;$("#sum").textContent=total?"Posting… "+(good+skipped)+" of "+total+" sent"+(failed?" · "+failed+" failed (tap to retry)":""):""}
function pump(){while(busy<2&&Q.length){const j=Q.shift();busy++;send(j).finally(()=>{busy--;summary();pump();finish()})}}
function finish(){const d=$("#done");if(!posting||busy||Q.length)return;
 if(!total){posting=false;d.style.display="none";attachUI();return}
 d.style.display="block";
 if(failed){d.className="done bad";d.innerHTML="Some files didn't go through. Tap a red one to try again.";return}
 const n=good+skipped;d.className="done";
 d.innerHTML="<div style='font-size:22px'>✅ Posted!</div>"+n+" file"+(n==1?"":"s")+" sent. Thank you!"+(skipped?" ("+skipped+" you'd already sent)":"")+"<br><span style='font-weight:400'>Wrong one? Remove it under “Already sent” below.</span>";
 // Clear the posted files from the attach list; they now live under "Already sent".
 $("#list").innerHTML="";posting=false;total=good=skipped=failed=0;$("#sum").textContent="";attachUI();loadMine()}
const auth=()=>({"x-club":club,"x-email":localStorage.getItem("rbEmail")||"","x-pass":localStorage.getItem("rbPass")||""});
async function api(path,opt={},tries=4){for(let i=0;;i++){try{const r=await fetch(path,{...opt,headers:{...(opt.headers||{}),...auth()}});const d=await r.json();if(!r.ok){const e=new Error(d.error||("HTTP "+r.status));e.hard=r.status<500;if(d.signup){localStorage.removeItem("rbPass");view()}throw e}return d}catch(e){if(e.hard||i>=tries-1)throw e;await new Promise(z=>setTimeout(z,1500*(i+1)))}}}
async function send(j){const {f,li}=j,bar=li.querySelector(".bar i"),st=li.querySelector(".st");li.className="";st.textContent="0%";j.state="up";let s;
 const gone=async()=>{if(s&&s.uploadId)api("/api/abort",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({key:s.key,uploadId:s.uploadId})},1).catch(()=>{});total--;li.remove();j.state="gone"};
 try{s=await api("/api/start",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:localStorage.getItem("rbName"),note:$("#note").value,file:f.name,size:f.size,type:f.type,lastModified:f.lastModified})});
  if(j.cancel){s.exists?0:0;if(s.exists){total--;li.remove();j.state="gone";return}return gone()}
  if(s.exists){bar.style.width="100%";st.textContent="✓ had it";li.className="ok";skipped++;j.state="ok";j.had=true;j.key=s.key;return}
  const P=s.partSize,n=Math.max(1,Math.ceil(f.size/P)),parts=[];
  for(let k=0;k<n;k++){if(j.cancel)return gone();const blob=f.slice(k*P,Math.min(f.size,(k+1)*P));
   const r=await api("/api/part?key="+encodeURIComponent(s.key)+"&id="+encodeURIComponent(s.uploadId)+"&n="+(k+1),{method:"PUT",body:blob});
   parts.push({partNumber:r.partNumber,etag:r.etag});const pc=Math.round((k+1)/n*100);bar.style.width=pc+"%";st.textContent=pc+"%"}
  if(j.cancel)return gone();
  await api("/api/done",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({key:s.key,uploadId:s.uploadId,parts})});
  st.textContent="✓";li.className="ok";good++;j.state="ok";j.key=s.key}
 catch(e){if(j.cancel)return gone();li.className="bad";st.textContent="retry ↻";failed++;j.state="bad";li.title=e.message;if(e.message&&e.hard)warn(e.message);
  li.onclick=()=>{li.onclick=null;failed--;j.state="wait";Q.push(j);summary();pump()}}}
// Files this member sent before (on any visit), each with its own ✕.
async function loadMine(){if(!localStorage.getItem("rbPass"))return;try{const d=await api("/api/mine",{},2);const box=$("#mine"),ul=$("#mineList");ul.innerHTML="";
 box.style.display=d.items.length?"block":"none";$("#mineN").textContent=d.items.length;
 for(const it of d.items){const isV=isVid(it.type,it.file);const q=new URLSearchParams({key:it.key,...auth()});
  const li=row(it.file||it.key.split("/").pop(),it.size,isV?"":"/api/myfile?"+q,isV);li.className="ok";li.querySelector(".bar i").style.width="100%";
  const st=li.querySelector(".st");st.textContent="✓ sent";
  li.querySelector(".x").onclick=async()=>{st.textContent="removing…";try{await api("/api/remove",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({key:it.key})});li.remove();
   const n=ul.children.length;$("#mineN").textContent=n;if(!n)box.style.display="none"}catch(e){st.textContent="✓ sent";warn("Couldn't remove it: "+e.message)}};
  ul.append(li)}}catch(e){}}
loadMine();
</script></body></html>`;

// ======================================================================
const ADMIN = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bowling uploads · admin</title><meta name="robots" content="noindex">
<style>body{font-family:system-ui,sans-serif;margin:0;background:#f6f1e8;color:#2a1a14}header{background:#7a1420;color:#fff;padding:16px}
h1{margin:0;font-size:20px}#s{opacity:.85;font-size:14px;margin-top:4px}.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;padding:12px}
.c{background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08);font-size:12px}
.c img,.c video{width:100%;height:150px;object-fit:cover;background:#ddd;display:block}.c .i{padding:7px}.c b{font-size:13px}.c a{color:#b3202e}
.c .n{color:#6f625a;font-style:italic}</style></head><body>
<header><h1>Bowling photo inbox</h1><div id="s">Loading…</div><details style="margin-top:8px"><summary id="ms">Signed-up members</summary><ol id="ml" style="font-size:14px"></ol></details></header><div class="g" id="g"></div>
<script>
const k=new URLSearchParams(location.search).get("k")||"";
fetch("/api/signups?k="+encodeURIComponent(k)).then(r=>r.json()).then(d=>{if(d.error)return;ms.textContent=d.count+" signed-up members";
 for(const m of d.members){const li=document.createElement("li");li.textContent=m.name+" · "+m.email+" · since "+new Date(m.first).toLocaleDateString();ml.append(li)}});
const u=key=>"/api/file?k="+encodeURIComponent(k)+"&key="+encodeURIComponent(key);
fetch("/api/list?k="+encodeURIComponent(k)).then(r=>r.json()).then(d=>{if(d.error){s.textContent=d.error;return}
 s.textContent=d.count+" files · "+(d.bytes/1048576).toFixed(0)+" MB";
 for(const it of d.items){const c=document.createElement("div");c.className="c";const v=(it.type||"").startsWith("video");
  const m=v?document.createElement("video"):document.createElement("img");m.src=u(it.key)+(v?"#t=0.5":"");if(v){m.controls=true;m.preload="metadata"}else m.loading="lazy";
  c.append(m);const i=document.createElement("div");i.className="i";
  i.innerHTML="<b></b><br><span class=t></span><div class=n></div><a>download</a>";
  i.querySelector("b").textContent=(it.name||"?")+(it.email?" ("+it.email+")":"");i.querySelector(".t").textContent=new Date(it.uploaded).toLocaleString()+" · "+(it.size/1048576).toFixed(1)+" MB";
  i.querySelector(".n").textContent=it.note||"";const a=i.querySelector("a");a.href=u(it.key)+"&dl=1";c.append(i);g.append(c)}})
</script></body></html>`;
