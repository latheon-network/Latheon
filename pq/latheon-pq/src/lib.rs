//! Post-quantum Latheon statements on Plonky3, stage 1. Not reviewed, not audited, not for real funds.
pub mod air;
pub mod codec;
pub mod encode;
pub mod inner;
pub mod keys;
pub mod sample;
pub mod witness;
#[cfg(target_arch = "wasm32")]
mod wasm;
pub use air::*;
pub use witness::Witness;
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
use rand::SeedableRng;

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
pub fn config(statement: Statement, p: Params, seed: [u8; 32]) -> Config {
    let mut rng = StdRng::from_seed(seed);
    let mmcs = ValMmcs::new(
        FieldHash::new(Keccak256Hash {}),
        Compress::new(Keccak256Hash {}),
        p.cap,
        StdRng::from_rng(&mut rng),
    );
    let fri = fri(p, ChMmcs::new(mmcs.clone()));
    let pcs = Pcs::new::<Ch>(Radix2DitParallel::default(), mmcs, fri, CODEWORDS, StdRng::from_rng(&mut rng));
    Config::new(pcs, Challenger::from_hasher(statement.label().to_vec(), Keccak256Hash {}))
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
pub fn security(statement: Statement, p: Params) -> (usize, usize) {
    let fri = fri(p, ());
    let air = LatheonAir::new(statement);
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

/// Proves `w`. `seed` must come from the operating system: whoever knows it can strip the masks.
pub fn prove_proof(p: Params, w: &Witness, seed: [u8; 32]) -> Proof<Config> {
    let s = w.statement();
    prove(&config(s, p, seed), &LatheonAir::new(s), w.trace(), &w.public()).expect("prove")
}

/// Plonky3's own verifier: the reference that `pq/verifier` is tested against.
pub fn verify_proof(s: Statement, p: Params, proof: &Proof<Config>, public: &[F]) -> bool {
    public.len() == s.public_len() && verify(&config(s, p, [0; 32]), &LatheonAir::new(s), proof, public).is_ok()
}

/// Proves `w` and encodes the proof with bincode (stage 0 format; `codec` has the compact one).
pub fn prove_bytes(p: Params, w: &Witness, seed: [u8; 32]) -> Vec<u8> {
    bincode::serialize(&prove_proof(p, w, seed)).unwrap()
}

pub fn verify_bytes(s: Statement, p: Params, proof: &[u8], public: &[F]) -> bool {
    let Ok(proof) = bincode::deserialize::<WProof>(proof) else { return false };
    verify_proof(s, p, &proof, public)
}
