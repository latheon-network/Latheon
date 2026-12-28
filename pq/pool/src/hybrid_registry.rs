//! The registry of the hybrid generation (V9, `docs/pq-release-design.md` §3.3): the post-quantum verifier, the
//! classic (Groth16, BN254) verifier and the mode every hybrid pool asks on each withdrawal.
//!
//! Modes: BOTH (each withdrawal needs both proofs; theft needs both systems broken), PQ (only the STARK proof),
//! CLASSIC (only the Groth16 proof). Switching the mode is the way back to the old proof if one system fails.
//!
//! Every change is three steps: the admin (meant to be a multisig) proposes it; after `delay` (7 to 14 days)
//! anyone can execute it, within GRACE_PERIOD; the admin can cancel it before. Each of the three settings has
//! its own pending proposal, so a verifier and a mode can be changed together. There is no pause, no way to set
//! no verifier or no mode, and no way to change admin or delay: they are written by the deployment transaction.
//! While a proposal waits, the current settings keep working, so whoever distrusts the change can leave first.
//!
//! One way only between the single modes. A withdrawal in mode PQ records only the note's post-quantum
//! nullifier, and one in mode CLASSIC only its classic nullifier; nothing on chain links the two parts of a note
//! (the proofs hide which note it is). So a note spent in one single mode could be paid again in the other. Once
//! the registry has been in mode PQ it never enters mode CLASSIC, and the other way round; mode BOTH, which
//! checks both nullifiers, stays allowed from either. (Found by the local Nitro run of 28 December 2026.)
use crate::abi::*;
use crate::host::{Address, Host, Word};
use alloc::vec::Vec;

pub const MIN_DELAY: u64 = 7 * 24 * 3600;
pub const MAX_DELAY: u64 = 14 * 24 * 3600;
pub const GRACE_PERIOD: u64 = 14 * 24 * 3600;

pub const MODE_BOTH: u8 = 1;
pub const MODE_PQ: u8 = 2;
pub const MODE_CLASSIC: u8 = 3;

/// What a proposal changes.
pub const KIND_PQ_VERIFIER: u8 = 1;
pub const KIND_CLASSIC_VERIFIER: u8 = 2;
pub const KIND_MODE: u8 = 3;
/// The fast path's bonds (`docs/pq-fast-path-spec.md` §7), shared by every pool of this registry: challenge over
/// an invalid proof (C), stake per pending claim (B), challenge over a missing proof (M). After every change
/// M <= C < B must hold. A pool keeps the bonds a batch or a challenge started with.
pub const KIND_BOND_C: u8 = 4;
pub const KIND_BOND_B: u8 = 5;
pub const KIND_BOND_M: u8 = 6;

// Storage. Slots 0-4 and 36-38 are written by the deployment transaction. Kinds 1-3 keep their current value in
// slot k - 1, kinds 4-6 in slot 32 + k; every kind keeps its pending proposal in slots 8 + 2k (value) and 9 + 2k
// (time it may be executed).
pub const SLOT_PQ_VERIFIER: u64 = 0;
pub const SLOT_CLASSIC_VERIFIER: u64 = 1;
pub const SLOT_MODE: u64 = 2;
pub const SLOT_ADMIN: u64 = 3;
pub const SLOT_DELAY: u64 = 4;
/// Single modes this registry has been in: bit 1 PQ, bit 2 CLASSIC (with the current mode added on reading).
pub const SLOT_SINGLE_MODES_USED: u64 = 5;
pub const USED_PQ: u64 = 1;
pub const USED_CLASSIC: u64 = 2;
pub const SLOT_BOND_C: u64 = 36;
pub const SLOT_BOND_B: u64 = 37;
pub const SLOT_BOND_M: u64 = 38;

fn value_slot(kind: u8) -> u64 {
    if kind <= KIND_MODE { kind as u64 - 1 } else { 32 + kind as u64 }
}

fn bond<H: Host>(h: &mut H, s: u64) -> u128 {
    let w = h.load(&slot(s));
    u128::from_be_bytes(take(&w, 16))
}

