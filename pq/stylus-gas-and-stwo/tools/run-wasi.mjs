// Runs a wasm32-wasip1 bench in Node's V8 (the engine Chrome uses), single-threaded,
// with the given directory pre-opened as "." for output files.
import { readFile } from 'node:fs/promises';
import { WASI } from 'node:wasi';
const [wasmPath, dir, ...args] = process.argv.slice(2);
const wasi = new WASI({ version: 'preview1', args: ['bench', ...args], env: {}, preopens: { '.': dir } });
const mod = await WebAssembly.compile(await readFile(wasmPath));
const inst = await WebAssembly.instantiate(mod, wasi.getImportObject());
wasi.start(inst);
