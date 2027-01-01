// Solidity contracts on the stand-in chain (stylus-chain.mjs): @ethereumjs/evm on the chain's own state, so that today's V8 and V8.1
// pools and new Solidity contracts run next to the Stylus programs and call them in the same transaction.
//
// One direction only: Solidity may call Stylus; a Stylus program that calls a Solidity contract gets an error that stops the test (WebAssembly
// calls its host synchronously, this EVM does not). Gas is counted as Ethereum does, without Nitro's L1 part and without the
// real price of Stylus calls: never report it. Needs `npm ci` in pq/sdk/test/evm.
import { createRequire } from 'node:module';
import path from 'node:path';
import { ethers } from './ethers.mjs';
const require = createRequire(path.join(path.dirname(new URL(import.meta.url).pathname), 'evm', 'x.js'));
let lib; const load = () => (lib ??= { ...require('@ethereumjs/evm'), ...createRequire(require.resolve('@ethereumjs/evm'))('@ethereumjs/common'), ...createRequire(require.resolve('@ethereumjs/evm'))('@ethereumjs/util') });
const EMPTY = ethers.getBytes(ethers.keccak256('0x')), LIMIT = 32_000_000n;

/** The chain's maps as the EVM's state; checkpoints are marks in the chain's undo list. */
function stateOf(chain) {
  const { Account } = load(), marks = [], id = (a) => a.toString().toLowerCase(), slot = (a, k) => id(a) + ethers.hexlify(k);
  return {
    async getAccount(a) { const x = id(a), c = chain.code.get(x), b = chain.balance(x), n = chain.nonces.get(x) ?? 0; return c || b || n ? new Account(BigInt(n), b, undefined, c ? ethers.getBytes(ethers.keccak256(c.evm ?? ethers.toUtf8Bytes(x))) : EMPTY) : undefined; },
    async putAccount(a, acc) { const x = id(a); chain.put(chain.balances, x, acc?.balance ?? 0n); chain.put(chain.nonces, x, Number(acc?.nonce ?? 0n)); },
    async deleteAccount() { throw new Error('selfdestruct is not supported here'); },
    async modifyAccountFields(a, f) { const x = id(a); if (f.balance !== undefined) chain.put(chain.balances, x, f.balance); if (f.nonce !== undefined) chain.put(chain.nonces, x, Number(f.nonce)); },
    async putCode(a, b) { if (b.length) chain.put(chain.code, id(a), { evm: b }); },
    async getCode(a) { const c = chain.code.get(id(a)); return c ? c.evm ?? new Uint8Array([0xef]) : new Uint8Array(); },
    async getCodeSize(a) { return (await this.getCode(a)).length; },
    async getStorage(a, k) { return chain.storage.get(slot(a, k)) ?? new Uint8Array(32); },
    async putStorage(a, k, v) { const w = new Uint8Array(32); w.set(v, 32 - v.length); chain.put(chain.storage, slot(a, k), w); },
    async clearStorage() {}, async checkpoint() { marks.push(chain.undo.length); }, async commit() { marks.pop(); }, async revert() { chain.back(marks.pop()); },
    async getStateRoot() { return new Uint8Array(32); }, async setStateRoot() {}, async hasStateRoot() { return true; }, clearCaches() {},
    originalStorageCache: { get: async (a, k) => chain.storage.get(slot(a, k)) ?? new Uint8Array(32), put() {}, clear() {} }, shallowCopy() { return this; },
  };
}
/** One message to a Solidity contract, or its deployment (`to` null). Resolves to { ok, out, made }. */
export async function evmCall(chain, { from, to, value, data, isStatic = false }) {
  const { createEVM, createCustomCommon, Mainnet, Hardfork, createAddressFromString: address, EVMError } = load();
  const common = createCustomCommon({ chainId: Number(chain.chainId) }, Mainnet, { hardfork: Hardfork.Shanghai }), evm = await createEVM({ common, stateManager: stateOf(chain), allowUnlimitedContractSize: true }), own = evm.runCall.bind(evm);
  evm.runCall = async (o) => {
    const m = o.message, at = m && (m.codeAddress ?? m.to), code = at && chain.code.get(at.toString().toLowerCase()); if (!code || code.evm) return own(o);
    const r = chain.call(m.caller.toString().toLowerCase(), at.toString().toLowerCase(), m.delegatecall ? 0n : m.value, m.data ?? new Uint8Array(), !!m.isStatic);   // a Stylus program or a built-in
    return { execResult: { returnValue: r.out, executionGasUsed: 0n, ...(r.ok ? {} : { exceptionError: new EVMError(EVMError.errorMessages.REVERT) }) } };
  };
  const block = { header: { number: BigInt(chain.block + 1), timestamp: BigInt(chain.time), coinbase: address('0x' + '00'.repeat(20)), difficulty: 0n, prevRandao: new Uint8Array(32), gasLimit: LIMIT, baseFeePerGas: 1n, getBlobGasPrice: () => 1n } };
  const r = await evm.runCall({ caller: address(from), to: to ? address(to) : undefined, value, data, gasLimit: LIMIT, isStatic, block, gasPrice: 1n }), x = r.execResult, ok = !x.exceptionError;
  if (ok) for (const [a, topics, d] of x.logs ?? []) { chain.undo.push(() => chain.pending.pop()); chain.pending.push({ address: ethers.hexlify(a), topics: topics.map((t) => ethers.hexlify(t)), data: ethers.hexlify(d) }); }
  return { ok, out: x.returnValue ?? new Uint8Array(), made: r.createdAddress?.toString().toLowerCase(), gas: x.executionGasUsed };
}
