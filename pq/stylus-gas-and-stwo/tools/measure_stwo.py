"""Call the Stwo verifier for each saved proof; print gas split."""
import sys, json
sys.path.insert(0, __import__('os').path.dirname(__import__('os').path.abspath(__file__)))
from chain import *
addr, outdir = sys.argv[1], sys.argv[2]
for spec in sys.argv[3].split(','):
    name, idx = spec.split(':')
    proof = open(f"{outdir}/stwo-proof-{name}.bin", "rb").read()
    data = sel("verify(uint8,bytes)") + encode(["uint8", "bytes"], [int(idx), proof])
    ok = w3.eth.call({"from": acct.address, "to": addr, "data": data})
    bad = bytearray(proof); bad[len(bad) // 2] ^= 1
    ok_bad = w3.eth.call({"from": acct.address, "to": addr, "data": sel("verify(uint8,bytes)") + encode(["uint8", "bytes"], [int(idx), bytes(bad)])})
    try:
        r = send(addr, data)
    except Exception as e:
        print(json.dumps({"stack": "stwo", "params": name, "calldata_bytes": len(data), "error": str(e)[:120]})); continue
    raw = w3.provider.make_request("eth_getTransactionReceipt", ["0x" + r.transactionHash.hex().removeprefix("0x")])["result"]
    l1 = int(raw.get("gasUsedForL1", "0x0"), 16)
    print(json.dumps({"stack": "stwo", "params": name, "calldata_bytes": len(data), "verify_true": ok[-1] == 1,
                      "tampered_proof_rejected": ok_bad[-1] == 0, "tx_status": r.status, "gas_used_total": r.gasUsed,
                      "gas_used_for_l1": l1, "gas_l2_execution": r.gasUsed - l1}))
