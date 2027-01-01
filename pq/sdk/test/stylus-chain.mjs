// A small chain in one Node process that runs the real Stylus programs of pq/pool (the same wasm files that Nitro runs), so
// that wallet, relayer and pages can be tried in seconds on any machine. The two Solidity contracts they call, PoseidonT3
// and the Groth16 verifier, are answered by poseidon-lite and snarkjs. Other Solidity contracts run in evm.mjs and may call the
// Stylus programs; the programs cannot call them.
//
// It is NOT Nitro: no gas is counted or charged, no size or memory limit applies, every transaction is a block of its own, and
// reads are always of the latest state. Gas, limits and the final word come from a run on a local Nitro chain.
//
//   const chain = await StylusChain.create(); chain.request({ method, params })      // an EIP-1193-style provider
//   node pq/sdk/test/stylus-chain.mjs 8547                                            // the same over HTTP
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { evmCall } from './evm.mjs';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const require = createRequire(path.join(ROOT, 'test', 'native-v8', 'x.js'));
const { ethers } = require('ethers'), { poseidon2 } = require('poseidon-lite'), snarkjs = require('snarkjs');

export const DEV_KEY = '0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659';   // the key of Nitro's --dev chain
const ARBWASM = '0x0000000000000000000000000000000000000071';
const te = new TextDecoder(), B = (h) => ethers.getBytes(h), H = (b) => ethers.hexlify(b), Q = (n) => ethers.toQuantity(n);
const addressOf = (b) => H(b).toLowerCase(), word = (n) => B(ethers.toBeHex(n, 32)), uint = (b) => (b.length ? BigInt(H(b)) : 0n);
const POSEIDON = '109b7f411ba0e4c9b2b70caf5c36a7b194be7c11ad24378bfedb68592ba8118b';   // a constant of PoseidonT3
/** A Groth16 proof nobody has checked yet: snarkjs answers later, so the transaction is run again after it. */
class Unchecked extends Error { constructor(id, data) { super('unchecked proof'); this.id = id; this.data = data; } }

export class StylusChain {
  static async create({ chainId = 412346n, time = Math.floor(Date.now() / 1000), vkey } = {}) {
    const c = new StylusChain();
    if (!vkey) { const prove = require(path.join(ROOT, 'sdk', 'src', 'prove.js')); vkey = await prove.verificationKeyOf(await prove.loadCircuit('withdraw_v7')); }
    Object.assign(c, { chainId: BigInt(chainId), offset: 0, started: time - Math.floor(Date.now() / 1000), vkey, code: new Map(), balances: new Map(), nonces: new Map(), storage: new Map(), logs: [], receipts: new Map(), txs: new Map(), block: 0, times: [time], proofs: new Map(), modules: new Map(), queue: Promise.resolve() });
    c.balances.set(new ethers.Wallet(DEV_KEY).address.toLowerCase(), 1_000_000n * 10n ** 18n);
    return c;
  }
  now() { return Math.floor(Date.now() / 1000) + this.started + this.offset; }
  /** Moves the chain's clock; the next transaction is in a block of that time. */
  advance(seconds) { this.offset += seconds; }

  // ---------------------------------------------------------------- state with undo
  put(map, key, value) { const old = map.get(key); this.undo.push(() => (old === undefined ? map.delete(key) : map.set(key, old))); map.set(key, value); }
  balance(a) { return this.balances.get(a) ?? 0n; }
  back(mark) { while (this.undo.length > mark) this.undo.pop()(); }

