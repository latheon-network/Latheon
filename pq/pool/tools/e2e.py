"""Stage 2 on a local Nitro dev chain (nitro-node v3.13.0 --dev): deploy the verifier, the registry and two
pools, deposit, withdraw with real proofs, check the refusals, and record gas. Local measurement only: the
dev chain's L1 pricing is not the test chain's, and nothing here touches the test chain or its server.

    tools/build.sh
    cargo build --release --example prover
    python3 -I tools/e2e.py [results.jsonl]
"""
import json, os, subprocess, sys, tempfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from chain import address, call, deploy_stylus_with_storage, keccak, send, try_call

HERE = os.path.dirname(os.path.abspath(__file__))
BUILD = os.path.join(HERE, "..", "build")
PROVER = os.path.join(HERE, "..", "target", "release", "examples", "prover")
DENOM = 10**16  # 0.01 of the dev chain's coin
WEEK = 7 * 24 * 3600
rows = []
ME = address()
CHAIN = int(call("eth_chainId", []), 16)
tmp = tempfile.mkdtemp()

def sel(sig):
    return keccak(sig.encode())[:4]

def w(x):
    return x.to_bytes(32, "big")

def a(addr):
    return bytes(12) + bytes.fromhex(addr[2:])

def digest_words(d):
    return b"".join(w(x) for x in d)

def gas(name, r, **extra):
    used, l1 = int(r["gasUsed"], 16), int(r.get("gasUsedForL1", "0x0"), 16)
    row = {"step": name, "gasUsed": used, "gasUsedForL1": l1, "l2": used - l1, "status": r["status"], **extra}
    rows.append(row)
    print(json.dumps(row))
    assert r["status"] == "0x1", row

def check(name, cond, detail=""):
    print(("ok   " if cond else "FAIL ") + name, detail)
    rows.append({"check": name, "ok": bool(cond)})
    assert cond, name

def refused(name, to, data, reason, value=0, frm=None):
    ok, out = try_call(to, data, value, frm)
    check(name, not ok and reason in out, out if not ok else "accepted")

def prover(*args):
    return subprocess.run([PROVER, *map(str, args)], check=True, capture_output=True, text=True).stdout

def balance(addr):
    return int(call("eth_getBalance", [addr, "latest"]), 16)

def code(name):
    return open(os.path.join(BUILD, name + ".wasm.br"), "rb").read()

# --- Deploy ---
verifier, r, act = deploy_stylus_with_storage(code("verifier"), {})
gas("deploy verifier", r); gas("activate verifier", act)
registry, r, act = deploy_stylus_with_storage(code("registry"), {0: int(verifier, 16), 1: int(ME, 16), 2: WEEK})
gas("deploy registry", r); gas("activate registry", act)
pool_slots = lambda: {0: DENOM, 1: int(registry, 16), 2: int(ME, 16), 3: CHAIN}
pool, r, act = deploy_stylus_with_storage(code("pool"), pool_slots())
gas("deploy pool", r); gas("activate pool", act)
# A second pool from the same code: no second activation (Stylus activates by code hash).
pool_b, r, _ = deploy_stylus_with_storage(code("pool"), pool_slots(), activate=False)
gas("deploy pool B (same code, not activated again)", r)
ok, out = try_call(pool_b, sel("nextIndex()"))
check("pool B runs without its own activation", ok and int.from_bytes(out, "big") == 0)
# A pool deployed without parameters refuses everything.
bare, r, _ = deploy_stylus_with_storage(code("pool"), {}, activate=False)
refused("pool without parameters refuses a deposit", bare, sel("deposit(uint32[9])") + digest_words([1] * 9), "Not initialised", DENOM)

# --- Views ---
ok, out = try_call(pool, sel("ctx()"))
ctx = [int.from_bytes(out[32 * i:32 * i + 32], "big") for i in range(9)]
ok, out = try_call(pool, sel("denomination()"))
check("denomination", int.from_bytes(out, "big") == DENOM)

# --- Deposits ---
leaves = []
seeds = [101, 102, 103]
dep = sel("deposit(uint32[9])")
for i, s in enumerate(seeds):
    c = [int(x) for x in prover("note", s).split()]
    r = send(pool, dep + digest_words(c), value=DENOM)
    gas(f"deposit {i}", r, logs=len(r["logs"]))
    leaves.append(c)
    open(os.path.join(tmp, f"leaves{i + 1}"), "w").write("\n".join(" ".join(map(str, l)) for l in leaves) + "\n")
lf = os.path.join(tmp, "leaves3")
ok, out = try_call(pool, sel("currentRoot()"))
root_chain = [int.from_bytes(out[32 * i:32 * i + 32], "big") for i in range(9)]
check("on-chain root = wallet's root", root_chain == [int(x) for x in prover("root", lf).split()])
check("pool holds 3 deposits", balance(pool) == 3 * DENOM)
refused("duplicate commitment", pool, dep + digest_words(leaves[0]), "Commitment already in this pool", DENOM)
refused("wrong amount", pool, dep + digest_words([int(x) for x in prover("note", 999).split()]), "Wrong amount", DENOM - 1)
refused("limb not below p", pool, dep + digest_words([0x7f000001] + [1] * 8), "Commitment out of range", DENOM)