pub mod sel {
    pub const VERIFIERS: [u8; 4] = [0x26, 0x77, 0x97, 0x76]; // verifiers() returns (address pq, address classic, uint8 mode)
    pub const ADMIN: [u8; 4] = [0xf8, 0x51, 0xa4, 0x40]; // admin()
    pub const DELAY: [u8; 4] = [0x6a, 0x42, 0xb8, 0xf8]; // delay()
    pub const PENDING: [u8; 4] = [0x98, 0xed, 0x53, 0x40]; // pending(uint8) returns (uint256 value, uint256 eta)
    pub const PROPOSE: [u8; 4] = [0xb9, 0x21, 0x9a, 0x54]; // propose(uint8,uint256)
    pub const EXECUTE: [u8; 4] = [0xfa, 0x64, 0x6c, 0x0f]; // execute(uint8)
    pub const CANCEL: [u8; 4] = [0x1e, 0xa2, 0x00, 0x83]; // cancel(uint8)
    pub const SINGLE_MODES_USED: [u8; 4] = [0x89, 0x71, 0x55, 0x04]; // singleModesUsed() returns (uint8 bits)
    pub const BONDS: [u8; 4] = [0x13, 0x5c, 0x40, 0x4e]; // bonds() returns (uint256 c, uint256 b, uint256 m)
}

pub const EVENT_PROPOSED: &[u8] = b"Proposed(uint8,uint256,uint256)";
pub const EVENT_CHANGED: &[u8] = b"Changed(uint8,uint256,uint256)";
pub const EVENT_CANCELLED: &[u8] = b"Cancelled(uint8,uint256)";

type R = Result<Vec<u8>, Vec<u8>>;

fn slot(n: u64) -> Word {
    word_u64(n)
}

fn load_u64<H: Host>(h: &mut H, n: u64) -> u64 {
    let w = h.load(&slot(n));
    // A value that does not fit in 64 bits reads as u64::MAX (outside every bound).
    if w.iter().take(24).any(|&b| b != 0) {
        u64::MAX
    } else {
        u64::from_be_bytes(take(&w, 24))
    }
}

fn load_address<H: Host>(h: &mut H, n: u64) -> Address {
    take(&h.load(&slot(n)), 12)
}

fn require(ok: bool, msg: &str) -> Result<(), Vec<u8>> {
    if ok { Ok(()) } else { Err(error(msg)) }
}

fn only_admin<H: Host>(h: &mut H) -> Result<(), Vec<u8>> {
    let admin = load_address(h, SLOT_ADMIN);
    require(admin != [0; 20] && h.sender() == admin, "Not the admin")
}

fn kind_of(a: &Args) -> Result<u8, Vec<u8>> {
    match a.u32(0) {
        Some(k) if (KIND_PQ_VERIFIER as u32..=KIND_BOND_M as u32).contains(&k) => Ok(k as u8),
        _ => Err(error("Unknown setting")),
    }
}

fn bit(mode: u64) -> u64 {
    match mode {
        m if m == MODE_PQ as u64 => USED_PQ,
        m if m == MODE_CLASSIC as u64 => USED_CLASSIC,
        _ => 0,
    }
}

/// The single modes this registry has been in, the current one included.
fn single_modes_used<H: Host>(h: &mut H) -> u64 {
    (load_u64(h, SLOT_SINGLE_MODES_USED) & (USED_PQ | USED_CLASSIC)) | bit(load_u64(h, SLOT_MODE))
}

/// Mode PQ after CLASSIC, or CLASSIC after PQ, would let a note be paid twice.
fn mode_allowed<H: Host>(h: &mut H, mode: u64) -> Result<(), Vec<u8>> {
    let used = single_modes_used(h);
    let other = match mode {
        m if m == MODE_PQ as u64 => USED_CLASSIC,
        m if m == MODE_CLASSIC as u64 => USED_PQ,
        _ => 0,
    };
    require(used & other == 0, "Not after the other single mode")
}

fn pending_slots(kind: u8) -> (u64, u64) {
    (8 + 2 * kind as u64, 9 + 2 * kind as u64)
}

