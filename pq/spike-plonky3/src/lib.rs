//! Stage 0 measurement, not a product: no review, no audit, parameters not final.
pub mod air;
use air::*;
use p3_air::symbolic::AirLayout;
use p3_challenger::{HashChallenger, SerializingChallenger32};
use p3_commit::ExtensionMmcs;
use p3_dft::Radix2DitParallel;
use p3_field::PrimeCharacteristicRing;
use p3_field::coset::TwoAdicMultiplicativeCoset;
use p3_field::extension::QuinticTrinomialExtensionField;
use p3_fri::{FriParameters, HidingFriPcs};
use p3_keccak::Keccak256Hash;
use p3_merkle_tree::MerkleTreeHidingMmcs;
use p3_symmetric::{CompressionFunctionFromHasher, SerializingHasher};
use p3_uni_stark::{
    ConjecturedSecurity, OpeningShape, Proof, ProvenSecurity, StarkConfig, StarkSecurityParams, prove, verify,
};
use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};

/// Degree-5 extension, about 155 bits: degree 4 (124 bits) is too small for a proven 100-bit target.
pub type Ch = QuinticTrinomialExtensionField<F>;
const CH_BITS: usize = 154;
const CODEWORDS: usize = 5;
type FieldHash = SerializingHasher<Keccak256Hash>;
type Compress = CompressionFunctionFromHasher<Keccak256Hash, 2, 32>;
/// Merkle trees on Keccak-256 (cheap to check on an EVM or Stylus chain), leaves salted with 5 elements.
type ValMmcs = MerkleTreeHidingMmcs<F, u8, FieldHash, Compress, StdRng, 2, 32, 5>;
type ChMmcs = ExtensionMmcs<F, Ch, ValMmcs>;
type Challenger = SerializingChallenger32<F, HashChallenger<u8, Keccak256Hash, 32>>;
type Pcs = HidingFriPcs<F, Radix2DitParallel<F>, ValMmcs, ChMmcs, StdRng>;
pub type Config = StarkConfig<Pcs, Ch, Challenger>;
pub type WProof = Proof<Config>;

#[derive(Clone, Copy, Debug)]
pub struct Params {
    pub log_blowup: usize,
    pub queries: usize,
    pub query_pow: usize,
    pub batch_pow: usize,
    pub commit_pow: usize,
    pub log_final: usize,
    pub log_arity: usize,
    pub cap: usize,
}

pub const DEFAULT: Params = Params {
    log_blowup: 8,
    queries: 22,
    query_pow: 16,
    batch_pow: 10,
    commit_pow: 10,
    log_final: 4,
    log_arity: 4,
    cap: 0,
};

/// `seed` must come from the operating system: whoever knows it can strip the masks from the proof.
pub fn config(p: Params, seed: [u8; 32]) -> Config {
    let mut rng = StdRng::from_seed(seed);
    let mmcs = ValMmcs::new(
        FieldHash::new(Keccak256Hash {}),
        Compress::new(Keccak256Hash {}),
        p.cap,
        StdRng::from_rng(&mut rng),
    );
    let fri = fri(p, ChMmcs::new(mmcs.clone()));
    let pcs = Pcs::new::<Ch>(Radix2DitParallel::default(), mmcs, fri, CODEWORDS, StdRng::from_rng(&mut rng));
    Config::new(pcs, Challenger::from_hasher(b"latheon.pq.spike.withdraw".to_vec(), Keccak256Hash {}))
}

fn fri<M>(p: Params, mmcs: M) -> FriParameters<M> {
    FriParameters {
        log_blowup: p.log_blowup,
        log_final_poly_len: p.log_final,
        max_log_arity: p.log_arity,
        num_queries: p.queries,
        batch_proof_of_work_bits: p.batch_pow,
        commit_proof_of_work_bits: p.commit_pow,
        query_proof_of_work_bits: p.query_pow,
        mmcs,
    }
}

/// (proven bits, conjectured bits) as computed by Plonky3's own calculator, zk padding included.
pub fn security(p: Params) -> (usize, usize) {
    let fri = fri(p, ());
    let air = WithdrawAir::default();
    let s = StarkSecurityParams::from_air::<F, Ch, _>(
        fri.security_regime(),
        &air,
        AirLayout::from_air::<F>(&air),
        TwoAdicMultiplicativeCoset::new(F::ONE, ROWS.trailing_zeros() as usize).unwrap(),
        CH_BITS,
        128,
        2,
        OpeningShape::hiding(CODEWORDS),
        fri.grinding_sites(),
    );
    let bits = ROWS.trailing_zeros() as usize + 1;
    (
        ProvenSecurity::compute(&s, 1 << bits).security_bits(),
        ConjecturedSecurity::compute_from_params(&s, bits).security_bits,
    )
}

pub fn withdraw(p: Params, w: &Witness, seed: [u8; 32]) -> Vec<u8> {
    let proof = prove(&config(p, seed), &WithdrawAir::default(), w.trace(), &w.public()).expect("prove");
    bincode::serialize(&proof).unwrap()
}

pub fn check(p: Params, proof: &[u8], public: &[F]) -> bool {
    let Ok(proof) = bincode::deserialize::<WProof>(proof) else { return false };
    verify(&config(p, [0; 32]), &WithdrawAir::default(), &proof, public).is_ok()
}

pub fn sample_witness(seed: u64) -> Witness {
    let mut r = StdRng::seed_from_u64(seed);
    Witness {
        spend: r.random(),
        view: r.random(),
        path: r.random(),
        index: r.random::<u32>() & ((1 << DEPTH) - 1),
        ctx: r.random(),
        ext: r.random(),
    }
}

/// Plain wasm exports for wasm/measure.mjs: the host writes a 32-byte seed or a proof into `buffer`.
#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    use std::cell::RefCell;

    thread_local!(static BUF: RefCell<Vec<u8>> = RefCell::new(vec![0; 1 << 18]));

    fn params(log_blowup: usize, queries: usize) -> Params {
        Params { log_blowup, queries, ..DEFAULT }
    }
    #[unsafe(no_mangle)]
    pub extern "C" fn buffer() -> *mut u8 {
        BUF.with_borrow_mut(|b| b.as_mut_ptr())
    }
    /// Proves the sample note `note`, leaves the proof in the buffer, returns its length.
    #[cfg(feature = "prover")]
    #[unsafe(no_mangle)]
    pub extern "C" fn prove_note(note: u32, log_blowup: usize, queries: usize) -> usize {
        let seed = BUF.with_borrow(|b| b[..32].try_into().unwrap());
        let proof = withdraw(params(log_blowup, queries), &sample_witness(note as u64), seed);
        BUF.with_borrow_mut(|b| b[..proof.len()].copy_from_slice(&proof));
        proof.len()
    }
    /// Buffer: 36 public values as little-endian u32, then the proof.
    #[unsafe(no_mangle)]
    pub extern "C" fn verify_proof(len: usize, log_blowup: usize, queries: usize) -> u32 {
        BUF.with_borrow(|b| {
            let public: Vec<F> = b[..PUBLIC * 4]
                .chunks_exact(4)
                .map(|c| F::from_u32(u32::from_le_bytes(c.try_into().unwrap())))
                .collect();
            check(params(log_blowup, queries), &b[PUBLIC * 4..][..len], &public) as u32
        })
    }
    #[cfg(feature = "prover")]
    #[unsafe(no_mangle)]
    pub extern "C" fn public_value(note: u32, i: usize) -> u32 {
        use p3_field::PrimeField32;
        sample_witness(note as u64).public()[i].as_canonical_u32()
    }
}
