"""Gas of n chained Poseidon2-16 compressions in Stylus (the probe build). Usage: python3 -I tools/probe_poseidon2.py ADDRESS"""
import json, sys
sys.path.insert(0, __import__("os").path.dirname(__file__))
from chain import send

addr = sys.argv[1]
rows = []
for n in [0, 100, 1000, 3000]:
    r = send(addr, n.to_bytes(4, "little"))
    used, l1 = int(r["gasUsed"], 16), int(r.get("gasUsedForL1", "0x0"), 16)
    rows.append((n, used - l1))
    print(json.dumps({"compressions": n, "l2": used - l1, "status": r["status"]}))
base = rows[0][1]
for n, g in rows[1:]:
    print(json.dumps({"compressions": n, "gas_per_compression": round((g - base) / n)}))
