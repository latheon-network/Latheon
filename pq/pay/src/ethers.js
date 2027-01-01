'use strict';
const { SigningKey, computeAddress, recoverAddress, hexlify, sha256, getAddress } = require('ethers');
module.exports = { ethers: { SigningKey, computeAddress, recoverAddress, hexlify, sha256, getAddress } };
