//! Latheon PQ stage 0, Plonky3 probe.
//!
//! One withdraw statement shaped like V8.1 `withdraw_v7`, rebuilt for a hash-based STARK:
//!   leaf      = P24(TAG_COMMIT, spendKey[8], viewKey[8], 0..)[0..8]
//!   node      = P24(left[8], right[8], 0..)[0..8]          (20 levels)
//!   nullifier = P24(TAG_NULL, spendKey[8], viewKey[8], ctx[7])[0..8]
//! Public values: root[8], nullifier[8], ctx[7], extDataHash[8].
//! extDataHash enters no constraint: uni-stark absorbs every public value into the
//! Fiat-Shamir transcript, so changing it invalidates the proof (checked in tests).
//!
//! P24 is Poseidon2 over KoalaBear (p = 2^31 - 2^24 + 1), width 24, x^3 S-box,
//! 8 full + 23 partial rounds, Plonky3's standard round constants.
//! The proof is zero-knowledge (HidingFriPcs + salted Keccak Merkle commitments).
//!
//! Prototype only: not reviewed, not audited, not for real funds.

#![allow(clippy::needless_range_loop)]

extern crate alloc;

use alloc::borrow::Cow;
use alloc::vec;
use alloc::vec::Vec;
use core::borrow::Borrow;

use p3_air::{Air, AirBuilder, BaseAir, WindowAccess};
use p3_challenger::{HashChallenger, SerializingChallenger32};
use p3_commit::ExtensionMmcs;
use p3_field::extension::BinomialExtensionField;
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use p3_fri::{FriParameters, HidingFriPcs};
use p3_keccak::{Keccak256Hash, KeccakF};
use p3_koala_bear::{
    GenericPoseidon2LinearLayersKoalaBear, KOALABEAR_POSEIDON2_RC_24_EXTERNAL_FINAL,
    KOALABEAR_POSEIDON2_RC_24_EXTERNAL_INITIAL, KOALABEAR_POSEIDON2_RC_24_INTERNAL, KoalaBear,
    default_koalabear_poseidon2_24,
};
use p3_matrix::dense::RowMajorMatrix;
use p3_merkle_tree::MerkleTreeHidingMmcs;
use p3_poseidon2::ExternalLayerConstants;
use p3_poseidon2_air::{Poseidon2Air, Poseidon2Cols, RoundConstants, generate_trace_rows, num_cols};
use p3_symmetric::{CompressionFunctionFromHasher, PaddingFreeSponge, Permutation, SerializingHasher};
use p3_uni_stark::{StarkConfig, SubAirBuilder};
use rand::SeedableRng;
use rand::rngs::StdRng;

pub type Val = KoalaBear;
pub type Challenge = BinomialExtensionField<Val, 4>;

pub const WIDTH: usize = 24;
pub const SBOX_DEGREE: u64 = 3;
pub const SBOX_REGISTERS: usize = 0;
pub const HALF_FULL_ROUNDS: usize = 4;
pub const PARTIAL_ROUNDS: usize = 23;
pub const DEPTH: usize = 20;
pub const MIN_ROWS: usize = 32;
pub const KEY: usize = 8; // field elements per key, ~248 bits
pub const OUT: usize = 8; // field elements per digest, ~248 bits
pub const CTX: usize = 7;
pub const EXT: usize = 8;

pub const TAG_COMMIT: u32 = 0x4c43_4d01 % 0x7f00_0001; // "LCM\x01"
pub const TAG_NULL: u32 = 0x4c4e_4c01 % 0x7f00_0001; // "LNL\x01"

pub const NP: usize = num_cols::<WIDTH, SBOX_DEGREE, SBOX_REGISTERS, HALF_FULL_ROUNDS, PARTIAL_ROUNDS>();
// Extra columns after the permutation columns.
pub const C_BIT: usize = NP;
pub const C_SIB: usize = NP + 1;
pub const C_SK: usize = C_SIB + OUT;
pub const C_VK: usize = C_SK + KEY;
pub const TOTAL_COLS: usize = C_VK + KEY;

