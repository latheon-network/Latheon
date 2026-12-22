//! Values that the stage 2 contracts compute and the circuits read, as field elements.
//!
//! A 256-bit value v (Solidity `uint256`, big-endian bytes) becomes nine limbs, least significant first:
//! limb i = (v >> 30i) mod 2^30 for i < 8, limb 8 = v >> 240 (16 bits). Every limb is below p, so the map is
//! injective and nothing is reduced.
use crate::air::{D, Digest, F};
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use tiny_keccak::{Hasher, Keccak};

pub fn keccak256(data: &[u8]) -> [u8; 32] {
    let mut k = Keccak::v256();
    let mut out = [0u8; 32];
    k.update(data);
    k.finalize(&mut out);
    out
}

/// Nine limbs of a big-endian 256-bit value.
pub fn limbs(v: &[u8; 32]) -> Digest {
    let mut x = [0u64; 4]; // little-endian 64-bit words
    for (w, chunk) in x.iter_mut().zip(v.rchunks_exact(8)) {
        *w = u64::from_be_bytes(chunk.try_into().unwrap());
    }
    let bits = |from: usize, len: usize| -> u32 {
        let mut r = 0u64;
        for k in 0..len {
            let b = from + k;
            r |= (x[b / 64] >> (b % 64) & 1) << k;
        }
        r as u32
    };
    core::array::from_fn(|i| F::from_u32(if i < 8 { bits(30 * i, 30) } else { bits(240, 16) }))
}

/// The inverse of `limbs`, or None if some limb is out of range.
pub fn from_limbs(d: &Digest) -> Option<[u8; 32]> {
    let mut x = [0u64; 4];
    for (i, e) in d.iter().enumerate() {
        let (v, len) = (e.as_canonical_u32() as u64, if i < 8 { 30 } else { 16 });
        if v >> len != 0 {
            return None;
        }
        for k in 0..len {
            let b = 30 * i + k;
            x[b / 64] |= (v >> k & 1) << (b % 64);
        }
    }
    let mut out = [0u8; 32];
    for (w, chunk) in x.iter().zip(out.rchunks_exact_mut(8)) {
        chunk.copy_from_slice(&w.to_be_bytes());
    }
    Some(out)
}

fn word_u256(v: u128) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[16..].copy_from_slice(&v.to_be_bytes());
    w
}

fn word_address(a: &[u8; 20]) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(a);
    w
}

/// The pool's context: limbs(keccak256(abi.encode("latheon.pq.ctx", chainId, pool))).
pub fn ctx(chain_id: u64, pool: &[u8; 20]) -> Digest {
    const TAG: &[u8] = b"latheon.pq.ctx";
    let mut e = Vec::with_capacity(160);
    e.extend(word_u256(0x60)); // offset of the string
    e.extend(word_u256(chain_id as u128));
    e.extend(word_address(pool));
    e.extend(word_u256(TAG.len() as u128));
    let mut s = [0u8; 32];
    s[..TAG.len()].copy_from_slice(TAG);
    e.extend(s);
    limbs(&keccak256(&e))
}

/// The withdrawal's extData, as in V8.1 (`ExtDataV8`).
#[derive(Clone, Debug, Default)]
pub struct ExtData {
    pub recipient: [u8; 20],
    pub relayer: [u8; 20],
    /// uint256 in the contract; fees fit in 128 bits here.
    pub fee: u128,
    pub payment_ref: [u8; 32],
    pub dest_chain_id: u64,
}

/// limbs(keccak256(abi.encode(recipient, relayer, fee, paymentRef, destChainId))).
pub fn ext_data_hash(x: &ExtData) -> Digest {
    let mut e = Vec::with_capacity(160);
    e.extend(word_address(&x.recipient));
    e.extend(word_address(&x.relayer));
    e.extend(word_u256(x.fee));
    e.extend(x.payment_ref);
    e.extend(word_u256(x.dest_chain_id as u128));
    limbs(&keccak256(&e))
}

/// A digest as the contracts see it: nine canonical values below p.
pub fn digest_u32(d: &Digest) -> [u32; D] {
    d.map(|e| e.as_canonical_u32())
}

/// None if some value is not below p (a contract must refuse such a digest).
pub fn digest_from_u32(v: &[u32; D]) -> Option<Digest> {
    v.iter().all(|&x| x < F::ORDER_U32).then(|| v.map(F::from_u32))
}

pub fn zero() -> Digest {
    [F::ZERO; D]
}
