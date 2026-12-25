#!/usr/bin/env python3
"""worker.py — executa um job do vr.py para o servidor web.

uso: worker.py '{"in":"...","out":"...","model":1,"rotate":true,"wav":false}'
      worker.py ip
"""
import importlib.util
import json
import pathlib
import sys

sys.stdout.reconfigure(line_buffering=True)
sys.stderr.reconfigure(line_buffering=True)

VR = str(pathlib.Path(__file__).resolve().parent.parent / "vr.py")
spec = importlib.util.spec_from_file_location("vr", VR)
vr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vr)

if len(sys.argv) >= 2 and sys.argv[1] == "ip":
    ip, warp = vr.egress_ip()
    print(json.dumps({"ip": ip, "warp": warp}))
    sys.exit(0)

cfg = json.loads(sys.argv[1])
rc = vr.do_job(
    cfg["in"],
    int(cfg.get("model", 1)),
    cfg["out"],
    bool(cfg.get("rotate", True)),
    bool(cfg.get("wav", False)),
)
print("DONE " + json.dumps({"rc": rc}))
sys.exit(0 if rc == 0 else 1)