  // ---------------------------------------------------------------- calls
  call(from, to, value, data, isStatic) {
    const mark = this.undo.length; if (this.stack.length > 30) return { ok: false, out: new Uint8Array() };
    if (value) { if (isStatic || this.balance(from) < value) return { ok: false, out: new Uint8Array() }; this.put(this.balances, from, this.balance(from) - value); this.put(this.balances, to, this.balance(to) + value); }
    const code = this.code.get(to); if (to === ARBWASM || !code) return { ok: true, out: new Uint8Array() };
    if (code.evm) throw new Error('a Stylus program called a Solidity contract: not possible on this chain');
    const r = code.js ? code.js(data) : this.program(code, { from, to, value, data, isStatic });
    if (!r.ok) this.back(mark); return r;
  }
  program(code, m) {
    const reentrant = this.stack.includes(m.to), cache = new Map(), chain = this; let memory, out = new Uint8Array(), returned = new Uint8Array();
    const get = (p, n) => new Uint8Array(memory.buffer).slice(p >>> 0, (p >>> 0) + n), set = (p, b) => new Uint8Array(memory.buffer).set(b, p >>> 0), key = (k) => m.to + H(k);
    const writes = () => { if (m.isStatic) throw new Error('write in a static call'); };
    const outgoing = (to, value, data, isStatic, len) => { const r = chain.call(m.to, addressOf(get(to, 20)), value, data, isStatic); returned = r.out; new DataView(memory.buffer).setUint32(len >>> 0, returned.length, true); return r.ok ? 0 : 1; };
    const hooks = {
      read_args: (p) => set(p, m.data), write_result: (p, n) => { out = get(p, n); }, pay_for_memory_grow: () => {},
      native_keccak256: (p, n, d) => set(d, B(ethers.keccak256(get(p, n)))),
      storage_load_bytes32: (k, d) => { const id = key(get(k, 32)); set(d, cache.get(id) ?? chain.storage.get(id) ?? new Uint8Array(32)); },
      storage_cache_bytes32: (k, v) => { writes(); cache.set(key(get(k, 32)), get(v, 32)); },
      storage_flush_cache: (clear) => { for (const [k, v] of cache) chain.put(chain.storage, k, v); cache.clear(); },
      msg_sender: (p) => set(p, B(m.from)), msg_value: (p) => set(p, word(m.value)), msg_reentrant: () => (reentrant ? 1 : 0), contract_address: (p) => set(p, B(m.to)),
      chainid: () => chain.chainId, block_timestamp: () => BigInt(chain.time), account_code_size: (p) => (chain.code.has(addressOf(get(p, 20))) ? 1 : 0),
      emit_log: (p, n, t) => { writes(); const b = get(p, n); chain.undo.push(() => chain.pending.pop()); chain.pending.push({ address: m.to, topics: Array.from({ length: t }, (_, i) => H(b.slice(32 * i, 32 * i + 32))), data: H(b.slice(32 * t)) }); },
      call_contract: (to, p, n, v, _gas, len) => outgoing(to, uint(get(v, 32)), get(p, n), m.isStatic, len),
      static_call_contract: (to, p, n, _gas, len) => outgoing(to, 0n, get(p, n), true, len),
      read_return_data: (p, at, n) => { const b = returned.slice(at, at + n); set(p, b); return b.length; },
    };
    const x = new WebAssembly.Instance(code.module, { vm_hooks: hooks }).exports; memory = x.memory;
    this.stack.push(m.to);
    try { return { ok: x.user_entrypoint(m.data.length) === 0, out }; }
    catch (e) { if (e instanceof Unchecked) throw e; if (e instanceof WebAssembly.RuntimeError || /static call/.test(e.message)) return { ok: false, out: new Uint8Array() }; throw e; }
    finally { this.stack.pop(); }
  }
  /** A message from outside: to a Stylus program or to a Solidity contract. */
  enter(from, to, value, data) { return this.code.get(to)?.evm ? evmCall(this, { from, to, value, data }) : this.call(from, to, value, data, false); }
  /** Runs one message; a Groth16 proof seen for the first time is checked by snarkjs and the message run again. */
  async run(f, keep) {
    for (;;) {
      Object.assign(this, { undo: [], pending: [], stack: [], time: this.now() });
      try { const r = await f(); if (!keep || !r.ok) this.back(0); return r; }
      catch (e) { this.back(0); if (!(e instanceof Unchecked)) throw e; this.proofs.set(e.id, await this.checkProof(e.data)); }
    }
  }
  async checkProof(d) {
    const w = Array.from({ length: 12 }, (_, i) => String(uint(d.slice(4 + 32 * i, 36 + 32 * i))));
    return snarkjs.groth16.verify(this.vkey, w.slice(8), { protocol: 'groth16', curve: 'bn128', pi_a: [w[0], w[1], '1'], pi_b: [[w[3], w[2]], [w[5], w[4]], ['1', '0']], pi_c: [w[6], w[7], '1'] }).catch(() => false);
  }

