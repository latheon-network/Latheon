//! KoalaBear (p = 2^31 - 2^24 + 1) in Montgomery form, as Plonky3 stores it, and its degree-5 extension
//! F[X]/(X^5 + X^2 - 1).
use core::ops::{Add, AddAssign, Mul, MulAssign, Neg, Sub, SubAssign};

pub const P: u32 = 0x7f00_0001;
/// -p^-1 mod 2^32.
const MU: u32 = {
    // Newton iteration for p^-1 mod 2^32.
    let mut inv: u32 = 1;
    let mut i = 0;
    while i < 5 {
        inv = inv.wrapping_mul(2u32.wrapping_sub(P.wrapping_mul(inv)));
        i += 1;
    }
    inv.wrapping_neg()
};
/// R^2 mod p, with R = 2^32.
const R2: u32 = ((1u128 << 64) % P as u128) as u32;

#[derive(Clone, Copy, PartialEq, Eq, Default, Debug)]
pub struct Fp(pub u32); // Montgomery form, always below p

#[inline]
const fn reduce(x: u64) -> u32 {
    let t = (x as u32).wrapping_mul(MU);
    let u = ((x + t as u64 * P as u64) >> 32) as u32;
    if u >= P { u - P } else { u }
}

impl Fp {
    pub const ZERO: Fp = Fp(0);
    pub const ONE: Fp = Fp(reduce(R2 as u64));
    /// From a canonical value; None if it is not below p.
    pub const fn from_canonical(x: u32) -> Option<Fp> {
        if x < P { Some(Fp(reduce(x as u64 * R2 as u64))) } else { None }
    }
    pub const fn new(x: u32) -> Fp {
        Fp(reduce((x % P) as u64 * R2 as u64))
    }
    pub const fn canonical(self) -> u32 {
        reduce(self.0 as u64)
    }
    /// The bytes Plonky3 hashes and absorbs: the Montgomery value, little-endian.
    pub const fn bytes(self) -> [u8; 4] {
        self.0.to_le_bytes()
    }
    pub fn pow(self, mut e: u64) -> Fp {
        let (mut b, mut r) = (self, Fp::ONE);
        while e > 0 {
            if e & 1 == 1 {
                r *= b;
            }
            b *= b;
            e >>= 1;
        }
        r
    }
    pub fn exp_power_of_2(self, k: usize) -> Fp {
        let mut x = self;
        for _ in 0..k {
            x *= x;
        }
        x
    }
    pub fn inverse(self) -> Fp {
        self.pow(P as u64 - 2)
    }
    pub fn halve(self) -> Fp {
        self * Fp::new(2).inverse()
    }
}

impl Add for Fp {
    type Output = Fp;
    #[inline]
    fn add(self, o: Fp) -> Fp {
        let s = self.0 + o.0;
        Fp(if s >= P { s - P } else { s })
    }
}
impl Sub for Fp {
    type Output = Fp;
    #[inline]
    fn sub(self, o: Fp) -> Fp {
        Fp(if self.0 >= o.0 { self.0 - o.0 } else { self.0 + P - o.0 })
    }
}
impl Neg for Fp {
    type Output = Fp;
    fn neg(self) -> Fp {
        Fp::ZERO - self
    }
}
impl Mul for Fp {
    type Output = Fp;
    #[inline]
    fn mul(self, o: Fp) -> Fp {
        Fp(reduce(self.0 as u64 * o.0 as u64))
    }
}
impl AddAssign for Fp {
    fn add_assign(&mut self, o: Fp) {
        *self = *self + o;
    }
}
impl SubAssign for Fp {
    fn sub_assign(&mut self, o: Fp) {
        *self = *self - o;
    }
}
impl MulAssign for Fp {
    fn mul_assign(&mut self, o: Fp) {
        *self = *self * o;
    }
}

/// a0 + a1 X + ... + a4 X^4 with X^5 = 1 - X^2.
#[derive(Clone, Copy, PartialEq, Eq, Default, Debug)]
pub struct Ext(pub [Fp; 5]);

