//! The Fiat-Shamir transcript of Plonky3's `SerializingChallenger32<KoalaBear, HashChallenger<u8, Keccak256, 32>>`.
//!
//! Every observed byte is appended to one buffer. A sample hashes the whole buffer, which is then replaced by the
//! digest; bytes are taken from the end of the digest. A field element is absorbed as its Montgomery value, four
//! bytes little-endian; a sampled one is four bytes read little-endian, masked to 31 bits, retried while >= p.
use crate::field::{Ext, Fp, P};
use crate::Keccak;
use alloc::vec::Vec;

pub struct Challenger<'k, K: Keccak> {
    input: Vec<u8>,
    output: Vec<u8>,
    keccak: &'k K,
}

impl<'k, K: Keccak> Challenger<'k, K> {
    pub fn new(label: &[u8], keccak: &'k K) -> Self {
        Self { input: label.to_vec(), output: Vec::new(), keccak }
    }
    pub fn keccak(&self) -> &'k K {
        self.keccak
    }
    pub fn observe_bytes(&mut self, b: &[u8]) {
        if !b.is_empty() {
            self.output.clear();
            self.input.extend_from_slice(b);
        }
    }
    pub fn observe(&mut self, x: Fp) {
        self.observe_bytes(&x.bytes());
    }
    pub fn observe_ext(&mut self, x: &Ext) {
        for c in x.0 {
            self.observe(c);
        }
    }
    /// A domain separator generated from Plonky3 (Montgomery values).
    pub fn observe_seed(&mut self, seed: &[u32]) {
        for &v in seed {
            self.observe_bytes(&v.to_le_bytes());
        }
    }
    fn flush(&mut self) {
        let d = self.keccak.hash(&self.input);
        self.input.clear();
        self.input.extend_from_slice(&d);
        self.output.clear();
        self.output.extend_from_slice(&d);
    }
    fn byte(&mut self) -> u8 {
        if self.output.is_empty() {
            self.flush();
        }
        self.output.pop().unwrap()
    }
    fn word(&mut self) -> u32 {
        u32::from_le_bytes([self.byte(), self.byte(), self.byte(), self.byte()])
    }
    pub fn sample(&mut self) -> Fp {
        loop {
            let v = self.word() & 0x7fff_ffff;
            if v < P {
                return Fp::from_canonical(v).unwrap();
            }
        }
    }
    pub fn sample_ext(&mut self) -> Ext {
        Ext(core::array::from_fn(|_| self.sample()))
    }
    pub fn sample_bits(&mut self, bits: usize) -> usize {
        (self.word() & ((1u32 << bits) - 1)) as usize
    }
    /// Proof of work: one byte squeezed, the witness absorbed, then `bits` sampled bits must be zero.
    pub fn check_witness(&mut self, bits: usize, witness: Fp) -> bool {
        if bits == 0 {
            return true;
        }
        let _ = self.byte();
        self.observe(witness);
        self.sample_bits(bits) == 0
    }
}