// Public value layout.
pub const PV_ROOT: usize = 0;
pub const PV_NULL: usize = PV_ROOT + OUT;
pub const PV_CTX: usize = PV_NULL + OUT;
pub const PV_EXT: usize = PV_CTX + CTX;
pub const NUM_PV: usize = PV_EXT + EXT;

// Periodic selectors (period = ROWS).
const S_LEAF: usize = 0; // row 0
const S_LINK: usize = 1; // rows 0..=19: next row hashes this row's output with its sibling
const S_MERKLE: usize = 2; // rows 1..=20
const S_ROOT: usize = 3; // row 20
const S_NULL: usize = 4; // row 21
const NUM_SEL: usize = 5;

type Perm24Air = Poseidon2Air<
    Val,
    GenericPoseidon2LinearLayersKoalaBear,
    WIDTH,
    SBOX_DEGREE,
    SBOX_REGISTERS,
    HALF_FULL_ROUNDS,
    PARTIAL_ROUNDS,
>;
type PermCols<T> = Poseidon2Cols<T, WIDTH, SBOX_DEGREE, SBOX_REGISTERS, HALF_FULL_ROUNDS, PARTIAL_ROUNDS>;

pub fn round_constants() -> RoundConstants<Val, WIDTH, HALF_FULL_ROUNDS, PARTIAL_ROUNDS> {
    let ext = ExternalLayerConstants::new(
        KOALABEAR_POSEIDON2_RC_24_EXTERNAL_INITIAL.to_vec(),
        KOALABEAR_POSEIDON2_RC_24_EXTERNAL_FINAL.to_vec(),
    );
    RoundConstants::try_from_layers(&ext, &KOALABEAR_POSEIDON2_RC_24_INTERNAL).expect("constants")
}

pub struct WithdrawAir {
    perm: Perm24Air,
    selectors: Vec<Vec<Val>>,
}

/// Trace height. Plonky3's hiding PCS needs N >= 2 * (queries + 4 * 2 opening points),
/// so ZK, not the statement, sets the height here (the statement itself fits in 32 rows).
pub fn rows_for(p: &Params) -> usize {
    (2 * (p.num_queries + 4 * 2)).next_power_of_two().max(MIN_ROWS)
}

impl WithdrawAir {
    pub fn new(rows: usize) -> Self {
        let mut selectors = vec![Val::zero_vec(rows); NUM_SEL];
        selectors[S_LEAF][0] = Val::ONE;
        for r in 0..DEPTH {
            selectors[S_LINK][r] = Val::ONE;
        }
        for r in 1..=DEPTH {
            selectors[S_MERKLE][r] = Val::ONE;
        }
        selectors[S_ROOT][DEPTH] = Val::ONE;
        selectors[S_NULL][DEPTH + 1] = Val::ONE;
        Self { perm: Perm24Air::new(round_constants()), selectors }
    }
}

impl BaseAir<Val> for WithdrawAir {
    fn width(&self) -> usize {
        TOTAL_COLS
    }
    fn num_public_values(&self) -> usize {
        NUM_PV
    }
    fn num_periodic_columns(&self) -> usize {
        NUM_SEL
    }
    fn periodic_columns(&self) -> Cow<'_, [Vec<Val>]> {
        Cow::Borrowed(&self.selectors)
    }
    fn max_constraint_degree(&self) -> Option<usize> {
        Some(3)
    }
}

fn out_of<T: Copy>(p: &PermCols<T>) -> [T; OUT] {
    core::array::from_fn(|i| p.ending_full_rounds[HALF_FULL_ROUNDS - 1].post[i])
}

