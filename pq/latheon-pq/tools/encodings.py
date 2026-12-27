"""Independent reference for src/encode.rs: writes vectors/encodings.json with eth-abi and Keccak from PyPI.

    python3 -m pip install eth-abi "eth-hash[pycryptodome]"
    python3 tools/encodings.py > vectors/encodings.json
"""
import json
from eth_abi import encode
from eth_hash.auto import keccak

P = 2**31 - 2**24 + 1  # KoalaBear


def limbs(b: bytes):
    v = int.from_bytes(b, "big")
    out = [(v >> (30 * i)) & (2**30 - 1) for i in range(8)] + [v >> 240]
    assert all(x < P for x in out) and out[8] < 2**16
    return out


def addr(n: int) -> str:
    return "0x" + n.to_bytes(20, "big").hex()


cases_note = [(1, 0, 1), (60531373273, 0, 1), (60531373273, 0, 2), (60531373273, 31, 1), (2**63 - 1, 2**32 - 1, 2)]
cases_ctx = [(1, 0), (412346, 0x5FbDB2315678afecb367f032d93F642f64180aa3), (2**63 - 1, 2**160 - 1)]
cases_ext = [
    (0, 0, 0, b"\x00" * 32, 1),
    (0x1111111111111111111111111111111111111111, 0x2222222222222222222222222222222222222222, 10**15,
     bytes(range(32)), 412346),
    (2**160 - 1, 2**160 - 1, 2**128 - 1, b"\xff" * 32, 2**63 - 1),
]
out = {
    "note": "limbs(v): v = uint256(keccak256(...)); limb i = (v >> 30i) & (2^30-1) for i < 8, limb 8 = v >> 240",
    "ctx": [
        {"chainId": c, "pool": addr(p),
         "keccak": "0x" + keccak(encode(["string", "uint256", "address"], ["latheon.pq.ctx", c, addr(p)])).hex(),
         "limbs": limbs(keccak(encode(["string", "uint256", "address"], ["latheon.pq.ctx", c, addr(p)])))}
        for c, p in cases_ctx
    ],
    "noteKeyInput": [
        {"chainId": c, "index": i, "role": r,
         "limbs": limbs(keccak(encode(["string", "uint256", "uint256", "uint256"], ["latheon.pq.note", c, i, r])))}
        for c, i, r in cases_note
    ],
    "extDataHash": [
        {"recipient": addr(r), "relayer": addr(l), "fee": f, "paymentRef": "0x" + ref.hex(), "destChainId": d,
         "limbs": limbs(keccak(encode(["address", "address", "uint256", "bytes32", "uint256"],
                                      [addr(r), addr(l), f, ref, d])))}
        for r, l, f, ref, d in cases_ext
    ],
}
print(json.dumps(out, indent=1))
