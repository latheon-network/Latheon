"""Gas of verification on the local Nitro dev chain: eth_call must return 1 for each calldata file and 0 for a
tampered copy; then one transaction per file. L2 part = gasUsed - gasUsedForL1 (includes calldata charge).
Usage: python3 -I tools/measure.py ADDRESS FILE..."""
import json, sys
sys.path.insert(0, __import__("os").path.dirname(__file__))
from chain import call, send, address

addr = sys.argv[1]
rows = []
for f in sys.argv[2:]:
    data = open(f, "rb").read()
    ok = call("eth_call", [{"to": addr, "data": "0x" + data.hex()}, "latest"])
    bad = bytearray(data); bad[-100] ^= 1
    no = call("eth_call", [{"to": addr, "data": "0x" + bad.hex()}, "latest"])
    assert int(ok, 16) == 1 and int(no, 16) == 0, (f, ok, no)
    r = send(addr, data)
    used, l1 = int(r["gasUsed"], 16), int(r.get("gasUsedForL1", "0x0"), 16)
    rows.append({"file": f.split("/")[-1], "calldata": len(data), "gasUsed": used, "gasUsedForL1": l1, "l2": used - l1, "status": r["status"]})
    print(json.dumps(rows[-1]))
