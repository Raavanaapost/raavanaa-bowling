"""Gemini picture robot for raavanaabowling.com (SURESH, 8 Dec 2026: realistic pictures, not drawings).
Reads tools/pictures/requests.json and makes every picture whose file is missing (or that is named on the
command line). Each picture is made with Gemini's or OpenAI's (ChatGPT) image model, then checked by Gemini
(photo-realistic, no text, no logos, no clear faces). Up to 3 tries each.
The page's first engine writes img/<page>/<name>.jpg; any other engine writes img/<page>/<engine>/<name>.jpg
(for side-by-side comparison). Each folder gets a pictures.json log.
Run by .github/workflows/pictures.yml (needs GEMINI_API_KEY, and OPENAI_API_KEY for the openai engine).
requests.json: {"<page>": {"engines": ["gemini", "openai"], "style": "...",
                "pictures": {"<name>": {"prompt": "...", "aspect": "16:9", "width": 1600}}}}
Usage: python3 tools/pictures/make_pictures.py [page/name ...]   (none = only missing ones)"""
import base64, io, json, os, re, sys, time, urllib.error, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
REQ = os.path.join(ROOT, "tools", "pictures", "requests.json")
API = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
TEXT_MODEL = os.environ.get("GEMINI_TEXT_MODEL", "")
IMAGE_MODEL = os.environ.get("GEMINI_IMAGE_MODEL", "")
OPENAI_MODEL = os.environ.get("OPENAI_IMAGE_MODEL", "")
BASE = ("Photo-realistic, like a high-end DSLR photograph with natural light and shallow depth of field. "
        "No text, no letters, no numbers, no logos, no signs, no watermark, no frame or border.")
CHECK = """Look at this picture and answer only with JSON:
{"photo_realistic": true/false, "any_clear_face": true/false, "any_text_or_logo": true/false, "note": "one short sentence"}
A person seen from behind, blurred far away, or only hands does not count as a clear face."""


def pick_models(key):
    global TEXT_MODEL, IMAGE_MODEL
    names, token = [], ""
    while True:
        url = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200" + ("&pageToken=" + token if token else "")
        with urllib.request.urlopen(urllib.request.Request(url, headers={"x-goog-api-key": key}), timeout=60) as r:
            d = json.load(r)
        names += [m["name"].split("/", 1)[1] for m in d.get("models", []) if "generateContent" in m.get("supportedGenerationMethods", [])]
        token = d.get("nextPageToken", "")
        if not token: break
    def ver(n):
        m = re.search(r"(\d+(?:\.\d+)?)", n)
        return float(m.group(1)) if m else 0.0
    best = lambda c: sorted(c, key=lambda n: (ver(n), "preview" not in n and "exp" not in n), reverse=True)[0] if c else ""
    if not TEXT_MODEL:
        TEXT_MODEL = "gemini-flash-latest" if "gemini-flash-latest" in names else best(
            [n for n in names if n.startswith("gemini") and "flash" in n and not any(w in n for w in ("image", "lite", "tts", "audio", "live", "embedding"))])
    if not IMAGE_MODEL:
        img = [n for n in names if "image" in n and n.startswith("gemini")]
        IMAGE_MODEL = best([n for n in img if "pro" in n]) or best([n for n in img if "flash" in n]) or best(img)
    print(f"models: text={TEXT_MODEL} image={IMAGE_MODEL}", flush=True)
    if not TEXT_MODEL or not IMAGE_MODEL:
        sys.exit("No usable model. Models this key can use: " + ", ".join(sorted(names)))


def call(model, body, key, tries=6):
    req = urllib.request.Request(API.format(model=model), data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "x-goog-api-key": key})
    for t in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            msg = e.read().decode()[:500]
            if "limit: 0" in msg:
                sys.exit("Google says this key has no image allowance (free tier, limit 0). Turn billing on for the key's project in AI Studio. " + msg)
            if e.code in (429, 500, 503) and t < tries - 1:
                print(f"  ({model} busy, {e.code}; waiting)", flush=True); time.sleep(min(10 * 2 ** t, 120)); continue
            sys.exit(f"Gemini {model} said {e.code}: {msg}")
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if t < tries - 1: time.sleep(min(10 * 2 ** t, 120)); continue
            sys.exit(f"Could not reach Gemini: {e}")


def text_of(resp):
    return "".join(p.get("text", "") for c in resp.get("candidates", []) for p in c.get("content", {}).get("parts", []))


def make(prompt, aspect, key):
    body = {"contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": {"responseModalities": ["IMAGE"], "imageConfig": {"aspectRatio": aspect}}}
    for c in call(IMAGE_MODEL, body, key).get("candidates", []):
        for p in c.get("content", {}).get("parts", []):
            d = p.get("inlineData") or p.get("inline_data")
            if d and d.get("data"):
                return base64.b64decode(d["data"]), d.get("mimeType") or d.get("mime_type") or "image/png"
    return None, None


def pick_openai(okey):
    global OPENAI_MODEL
    if OPENAI_MODEL: return
    with urllib.request.urlopen(urllib.request.Request("https://api.openai.com/v1/models", headers={"Authorization": "Bearer " + okey}), timeout=60) as r:
        ids = [m["id"] for m in json.load(r).get("data", [])]
    imgs = [i for i in ids if i.startswith("gpt-image") and "mini" not in i] or [i for i in ids if i.startswith("gpt-image")]
    def ver(n):
        m = re.search(r"gpt-image-(\d+(?:\.\d+)?)", n)
        return float(m.group(1)) if m else 0.0
    imgs.sort(key=lambda n: (ver(n), not re.search(r"\d{4}-\d{2}-\d{2}", n)), reverse=True)
    if not imgs: sys.exit("This OpenAI key can't use any gpt-image model. Models: " + ", ".join(sorted(ids)[:60]))
    OPENAI_MODEL = imgs[0]
    print(f"openai model: {OPENAI_MODEL}", flush=True)


