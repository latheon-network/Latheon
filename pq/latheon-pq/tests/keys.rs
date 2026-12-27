//! Notes from a master key (src/keys.rs): inputs against the independent Python reference, fixed vectors for
//! the SDK, and the properties a wallet relies on.
use latheon_pq::encode::digest_u32;
use latheon_pq::keys::*;
use latheon_pq::*;
use p3_field::PrimeCharacteristicRing;
use serde_json::{Value, json};
use std::collections::HashSet;

fn u32s(v: &Value) -> Vec<u32> {
    v.as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u32).collect()
}
fn d(x: &Digest) -> Vec<u32> {
    digest_u32(x).to_vec()
}
fn master(seed: u32) -> Digest {
    core::array::from_fn(|i| F::from_u32(seed.wrapping_mul(2_654_435_761).wrapping_add(i as u32 * 97) % 2_130_706_433))
}

/// vectors/encodings.json "noteKeyInput" is written by tools/encodings.py with eth-abi and its own Keccak.
#[test]
fn key_inputs_match_the_python_reference() {
    let v: Value = serde_json::from_str(include_str!("../vectors/encodings.json")).unwrap();
    let cases = v["noteKeyInput"].as_array().unwrap();
    assert!(cases.len() >= 5);
    for c in cases {
        let got = key_input(c["chainId"].as_u64().unwrap(), c["index"].as_u64().unwrap() as u32, c["role"].as_u64().unwrap() as u8);
        assert_eq!(d(&got), u32s(&c["limbs"]), "{c}");
    }
}

/// Different index, chain or role: different keys. Spend and view keys of one note differ. Keys are not the
/// statements' hashes of the same inputs (the tag separates them).
#[test]
fn keys_are_distinct_and_domain_separated() {
    let m = master(1);
    let mut seen = HashSet::new();
    for chain in [1u64, 60_531_373_273] {
        for i in 0..64 {
            let (s, v) = note_keys(&m, chain, i);
            assert_ne!(s, v);
            assert!(seen.insert(d(&s)) && seen.insert(d(&v)), "repeat at chain {chain} index {i}");
            for tag in [TAG_NK, TAG_NULL, TAG_COMMIT, TAG_NODE, TAG_DISC] {
                assert_ne!(s, hash(tag, &m, &key_input(chain, i, ROLE_SPEND)));
            }
        }
    }
    assert_ne!(note_keys(&master(1), 1, 0), note_keys(&master(2), 1, 0));
}

/// A derived note is an ordinary note: it proves and verifies like a random one.
#[test]
fn a_derived_note_withdraws() {
    let (spend, view) = note_keys(&master(3), 412_346, 5);
    let Witness::Withdraw { path, index, ctx, ext, .. } = sample::withdraw(0) else { unreachable!() };
    let w = Witness::Withdraw { spend, view, path, index, ctx, ext };
    let proof = prove_bytes(DEFAULT, &w, [9; 32]);
    assert!(verify_bytes(Statement::Withdraw, DEFAULT, &proof, &w.public()));
}

/// vectors/master.json: notes of fixed master keys for the SDK. Rewrite with LATHEON_WRITE_VECTORS=1 after a
/// deliberate change.
#[test]
fn master_vectors_are_stable() {
    let mut cases = vec![];
    for (seed, chain) in [(1u32, 412_346u64), (2, 60_531_373_273)] {
        let m = master(seed);
        for index in [0u32, 1, 31] {
            let (s, v) = note_keys(&m, chain, index);
            let c = hash(TAG_COMMIT, &s, &v);
            cases.push(json!({ "master": d(&m), "chainId": chain, "index": index, "spendKey": d(&s), "viewKey": d(&v), "commitment": d(&c) }));
        }
    }
    let text = serde_json::to_string_pretty(&json!({
        "note": "spendKey = H(6, master, limbs(keccak256(abi.encode(\"latheon.pq.note\", chainId, index, 1)))); viewKey: role 2. Wallet side only.",
        "cases": cases,
    })).unwrap() + "\n";
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/vectors/master.json");
    if std::env::var("LATHEON_WRITE_VECTORS").is_ok() {
        std::fs::write(path, &text).unwrap();
    }
    assert_eq!(std::fs::read_to_string(path).unwrap_or_default(), text, "vectors changed");
}