impl<AB: AirBuilder<F = Val>> Air<AB> for WithdrawAir {
    fn eval(&self, builder: &mut AB) {
        // 1. Every row is one Poseidon2 permutation.
        {
            let mut sub = SubAirBuilder::<AB, Perm24Air, AB::Var>::new(builder, 0..NP);
            self.perm.eval(&mut sub);
        }

        let main = builder.main();
        let local = main.current_slice();
        let next = main.next_slice();
        let lp: &PermCols<AB::Var> = local[..NP].borrow();
        let np: &PermCols<AB::Var> = next[..NP].borrow();
        let sel: Vec<AB::Expr> = builder.periodic_values().iter().map(|&v| v.into()).collect();
        let pv: Vec<AB::Expr> = builder.public_values().iter().map(|&v| v.into()).collect();

        let out = out_of(lp);
        let bit: AB::Expr = local[C_BIT].into();
        let nbit: AB::Expr = next[C_BIT].into();

        // 2. Keys are the same on every row.
        {
            let mut t = builder.when_transition();
            for i in 0..2 * KEY {
                t.assert_eq(next[C_SK + i], local[C_SK + i]);
            }
        }

        // 3. Leaf row: input = (TAG_COMMIT, sk, vk, 0..).
        let s = sel[S_LEAF].clone();
        builder.assert_zero(s.clone() * (lp.inputs[0].into() - AB::Expr::from_u32(TAG_COMMIT)));
        for i in 0..2 * KEY {
            builder.assert_zero(s.clone() * (lp.inputs[1 + i].into() - local[C_SK + i].into()));
        }
        for i in 1 + 2 * KEY..WIDTH {
            builder.assert_zero(s.clone() * lp.inputs[i].into());
        }

        // 4. Merkle rows: boolean direction bit, zero padding of the node input.
        let s = sel[S_MERKLE].clone();
        builder.assert_zero(s.clone() * bit.clone() * (bit.clone() - AB::Expr::ONE));
        for i in 2 * OUT..WIDTH {
            builder.assert_zero(s.clone() * lp.inputs[i].into());
        }

        // 5. Link: next input = bit ? (sib, out) : (out, sib).
        let s = sel[S_LINK].clone();
        for i in 0..OUT {
            let o: AB::Expr = out[i].into();
            let sib: AB::Expr = next[C_SIB + i].into();
            let left = o.clone() + nbit.clone() * (sib.clone() - o.clone());
            let right = sib.clone() + nbit.clone() * (o - sib);
            builder.assert_zero(s.clone() * (np.inputs[i].into() - left));
            builder.assert_zero(s.clone() * (np.inputs[OUT + i].into() - right));
        }

        // 6. Root row.
        let s = sel[S_ROOT].clone();
        for i in 0..OUT {
            builder.assert_zero(s.clone() * (out[i].into() - pv[PV_ROOT + i].clone()));
        }

        // 7. Nullifier row: input = (TAG_NULL, sk, vk, ctx), output = public nullifier.
        let s = sel[S_NULL].clone();
        builder.assert_zero(s.clone() * (lp.inputs[0].into() - AB::Expr::from_u32(TAG_NULL)));
        for i in 0..2 * KEY {
            builder.assert_zero(s.clone() * (lp.inputs[1 + i].into() - local[C_SK + i].into()));
        }
        for i in 0..CTX {
            builder.assert_zero(s.clone() * (lp.inputs[1 + 2 * KEY + i].into() - pv[PV_CTX + i].clone()));
        }
        for i in 0..OUT {
            builder.assert_zero(s.clone() * (out[i].into() - pv[PV_NULL + i].clone()));
        }
    }
}

// ---------------------------------------------------------------------------
// Native hashing and witness.

pub fn p24(input: [Val; WIDTH]) -> [Val; OUT] {
    let perm = default_koalabear_poseidon2_24();
    let mut s = input;
    perm.permute_mut(&mut s);
    core::array::from_fn(|i| s[i])
}

pub fn leaf(sk: &[Val; KEY], vk: &[Val; KEY]) -> [Val; OUT] {
    let mut x = [Val::ZERO; WIDTH];
    x[0] = Val::from_u32(TAG_COMMIT);
    x[1..1 + KEY].copy_from_slice(sk);
    x[1 + KEY..1 + 2 * KEY].copy_from_slice(vk);
    p24(x)
}