def make_openai(prompt, aspect, okey, tries=5):
    w, h = (int(x) for x in aspect.split(":"))
    size = "1536x1024" if w > h else "1024x1536" if h > w else "1024x1024"
    body = {"model": OPENAI_MODEL, "prompt": prompt, "size": size, "quality": "high", "n": 1}
    req = urllib.request.Request("https://api.openai.com/v1/images/generations", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "Authorization": "Bearer " + okey})
    for t in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=400) as r:
                d = json.load(r)
            item = (d.get("data") or [{}])[0]
            if item.get("b64_json"): return base64.b64decode(item["b64_json"]), "image/png"
            if item.get("url"):
                with urllib.request.urlopen(item["url"], timeout=120) as r2: return r2.read(), "image/png"
            return None, None
        except urllib.error.HTTPError as e:
            msg = e.read().decode()[:600]
            if e.code in (429, 500, 502, 503) and "insufficient_quota" not in msg and t < tries - 1:
                print(f"  (OpenAI busy, {e.code}; waiting)", flush=True); time.sleep(min(15 * 2 ** t, 120)); continue
            if "verif" in msg.lower():
                sys.exit("OpenAI says the organization must be verified to use its image model (platform.openai.com > Settings > Organization > General > Verify). " + msg)
            if "insufficient_quota" in msg or "billing" in msg.lower():
                sys.exit("OpenAI says the account has no credit. Add credit at platform.openai.com > Settings > Billing. " + msg)
            sys.exit(f"OpenAI said {e.code}: {msg}")
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if t < tries - 1: time.sleep(min(15 * 2 ** t, 120)); continue
            sys.exit(f"Could not reach OpenAI: {e}")


def check(img, mime, key):
    body = {"contents": [{"role": "user", "parts": [{"inlineData": {"mimeType": mime, "data": base64.b64encode(img).decode()}}, {"text": CHECK}]}],
            "generationConfig": {"responseMimeType": "application/json", "temperature": 0}}
    try:
        r = json.loads(text_of(call(TEXT_MODEL, body, key)))
    except Exception:
        return False, {"note": "check did not answer"}
    return bool(r.get("photo_realistic")) and not r.get("any_clear_face", True) and not r.get("any_text_or_logo", True), r


def main():
    key = os.environ.get("GEMINI_API_KEY", "")
    okey = os.environ.get("OPENAI_API_KEY", "")
    from PIL import Image
    reqs = json.load(open(REQ))
    named = set(sys.argv[1:])
    todo = []
    for page, spec in reqs.items():
        engines = spec.get("engines", ["gemini"])
        for i, eng in enumerate(engines):
            folder = os.path.join(ROOT, "img", page) if i == 0 else os.path.join(ROOT, "img", page, eng)
            for name, p in spec["pictures"].items():
                path = os.path.join(folder, name + ".jpg")
                if f"{page}/{name}" in named or f"{eng}:{page}/{name}" in named or (not named and not os.path.exists(path)):
                    todo.append((eng, page, name, spec.get("style", ""), p, path))
    if not todo: print("Nothing to make."); return
    engines_needed = {t[0] for t in todo}
    if not key: sys.exit("GEMINI_API_KEY is not set (it is also used to check every picture). Add it under the repository's Settings > Secrets and variables > Actions.")
    pick_models(key)
    if "openai" in engines_needed:
        if not okey: sys.exit("OPENAI_API_KEY is not set. Add it under the repository's Settings > Secrets and variables > Actions.")
        pick_openai(okey)
    for eng, page, name, style, p, path in todo:
        print(f"{eng}: {page}/{name}:", flush=True)
        prompt = p["prompt"] + "\n\nStyle: " + style + " " + BASE
        for attempt in range(1, 4):
            if eng == "openai": img, mime = make_openai(prompt, p.get("aspect", "16:9"), okey)
            else: img, mime = make(prompt, p.get("aspect", "16:9"), key)
            if not img:
                print(f"  try {attempt}: no picture came back", flush=True); continue
            ok, r = check(img, mime, key)
            print(f"  try {attempt}: {'ok' if ok else 'rejected'} ({r.get('note', '')})", flush=True)
            if ok:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                im = Image.open(io.BytesIO(img)).convert("RGB")
                w = p.get("width", 1600)
                if im.width > w: im = im.resize((w, round(im.height * w / im.width)), Image.LANCZOS)
                im.save(path, "JPEG", quality=82, optimize=True, progressive=True)
                log_path = os.path.join(os.path.dirname(path), "pictures.json")
                log = json.load(open(log_path)) if os.path.exists(log_path) else {}
                log[name] = {"prompt": p["prompt"], "engine": eng, "model": OPENAI_MODEL if eng == "openai" else IMAGE_MODEL,
                             "tries": attempt, "check": r, "made": time.strftime("%Y-%m-%d")}
                json.dump(log, open(log_path, "w"), indent=1)
                break
        else:
            print(f"  {eng}: {page}/{name}: no picture passed the check", flush=True)


if __name__ == "__main__":
    main()