  // ---------------------------------------------------------------- deployment
  groth16() { return { js: (d) => { const id = ethers.keccak256(d); if (!this.proofs.has(id)) throw new Unchecked(id, d); return { ok: true, out: word(this.proofs.get(id) ? 1 : 0) }; } }; }
  poseidon() { return { js: (d) => ({ ok: true, out: word(poseidon2([uint(d.slice(4, 36)), uint(d.slice(36, 68))])) }) }; }
  stylus(brotli) { const id = ethers.keccak256(brotli); let module = this.modules.get(id); if (!module) { module = new WebAssembly.Module(brotliDecompressSync(brotli)); this.modules.set(id, module); } return { module }; }
  /** The init code of the Nitro scripts (pushes, SSTOREs, then the program), or Solidity: one of the two known contracts, or any other for the EVM. */
  async create(from, at, init) {
    const tag = H(init).indexOf('eff00000');
    if (tag < 0) { const own = BigInt(this.vkey.vk_delta_2[0][0]).toString(16), known = H(init).includes(own) ? this.groth16() : H(init).includes(POSEIDON) ? this.poseidon() : null;
      if (known) { this.put(this.code, at, known); return { ok: true, out: new Uint8Array() }; }
      return evmCall(this, { from, to: null, value: 0n, data: init }); }
    const stack = [];
    for (let i = 0; ;) {
      const op = init[i++];
      if (op >= 0x5f && op <= 0x7f) { const n = op - 0x5f; stack.push(uint(init.slice(i, i + n))); i += n; } else if (op === 0x80) stack.push(stack.at(-1));
      else if (op === 0x55) { const k = stack.pop(), v = stack.pop(); this.put(this.storage, at + H(word(k)), word(v)); } else if (op === 0x39) break; else throw new Error('init code not understood: 0x' + op.toString(16));
    }
    this.put(this.code, at, this.stylus(init.slice((tag - 2) / 2 + 4))); return { ok: true, out: new Uint8Array() };
  }
  /** Deploys a program of pq/pool/build directly. slots: { number: value }. */
  deploy(at, what, slots = {}) {
    at = at.toLowerCase(); this.code.set(at, typeof what === 'string' ? this.stylus(readFileSync(path.join(ROOT, 'pq', 'pool', 'build', what + '.wasm.br'))) : what);
    for (const [k, v] of Object.entries(slots)) this.storage.set(at + H(word(k)), word(v)); return at;
  }