pub fn node(l: &[Val; OUT], r: &[Val; OUT]) -> [Val; OUT] {
    let mut x = [Val::ZERO; WIDTH];
    x[..OUT].copy_from_slice(l);
    x[OUT..2 * OUT].copy_from_slice(r);
    p24(x)
}

pub fn nullifier(sk: &[Val; KEY], vk: &[Val; KEY], ctx: &[Val; CTX]) -> [Val; OUT] {
    let mut x = [Val::ZERO; WIDTH];
    x[0] = Val::from_u32(TAG_NULL);
    x[1..1 + KEY].copy_from_slice(sk);
    x[1 + KEY..1 + 2 * KEY].copy_from_slice(vk);
    x[1 + 2 * KEY..].copy_from_slice(ctx);
    p24(x)
}

pub struct Witness {
    pub sk: [Val; KEY],
    pub vk: [Val; KEY],
    pub path: [[Val; OUT]; DEPTH],
    pub bits: [bool; DEPTH],
    pub ctx: [Val; CTX],
    pub ext: [Val; EXT],
}

impl Witness {
    /// Deterministic sample witness (a random-looking path, as in a sparse tree).
    pub fn sample(seed: u64) -> Self {
        let mut rng = StdRng::seed_from_u64(seed);
        use rand::RngExt;
        let mut f = || Val::from_u32(rng.random_range(0..0x7f00_0001u32));
        let sk = core::array::from_fn(|_| f());
        let vk = core::array::from_fn(|_| f());
        let path = core::array::from_fn(|_| core::array::from_fn(|_| f()));
        let bits = core::array::from_fn(|i| (seed >> (i % 64)) & 1 == 1 || i % 3 == 0);
        let ctx = core::array::from_fn(|_| f());
        let ext = core::array::from_fn(|_| f());
        Self { sk, vk, path, bits, ctx, ext }
    }

    pub fn public_values(&self) -> Vec<Val> {
        let mut cur = leaf(&self.sk, &self.vk);
        for i in 0..DEPTH {
            cur = if self.bits[i] { node(&self.path[i], &cur) } else { node(&cur, &self.path[i]) };
        }
        let mut pv = Vec::with_capacity(NUM_PV);
        pv.extend_from_slice(&cur);
        pv.extend_from_slice(&nullifier(&self.sk, &self.vk, &self.ctx));
        pv.extend_from_slice(&self.ctx);
        pv.extend_from_slice(&self.ext);
        pv
    }

    pub fn trace(&self, rows: usize, extra_capacity_bits: usize) -> RowMajorMatrix<Val> {
        let mut inputs = vec![[Val::ZERO; WIDTH]; rows];
        let mut x = [Val::ZERO; WIDTH];
        x[0] = Val::from_u32(TAG_COMMIT);
        x[1..1 + KEY].copy_from_slice(&self.sk);
        x[1 + KEY..1 + 2 * KEY].copy_from_slice(&self.vk);
        inputs[0] = x;
        let mut cur = p24(x);
        for i in 0..DEPTH {
            let mut y = [Val::ZERO; WIDTH];
            let (l, r) = if self.bits[i] { (self.path[i], cur) } else { (cur, self.path[i]) };
            y[..OUT].copy_from_slice(&l);
            y[OUT..2 * OUT].copy_from_slice(&r);
            inputs[1 + i] = y;
            cur = p24(y);
        }
        let mut z = [Val::ZERO; WIDTH];
        z[0] = Val::from_u32(TAG_NULL);
        z[1..1 + KEY].copy_from_slice(&self.sk);
        z[1 + KEY..1 + 2 * KEY].copy_from_slice(&self.vk);
        z[1 + 2 * KEY..].copy_from_slice(&self.ctx);
        inputs[DEPTH + 1] = z;

        let perm_trace = generate_trace_rows::<
            Val,
            GenericPoseidon2LinearLayersKoalaBear,
            WIDTH,
            SBOX_DEGREE,
            SBOX_REGISTERS,
            HALF_FULL_ROUNDS,
            PARTIAL_ROUNDS,
        >(inputs, &round_constants(), 0);

        let mut values = Vec::with_capacity((rows * TOTAL_COLS) << extra_capacity_bits);
        for r in 0..rows {
            values.extend_from_slice(&perm_trace.values[r * NP..(r + 1) * NP]);
            let merkle = (1..=DEPTH).contains(&r);
            values.push(if merkle && self.bits[r - 1] { Val::ONE } else { Val::ZERO });
            if merkle {
                values.extend_from_slice(&self.path[r - 1]);
            } else {
                values.extend_from_slice(&[Val::ZERO; OUT]);
            }
            values.extend_from_slice(&self.sk);
            values.extend_from_slice(&self.vk);
        }
        RowMajorMatrix::new(values, TOTAL_COLS)
    }
}

