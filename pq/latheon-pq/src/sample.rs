//! Sample witnesses with fixed seeds, for tests and measurements only. Real keys come from the OS generator.
use crate::air::*;
use crate::witness::Witness;
use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};

pub fn withdraw(seed: u64) -> Witness {
    let mut r = StdRng::seed_from_u64(seed);
    Witness::Withdraw {
        spend: r.random(),
        view: r.random(),
        path: r.random(),
        index: r.random::<u32>() & ((1 << DEPTH) - 1),
        ctx: r.random(),
        ext: r.random(),
    }
}

pub fn disclose(seed: u64) -> Witness {
    let mut r = StdRng::seed_from_u64(seed ^ 0xd15c);
    Witness::Disclose { spend: r.random(), view: r.random(), nonce: r.random() }
}

pub fn receipt(seed: u64) -> Witness {
    let mut r = StdRng::seed_from_u64(seed ^ 0x7ec);
    Witness::Receipt { spend: r.random(), view: r.random(), ctx: r.random(), nonce: r.random() }
}

pub fn of(s: Statement, seed: u64) -> Witness {
    match s {
        Statement::Withdraw => withdraw(seed),
        Statement::Disclose => disclose(seed),
        Statement::Receipt => receipt(seed),
    }
}
