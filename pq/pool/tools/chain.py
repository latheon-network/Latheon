"""Minimal client for a local Nitro dev chain: legacy (EIP-155) transactions signed in pure Python, with a
pure-Python Keccak, so nothing has to be installed. Only for the public dev key of a throw-away local chain.
Copied from pq/stylus-verifier/tools/chain.py; adds deployment with storage written by the init code.
"""
import json, os, secrets, sys, time, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from keccak import keccak

RPC = os.environ.get("RPC", "http://127.0.0.1:8547")
# The public Nitro --dev key (chain owner of every --dev chain). Never use it anywhere else.
DEV_KEY = int("b6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659", 16)
ARBWASM = "0x0000000000000000000000000000000000000071"

# secp256k1
P = 2**256 - 2**32 - 977
N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
     0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)

def add(a, b):
    if a is None: return b
    if b is None: return a
    if a[0] == b[0] and (a[1] + b[1]) % P == 0: return None
    if a == b: l = 3 * a[0] * a[0] * pow(2 * a[1], -1, P) % P
    else: l = (b[1] - a[1]) * pow(b[0] - a[0], -1, P) % P
    x = (l * l - a[0] - b[0]) % P
    return (x, (l * (a[0] - x) - a[1]) % P)

def mul(k, pt=G):
    r = None
    while k:
        if k & 1: r = add(r, pt)
        pt = add(pt, pt); k >>= 1
    return r

def address(key=DEV_KEY):
    x, y = mul(key)
    return "0x" + keccak(x.to_bytes(32, "big") + y.to_bytes(32, "big"))[-20:].hex()

def rlp(x):
    if isinstance(x, list):
        body = b"".join(rlp(i) for i in x)
        return (bytes([0xc0 + len(body)]) if len(body) < 56 else
                bytes([0xf7 + len(ln := len(body).to_bytes((len(body).bit_length() + 7) // 8, "big"))]) + ln) + body
    if isinstance(x, int): x = x.to_bytes((x.bit_length() + 7) // 8, "big")
    if len(x) == 1 and x[0] < 0x80: return x
    if len(x) < 56: return bytes([0x80 + len(x)]) + x
    ln = len(x).to_bytes((len(x).bit_length() + 7) // 8, "big")
    return bytes([0xb7 + len(ln)]) + ln + x

def call(method, params):
    req = urllib.request.Request(RPC, json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
                                 {"content-type": "application/json"})
    r = json.load(urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=120))
    if "error" in r: raise RuntimeError(r["error"])
    return r["result"]

def sign(tx, chain_id, key=DEV_KEY):
    h = int.from_bytes(keccak(rlp(tx + [chain_id, 0, 0])), "big")
    while True:
        k = secrets.randbelow(N - 1) + 1
        R = mul(k)
        r = R[0] % N
        s = pow(k, -1, N) * (h + r * key) % N
        if r and s: break
    v = R[1] & 1
    if s > N // 2: s, v = N - s, v ^ 1
    return rlp(tx + [chain_id * 2 + 35 + v, r, s])

def send(to, data, value=0, gas=None):
    chain_id = int(call("eth_chainId", []), 16)
    frm = address()
    nonce = int(call("eth_getTransactionCount", [frm, "pending"]), 16)
    price = int(call("eth_gasPrice", []), 16) * 2
    q = {"from": frm, "data": "0x" + data.hex(), "value": hex(value)}
    if to: q["to"] = to
    gas = gas or int(int(call("eth_estimateGas", [q]), 16) * 1.3)
    raw = sign([nonce, price, gas, bytes.fromhex(to[2:]) if to else b"", value, data], chain_id)
    h = call("eth_sendRawTransaction", ["0x" + raw.hex()])
    for _ in range(600):
        rec = call("eth_getTransactionReceipt", [h])
        if rec: return rec
        time.sleep(0.2)
    raise TimeoutError(h)

def deploy_stylus(compressed):
    """`compressed` is the brotli-compressed wasm; Nitro wants 0xEFF00000 before it."""
    code = bytes([0xEF, 0xF0, 0x00, 0x00]) + compressed
    n = len(code)
    init = bytes([0x62, n >> 16, (n >> 8) & 0xff, n & 0xff, 0x80, 0x60, 0x0d, 0x60, 0x00, 0x39, 0x60, 0x00, 0xf3]) + code
    r = send(None, init)
    addr = r["contractAddress"]
    print("deployed", addr, "code bytes", n, "gas", int(r["gasUsed"], 16), "status", r["status"])
    act = keccak(b"activateProgram(address)")[:4] + bytes(12) + bytes.fromhex(addr[2:])
    r2 = send(ARBWASM, act, value=10**18)
    print("activate status", r2["status"], "gas", int(r2["gasUsed"], 16))
    return addr, r2["status"] == "0x1"

def push(b):
    """PUSHn of the shortest encoding of int b (at least one byte)."""
    v = b.to_bytes(max(1, (b.bit_length() + 7) // 8), "big")
    return bytes([0x5f + len(v)]) + v

def deploy_stylus_with_storage(compressed, slots, activate=True):
    """Deploys a Stylus program whose init code first writes `slots` ({slot: int}) into the new contract's
    storage, so parameters are set in the same transaction as the code and nobody can set them first."""
    code = bytes([0xEF, 0xF0, 0x00, 0x00]) + compressed
    pre = b"".join(push(v) + push(k) + b"\x55" for k, v in slots.items())  # value, key, SSTORE
    n = len(code)
    tail_len = 4 + 1 + 3 + 2 + 1 + 2 + 1  # PUSH3 n, DUP1, PUSH2 off, PUSH1 0, CODECOPY, PUSH1 0, RETURN
    off = len(pre) + tail_len
    init = pre + bytes([0x62, n >> 16, (n >> 8) & 0xff, n & 0xff, 0x80, 0x61, off >> 8, off & 0xff,
                        0x60, 0x00, 0x39, 0x60, 0x00, 0xf3]) + code
    r = send(None, init)
    assert r["status"] == "0x1", r
    addr = r["contractAddress"]
    act = None
    if activate:
        data = keccak(b"activateProgram(address)")[:4] + bytes(12) + bytes.fromhex(addr[2:])
        act = send(ARBWASM, data, value=10**18)
        assert act["status"] == "0x1", act
    return addr, r, act

def try_call(to, data, value=0, frm=None):
    """eth_call: (True, return bytes) or (False, revert reason)."""
    q = {"from": frm or address(), "to": to, "data": "0x" + data.hex(), "value": hex(value)}
    try:
        return True, bytes.fromhex(call("eth_call", [q, "latest"])[2:])
    except RuntimeError as e:
        err = e.args[0]
        d = err.get("data") if isinstance(err, dict) else None
        if isinstance(d, str) and d.startswith("0x08c379a0"):
            raw = bytes.fromhex(d[10:])
            n = int.from_bytes(raw[32:64], "big")
            return False, raw[64:64 + n].decode()
        return False, str(err)

if __name__ == "__main__":
    if sys.argv[1] == "address":
        print(address(), int(call("eth_getBalance", [address(), "latest"]), 16) / 1e18)
    elif sys.argv[1] == "deploy":
        print(deploy_stylus(open(sys.argv[2], "rb").read()))