// ---------------------------------------------------------------------------
// STARK configuration: Keccak-256 Merkle commitments (cheap on EVM / Stylus), salted for ZK.

type ByteHash = Keccak256Hash;
type U64Hash = PaddingFreeSponge<KeccakF, 25, 17, 4>;
type FieldHash = SerializingHasher<U64Hash>;
type MyCompress = CompressionFunctionFromHasher<U64Hash, 2, 4>;
pub type ValMmcs = MerkleTreeHidingMmcs<
    [Val; p3_keccak::VECTOR_LEN],
    [u64; p3_keccak::VECTOR_LEN],
    FieldHash,
    MyCompress,
    StdRng,
    2,
    4,
    4,
>;
pub type ChallengeMmcs = ExtensionMmcs<Val, Challenge, ValMmcs>;
pub type Challenger = SerializingChallenger32<Val, HashChallenger<u8, ByteHash, 32>>;
pub type Dft = p3_dft::Radix2DitParallel<Val>;
pub type Pcs = HidingFriPcs<Val, Dft, ValMmcs, ChallengeMmcs, StdRng>;
pub type Config = StarkConfig<Pcs, Challenge, Challenger>;
pub type Proof = p3_uni_stark::Proof<Config>;

#[derive(Clone, Copy, Debug)]
pub struct Params {
    pub name: &'static str,
    pub log_blowup: usize,
    pub num_queries: usize,
    pub query_pow_bits: usize,
    pub commit_pow_bits: usize,
    pub max_log_arity: usize,
    pub log_final_poly_len: usize,
}

/// Parameter sets, each aiming at >= 100 conjectured bits (log_blowup * queries + pow).
pub const PARAM_SETS: &[Params] = &[
    Params { name: "b1-q84", log_blowup: 1, num_queries: 84, query_pow_bits: 20, commit_pow_bits: 0, max_log_arity: 1, log_final_poly_len: 0 },
    Params { name: "b2-q42", log_blowup: 2, num_queries: 42, query_pow_bits: 20, commit_pow_bits: 0, max_log_arity: 1, log_final_poly_len: 0 },
    Params { name: "b3-q28", log_blowup: 3, num_queries: 28, query_pow_bits: 20, commit_pow_bits: 0, max_log_arity: 1, log_final_poly_len: 0 },
    Params { name: "b4-q21", log_blowup: 4, num_queries: 21, query_pow_bits: 20, commit_pow_bits: 0, max_log_arity: 1, log_final_poly_len: 0 },
    Params { name: "b4-q21-a3", log_blowup: 4, num_queries: 21, query_pow_bits: 20, commit_pow_bits: 0, max_log_arity: 3, log_final_poly_len: 2 },
    Params { name: "b5-q17-a3", log_blowup: 5, num_queries: 17, query_pow_bits: 20, commit_pow_bits: 0, max_log_arity: 3, log_final_poly_len: 2 },
];

