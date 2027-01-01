'use strict';
const { SigningKey, computeAddress, recoverAddress, hexlify, sha256 } = require('ethers');
module.exports = { ethers: { SigningKey, computeAddress, recoverAddress, hexlify, sha256 } };
