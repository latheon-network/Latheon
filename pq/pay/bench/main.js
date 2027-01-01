// How long the two proofs of a V9 payment take on this device. Nothing is sent anywhere; the notes are made up on the spot.
import { loadProver, commitmentOf, nullifierOf, randomDigest, Tree } from '../../sdk/src/index.js';
import { groth16 } from 'snarkjs';
import H from '../../../sdk/src/poseidon.js';
import T from '../../../sdk/src/merkleTree.js';
import V from '../../../sdk/src/prove.js';
const $ = (id) => document.getElementById(id), un = async (id) => { const t = atob($(id).textContent.trim()), b = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) b[i] = t.charCodeAt(i); return b; };
const sec = (ms) => (ms / 1000).toFixed(2), median = (l) => l.slice().sort((a, b) => a - b)[Math.floor(l.length / 2)], rows = [];
const line = (name, ms) => { rows.push(`${name}: ${ms === null ? 'не вышло' : sec(ms) + ' с'}`); const p = document.createElement('p'), b = document.createElement('b'); p.textContent = name; b.textContent = ms === null ? 'не вышло' : sec(ms) + ' с'; p.append(b); $('out').append(p); };
async function run() {
  $('go').disabled = true; $('out').textContent = ''; rows.length = 0; const say = (x) => { $('state').textContent = x; }; say('Загружаю…');
  const lock = await navigator.wakeLock?.request('screen').catch(() => null);
  try {
    const [wasm, w7, zkey] = await Promise.all([un('wasm'), un('w7'), un('zkey')]), prover = await loadProver(wasm), zeros = H.computeZeroCascade(20), A = '0x' + '11'.repeat(20), ctx = H.poolContext(1, A), pctx = randomDigest();
    const notes = Array.from({ length: 4 }, () => ({ sk: H.randomFieldElement(), vk: H.randomFieldElement(), pq: { spend: randomDigest(), view: randomDigest() } })), levels = T.buildTreeLevels(notes.map((n) => H.computeCommitmentV8(n.sk, n.vk)), zeros), tree = new Tree(prover, notes.map((n) => commitmentOf(prover, n.pq)));
    const jobs = notes.map((n, i) => { const m = T.getMerklePath(levels, i, zeros), ext = { recipient: A, relayer: A, fee: 0n, paymentRef: '0x' + '22'.repeat(32), destChainId: 1n }; return { input: { ...V.buildWithdrawInputV8({ spendKey: n.sk, viewKey: n.vk, pathElements: m.pathElements, pathIndices: m.pathIndices, root: m.root, ctx, nullifierV81: true, ...ext }) }, words: [...n.pq.spend, ...n.pq.view, ...tree.path(i).flat(), i, ...pctx, ...randomDigest()] }; });
    const url = URL.createObjectURL(new Blob([$('worker').textContent], { type: 'text/javascript' })), workers = [], make = () => new Promise((ok, no) => { const w = new Worker(url), waiting = new Map(); let n = 0; w.onerror = (e) => no(new Error(e.message || 'worker')); w.onmessage = (e) => { if (e.data === 'ready') return ok(w); const [id, r, err] = e.data, p = waiting.get(id); waiting.delete(id); if (err) p[1](new Error(err)); else p[0](r); }; w.run = (x) => new Promise((a, b) => { waiting.set(++n, [a, b]); w.postMessage({ id: n, ...x }); }); w.postMessage({ wasm, circuit: { wasm: w7, zkey } }); });
    while (workers.length < 4) workers.push(await make());
    const time = async (f, n = 3) => { const l = []; for (let i = 0; i < n; i++) { const t = performance.now(); await f(); l.push(performance.now() - t); } return median(l); }, threads = (j) => groth16.fullProve(j.input, w7, zkey);
    say('Прогрев…'); await Promise.all(workers.map((w, i) => w.run(jobs[i]))); let many = true; try { await threads(jobs[0]); } catch { many = false; }
    say('Одна нота…'); line('1 нота: STARK', await time(() => workers[0].run({ words: jobs[0].words }))); line('1 нота: Groth16, один поток', await time(() => workers[0].run({ input: jobs[0].input }))); line('1 нота: Groth16, все ядра', many ? await time(() => threads(jobs[0])) : null);
    for (const n of [1, 2, 4]) {
      say(`Оплата, нот: ${n}…`); const part = jobs.slice(0, n), name = `Оплата, ${n} ${n === 1 ? 'нота' : 'ноты'}`;
      line(`${name}, способ А`, many ? await time(() => Promise.all(part.flatMap((j, i) => [threads(j), workers[i].run({ words: j.words })]))) : null);
      line(`${name}, способ Б`, await time(() => Promise.all(part.map((j, i) => workers[i].run(j)))));
      if (n < 4) line(`${name}, способ В`, await time(() => Promise.all(part.flatMap((j, i) => [workers[i].run({ input: j.input }), workers[i + 2].run({ words: j.words })]))));
    }
    workers.forEach((w) => w.terminate()); say('Готово. Скопируйте результат и пришлите его.'); $('copy').hidden = false;
  } catch (e) { say('Ошибка: ' + e.message); rows.push('Ошибка: ' + e.message); $('copy').hidden = false; } finally { $('go').disabled = false; lock?.release(); }
}
const text = () => [`V9, замер доказательств`, `ядер: ${navigator.hardwareConcurrency}, память: ${navigator.deviceMemory ?? '?'} ГБ`, navigator.userAgent, ...rows].join('\n');
$('go').onclick = run; $('copy').onclick = () => { const t = text(); navigator.clipboard.writeText(t).then(() => { $('copy').textContent = 'Скопировано'; }, () => { $('raw').hidden = false; $('raw').value = t; $('raw').select(); }); };
