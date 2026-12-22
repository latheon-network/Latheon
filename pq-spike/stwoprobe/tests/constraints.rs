use stwo::core::fields::qm31::SecureField;
use stwo::core::pcs::TreeVec;
use stwo::prover::backend::Column;
use stwo_constraint_framework::{assert_constraints_on_trace, FrameworkEval};
use num_traits::Zero;
use stwoprobe::*;

#[test]
fn trace_satisfies_constraints() {
    let trace = gen_trace(7);
    let cols: Vec<Vec<_>> = trace.iter().map(|e| e.values.to_cpu()).collect();
    let pre: Vec<Vec<_>> = vec![];
    let tv = TreeVec::new(vec![pre.iter().collect::<Vec<_>>(), cols.iter().collect::<Vec<_>>()]);
    assert_constraints_on_trace(&tv, LOG_ROWS, |e| { PermEval.evaluate(e); }, SecureField::zero());
}
