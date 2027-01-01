// ethers of the repository's test tools, for the other files here.
import { createRequire } from 'node:module';
import path from 'node:path';
export const { ethers } = createRequire(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..', 'test', 'native-v8', 'x.js'))('ethers');
