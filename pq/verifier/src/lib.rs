//! Stand-alone verifier for the post-quantum Latheon statements (stage 1): withdrawal, disclosure, receipt.
//!
//! It checks exactly one configuration, the one `pq/latheon-pq` proves with: Plonky3 0d80373 `uni-stark` over
//! KoalaBear with its degree-5 extension, hiding FRI (log blowup 8, 22 queries, one fold of arity 16, final
//! polynomial of 16 coefficients, grinding 10/10/16 bits), Keccak-256 Merkle trees with 5 salt elements per
//! row, and the transcript of `SerializingChallenger32<HashChallenger<u8, Keccak256, 32>>`.
//! No Plonky3 code: differential tests in `tests/` compare it with Plonky3's verifier.
//!
//! Not reviewed, not audited, not for real funds.
#![no_std]
extern crate alloc;

pub mod air;
pub mod challenger;
pub mod field;
#[rustfmt::skip]
pub mod generated;
mod pcs;
pub mod poseidon2_16;
pub mod proof;

use air::{D, ROWS, Statement};
use challenger::Challenger;
use field::{Ext, Fp, batch_inverse};
use generated::*;
use proof::{CHUNKS, COLS, Proof};

/// Keccak-256. A Stylus contract passes the chain's native implementation.
pub trait Keccak {
    fn hash(&self, data: &[u8]) -> [u8; 32];
}

#[cfg(feature = "native-keccak")]
pub struct NativeKeccak;

#[cfg(feature = "native-keccak")]
impl Keccak for NativeKeccak {
    fn hash(&self, data: &[u8]) -> [u8; 32] {
        use tiny_keccak::Hasher;
        let mut k = tiny_keccak::Keccak::v256();
        let mut out = [0u8; 32];
        k.update(data);
        k.finalize(&mut out);
        out
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    /// The bytes are not a proof of the fixed shape, or a value is not below p.
    Malformed,
    UnknownStatement,
    PublicValues,
    ProofOfWork,
    /// A Merkle path does not lead to the committed root.
    Merkle,
    /// The query openings do not fold to the final polynomial.
    Fri,
    /// The constraints at the out-of-domain point do not match the quotient.
    Constraints,
    /// The out-of-domain point fell on a domain (negligible for honest proofs).
    Degenerate,
}

pub const LOG_TRACE: usize = 7; // 128 rows
pub const LOG_BLOWUP: usize = 8;
pub const LOG_HEIGHT: usize = LOG_TRACE + 1 + LOG_BLOWUP; // committed height: zk doubles the trace
pub const BATCH_POW: usize = 10;
pub const COMMIT_POW: usize = 10;
pub const QUERY_POW: usize = 16;

/// The generator of the subgroup of order 2^log_n.
pub fn two_adic(log_n: usize) -> Fp {
    Fp(TWO_ADIC_24).exp_power_of_2(24 - log_n)
}

/// Public values are canonical u32 below p: `statement.public_len()` of them.
pub fn verify<K: Keccak>(statement: u8, public: &[u32], proof: &[u8], keccak: &K) -> Result<(), Error> {
    let st = Statement::get(statement).ok_or(Error::UnknownStatement)?;
    if public.len() != st.public_len() {
        return Err(Error::PublicValues);
    }
    let pubs: alloc::vec::Vec<Fp> =
        public.iter().map(|&x| Fp::from_canonical(x)).collect::<Option<_>>().ok_or(Error::PublicValues)?;
    let p = Proof::read(proof)?;
    if p.statement != statement {
        return Err(Error::UnknownStatement);
    }

    // uni-stark transcript.
    let mut ch = Challenger::new(st.label, keccak);
    ch.observe_seed(st.seed);
    ch.observe_bytes(&p.trace_root);
    for x in &pubs {
        ch.observe(*x);
    }
    let alpha = ch.sample_ext();
    ch.observe_bytes(&p.quotient_root);
    ch.observe_bytes(&p.random_root);
    let zeta = ch.sample_ext();

    // Points: zeta and its successor in the 128-row domain.
    let g = two_adic(LOG_TRACE);
    let zeta_next = zeta * g;
    let z_h = zeta.exp_power_of_2(LOG_TRACE) - Ext::ONE;
    if z_h.is_zero() {
        return Err(Error::Degenerate);
    }

    pcs::verify(&mut ch, &p, zeta, zeta_next)?;

    // Constraints at zeta.
    // Lagrange basis of the 128-row domain: L_r(z) = Z(z)/128 * g^r / (z - g^r).
    let mut gr = Fp::ONE;
    let mut powers = alloc::vec::Vec::with_capacity(ROWS);
    let mut diffs = alloc::vec::Vec::with_capacity(ROWS + 1);
    for _ in 0..ROWS {
        powers.push(gr);
        diffs.push(zeta - Ext::from_base(gr));
        gr *= g;
    }
    diffs.push(z_h);
    let inv = batch_inverse(&diffs);
    let scale = z_h * Fp::new(ROWS as u32).inverse();
    let lag: alloc::vec::Vec<Ext> = (0..ROWS).map(|r| scale * inv[r] * powers[r]).collect();
    let periodic = st.periodic_at(&lag);
    let g_inv = g.inverse();
    let is_transition = zeta - Ext::from_base(g_inv);
    let folded = st.fold(&p.trace_local, &p.trace_next, &periodic, &pubs, is_transition, alpha);

    // Quotient from its chunks. Chunk i lives on the coset GEN * w^i * <g>, w of order 1024.
    let w = two_adic(LOG_TRACE + 3);
    let shifts: [Fp; CHUNKS] = core::array::from_fn(|i| Fp(GENERATOR) * w.pow(i as u64));
    let van = |shift: Fp, x: Ext| (x * shift.inverse()).exp_power_of_2(LOG_TRACE) - Ext::ONE;
    let mut quotient = Ext::ZERO;
    for i in 0..CHUNKS {
        let mut zp = Ext::ONE;
        let mut den = Fp::ONE;
        for j in 0..CHUNKS {
            if j != i {
                zp *= van(shifts[j], zeta);
                // Z_j(shift_i) is a base-field value.
                den *= (shifts[i] * shifts[j].inverse()).exp_power_of_2(LOG_TRACE) - Fp::ONE;
            }
        }
        let chunk = (0..5).fold(Ext::ZERO, |acc, k| acc + p.quotient[i * 5 + k] * Ext::basis(k));
        quotient += zp * den.inverse() * chunk;
    }
    if folded * inv[ROWS] != quotient {
        return Err(Error::Constraints);
    }
    let _ = (COLS, D);
    Ok(())
}