pub fn run<H: Host>(h: &mut H, input: &[u8]) -> R {
    require(input.len() >= 4, "Unknown function")?;
    let s: [u8; 4] = take(input, 0);
    let a = Args {
        data: input.get(4..).unwrap_or(&[]),
    };
    require(h.value() == [0; 32], "Not payable")?;
    let words = match s {
        sel::PROPOSE => 2,
        sel::PENDING | sel::EXECUTE | sel::CANCEL => 1,
        _ => 0,
    };
    require(a.len_is(words), "Bad calldata")?;
    if matches!(s, sel::PROPOSE | sel::EXECUTE | sel::CANCEL) {
        require(!h.reentrant(), "Reentrant call")?;
    }
    let out = match s {
        sel::VERIFIERS => {
            let mut out = word_address(&load_address(h, SLOT_PQ_VERIFIER)).to_vec();
            out.extend(word_address(&load_address(h, SLOT_CLASSIC_VERIFIER)));
            out.extend(word_u64(load_u64(h, SLOT_MODE)));
            out
        }
        sel::ADMIN => word_address(&load_address(h, SLOT_ADMIN)).to_vec(),
        sel::SINGLE_MODES_USED => word_u64(single_modes_used(h)).to_vec(),
        sel::DELAY => word_u64(load_u64(h, SLOT_DELAY)).to_vec(),
        sel::BONDS => [SLOT_BOND_C, SLOT_BOND_B, SLOT_BOND_M]
            .iter()
            .flat_map(|&s| h.load(&slot(s)))
            .collect(),
        sel::PENDING => {
            let (v, e) = pending_slots(kind_of(&a)?);
            let mut out = h.load(&slot(v)).to_vec();
            out.extend(word_u64(load_u64(h, e)));
            out
        }
        sel::PROPOSE => {
            let kind = kind_of(&a)?;
            let value = a.word(1).ok_or_else(|| error("Bad calldata"))?;
            only_admin(h)?;
            let delay = load_u64(h, SLOT_DELAY);
            require(
                (MIN_DELAY..=MAX_DELAY).contains(&delay),
                "Delay out of bounds",
            )?;
            let current = h.load(&slot(value_slot(kind)));
            require(value != current, "Already the current setting")?;
            if kind == KIND_MODE {
                let m = a
                    .u32(1)
                    .filter(|m| (MODE_BOTH as u32..=MODE_CLASSIC as u32).contains(m));
                require(m.is_some(), "Unknown mode")?;
                mode_allowed(h, m.unwrap_or(0) as u64)?;
            } else if kind >= KIND_BOND_C {
                let fits = value.iter().take(16).all(|&b| b == 0);
                require(fits && value != [0; 32], "Bond out of range")?;
            } else {
                let v = a.address(1).ok_or_else(|| error("Not a contract"))?;
                require(v != [0; 20] && h.has_code(&v), "Not a contract")?;
            }
            let eta = h.timestamp() + delay;
            let (vs, es) = pending_slots(kind);
            h.store(&slot(vs), &value);
            h.store(&slot(es), &word_u64(eta));
            let mut data = word_u64(kind as u64).to_vec();
            data.extend(value);
            data.extend(word_u64(eta));
            let topic = h.keccak(EVENT_PROPOSED);
            h.log(&[topic], &data);
            Vec::new()
        }
        sel::EXECUTE => {
            let kind = kind_of(&a)?;
            let (vs, es) = pending_slots(kind);
            let eta = load_u64(h, es);
            require(eta != 0, "Nothing proposed")?;
            let now = h.timestamp();
            require(now >= eta, "Timelock not over")?;
            require(now <= eta.saturating_add(GRACE_PERIOD), "Proposal expired")?;
            let value = h.load(&slot(vs));
            let old = h.load(&slot(value_slot(kind)));
            if kind >= KIND_BOND_C {
                let v = u128::from_be_bytes(take(&value, 16));
                let c = if kind == KIND_BOND_C { v } else { bond(h, SLOT_BOND_C) };
                let b = if kind == KIND_BOND_B { v } else { bond(h, SLOT_BOND_B) };
                let m = if kind == KIND_BOND_M { v } else { bond(h, SLOT_BOND_M) };
                require(m <= c && c < b, "Bonds must keep M <= C < B")?;
            }
            if kind == KIND_MODE {
                // Checked again: a single mode may have been entered since the proposal.
                let new = u64::from_be_bytes(take(&value, 24));
                mode_allowed(h, new)?;
                let used = single_modes_used(h) | bit(new);
                h.store(&slot(SLOT_SINGLE_MODES_USED), &word_u64(used));
            }
            h.store(&slot(value_slot(kind)), &value);
            h.store(&slot(vs), &[0; 32]);
            h.store(&slot(es), &[0; 32]);
            let mut data = word_u64(kind as u64).to_vec();
            data.extend(old);
            data.extend(value);
            let topic = h.keccak(EVENT_CHANGED);
            h.log(&[topic], &data);
            Vec::new()
        }
        sel::CANCEL => {
            let kind = kind_of(&a)?;
            only_admin(h)?;
            let (vs, es) = pending_slots(kind);
            require(load_u64(h, es) != 0, "Nothing proposed")?;
            let value = h.load(&slot(vs));
            h.store(&slot(vs), &[0; 32]);
            h.store(&slot(es), &[0; 32]);
            let mut data = word_u64(kind as u64).to_vec();
            data.extend(value);
            let topic = h.keccak(EVENT_CANCELLED);
            h.log(&[topic], &data);
            Vec::new()
        }
        _ => return Err(error("Unknown function")),
    };
    h.flush();
    Ok(out)
}
