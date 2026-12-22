use latheon_pq::encode::*;
use latheon_pq::witness::{disclosure_tag, nullifier, root};
use latheon_pq::*;
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use serde_json::{Value, json};

fn hex<const N: usize>(s: &str) -> [u8; N] {
    let s = s.trim_start_matches("0x");
    core::array::from_fn(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
}

fn u32s(v: &Value) -> Vec<u32> {
    v.as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u32).collect()
}

fn d(x: &Digest) -> Vec<u32> {
    x.iter().map(|e| e.as_canonical_u32()).collect()
}

/// vectors/encodings.json is written by tools/encodings.py with eth-abi and an independent Keccak.
#[test]
fn encodings_match_the_python_reference() {
    let v: Value = serde_json::from_str(include_str!("../vectors/encodings.json")).unwrap();
    for c in v["ctx"].as_array().unwrap() {
        let got = ctx(c["chainId"].as_u64().unwrap(), &hex(c["pool"].as_str().unwrap()));
        assert_eq!(d(&got), u32s(&c["limbs"]));
    }
    for e in v["extDataHash"].as_array().unwrap() {
        let x = ExtData {
            recipient: hex(e["recipient"].as_str().unwrap()),
            relayer: hex(e["relayer"].as_str().unwrap()),
            fee: e["fee"].as_u64().map(u128::from).unwrap_or(u128::MAX),
            payment_ref: hex(e["paymentRef"].as_str().unwrap()),
            dest_chain_id: e["destChainId"].as_u64().unwrap(),
        };
        assert_eq!(d(&ext_data_hash(&x)), u32s(&e["limbs"]));
    }
}

#[test]
fn limbs_round_trip_and_refuse_out_of_range() {
    for v in [[0u8; 32], [0xff; 32], core::array::from_fn(|i| i as u8 * 37)] {
        assert_eq!(from_limbs(&limbs(&v)), Some(v));
    }
    let mut big = limbs(&[0xff; 32]);
    big[3] = F::from_u32(1 << 30);
    assert_eq!(from_limbs(&big), None);
    assert!(digest_from_u32(&[F::ORDER_U32; D]).is_none());
    assert!(digest_from_u32(&[F::ORDER_U32 - 1; D]).is_some());
}

/// vectors/statements.json: inputs and public values for the stage 2 contracts and the SDK.
/// Rewrite with LATHEON_WRITE_VECTORS=1 after a deliberate change.
#[test]
fn statement_vectors_are_stable() {
    let mut out = vec![];
    for seed in 0..2 {
        for s in STATEMENTS {
            let w = sample::of(s, seed);
            let mut case = json!({ "statement": format!("{s:?}"), "public": w.public_digests().iter().map(d).collect::<Vec<_>>() });
            match &w {
                Witness::Withdraw { spend, view, path, index, ctx, ext } => {
                    let c = w.commitment();
                    assert_eq!(root(&c, path, *index), w.public_digests()[0]);
                    case["spendKey"] = json!(d(spend));
                    case["viewKey"] = json!(d(view));
                    case["path"] = json!(path.iter().map(d).collect::<Vec<_>>());
                    case["index"] = json!(index);
                    case["ctx"] = json!(d(ctx));
                    case["extDataHash"] = json!(d(ext));
                    case["commitment"] = json!(d(&c));
                    case["nullifier"] = json!(d(&nullifier(spend, view, ctx)));
                }
                Witness::Disclose { spend, view, nonce } => {
                    case["spendKey"] = json!(d(spend));
                    case["viewKey"] = json!(d(view));
                    case["auditorNonce"] = json!(d(nonce));
                    case["disclosureTag"] = json!(d(&disclosure_tag(view, nonce)));
                }
                Witness::Receipt { spend, view, ctx, nonce } => {
                    case["spendKey"] = json!(d(spend));
                    case["viewKey"] = json!(d(view));
                    case["ctx"] = json!(d(ctx));
                    case["auditorNonce"] = json!(d(nonce));
                }
            }
            out.push(case);
        }
    }
    let text = serde_json::to_string_pretty(&json!({
        "note": "H(tag,a,b) = first 9 of Poseidon2-24(KoalaBear)(a||b||tag||0^5) + input. Tags NK=1 NULL=2 COMMIT=3 NODE=4 DISC=5.",
        "cases": out,
    })).unwrap() + "\n";
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/vectors/statements.json");
    if std::env::var("LATHEON_WRITE_VECTORS").is_ok() {
        std::fs::write(path, &text).unwrap();
    }
    assert_eq!(std::fs::read_to_string(path).unwrap_or_default(), text, "vectors changed");
}

#[test]
fn witness_words_round_trip() {
    for s in STATEMENTS {
        let w = sample::of(s, 4);
        let v = w.to_u32s();
        let back = Witness::from_u32s(s, &v).unwrap();
        assert_eq!(back.public(), w.public());
        assert!(Witness::from_u32s(s, &v[..v.len() - 1]).is_none());
        let mut long = v.clone();
        long.push(0);
        assert!(Witness::from_u32s(s, &long).is_none());
        let mut bad = v.clone();
        bad[0] = F::ORDER_U32;
        assert!(Witness::from_u32s(s, &bad).is_none());
    }
}
