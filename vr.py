#!/usr/bin/env python3
"""vr — vocalremover.org via CLI, com rotacao de IP (WARP) por job."""
import argparse, json, os, re, subprocess, sys, time
from pathlib import Path
from curl_cffi import requests

API = "https://api.vocalremover.org"
UA_HEADERS = {"Origin": "https://vocalremover.org", "Referer": "https://vocalremover.org/"}
IMP = "chrome131"
WARP = os.environ.get("VR_WARP") or str(Path.home() / ".local/bin/warp-cli")
# Proxy so quando existe (no Homedroid/Alpine nao ha WARP; curl_cffi fala direto).
PROXY = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY") or os.environ.get("VR_PROXY") or ""


def sess():
    s = requests.Session(impersonate=IMP)
    s.headers.update(UA_HEADERS)
    return s


def egress_ip():
    s = sess()
    for url in ("https://www.cloudflare.com/cdn-cgi/trace", "https://api.ipify.org?format=json"):
        try:
            r = s.get(url, timeout=15)
            if r.status_code != 200:
                continue
            if "cdn-cgi/trace" in url:
                d = dict(l.split("=", 1) for l in r.text.splitlines() if "=" in l)
                return d.get("ip", ""), d.get("warp", "")
            return r.json().get("ip", ""), ""
        except Exception:
            continue
    return "", ""