# Same note in pool B (allowed: another ctx, another nullifier).
r = send(pool_b, dep + digest_words(leaves[0]), value=DENOM)
gas("deposit pool B, first leaf", r)

# --- Withdrawals ---
recipient = "0x" + os.urandom(20).hex()
relayer = "0x" + os.urandom(20).hex()
zero = "0x" + "00" * 20

def withdraw_call(seed, index, leaves_file, pool_addr, rcpt, rel, fee):
    out = os.path.join(tmp, f"w-{seed}-{index}-{pool_addr[-6:]}")
    info = prover("withdraw", seed, index, leaves_file, CHAIN, pool_addr, rcpt, rel, fee, 7, CHAIN, out)
    print("   prover:", info.strip().splitlines()[-1])
    return open(out, "rb").read(), info

data, info = withdraw_call(102, 1, lf, pool, recipient, zero, 0)
proof_len = int(info.split("proof ")[1].split()[0])
# Tampered copies are refused before any state change.
bad = bytearray(data); bad[4 + 32 * 18 + 12] ^= 1  # recipient
refused("other recipient", pool, bytes(bad), "Invalid proof")
bad = bytearray(data); bad[-200] ^= 1  # a byte of the proof
refused("changed proof byte", pool, bytes(bad), "Invalid proof")
ok, _ = try_call(pool_b, data)
check("proof for pool A refused by pool B", not ok)
r = send(pool, data)
gas("withdraw (no relayer)", r, calldata=len(data), proof=proof_len, logs=len(r["logs"]))
check("recipient paid the denomination", balance(recipient) == DENOM)
refused("same note again", pool, data, "Note already spent")

# Note 0 against the root after the first deposit (an old root), through a relayer that takes a fee.
fee = DENOM // 10
data, _ = withdraw_call(101, 0, os.path.join(tmp, "leaves1"), pool, recipient, relayer, fee)
r = send(pool, data)
gas("withdraw (old root, relayer fee)", r, calldata=len(data))
check("recipient got denomination - fee", balance(recipient) == 2 * DENOM - fee)
check("relayer got the fee", balance(relayer) == fee)

# --- Guardian ---
refused("non-guardian cannot pause", pool, sel("setDepositsPaused(bool)") + w(1), "Not the guardian",
        frm="0x000000000000000000000000000000000000dEaD")
r = send(pool, sel("setDepositsPaused(bool)") + w(1))
gas("pause deposits", r)
refused("deposit while paused", pool, dep + digest_words([int(x) for x in prover("note", 104).split()]), "Deposits paused", DENOM)
data, _ = withdraw_call(103, 2, lf, pool, recipient, zero, 0)
r = send(pool, data)
gas("withdraw while deposits paused", r, calldata=len(data))
r = send(pool, sel("setDepositsPaused(bool)") + w(0))
gas("resume deposits", r)

# --- Registry ---
verifier2, r, _ = deploy_stylus_with_storage(code("verifier"), {}, activate=False)
refused("non-admin cannot propose", registry, sel("proposeVerifier(address)") + a(verifier2), "Not the admin",
        frm="0x000000000000000000000000000000000000dEaD")
r = send(registry, sel("proposeVerifier(address)") + a(verifier2))
gas("propose verifier", r)
refused("execute before the timelock", registry, sel("executeVerifier()"), "Timelock not over")
ok, out = try_call(registry, sel("pendingVerifier()"))
check("pending verifier and eta", out[12:32].hex() == verifier2[2:].lower() and int.from_bytes(out[32:], "big") > 0)
r = send(registry, sel("cancelVerifier()"))
gas("cancel proposal", r)

# Disclosure check through the same verifier with eth_call (statement 2 is an off-chain check).
out = os.path.join(tmp, "calldata")
subprocess.run(["cargo", "run", "--quiet", "--release", "--bin", "calldata", "--", out, "1"],
               cwd=os.path.join(HERE, "..", "..", "latheon-pq"), check=True, capture_output=True)
raw = open(os.path.join(out, "disclose-0.bin"), "rb").read()
st, n = raw[0], int.from_bytes(raw[1:3], "little")
pubs = [int.from_bytes(raw[3 + 4 * i:7 + 4 * i], "little") for i in range(n)]
proof = raw[3 + 4 * n:]
pad = proof + bytes(-len(proof) % 32)
abi = sel("verifyProof(uint8,uint32[],bytes)") + w(st) + w(0x60) + w(0x60 + 32 * (1 + n)) + w(n) + b"".join(w(x) for x in pubs) + w(len(proof)) + pad
ok, res = try_call(verifier, abi)
check("disclosure proof checked by the verifier (eth_call)", ok and res == w(1))

if len(sys.argv) > 1:
    with open(sys.argv[1], "w") as f:
        for row in rows:
            f.write(json.dumps(row) + "\n")
print("all checks passed")
