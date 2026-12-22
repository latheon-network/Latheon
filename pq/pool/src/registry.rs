//! The verifier registry: names the verifier every pool of this generation asks on each withdrawal.
//!
//! Decision of 22 December 2026 (`ROADMAP.md`, "Proving system"): on a mainnet the verifier is replaceable
//! through a multisig with a 7 to 14 day timelock, and withdrawals are never paused. Here:
//!   - `admin` (meant to be a multisig) proposes a new verifier; it takes effect only after `delay`, which must
//!     lie between MIN_DELAY and MAX_DELAY, and anyone can then execute it during GRACE_PERIOD;
//!   - the admin can cancel a proposal before it is executed;
//!   - there is no way to set no verifier, to pause, or to change admin or delay: they are written by the
//!     deployment transaction (`tools/deploy.py`) and no function writes them again. A registry deployed with a
//!     delay outside the bounds can never change its verifier.
//! While a proposal waits, the old verifier keeps working, so whoever distrusts the new one can withdraw first.
use crate::abi::*;
use crate::host::{Address, Host, Word};
use alloc::vec::Vec;

pub const MIN_DELAY: u64 = 7 * 24 * 3600;
pub const MAX_DELAY: u64 = 14 * 24 * 3600;
pub const GRACE_PERIOD: u64 = 14 * 24 * 3600;

pub const SLOT_VERIFIER: u64 = 0;
pub const SLOT_ADMIN: u64 = 1;
pub const SLOT_DELAY: u64 = 2;
const SLOT_PENDING: u64 = 3;
const SLOT_ETA: u64 = 4;

pub mod sel {
    pub const VERIFIER: [u8; 4] = [0x2b, 0x7a, 0xc3, 0xf3]; // verifier()
    pub const ADMIN: [u8; 4] = [0xf8, 0x51, 0xa4, 0x40]; // admin()
    pub const DELAY: [u8; 4] = [0x6a, 0x42, 0xb8, 0xf8]; // delay()
    pub const PENDING: [u8; 4] = [0x56, 0xd1, 0xdf, 0x25]; // pendingVerifier()
    pub const PROPOSE: [u8; 4] = [0x0f, 0x3a, 0x70, 0x81]; // proposeVerifier(address)
    pub const EXECUTE: [u8; 4] = [0x5a, 0xda, 0x34, 0xc6]; // executeVerifier()
    pub const CANCEL: [u8; 4] = [0xf6, 0xc7, 0xe4, 0xef]; // cancelVerifier()
}

pub const EVENT_PROPOSED: &[u8] = b"VerifierProposed(address,uint256)";
pub const EVENT_CHANGED: &[u8] = b"VerifierChanged(address,address)";
pub const EVENT_CANCELLED: &[u8] = b"VerifierProposalCancelled(address)";

type R = Result<Vec<u8>, Vec<u8>>;

fn slot(n: u64) -> Word {
    word_u64(n)
}

fn load_u64<H: Host>(h: &mut H, n: u64) -> u64 {
    let w = h.load(&slot(n));
    // Any value that does not fit in 64 bits reads as u64::MAX (outside every bound).
    if w[..24].iter().any(|&b| b != 0) {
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

pub fn run<H: Host>(h: &mut H, input: &[u8]) -> R {
    require(input.len() >= 4, "Unknown function")?;
    let s: [u8; 4] = take(input, 0);
    let a = Args {
        data: input.get(4..).unwrap_or(&[]),
    };
    require(h.value() == [0; 32], "Not payable")?;
    let words = if s == sel::PROPOSE { 1 } else { 0 };
    require(a.len_is(words), "Bad calldata")?;
    if matches!(s, sel::PROPOSE | sel::EXECUTE | sel::CANCEL) {
        require(!h.reentrant(), "Reentrant call")?;
    }
    let out = match s {
        sel::VERIFIER => word_address(&load_address(h, SLOT_VERIFIER)).to_vec(),
        sel::ADMIN => word_address(&load_address(h, SLOT_ADMIN)).to_vec(),
        sel::DELAY => word_u64(load_u64(h, SLOT_DELAY)).to_vec(),
        sel::PENDING => {
            let mut out = word_address(&load_address(h, SLOT_PENDING)).to_vec();
            out.extend(word_u64(load_u64(h, SLOT_ETA)));
            out
        }
        sel::PROPOSE => {
            let v = a.address(0).ok_or_else(|| error("Bad calldata"))?;
            only_admin(h)?;
            let delay = load_u64(h, SLOT_DELAY);
            require(
                (MIN_DELAY..=MAX_DELAY).contains(&delay),
                "Delay out of bounds",
            )?;
            require(v != [0; 20] && h.has_code(&v), "Not a contract")?;
            require(v != load_address(h, SLOT_VERIFIER), "Already the verifier")?;
            let eta = h.timestamp() + delay;
            h.store(&slot(SLOT_PENDING), &word_address(&v));
            h.store(&slot(SLOT_ETA), &word_u64(eta));
            let topics = [h.keccak(EVENT_PROPOSED), word_address(&v)];
            h.log(&topics, &word_u64(eta));
            Vec::new()
        }
        sel::EXECUTE => {
            let v = load_address(h, SLOT_PENDING);
            require(v != [0; 20], "Nothing proposed")?;
            let eta = load_u64(h, SLOT_ETA);
            let now = h.timestamp();
            require(now >= eta, "Timelock not over")?;
            require(now <= eta.saturating_add(GRACE_PERIOD), "Proposal expired")?;
            let old = load_address(h, SLOT_VERIFIER);
            h.store(&slot(SLOT_VERIFIER), &word_address(&v));
            h.store(&slot(SLOT_PENDING), &[0; 32]);
            h.store(&slot(SLOT_ETA), &[0; 32]);
            let topics = [
                h.keccak(EVENT_CHANGED),
                word_address(&old),
                word_address(&v),
            ];
            h.log(&topics, &[]);
            Vec::new()
        }
        sel::CANCEL => {
            only_admin(h)?;
            let v = load_address(h, SLOT_PENDING);
            require(v != [0; 20], "Nothing proposed")?;
            h.store(&slot(SLOT_PENDING), &[0; 32]);
            h.store(&slot(SLOT_ETA), &[0; 32]);
            let topics = [h.keccak(EVENT_CANCELLED), word_address(&v)];
            h.log(&topics, &[]);
            Vec::new()
        }
        _ => return Err(error("Unknown function")),
    };
    h.flush();
    Ok(out)
}
