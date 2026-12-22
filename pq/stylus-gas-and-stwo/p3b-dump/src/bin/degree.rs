//! Print the symbolic max constraint degree of pq/spike-plonky3's AIR (what the on-chain patch trusts).
use latheon_pq_spike::air::{F, ROWS, WithdrawAir};
use p3_air::BaseAir;
use p3_air::symbolic::AirLayout;
use p3_uni_stark::AirConstraints;
fn main() {
    let air = WithdrawAir::default();
    let c = AirConstraints::<F>::evaluate(&air, AirLayout::from_air::<F>(&air));
    println!("max constraint degree {} (hint {:?})", c.max_constraint_degree(ROWS), air.max_constraint_degree());
}