  // ---------------------------------------------------------------- JSON-RPC
  request(q) { const r = this.queue.then(() => this.answer(q)); this.queue = r.catch(() => {}); return r; }
  blockOf(n) { return { number: Q(n), hash: ethers.id('block ' + n), parentHash: ethers.id('block ' + (n - 1)), timestamp: Q(this.times[n]), nonce: '0x0000000000000000', difficulty: '0x1', gasLimit: '0x4000000000000', gasUsed: '0x0', miner: ethers.ZeroAddress, extraData: '0x', baseFeePerGas: '0x1', transactions: [], sha3Uncles: ethers.ZeroHash, logsBloom: '0x' + '00'.repeat(256), stateRoot: ethers.ZeroHash, receiptsRoot: ethers.ZeroHash, transactionsRoot: ethers.ZeroHash }; }
  refuse(out) {
    const e = new Error('execution reverted'); e.code = 3; e.data = H(out);
    try { if (e.data.startsWith('0x08c379a0')) { e.reason = te.decode(out.slice(68, 68 + Number(uint(out.slice(36, 68))))); e.message += ': ' + e.reason; } } catch { /* no text */ }
    return e;
  }
  async answer({ method, params = [] }) {
    const [p] = params, msg = () => ({ from: (p.from ?? ethers.ZeroAddress).toLowerCase(), to: p.to?.toLowerCase(), value: BigInt(p.value ?? 0), data: B(p.data ?? p.input ?? '0x') });
    switch (method) {
      case 'eth_chainId': return Q(this.chainId); case 'net_version': return String(this.chainId); case 'web3_clientVersion': return 'stylus-chain (test)';
      case 'eth_blockNumber': return Q(this.block); case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': return '0x1';
      case 'eth_getBalance': return Q(this.balance(p.toLowerCase())); case 'eth_getTransactionCount': return Q(this.nonces.get(p.toLowerCase()) ?? 0); case 'eth_getCode': { const c = this.code.get(p.toLowerCase()); return c ? (c.evm ? H(c.evm) : '0xef') : '0x'; }
      case 'eth_getBlockByNumber': { const n = /^0x/.test(p) ? Number(p) : this.block; return n <= this.block ? this.blockOf(n) : null; }
      case 'eth_call': { const m = msg(), r = await this.run(() => this.enter(m.from, m.to, m.value, m.data)); if (!r.ok) throw this.refuse(r.out); return H(r.out); }
      case 'eth_estimateGas': { const m = msg(); if (m.to) { const r = await this.run(() => this.enter(m.from, m.to, m.value, m.data)); if (!r.ok) throw this.refuse(r.out); } return '0xf4240'; }
      case 'eth_sendRawTransaction': return this.send(ethers.Transaction.from(p));
      case 'eth_getTransactionReceipt': return this.receipts.get(p.toLowerCase()) ?? null; case 'eth_getTransactionByHash': return this.txs.get(p.toLowerCase()) ?? null;
      case 'eth_getLogs': {
        const at = p.address && new Set([p.address].flat().map((a) => a.toLowerCase())), num = (x, d) => (x === undefined || x === 'latest' ? d : x === 'earliest' ? 0 : Number(x)), from = num(p.fromBlock, this.block), to = num(p.toBlock, this.block);
        return this.logs.filter((l) => (!at || at.has(l.address)) && Number(l.blockNumber) >= from && Number(l.blockNumber) <= to && (p.topics ?? []).every((t, i) => t === null || [t].flat().includes(l.topics[i])));
      }
      case 'evm_increaseTime': this.advance(Number(p)); return Q(this.offset);
      default: { const e = new Error(`the method ${method} does not exist`); e.code = -32601; throw e; }
    }
  }
  async send(tx) {
    const from = tx.from.toLowerCase(), nonce = this.nonces.get(from) ?? 0, hash = tx.hash; if (tx.chainId !== this.chainId) throw new Error('invalid chain id'); if (tx.nonce !== nonce) throw new Error(`nonce too ${tx.nonce < nonce ? 'low' : 'high'}`);
    const to = tx.to?.toLowerCase() ?? null, made = to ? null : ethers.getCreateAddress({ from, nonce }).toLowerCase(), data = B(tx.data);
    const r = await this.run(() => { return to ? this.enter(from, to, tx.value, data) : this.create(from, made, data); }, true);
    this.nonces.set(from, nonce + 1); this.block++; this.times.push(this.time);
    const blockNumber = Q(this.block), blockHash = ethers.id('block ' + this.block), logs = r.ok ? this.pending.map((l, i) => ({ ...l, blockNumber, blockHash, transactionHash: hash, transactionIndex: '0x0', logIndex: Q(i), removed: false })) : [];
    this.logs.push(...logs);
    this.receipts.set(hash, { transactionHash: hash, blockNumber, blockHash, from, to, contractAddress: made, status: r.ok ? '0x1' : '0x0', logs, logsBloom: '0x' + '00'.repeat(256), transactionIndex: '0x0', type: '0x0', gasUsed: '0x0', gasUsedForL1: '0x0', cumulativeGasUsed: '0x0', effectiveGasPrice: '0x0' });
    this.txs.set(hash, { hash, from, to, input: tx.data, value: Q(tx.value), nonce: Q(nonce), gas: Q(tx.gasLimit), gasPrice: '0x1', blockNumber, blockHash, transactionIndex: '0x0', type: '0x0', chainId: Q(this.chainId), v: '0x1b', r: ethers.ZeroHash, s: ethers.ZeroHash });
    return hash;
  }
  /** The same over HTTP. Resolves to the server. */
  listen(port = 0) {
    const server = createServer((req, res) => {
      const head = { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' }; if (req.method === 'OPTIONS') { res.writeHead(204, head); return res.end(); }
      const parts = []; req.on('data', (b) => parts.push(b)); req.on('end', async () => {
        const one = async (q) => { try { return { jsonrpc: '2.0', id: q.id, result: await this.request(q) }; } catch (e) { return { jsonrpc: '2.0', id: q.id, error: { code: e.code ?? -32000, message: e.message, data: e.data } }; } };
        try { const q = JSON.parse(Buffer.concat(parts)); const a = Array.isArray(q) ? await Promise.all(q.map(one)) : await one(q); res.writeHead(200, head); res.end(JSON.stringify(a)); } catch (e) { res.writeHead(400, head); res.end('{}'); }
      });
    });
    return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok(server)));
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) { const c = await StylusChain.create(), s = await c.listen(Number(process.argv[2] ?? 8547)); console.log('test chain on http://127.0.0.1:' + s.address().port); }
