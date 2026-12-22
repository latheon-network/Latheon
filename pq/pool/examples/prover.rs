//! Notes and withdrawal calldata for `tools/e2e.py` (the local Nitro run). Test keys from fixed seeds only.
//!
//!   prover note SEED                         -> the note's commitment (9 numbers)
//!   prover root LEAVES                       -> the root of the tree of LEAVES (one commitment per line)
//!   prover withdraw SEED INDEX LEAVES CHAIN POOL RECIPIENT RELAYER FEE REF DEST OUT
//!                                            -> writes withdraw(...) calldata to OUT; prints root and nullifier
use latheon_pq::{DEFAULT, Statement, Witness, codec, encode, prove_proof};
use latheon_pq_pool::abi::{encode_digest, word_address, word_u64};
use latheon_pq_pool::hash::{D, DEPTH, Digest, TAG_NODE, ZEROS, hash};
use p3_field::PrimeCharacteristicRing;

type F = latheon_pq::F;

fn to_f(d: &Digest) -> latheon_pq::Digest {
    d.map(F::from_u32)
}
fn from_f(d: &latheon_pq::Digest) -> Digest {
    encode::digest_u32(d)
}

fn keys(seed: u64) -> (Digest, Digest) {
    let Witness::Disclose { spend, view, .. } = latheon_pq::sample::disclose(seed) else {
        unreachable!()
    };
    (from_f(&spend), from_f(&view))
}

fn read_leaves(path: &str) -> Vec<Digest> {
    std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let v: Vec<u32> = l.split_whitespace().map(|x| x.parse().unwrap()).collect();
            v.try_into().unwrap()
        })
        .collect()
}

fn levels(leaves: &[Digest], index: usize) -> ([Digest; DEPTH], Digest) {
    let mut level = leaves.to_vec();
    let mut idx = index;
    let mut path = [[0; D]; DEPTH];
    for l in 0..DEPTH {
        path[l] = *level.get(idx ^ 1).unwrap_or(&ZEROS[l]);
        level = level
            .chunks(2)
            .map(|c| hash(TAG_NODE, &c[0], c.get(1).unwrap_or(&ZEROS[l])))
            .collect();
        idx /= 2;
    }
    (path, level[0])
}

fn hex20(s: &str) -> [u8; 20] {
    let s = s.trim_start_matches("0x");
    core::array::from_fn(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap())
}

fn show(d: &Digest) -> String {
    d.iter()
        .map(|x| x.to_string())
        .collect::<Vec<_>>()
        .join(" ")
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    match a[0].as_str() {
        "note" => {
            let (s, v) = keys(a[1].parse().unwrap());
            println!(
                "{}",
                show(&from_f(&latheon_pq::hash(
                    latheon_pq::TAG_COMMIT,
                    &to_f(&s),
                    &to_f(&v)
                )))
            );
        }
        "root" => println!("{}", show(&levels(&read_leaves(&a[1]), 0).1)),
        "withdraw" => {
            let (spend, view) = keys(a[1].parse().unwrap());
            let index: usize = a[2].parse().unwrap();
            let leaves = read_leaves(&a[3]);
            let chain: u64 = a[4].parse().unwrap();
            let pool = hex20(&a[5]);
            let ext = encode::ExtData {
                recipient: hex20(&a[6]),
                relayer: hex20(&a[7]),
                fee: a[8].parse().unwrap(),
                payment_ref: [a[9].parse::<u8>().unwrap(); 32],
                dest_chain_id: a[10].parse().unwrap(),
            };
            let (path, _) = levels(&leaves, index);
            let ctx = encode::ctx(chain, &pool);
            let w = Witness::Withdraw {
                spend: to_f(&spend),
                view: to_f(&view),
                path: path.map(|p| to_f(&p)),
                index: index as u32,
                ctx,
                ext: encode::ext_data_hash(&ext),
            };
            let mut seed = [0u8; 32];
            std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom").unwrap(), &mut seed)
                .unwrap();
            let t = std::time::Instant::now();
            let proof =
                codec::encode(Statement::Withdraw, &prove_proof(DEFAULT, &w, seed)).unwrap();
            let ms = t.elapsed().as_millis();
            let pubs = w.public_digests();
            let mut v = latheon_pq_pool::pool::sel::WITHDRAW.to_vec();
            encode_digest(&mut v, &from_f(&pubs[0]));
            encode_digest(&mut v, &from_f(&pubs[1]));
            v.extend(word_address(&ext.recipient));
            v.extend(word_address(&ext.relayer));
            v.extend(
                word_u64(0)
                    .iter()
                    .take(16)
                    .chain(ext.fee.to_be_bytes().iter())
                    .copied()
                    .collect::<Vec<u8>>(),
            );
            v.extend(ext.payment_ref);
            v.extend(word_u64(ext.dest_chain_id));
            v.extend(word_u64(32 * 24));
            v.extend(word_u64(proof.len() as u64));
            v.extend(&proof);
            v.resize(v.len() + (32 - proof.len() % 32) % 32, 0);
            std::fs::write(&a[11], &v).unwrap();
            println!("root {}", show(&from_f(&pubs[0])));
            println!("nullifier {}", show(&from_f(&pubs[1])));
            println!("proof {} calldata {} prove_ms {}", proof.len(), v.len(), ms);
        }
        _ => panic!("unknown command"),
    }
}
