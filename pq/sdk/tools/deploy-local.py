"""Deploys the stage 2 programs on a LOCAL Nitro dev chain for the SDK, relayer and demo: the verifier, the
registry (7-day delay) and two pools (0.01 and 0.1 of the dev chain's coin), from pq/pool/build. Writes their
addresses to OUT (JSON). Funds FUND (an address, e.g. a local relayer) with 1 coin if given.
Local dev chain only: uses the dev chain's well-known key. Nothing here touches the test chain or its server.

    (cd pq/pool && tools/build.sh)
    python3 -I pq/sdk/tools/deploy-local.py OUT.json [FUND_ADDRESS]
"""
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "pool", "tools"))
from chain import ARBWASM, RPC, address, call, deploy_stylus_with_storage, keccak, send

def deploy(name, slots):
    """Deploys and activates; a code already activated on this chain (an earlier run) needs no activation."""
    addr, r, _ = deploy_stylus_with_storage(code(name), slots, activate=False)
    try:
        send(ARBWASM, keccak(b"activateProgram(address)")[:4] + bytes(12) + bytes.fromhex(addr[2:]), value=10**18)
    except RuntimeError as e:
        if "ProgramUpToDate" not in str(e): raise
    return addr, r

BUILD = os.path.join(HERE, "..", "..", "pool", "build")
code = lambda n: open(os.path.join(BUILD, n + ".wasm.br"), "rb").read()
WEEK = 7 * 24 * 3600
ME = address()
CHAIN = int(call("eth_chainId", []), 16)

verifier, _ = deploy("verifier", {})
registry, _ = deploy("registry", {0: int(verifier, 16), 1: int(ME, 16), 2: WEEK})
pools = []
for i, denom in enumerate([10**16, 10**17]):
    addr, r = deploy("pool", {0: denom, 1: int(registry, 16), 2: int(ME, 16), 3: CHAIN})
    pools.append({"address": addr.lower(), "denomination": str(denom), "deployBlock": int(r["blockNumber"], 16)})
if len(sys.argv) > 2:
    r = send(sys.argv[2], b"", value=10**18)
    assert r["status"] == "0x1"
out = {"note": "LOCAL Nitro dev chain only (nitro-node --dev). Not the test chain.", "chainId": str(CHAIN), "rpc": RPC,
       "verifier": verifier.lower(), "registry": registry.lower(), "guardian": ME.lower(), "pools": pools}
json.dump(out, open(sys.argv[1], "w"), indent=2)
print(json.dumps(out))
