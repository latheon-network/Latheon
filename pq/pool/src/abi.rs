//! The small part of the Solidity ABI the programs use. Decoding is strict: a word that does not hold a
//! value of its type exactly (an address with high bytes set, a bool other than 0 or 1, a digest limb not
//! below p) is refused, so every value has one encoding.
use crate::hash::{D, Digest, canonical};
use crate::host::{Address, Word};
use alloc::string::String;
use alloc::vec::Vec;

/// Calldata after the selector, read word by word.
pub struct Args<'a> {
    pub data: &'a [u8],
}

impl<'a> Args<'a> {
    pub fn word(&self, i: usize) -> Option<Word> {
        self.data.get(32 * i..32 * i + 32).map(|w| take(w, 0))
    }
    /// A uint that fits in `bytes` bytes.
    fn small(&self, i: usize, bytes: usize) -> Option<Word> {
        let w = self.word(i)?;
        w.iter().take(32 - bytes).all(|&b| b == 0).then_some(w)
    }
    pub fn u32(&self, i: usize) -> Option<u32> {
        self.small(i, 4).map(|w| u32::from_be_bytes(take(&w, 28)))
    }
    pub fn u64(&self, i: usize) -> Option<u64> {
        self.small(i, 8).map(|w| u64::from_be_bytes(take(&w, 24)))
    }
    pub fn address(&self, i: usize) -> Option<Address> {
        self.small(i, 20).map(|w| take(&w, 12))
    }
    pub fn bool(&self, i: usize) -> Option<bool> {
        match self.u32(i)? {
            0 => Some(false),
            1 => Some(true),
            _ => None,
        }
    }
    /// uint32[9] at words i..i+9, every value below p.
    pub fn digest(&self, i: usize) -> Option<Digest> {
        let mut d = [0u32; D];
        for (k, x) in d.iter_mut().enumerate() {
            *x = self.u32(i + k)?;
        }
        canonical(&d).then_some(d)
    }
    /// `bytes` whose offset is in word i. The data must end exactly after it (padded to 32 bytes).
    pub fn bytes(&self, i: usize) -> Option<&'a [u8]> {
        let off = self.u64(i)? as usize;
        if off % 32 != 0 {
            return None;
        }
        let len = Args {
            data: self.data.get(off..)?,
        }
        .u64(0)? as usize;
        let start = off.checked_add(32)?;
        let end = start.checked_add(len)?;
        let padded = start.checked_add(len.div_ceil(32) * 32)?;
        if padded != self.data.len() || self.data.get(end..padded)?.iter().any(|&b| b != 0) {
            return None;
        }
        self.data.get(start..end)
    }
    /// True if the data is exactly `words` words long.
    pub fn len_is(&self, words: usize) -> bool {
        self.data.len() == 32 * words
    }
}

/// Writes `src` into `dst` from `at` (what does not fit is dropped). Never panics, as `take`.
#[inline]
pub fn put(dst: &mut [u8], at: usize, src: &[u8]) {
    for (d, s) in dst.iter_mut().skip(at).zip(src) {
        *d = *s;
    }
}

/// N bytes of `s` from `at` (zeros past its end). Never panics: a failed `try_into().unwrap()` would pull
/// Rust's formatting code into the program, and with it `call_indirect`s the Stylus validator refuses.
#[inline]
pub fn take<const N: usize>(s: &[u8], at: usize) -> [u8; N] {
    let mut out = [0u8; N];
    for (i, o) in out.iter_mut().enumerate() {
        *o = s.get(at + i).copied().unwrap_or(0);
    }
    out
}

pub fn word_u64(v: u64) -> Word {
    let mut w = [0u8; 32];
    put(&mut w, 24, &v.to_be_bytes());
    w
}

pub fn word_address(a: &Address) -> Word {
    let mut w = [0u8; 32];
    put(&mut w, 12, a);
    w
}

pub fn word_bool(b: bool) -> Word {
    word_u64(b as u64)
}

pub fn encode_digest(out: &mut Vec<u8>, d: &Digest) {
    for &x in d {
        out.extend(word_u64(x as u64));
    }
}

/// The revert data of `require(false, msg)`: Error(string).
pub fn error(msg: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(100 + msg.len());
    out.extend([0x08, 0xc3, 0x79, 0xa0]);
    out.extend(word_u64(32));
    out.extend(word_u64(msg.len() as u64));
    out.extend(msg.as_bytes());
    out.resize(out.len() + (32 - msg.len() % 32) % 32, 0);
    out
}

/// Error(string) back to its text (for tests and tools).
pub fn error_text(data: &[u8]) -> Option<String> {
    if data.get(..4)? != [0x08, 0xc3, 0x79, 0xa0] {
        return None;
    }
    let a = Args {
        data: data.get(4..)?,
    };
    let len = a.u64(1)? as usize;
    String::from_utf8(data.get(68..68 + len)?.to_vec()).ok()
}

pub fn selector(sig: &[u8], keccak: impl Fn(&[u8]) -> Word) -> [u8; 4] {
    take(&keccak(sig), 0)
}