impl Ext {
    pub const ZERO: Ext = Ext([Fp::ZERO; 5]);
    pub const ONE: Ext = Ext([Fp::ONE, Fp::ZERO, Fp::ZERO, Fp::ZERO, Fp::ZERO]);
    pub const fn from_base(x: Fp) -> Ext {
        Ext([x, Fp::ZERO, Fp::ZERO, Fp::ZERO, Fp::ZERO])
    }
    /// X^k, the k-th basis element.
    pub fn basis(k: usize) -> Ext {
        let mut e = Ext::ZERO;
        e.0[k] = Fp::ONE;
        e
    }
    pub fn is_zero(&self) -> bool {
        *self == Ext::ZERO
    }
    pub fn scale(self, s: Fp) -> Ext {
        Ext(self.0.map(|x| x * s))
    }
    pub fn square(self) -> Ext {
        self * self
    }
    pub fn exp_power_of_2(self, k: usize) -> Ext {
        let mut x = self;
        for _ in 0..k {
            x = x.square();
        }
        x
    }
    pub fn pow(self, mut e: u64) -> Ext {
        let (mut b, mut r) = (self, Ext::ONE);
        while e > 0 {
            if e & 1 == 1 {
                r = r * b;
            }
            b = b.square();
            e >>= 1;
        }
        r
    }
    /// The inverse, by solving a * b = 1 as a 5x5 linear system over Fp (Gauss-Jordan). Zero maps to zero.
    pub fn inverse(self) -> Ext {
        // Column j of the multiplication matrix is a * X^j.
        let mut m = [[Fp::ZERO; 6]; 5];
        let mut col = self;
        for j in 0..5 {
            for i in 0..5 {
                m[i][j] = col.0[i];
            }
            col = col * Ext::basis(1);
        }
        m[0][5] = Fp::ONE;
        for c in 0..5 {
            let Some(piv) = (c..5).find(|&r| m[r][c] != Fp::ZERO) else { return Ext::ZERO };
            m.swap(c, piv);
            let inv = m[c][c].inverse();
            for j in c..6 {
                m[c][j] *= inv;
            }
            for r in 0..5 {
                if r != c && m[r][c] != Fp::ZERO {
                    let f = m[r][c];
                    for j in c..6 {
                        let v = m[c][j];
                        m[r][j] -= f * v;
                    }
                }
            }
        }
        Ext(core::array::from_fn(|i| m[i][5]))
    }
    pub fn cube(self) -> Ext {
        self.square() * self
    }
}

impl Add for Ext {
    type Output = Ext;
    fn add(self, o: Ext) -> Ext {
        Ext(core::array::from_fn(|i| self.0[i] + o.0[i]))
    }
}
impl Sub for Ext {
    type Output = Ext;
    fn sub(self, o: Ext) -> Ext {
        Ext(core::array::from_fn(|i| self.0[i] - o.0[i]))
    }
}
impl Neg for Ext {
    type Output = Ext;
    fn neg(self) -> Ext {
        Ext::ZERO - self
    }
}
impl Mul for Ext {
    type Output = Ext;
    fn mul(self, o: Ext) -> Ext {
        // Schoolbook product into 9 coefficients, accumulated without reduction where it is safe.
        let (a, b) = (self.0, o.0);
        let mut c = [0u64; 9];
        for i in 0..5 {
            for j in 0..5 {
                c[i + j] += reduce(a[i].0 as u64 * b[j].0 as u64) as u64;
            }
        }
        // X^5 = 1 - X^2: c[k] X^k for k >= 5 adds c[k] to X^(k-5) and subtracts it from X^(k-3).
        let f = |x: u64| Fp((x % P as u64) as u32);
        let mut r = [Fp::ZERO; 9];
        for k in 0..9 {
            r[k] = f(c[k]);
        }
        for k in (5..9).rev() {
            let v = r[k];
            r[k - 5] += v;
            r[k - 3] -= v;
        }
        Ext([r[0], r[1], r[2], r[3], r[4]])
    }
}
impl Mul<Fp> for Ext {
    type Output = Ext;
    fn mul(self, s: Fp) -> Ext {
        self.scale(s)
    }
}
impl AddAssign for Ext {
    fn add_assign(&mut self, o: Ext) {
        *self = *self + o;
    }
}
impl SubAssign for Ext {
    fn sub_assign(&mut self, o: Ext) {
        *self = *self - o;
    }
}
impl MulAssign for Ext {
    fn mul_assign(&mut self, o: Ext) {
        *self = *self * o;
    }
}

/// Inverts every element with one inversion (Montgomery's trick). Every element must be non-zero.
pub fn batch_inverse(v: &[Ext]) -> alloc::vec::Vec<Ext> {
    let mut acc = alloc::vec::Vec::with_capacity(v.len());
    let mut run = Ext::ONE;
    for x in v {
        acc.push(run);
        run = run * *x;
    }
    let mut inv = run.inverse();
    let mut out = alloc::vec![Ext::ZERO; v.len()];
    for i in (0..v.len()).rev() {
        out[i] = acc[i] * inv;
        inv = inv * v[i];
    }
    out
}
