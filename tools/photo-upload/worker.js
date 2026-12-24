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
    if (["/api/xhr", "/api/start", "/api/part", "/api/done", "/api/abort", "/api/mine", "/api/myfile", "/api/remove"].includes(p) && !isAdmin) {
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

    // Uppy XHRUpload: one raw PUT/POST per file (Workers accept up to 100 MB per request).
    if (p === "/api/xhr" && (req.method === "POST" || req.method === "PUT")) {
      const dec = h => { try { return decodeURIComponent(req.headers.get(h) || ""); } catch { return ""; } };
      const file = clean(dec("x-file"), 80), size = +(req.headers.get("content-length") || 0), type = (req.headers.get("x-type") || req.headers.get("content-type") || "").slice(0, 60);
      if (!OK_EXT.test(file) && !/^(image|video)\//.test(type)) return json({ error: "Only photos and videos, please." }, 415);
      if (!size || size > 100 * 1024 * 1024) return json({ error: "That file is too big (95 MB max)." }, 413);
      const sg = await B.get("signups/" + (await sha(member)).slice(0, 32) + ".json"); const who = sg ? await sg.json() : {};
      const name = clean(who.name || member.split("@")[0], 40);
      const key = `inbox/${slug(name)}/${size}-${file.replace(/\s+/g, "_")}`;
      const have = await B.head(key);
      if (have && have.size === size) return json({ exists: true, key });
      const t = +req.headers.get("x-taken");
      await B.put(key, req.body, { httpMetadata: { contentType: type || "application/octet-stream" },
        customMetadata: { name, email: member, note: clean(dec("x-note"), 300), file, at: new Date().toISOString(), taken: t ? new Date(t).toISOString() : "" } });
      return json({ ok: true, key, size });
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
<meta property="og:description" content="Raavanaa Bowling Season 1 — add every photo and video you took, straight from your phone.">
<meta property="og:image" content="https://raw.githubusercontent.com/Raavanaapost/raavanaa-bowling/main/img/upload/og.jpg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:type" content="website"><meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#7a1420">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/uppy@6.0.9/dist/uppy.min.css">
<style>
:root{--red:#b3202e;--deep:#7a1420;--gold:#e9b33c;--cream:#fbf6ec;--ink:#2a1a14;--muted:#6f625a;--green:#1f7a4a}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--cream);color:var(--ink)}
.hero{color:#fff;padding:30px 20px 28px;text-align:center;background:linear-gradient(180deg,rgba(60,8,14,.55),rgba(60,8,14,.88)),url(https://raw.githubusercontent.com/Raavanaapost/raavanaa-bowling/main/img/upload/hero.jpg) center/cover}
.hero small{letter-spacing:.18em;font-weight:700;color:var(--gold);font-size:12px}
.hero h1{margin:8px 0 0;font-family:Georgia,serif;font-size:28px;line-height:1.15}
main{max-width:560px;margin:-14px auto 30px;padding:0 12px;position:relative}
.card{background:#fff;border-radius:18px;box-shadow:0 6px 24px rgba(60,20,10,.12);padding:18px}
label{display:block;font-weight:700;margin:4px 0 6px;font-size:15px}
input,textarea{width:100%;font:inherit;font-size:17px;padding:12px 14px;border:1.5px solid #e2d6c6;border-radius:12px;background:#fffdf9}
textarea{min-height:54px;resize:vertical;font-size:15px}
.hint{color:var(--muted);font-size:13px;margin:6px 0 14px}
.btn{display:flex;align-items:center;justify-content:center;width:100%;border:0;border-radius:14px;padding:16px;font:inherit;font-size:18px;font-weight:800;color:#fff;background:var(--red);box-shadow:0 4px 0 var(--deep);cursor:pointer}
.step{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--red);font-weight:800;margin-bottom:10px}
.who{background:#eef8f1;border:1.5px solid #b6dfc4;color:#14532d;border-radius:12px;padding:10px 12px;font-size:14px;margin-bottom:12px}.who a{color:#14532d}
.warn{display:none;background:#fff3f3;border:1.5px solid #f0c2c2;color:#8a1c1c;border-radius:12px;padding:12px;margin-bottom:14px;font-size:14px}
#posted{display:none;text-align:center;background:#eef8f1;border:1.5px solid #b6dfc4;color:#14532d;border-radius:14px;padding:16px;margin:12px 0;font-weight:700;font-size:16px}
#posted big{display:block;font-size:24px;margin-bottom:4px}
#drop{margin-top:12px}
.uppy-Dashboard-inner{border-radius:14px!important;border-color:#e2d6c6!important}
.uppy-StatusBar-actionBtn--upload{background:var(--green)!important;font-size:16px!important;font-weight:800!important;padding:10px 18px!important}
#mine{margin-top:14px;font-size:14px}#mine summary{cursor:pointer;color:var(--muted);font-weight:700}
#mineGrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));gap:8px;margin-top:10px}
.m{position:relative;aspect-ratio:1;border-radius:10px;overflow:hidden;background:#f0e6d8;display:flex;align-items:center;justify-content:center;font-size:26px}
.m img{width:100%;height:100%;object-fit:cover}
.m button{position:absolute;top:4px;right:4px;width:26px;height:26px;border-radius:50%;border:0;background:rgba(0,0,0,.6);color:#fff;font-size:14px;line-height:26px;padding:0;cursor:pointer}
.notes{color:var(--muted);font-size:13px;margin-top:14px;padding:0 6px;text-align:center}
</style></head><body>
<div class="hero"><small>RAAVANAA BOWLING · SEASON 1</small><h1>Share your bowling<br>photos &amp; videos</h1></div>
<main><div class="card">
 <div class="warn" id="warn"></div>
 <div id="join">
  <div class="step">Step 1 of 2 · Sign up once</div>
  <label for="nm">Your name</label>
  <input type="text" id="nm" autocomplete="name" placeholder="e.g. Myooran" maxlength="40">
  <label for="em" style="margin-top:14px">Your email</label>
  <input type="email" id="em" autocomplete="email" inputmode="email" placeholder="you@example.com" maxlength="120">
  <div class="hint">You only do this once.</div>
  <button class="btn" id="joinBtn" type="button">✅ Sign up &amp; continue</button>
 </div>
 <div id="up" style="display:none">
  <div class="step">Step 2 of 2 · Add your photos</div>
  <div class="who">✓ <b id="whoN"></b> · <span id="whoE"></span> · <a href="#" id="notMe">not you?</a></div>
  <label for="note">Anything to tell us? <span style="font-weight:400;color:var(--muted)">(optional)</span></label>
  <textarea id="note" maxlength="300" placeholder="Which week, who's in it…"></textarea>
  <div id="posted"></div>
  <div id="drop"></div>
  <details id="mine" style="display:none"><summary>Your uploads (<span id="mineN">0</span>) · see or remove</summary><div id="mineGrid"></div></details>
 </div>
</div>
<div class="notes">After you tap Post, keep this page open until it says ✅ Posted.</div></main>
<script type="module">
import { Uppy, Dashboard, XHRUpload } from "https://cdn.jsdelivr.net/npm/uppy@6.0.9/dist/uppy.min.mjs";
const $=s=>document.querySelector(s);
const club=new URLSearchParams(location.search).get("c")||localStorage.getItem("rbClub")||"";
if(club)localStorage.setItem("rbClub",club);
const auth=()=>({"x-club":club,"x-email":localStorage.getItem("rbEmail")||"","x-pass":localStorage.getItem("rbPass")||""});
function warn(t){const w=$("#warn");w.textContent=t;w.style.display=t?"block":"none"}
function view(){const ok=localStorage.getItem("rbPass");$("#join").style.display=ok?"none":"block";$("#up").style.display=ok?"block":"none";
 if(ok){$("#whoN").textContent=localStorage.getItem("rbName");$("#whoE").textContent=localStorage.getItem("rbEmail");loadMine()}}
$("#nm").value=localStorage.getItem("rbName")||"";$("#em").value=localStorage.getItem("rbEmail")||"";
$("#notMe").onclick=e=>{e.preventDefault();localStorage.removeItem("rbPass");view()};
$("#joinBtn").onclick=async()=>{const n=$("#nm").value.trim(),m=$("#em").value.trim();
 if(n.length<2){warn("Please type your name.");return}
 if(!/^[^\\s@]+@[^\\s@]+\\.[a-z]{2,}$/i.test(m)){warn("Please type a real email address.");return}
 try{const r=await fetch("/api/signup",{method:"POST",headers:{"content-type":"application/json","x-club":club},body:JSON.stringify({name:n,email:m})});const d=await r.json();
  if(!r.ok)throw new Error(d.error||"Sign-up failed");
  localStorage.setItem("rbName",d.name);localStorage.setItem("rbEmail",d.email);localStorage.setItem("rbPass",d.pass);warn("");view()}catch(e){warn(e.message)}};
fetch("/api/check",{headers:{"x-club":club}}).then(r=>r.json()).then(d=>{if(d.error)warn(d.error)}).catch(()=>{});

// Uppy: the standard open-source uploader (uppy.io). Files are only attached until the member taps Post.
const uppy=new Uppy({autoProceed:false,restrictions:{maxFileSize:95*1024*1024,allowedFileTypes:["image/*","video/*",".heic",".heif",".mov",".mp4"]},
 locale:{strings:{uploadXFiles:{0:"Post %{smart_count} file",1:"Post %{smart_count} files"},uploadXNewFiles:{0:"Post +%{smart_count} file",1:"Post +%{smart_count} files"},
  dropPasteFiles:"%{browseFiles}",browseFiles:"📷 Tap to add photos & videos",uploadComplete:"Posted",exceedsSize:"%{file} is bigger than 95 MB. Please send a shorter clip."}}})
 .use(Dashboard,{inline:true,target:"#drop",height:300,width:"100%",proudlyDisplayPoweredByUppy:false,hideProgressAfterFinish:true,showRemoveButtonAfterComplete:false,theme:"light"})
 .use(XHRUpload,{endpoint:"/api/xhr",formData:false,limit:3,timeout:0,
  headers:f=>({...auth(),"x-file":encodeURIComponent(f.name),"x-type":f.type||"","x-taken":String(f.data&&f.data.lastModified||""),"x-note":encodeURIComponent($("#note").value||"")})});
uppy.on("upload",()=>{$("#posted").style.display="none";warn("")});
uppy.on("complete",r=>{const ok=r.successful.length,bad=r.failed.length;
 if(bad){warn(bad+" file"+(bad==1?"":"s")+" didn't go through. Tap Retry.");}
 if(ok){const p=$("#posted");p.innerHTML="<big>✅ Posted!</big>"+ok+" file"+(ok==1?"":"s")+" sent. Thank you!";p.style.display="block";
  for(const f of r.successful)uppy.removeFile(f.id);loadMine()}});
uppy.on("upload-error",(f,e,res)=>{if(res&&res.status===401){localStorage.removeItem("rbPass");view()}});

async function loadMine(){try{const r=await fetch("/api/mine",{headers:auth()});if(!r.ok)return;const d=await r.json();
 const g=$("#mineGrid");g.innerHTML="";$("#mineN").textContent=d.items.length;$("#mine").style.display=d.items.length?"block":"none";
 for(const it of d.items){const c=document.createElement("div");c.className="m";const isV=(it.type||"").startsWith("video");
  if(isV)c.textContent="🎬";else{const i=document.createElement("img");i.loading="lazy";i.src="/api/myfile?"+new URLSearchParams({key:it.key,...auth()});c.append(i)}
  c.title=it.file||"";const x=document.createElement("button");x.type="button";x.textContent="✕";x.setAttribute("aria-label","Remove");
  x.onclick=async()=>{x.disabled=true;const r=await fetch("/api/remove",{method:"POST",headers:{...auth(),"content-type":"application/json"},body:JSON.stringify({key:it.key})});
   if(r.ok){c.remove();const n=g.children.length;$("#mineN").textContent=n;if(!n)$("#mine").style.display="none"}else{x.disabled=false;warn("Couldn't remove it.")}};
  c.append(x);g.append(c)}}catch(e){}}
view();
</script></body></html>
`;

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
