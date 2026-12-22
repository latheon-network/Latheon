//! The same statements with a recursion-friendly configuration (Poseidon2 Merkle trees and transcript
//! instead of Keccak), for proofs that an aggregating relayer would verify inside its own proof.
//! Measurement only in stage 1: nothing verifies these on chain.
use crate::{Ch, F, LatheonAir, Params, Statement, Witness};
use p3_challenger::DuplexChallenger;
use p3_commit::ExtensionMmcs;
use p3_dft::Radix2DitParallel;
use p3_field::Field;
use p3_fri::{FriParameters, HidingFriPcs};
use p3_koala_bear::{Poseidon2KoalaBear, default_koalabear_poseidon2_16};
use p3_merkle_tree::MerkleTreeHidingMmcs;
use p3_symmetric::{PaddingFreeSponge, TruncatedPermutation};
use p3_uni_stark::{Proof, StarkConfig, prove, verify};
use rand::SeedableRng;
use rand::rngs::StdRng;

type Perm = Poseidon2KoalaBear<16>;
type Hash = PaddingFreeSponge<Perm, 16, 8, 8>;
type Compress = TruncatedPermutation<Perm, 2, 8, 16>;
/// Digests of 8 elements (about 248 bits).
type ValMmcs = MerkleTreeHidingMmcs<<F as Field>::Packing, <F as Field>::Packing, Hash, Compress, StdRng, 2, 8, 5>;
type ChMmcs = ExtensionMmcs<F, Ch, ValMmcs>;
type Pcs = HidingFriPcs<F, Radix2DitParallel<F>, ValMmcs, ChMmcs, StdRng>;
pub type InnerConfig = StarkConfig<Pcs, Ch, DuplexChallenger<F, Perm, 16, 8>>;

pub fn config(statement: Statement, p: Params, seed: [u8; 32]) -> InnerConfig {
    let perm = default_koalabear_poseidon2_16();
    let mut rng = StdRng::from_seed(seed);
    let mmcs = ValMmcs::new(Hash::new(perm.clone()), Compress::new(perm.clone()), p.cap, StdRng::from_rng(&mut rng));
    let fri = FriParameters {
        log_blowup: p.log_blowup,
        log_final_poly_len: p.log_final,
        max_log_arity: p.log_arity,
        num_queries: p.queries,
        batch_proof_of_work_bits: p.batch_pow,
        commit_proof_of_work_bits: p.commit_pow,
        query_proof_of_work_bits: p.query_pow,
        mmcs: ChMmcs::new(mmcs.clone()),
    };
    let pcs = Pcs::new::<Ch>(Radix2DitParallel::default(), mmcs, fri, 5, StdRng::from_rng(&mut rng));
    let mut ch = DuplexChallenger::new(perm);
    for &b in statement.label() {
        p3_challenger::CanObserve::observe(&mut ch, <F as p3_field::PrimeCharacteristicRing>::from_u8(b));
    }
    InnerConfig::new(pcs, ch)
}

pub fn prove_bytes(p: Params, w: &Witness, seed: [u8; 32]) -> Vec<u8> {
    let s = w.statement();
    let proof = prove(&config(s, p, seed), &LatheonAir::new(s), w.trace(), &w.public()).expect("prove");
    bincode::serialize(&proof).unwrap()
}

pub fn verify_bytes(s: Statement, p: Params, proof: &[u8], public: &[F]) -> bool {
    let Ok(proof) = bincode::deserialize::<Proof<InnerConfig>>(proof) else { return false };
    verify(&config(s, p, [0; 32]), &LatheonAir::new(s), &proof, public).is_ok()
}
