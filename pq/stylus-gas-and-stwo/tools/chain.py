"""Helpers for the local Nitro dev node (chain owner = the public nitro dev key)."""
import sys
from web3 import Web3
from eth_account import Account
RPC = "http://localhost:8547"
w3 = Web3(Web3.HTTPProvider(RPC))
acct = Account.from_key(open("/tmp/devkey").read().strip())

def send(to, data, value=0, gas=None):
    tx = {"from": acct.address, "to": to, "data": data, "value": value,
          "nonce": w3.eth.get_transaction_count(acct.address), "chainId": w3.eth.chain_id,
          "gasPrice": w3.eth.gas_price * 2}
    tx["gas"] = gas or int(w3.eth.estimate_gas(tx) * 1.3)
    signed = acct.sign_transaction(tx)
    h = w3.eth.send_raw_transaction(signed.raw_transaction)
    return w3.eth.wait_for_transaction_receipt(h)

def sel(sig):
    return Web3.keccak(text=sig)[:4]

ARBOWNER = "0x0000000000000000000000000000000000000070"
ARBWASM = "0x0000000000000000000000000000000000000071"

if __name__ == "__main__" and sys.argv[1] == "maxsize":
    n = int(sys.argv[2])
    r = send(ARBOWNER, sel("setWasmMaxSize(uint32)") + n.to_bytes(32, "big"))
    print("setWasmMaxSize", n, "status", r.status)

import brotli
from eth_abi import encode

EOF_NO_DICT = bytes([0xEF, 0xF0, 0x00, 0x00])

def deploy_stylus(wasm_path):
    wasm = open(wasm_path, "rb").read()
    code = EOF_NO_DICT + brotli.compress(wasm, quality=11, lgwin=22)
    n = len(code)
    init = bytes([0x62, n >> 16, (n >> 8) & 0xff, n & 0xff, 0x80, 0x60, 0x0d, 0x60, 0x00, 0x39, 0x60, 0x00, 0xf3]) + code
    r = send(None, init)
    addr = r.contractAddress
    print("deployed", addr, "code bytes", n, "uncompressed", len(wasm), "deploy gas", r.gasUsed, "status", r.status)
    data = sel("activateProgram(address)") + encode(["address"], [addr])
    r2 = send(ARBWASM, data, value=Web3.to_wei(1, "ether"))
    print("activate status", r2.status, "gas", r2.gasUsed)
    return addr, r2.status
