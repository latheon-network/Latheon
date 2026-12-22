"""Call verify() on a deployed verifier for each saved proof; print gas split (L2 execution vs L1 data)."""
import sys, json
sys.path.insert(0, __import__('os').path.dirname(__import__('os').path.abspath(__file__)))
from chain import *

stack, addr, outdir, sets = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4].split(',')
for i, name in enumerate(sets):
    proof = open(f"{outdir}/proof-{name}.bin", "rb").read()
    pv = [int(x) for x in open(f"{outdir}/pv-{name}.txt").read().split(',')]
    idx = int(sys.argv[5].split(',')[i]) if len(sys.argv) > 5 else i
    data = sel("verify(uint8,bytes,uint32[])") + encode(["uint8", "bytes", "uint32[]"], [idx, proof, pv])
    ok = w3.eth.call({"from": acct.address, "to": addr, "data": data})
    bad = list(pv); bad[0] = (bad[0] + 1) % 0x7f000001
    data_bad = sel("verify(uint8,bytes,uint32[])") + encode(["uint8", "bytes", "uint32[]"], [idx, proof, bad])
    ok_bad = w3.eth.call({"from": acct.address, "to": addr, "data": data_bad})
    r = send(addr, data)
    raw = w3.provider.make_request("eth_getTransactionReceipt", [r.transactionHash.hex() if r.transactionHash.hex().startswith('0x') else '0x' + r.transactionHash.hex()])["result"]
    l1 = int(raw.get("gasUsedForL1", "0x0"), 16)
    print(json.dumps({"stack": stack, "params": name, "calldata_bytes": len(data), "verify_true": ok[-1] == 1,
                      "tampered_root_rejected": ok_bad[-1] == 0, "tx_status": r.status, "gas_used_total": r.gasUsed,
                      "gas_used_for_l1": l1, "gas_l2_execution": r.gasUsed - l1}))
