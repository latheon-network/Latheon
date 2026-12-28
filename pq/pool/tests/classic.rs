//! The classic half (src/bn254.rs) against poseidon-lite, the library V8 uses (tests/vectors/classic.json,
//! written by tools/classic-constants.mjs), and against the V8.1 pool's rules.
use latheon_pq_pool::bn254::*;
use latheon_pq_pool::classic_constants::{P, ZEROS};
use latheon_pq_pool::host::Word;

/// A decimal string as a big-endian word.
fn dec(s: &str) -> Word {
    let mut v = [0u64; 4];
    for ch in s.bytes() {
        let mut carry = (ch - b'0') as u128;
        for x in v.iter_mut() {
            let t = *x as u128 * 10 + carry;
            *x = t as u64;
            carry = t >> 64;
        }
        assert_eq!(carry, 0, "{s} does not fit in 256 bits");
    }
    word_of(&v)
}

fn vectors() -> serde_like::Value {
    serde_like::parse(include_str!("vectors/classic.json"))
}

#[test]
fn hash_matches_poseidon_lite() {
    let v = vectors();
    let pairs = v.get("pairs").array();
    assert!(pairs.len() >= 4);
    for p in pairs {
        let got = poseidon2(&dec(p.get("a").str()), &dec(p.get("b").str())).unwrap();
        assert_eq!(
            got,
            dec(p.get("h").str()),
            "{}, {}",
            p.get("a").str(),
            p.get("b").str()
        );
    }
}

#[test]
fn zero_subtrees_match_poseidon_lite_and_the_constants() {
    let v = vectors();
    let zeros = v.get("zeros").array();
    assert_eq!(zeros.len(), 21);
    let mut z = [0u8; 32];
    for (i, want) in zeros.iter().enumerate() {
        assert_eq!(z, dec(want.str()), "level {i}");
        assert_eq!(z, word_of(&ZEROS[i]), "constant ZEROS[{i}]");
        z = poseidon2(&z, &z).unwrap();
    }
}

#[test]
fn values_not_below_p_are_refused_and_reduce_matches_mod() {
    let p = word_of(&P);
    assert!(!below_p(&p));
    assert!(poseidon2(&p, &[0; 32]).is_none());
    assert!(poseidon2(&[0; 32], &[0xff; 32]).is_none());
    let mut pm1 = P;
    pm1[0] -= 1;
    assert!(below_p(&word_of(&pm1)));
    assert_eq!(reduce(&p), [0; 32]);
    assert_eq!(reduce(&word_of(&pm1)), word_of(&pm1));
    // 2^256 - 1 mod p, computed independently: 2^256 mod p is the Montgomery one, so (2^256 - 1) mod p = R - 1.
    let r = MONT_ONE.to_canonical(); // canonical of R*... is 1; R itself is ONE's limbs
    assert_eq!(r, [1, 0, 0, 0]);
    let mut r_minus_1 = latheon_pq_pool::classic_constants::ONE;
    r_minus_1[0] -= 1;
    assert_eq!(reduce(&[0xff; 32]), word_of(&r_minus_1));
}

#[test]
fn field_arithmetic_round_trips() {
    for v in [
        [0u64, 0, 0, 0],
        [1, 0, 0, 0],
        [0xdead_beef, 7, 9, 0x1000],
        {
            let mut x = P;
            x[0] -= 1;
            x
        },
    ] {
        let f = Fr::from_canonical(v).unwrap();
        assert_eq!(f.to_canonical(), v);
        // f * 1 = f, f + 0 = f
        assert_eq!(f.mul(MONT_ONE), f);
        assert_eq!(f.add(Fr::ZERO), f);
    }
    // (p - 1) + 1 = 0, (p - 1)^2 = 1
    let mut pm1 = P;
    pm1[0] -= 1;
    let a = Fr::from_canonical(pm1).unwrap();
    assert_eq!(a.add(MONT_ONE).to_canonical(), [0; 4]);
    assert_eq!(a.mul(a).to_canonical(), [1, 0, 0, 0]);
}

/// A tiny JSON reader for the vector file (no extra dependency).
mod serde_like {
    #[derive(Debug, Clone)]
    pub enum Value {
        Str(String),
        Arr(Vec<Value>),
        Obj(Vec<(String, Value)>),
    }
    impl Value {
        pub fn get(&self, k: &str) -> &Value {
            match self {
                Value::Obj(v) => &v.iter().find(|(n, _)| n == k).unwrap().1,
                _ => panic!("not an object"),
            }
        }
        pub fn array(&self) -> &Vec<Value> {
            match self {
                Value::Arr(v) => v,
                _ => panic!("not an array"),
            }
        }
        pub fn str(&self) -> &str {
            match self {
                Value::Str(s) => s,
                _ => panic!("not a string"),
            }
        }
    }
    pub fn parse(s: &str) -> Value {
        let b = s.as_bytes();
        let mut i = 0;
        value(b, &mut i)
    }
    fn ws(b: &[u8], i: &mut usize) {
        while *i < b.len() && (b[*i] as char).is_whitespace() {
            *i += 1
        }
    }
    fn value(b: &[u8], i: &mut usize) -> Value {
        ws(b, i);
        match b[*i] {
            b'{' => {
                *i += 1;
                let mut v = vec![];
                loop {
                    ws(b, i);
                    if b[*i] == b'}' {
                        *i += 1;
                        break;
                    }
                    let k = string(b, i);
                    ws(b, i);
                    *i += 1;
                    let x = value(b, i);
                    v.push((k, x));
                    ws(b, i);
                    if b[*i] == b',' {
                        *i += 1
                    }
                }
                Value::Obj(v)
            }
            b'[' => {
                *i += 1;
                let mut v = vec![];
                loop {
                    ws(b, i);
                    if b[*i] == b']' {
                        *i += 1;
                        break;
                    }
                    v.push(value(b, i));
                    ws(b, i);
                    if b[*i] == b',' {
                        *i += 1
                    }
                }
                Value::Arr(v)
            }
            b'"' => Value::Str(string(b, i)),
            _ => panic!("unsupported JSON at {i}"),
        }
    }
    fn string(b: &[u8], i: &mut usize) -> String {
        *i += 1;
        let s = *i;
        while b[*i] != b'"' {
            *i += 1
        }
        let out = String::from_utf8(b[s..*i].to_vec()).unwrap();
        *i += 1;
        out
    }
}