def rotate_ip(retries=3, quiet=False):
    """Novo endpoint WARP -> novo /64. Sem warp-cli (ex.: Homedroid) mantem o IP atual."""
    old, _ = egress_ip()
    if not quiet:
        print(f"[ip] atual: {old}")
    if not Path(WARP).is_file():
        if not quiet:
            print("[ip] rotacao indisponivel (warp-cli ausente); usando o IP atual")
        return old
    for i in range(retries):
        try:
            env = dict(os.environ, HOT_ROTATE="1")
            subprocess.run([WARP, "--accept-tos", "registration", "new"], env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            p = subprocess.run([WARP, "--accept-tos", "connect"], env=env,
                               capture_output=True, text=True, timeout=180)
        except Exception as e:
            if not quiet:
                print(f"[ip] rotacao falhou: {e}")
            return old
        new, warp = egress_ip()
        if new and new != old:
            if not quiet:
                print(f"[ip] {old} -> {new} (warp={warp})")
            return new
        # o shim às vezes sobe sem pedir rotate; força mais uma vez
        if not quiet:
            print(f"[ip] tentativa {i+1}: ip nao mudou ({new or 'sem ip'}); {p.stderr.strip()[:120]}")
    return old


def get_server(s, tries=4):
    last = None
    for i in range(tries):
        try:
            r = s.get(f"{API}/split/get_server", timeout=30)
            r.raise_for_status()
            return r.json()["server"]
        except Exception as e:
            last = e
            time.sleep(1 + i)
    raise last


def upload(s, path, model):
    srv = get_server(s)
    base = f"https://api{srv}.vocalremover.org"
    p = Path(path)
    # curl_cffi >=0.13 nao usa `files=`: multipart e feito com CurlMime
    from curl_cffi import CurlMime
    mp = CurlMime()
    ctype = {".wav": "audio/wav", ".mp3": "audio/mpeg", ".ogg": "audio/ogg",
             ".m4a": "audio/mp4", ".flac": "audio/flac"}.get(p.suffix.lower(), "application/octet-stream")
    mp.addpart("file", local_path=str(p), filename=p.name, content_type=ctype)
    if model and model > 1:
        mp.addpart("model", data=str(model).encode())
    r = None
    for i in range(4):
        try:
            r = s.post(f"{base}/split/tracks", multipart=mp, timeout=300)
            break
        except Exception as e:
            if i == 3:
                return base, None, e
            time.sleep(1 + i)
    if r.status_code != 200:
        return base, None, r
    return base, r.json(), None


def wait_ready(s, base, job, timeout=600):
    """ActionCable via websocket (fallback: polling do listen)."""
    jid, key = job["id"], job["key"]
    ident = json.dumps({"id": jid, "channel": "FileSpleeterChannel"})
    try:
        import websocket
        host = re.sub(r"^https://", "", base)
        kw = {}
        if PROXY:
            from urllib.parse import urlparse
            u = urlparse(PROXY)
            kw = {"http_proxy_host": u.hostname, "http_proxy_port": u.port or 80}
        ws = websocket.create_connection(
            f"wss://{host}/cable",
            header=[f"Origin: https://vocalremover.org", f"User-Agent: Mozilla/5.0"],
            timeout=20, suppress_origin=True, **kw,
        )
        ws.settimeout(30)
        ws.send(json.dumps({"command": "subscribe", "identifier": ident}))
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                m = json.loads(ws.recv())
            except websocket.WebSocketTimeoutException:
                continue
            if m.get("type") == "ping":
                continue
            msg = m.get("message")
            if isinstance(msg, dict):
                st = msg.get("status")
                if st in ("ready", "error", "removed"):
                    ws.close()
                    return st, msg
        ws.close()
        return "timeout", None
    except Exception as e:
        print(f"[ws] falhou ({e}); usando poll", file=sys.stderr)
        # poll: GET /split/listen/vocal/{id}/{key}
        t0 = time.time()
        while time.time() - t0 < timeout:
            r = s.get(f"{base}/split/listen/vocal/{jid}/{key}", timeout=30, allow_redirects=True)
            if r.status_code == 200 and len(r.content) > 0:
                return "ready", None
            if r.status_code in (404, 202, 422, 425):
                time.sleep(3)
                continue
            time.sleep(3)
        return "timeout", None


def download(s, base, stems, job, outdir, wav=False):
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    saved = []
    for st in stems:
        url = f"{base}/split/listen/{st}/{job['id']}/{job['key']}"
        if wav:
            url += "?codec=wav"
        r = s.get(url, timeout=300)
        if r.status_code != 200:
            print(f"[dl] {st}: HTTP {r.status_code}", file=sys.stderr)
            continue
        ct = r.headers.get("content-type", "")
        ext = {"audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/wav": ".wav",
               "audio/x-wav": ".wav", "audio/ogg": ".ogg", "audio/mp4": ".m4a",
               "audio/flac": ".flac"}.get(ct.split(";")[0].strip(), ".mp3")
        fp = out / f"{Path(job['_name']).stem}_{st}{ext}"
        fp.write_bytes(r.content)
        saved.append(fp)
        print(f"[ok] {fp}  ({len(r.content)//1024} KiB)")
    return saved


def do_job(path, model, outdir, rotate, wav, max_attempts=5):
    stems = ["music", "vocal"]
    if model > 1:
        stems += ["bass", "drums"]
    if model == 4:
        stems.append("guitar")
    s = sess()
    for attempt in range(1, max_attempts + 1):
        if attempt > 1 or rotate:
            rotate_ip(quiet=(attempt == 1 and not rotate))
        base, job, err = upload(s, path, model)
        if err is not None:
            if hasattr(err, "status_code"):
                body = err.text[:300].replace("\n", " ")
                print(f"[up] HTTP {err.status_code}: {body}", file=sys.stderr)
                if err.status_code in (429, 403, 503):
                    continue  # provavelmente limite por IP -> rotaciona e tenta de novo
            else:
                print(f"[up] erro de rede: {err}", file=sys.stderr)
                continue
            return 1
        job["_name"] = str(path)
        print(f"[job] id={job.get('id')} key={job.get('key')} server={base.rsplit('.', 2)[0][-2:]} status={job.get('status')} bpm={job.get('bpm')} ton={job.get('tonality')}")
        st, msg = wait_ready(s, base, job)
        if st == "ready":
            return 0 if download(s, base, stems, job, outdir, wav) else 1
        if st in ("error", "removed"):
            print(f"[job] status={st} {msg or ''}", file=sys.stderr)
            continue  # tenta de novo (rotaciona)
        print(f"[job] timeout esperando processamento", file=sys.stderr)
        return 1
    return 1


def main():
    ap = argparse.ArgumentParser(prog="vr", description="vocalremover.org CLI com troca de IP")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("ip")
    sub.add_parser("rotate")
    sp = sub.add_parser("separate")
    sp.add_argument("file")
    sp.add_argument("--model", type=int, default=1, choices=[1, 2, 3, 4],
                    help="1=vocal+music (gratis/padrao) 2=idem 3=+bass+drums 4=+guitar")
    sp.add_argument("--out", default="out")
    sp.add_argument("--rotate", dest="rotate", action="store_true", default=True,
                    help="troca o IP antes de enviar (padrao)")
    sp.add_argument("--no-rotate", dest="rotate", action="store_false")
    sp.add_argument("--wav", action="store_true")
    a = ap.parse_args()
    if a.cmd == "ip":
        ip, warp = egress_ip()
        print(f"{ip}  warp={warp or '?'}")
    elif a.cmd == "rotate":
        rotate_ip()
    else:
        if not Path(a.file).is_file():
            sys.exit(f"arquivo nao existe: {a.file}")
        sys.exit(do_job(a.file, a.model, a.out, a.rotate, a.wav))


if __name__ == "__main__":
    main()