/// `seed` feeds the ZK salts and masking. A real prover must seed from the OS RNG.
pub fn config(p: &Params, seed: u64) -> Config {
    let u64_hash = U64Hash::new(KeccakF {});
    let field_hash = FieldHash::new(u64_hash);
    let compress = MyCompress::new(u64_hash);
    let val_mmcs = ValMmcs::new(field_hash, compress, 0, StdRng::seed_from_u64(seed));
    let challenge_mmcs = ChallengeMmcs::new(val_mmcs.clone());
    let fri = FriParameters {
        log_blowup: p.log_blowup,
        log_final_poly_len: p.log_final_poly_len,
        max_log_arity: p.max_log_arity,
        num_queries: p.num_queries,
        batch_proof_of_work_bits: 0,
        commit_proof_of_work_bits: p.commit_pow_bits,
        query_proof_of_work_bits: p.query_pow_bits,
        mmcs: challenge_mmcs,
    };
    let pcs = Pcs::new(Dft::default(), val_mmcs, fri, 4, StdRng::seed_from_u64(seed ^ 0x5a5a));
    let challenger = Challenger::from_hasher(vec![], Keccak256Hash {});
    Config::new(pcs, challenger)
}

pub fn prove(p: &Params, w: &Witness, seed: u64) -> (Proof, Vec<Val>) {
    let cfg = config(p, seed);
    let air = WithdrawAir::new(rows_for(p));
    let pv = w.public_values();
    let trace = w.trace(rows_for(p), p.log_blowup + 1);
    let proof = p3_uni_stark::prove(&cfg, &air, trace, &pv).expect("prove");
    (proof, pv)
}

pub fn verify(p: &Params, proof: &Proof, pv: &[Val]) -> bool {
    let cfg = config(p, 0);
    let air = WithdrawAir::new(rows_for(p));
    p3_uni_stark::verify(&cfg, &air, proof, pv).is_ok()
}

pub fn proof_bytes(proof: &Proof) -> Vec<u8> {
    postcard::to_allocvec(proof).expect("serialize")
}

pub fn proof_from_bytes(b: &[u8]) -> Proof {
    postcard::from_bytes(b).expect("deserialize")
}

pub fn pv_u32(pv: &[Val]) -> Vec<u32> {
    pv.iter().map(|v| v.as_canonical_u32()).collect()
}

pub fn pv_from_u32(x: &[u32]) -> Vec<Val> {
    x.iter().map(|&v| Val::from_u32(v)).collect()
}

/// Proven and conjectured security, from Plonky3's own estimator.
pub fn security_report(p: &Params) -> (usize, usize) {
    use p3_field::coset::TwoAdicMultiplicativeCoset;
    use p3_uni_stark::{AirLayout, OpeningShape, StarkSecurityParams};
    let cfg_fri = FriParameters {
        log_blowup: p.log_blowup,
        log_final_poly_len: p.log_final_poly_len,
        max_log_arity: p.max_log_arity,
        num_queries: p.num_queries,
        batch_proof_of_work_bits: 0,
        commit_proof_of_work_bits: p.commit_pow_bits,
        query_proof_of_work_bits: p.query_pow_bits,
        mmcs: (),
    };
    let air = WithdrawAir::new(rows_for(p));
    let degree_bits = rows_for(p).trailing_zeros() as usize + 1; // + 1 for ZK
    let params = StarkSecurityParams::from_air::<Val, Challenge, _>(
        cfg_fri.security_regime(),
        &air,
        AirLayout::from_air::<Val>(&air),
        TwoAdicMultiplicativeCoset::new(Val::ONE, degree_bits).unwrap(),
        124, // challenges come from the degree-4 extension (4 x 31 bits)
        128,
        2,   // the AIR reads the next row
        OpeningShape::hiding(4),
        cfg_fri.grinding_sites(),
    );
    let conj = p3_uni_stark::ConjecturedSecurity::compute_from_params(&params, degree_bits).security_bits;
    let proven = p3_uni_stark::ProvenSecurity::compute(&params, rows_for(p)).security_bits();
    (proven, conj)
}

pub fn field_size_check() -> u32 {
    Val::ORDER_U32
}
