//! Reader for the compact "LPQ1" proof format (written by `latheon_pq::codec::encode`).
//!
//! ```text
//! "LPQ1" | statement u8
//! trace root [32] | quotient root [32] | random root [32]
//! trace_local [76 ext] | trace_next [76 ext] | quotient chunks [8 x 5 ext] | random [5 ext]
//! hiding values [11 x 5 ext]           random@zeta, trace@zeta, trace@next, 8 quotient chunks@zeta
//! batch pow u32 | FRI root [32] | commit pow u32 | final poly [16 ext] | query pow u32
//! 3 input batches: 22 x (per matrix: row || salt[5]), then u16 n, n x [32]   widths 10 | 81 | 8 x 10
//! FRI step: 22 x (15 ext siblings || salt[5]), then u16 n, n x [32]
//! ```
//! u32 and u16 little-endian; a field element is a canonical u32 below p; an extension element is five.
use crate::field::{Ext, Fp};
use crate::Error;
use alloc::vec::Vec;

pub const MAGIC: &[u8; 4] = b"LPQ1";
pub const COLS: usize = 76;
pub const CHUNKS: usize = 8;
pub const QUERIES: usize = 22;
pub const SALT: usize = 5;
pub const FINAL_LEN: usize = 16;
pub const ARITY: usize = 16;
/// Row widths of the three input batches (values only; salts are separate).
pub const WIDTHS: [&[usize]; 3] = [&[10], &[81], &[10; 8]];

pub struct Reader<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    pub fn new(b: &'a [u8]) -> Self {
        Self { b, at: 0 }
    }
    pub fn bytes(&mut self, n: usize) -> Result<&'a [u8], Error> {
        let s = self.b.get(self.at..self.at + n).ok_or(Error::Malformed)?;
        self.at += n;
        Ok(s)
    }
    pub fn digest(&mut self) -> Result<[u8; 32], Error> {
        Ok(self.bytes(32)?.try_into().unwrap())
    }
    pub fn u16(&mut self) -> Result<usize, Error> {
        Ok(u16::from_le_bytes(self.bytes(2)?.try_into().unwrap()) as usize)
    }
    pub fn fp(&mut self) -> Result<Fp, Error> {
        Fp::from_canonical(u32::from_le_bytes(self.bytes(4)?.try_into().unwrap())).ok_or(Error::Malformed)
    }
    pub fn ext(&mut self) -> Result<Ext, Error> {
        Ok(Ext([self.fp()?, self.fp()?, self.fp()?, self.fp()?, self.fp()?]))
    }
    pub fn exts(&mut self, n: usize) -> Result<Vec<Ext>, Error> {
        (0..n).map(|_| self.ext()).collect()
    }
    pub fn fps(&mut self, n: usize) -> Result<Vec<Fp>, Error> {
        (0..n).map(|_| self.fp()).collect()
    }
    pub fn digests(&mut self) -> Result<Vec<[u8; 32]>, Error> {
        let n = self.u16()?;
        (0..n).map(|_| self.digest()).collect()
    }
    pub fn done(&self) -> bool {
        self.at == self.b.len()
    }
}

pub struct Proof {
    pub statement: u8,
    pub trace_root: [u8; 32],
    pub quotient_root: [u8; 32],
    pub random_root: [u8; 32],
    pub trace_local: Vec<Ext>,
    pub trace_next: Vec<Ext>,
    pub quotient: Vec<Ext>, // CHUNKS x 5
    pub random: Vec<Ext>,
    pub hiding: Vec<Ext>, // 11 points x 5
    pub batch_pow: Fp,
    pub fri_root: [u8; 32],
    pub commit_pow: Fp,
    pub final_poly: Vec<Ext>,
    pub query_pow: Fp,
    /// Per batch: per query, per matrix: (row, salt).
    pub inputs: Vec<(Vec<Vec<(Vec<Fp>, Vec<Fp>)>>, Vec<[u8; 32]>)>,
    /// Per query: (15 siblings, salt).
    pub fri_step: (Vec<(Vec<Ext>, Vec<Fp>)>, Vec<[u8; 32]>),
}

impl Proof {
    pub fn read(b: &[u8]) -> Result<Proof, Error> {
        let mut r = Reader::new(b);
        if r.bytes(4)? != MAGIC {
            return Err(Error::Malformed);
        }
        let statement = r.bytes(1)?[0];
        let (trace_root, quotient_root, random_root) = (r.digest()?, r.digest()?, r.digest()?);
        let trace_local = r.exts(COLS)?;
        let trace_next = r.exts(COLS)?;
        let quotient = r.exts(CHUNKS * 5)?;
        let random = r.exts(5)?;
        let hiding = r.exts(11 * 5)?;
        let batch_pow = r.fp()?;
        let fri_root = r.digest()?;
        let commit_pow = r.fp()?;
        let final_poly = r.exts(FINAL_LEN)?;
        let query_pow = r.fp()?;
        let mut inputs = Vec::with_capacity(3);
        for widths in WIDTHS {
            let mut queries = Vec::with_capacity(QUERIES);
            for _ in 0..QUERIES {
                let mut mats = Vec::with_capacity(widths.len());
                for &w in widths {
                    mats.push((r.fps(w)?, r.fps(SALT)?));
                }
                queries.push(mats);
            }
            inputs.push((queries, r.digests()?));
        }
        let mut steps = Vec::with_capacity(QUERIES);
        for _ in 0..QUERIES {
            steps.push((r.exts(ARITY - 1)?, r.fps(SALT)?));
        }
        let fri_step = (steps, r.digests()?);
        if !r.done() {
            return Err(Error::Malformed);
        }
        Ok(Proof {
            statement, trace_root, quotient_root, random_root, trace_local, trace_next, quotient, random, hiding,
            batch_pow, fri_root, commit_pow, final_poly, query_pow, inputs, fri_step,
        })
    }
}
