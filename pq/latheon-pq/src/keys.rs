//! Wallet side: the keys of note number `index` of a master key. Not part of any statement and not checked on
//! chain; the circuits see only the resulting spendKey and viewKey, exactly as for a note made at random.
//!
//!   input(chainId, index, role) = limbs(keccak256(abi.encode("latheon.pq.note", chainId, index, role)))
//!   spendKey = H(TAG_KEY, master, input(chainId, index, 1))
//!   viewKey  = H(TAG_KEY, master, input(chainId, index, 2))
//!
//! TAG_KEY sits in the same input slot as the statements' tags (1-5), so these hashes cannot be read as any
//! hash a statement makes. The master key is 9 random field elements (about 279 bits): finding it from a note's
//! keys means inverting the hash. The same master key gives unrelated notes on another chain.
use crate::air::{D, Digest, hash};
use crate::encode::{keccak256, limbs};

pub const TAG_KEY: u32 = 6;
pub const ROLE_SPEND: u8 = 1;
pub const ROLE_VIEW: u8 = 2;

fn word(v: u128) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[16..].copy_from_slice(&v.to_be_bytes());
    w
}

/// limbs(keccak256(abi.encode("latheon.pq.note", chainId, index, role))).
pub fn key_input(chain_id: u64, index: u32, role: u8) -> Digest {
    const TAG: &[u8] = b"latheon.pq.note";
    let mut e = Vec::with_capacity(192);
    e.extend(word(0x80)); // offset of the string
    e.extend(word(chain_id as u128));
    e.extend(word(index as u128));
    e.extend(word(role as u128));
    e.extend(word(TAG.len() as u128));
    let mut s = [0u8; 32];
    s[..TAG.len()].copy_from_slice(TAG);
    e.extend(s);
    limbs(&keccak256(&e))
}

/// (spendKey, viewKey) of note `index` of `master` on chain `chain_id`.
pub fn note_keys(master: &Digest, chain_id: u64, index: u32) -> (Digest, Digest) {
    (
        hash(TAG_KEY, master, &key_input(chain_id, index, ROLE_SPEND)),
        hash(TAG_KEY, master, &key_input(chain_id, index, ROLE_VIEW)),
    )
}

const _: () = assert!(D == 9);
