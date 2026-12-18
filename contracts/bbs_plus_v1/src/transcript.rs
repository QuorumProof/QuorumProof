
extern crate alloc;

use alloc::vec::Vec;
use sha2::{Sha256, Digest};
use crate::primitives::Fr;
use crate::errors::BbsResult;

/// Fiat-Shamir transcript for generating challenges
/// Uses SHA-256 and domain separation for cryptographic security
#[derive(Clone)]
pub struct Transcript {
    domain_separator: Vec<u8>,
    hash_state: Sha256,
}

impl Transcript {
    /// Create a new transcript with domain separation
    pub fn new(domain: &[u8]) -> Self {
        let mut hasher = Sha256::new();
        hasher.update(b"QuorumProof-Transcript-v1");
        hasher.update(domain);

        Transcript {
            domain_separator: domain.to_vec(),
            hash_state: hasher,
        }
    }

    /// Append labeled data to transcript
    pub fn append(&mut self, label: &[u8], data: &[u8]) {
        // Length-encoding prevents collision attacks. Use saturating
        // conversion so oversized labels/data cannot silently truncate
        // (which would let two different lengths collide in the transcript).
        let label_len = u32::try_from(label.len()).unwrap_or(u32::MAX);
        let data_len = u32::try_from(data.len()).unwrap_or(u32::MAX);
        self.hash_state.update(&label_len.to_le_bytes());
        self.hash_state.update(label);
        self.hash_state.update(&data_len.to_le_bytes());
        self.hash_state.update(data);
    }

    /// Append a scalar to the transcript
    pub fn append_scalar(&mut self, label: &[u8], scalar: &Fr) {
        self.append(label, &scalar.to_bytes());
    }

    /// Append a 48-byte compressed G1 point
    pub fn append_g1(&mut self, label: &[u8], point_bytes: &[u8; 48]) {
        self.append(label, point_bytes);
    }

    /// Append a 96-byte compressed G2 point
    pub fn append_g2(&mut self, label: &[u8], point_bytes: &[u8; 96]) {
        self.append(label, point_bytes);
    }

    /// Squeeze a challenge as an Fr scalar via wide (64-byte) reduction.
    ///
    /// A naive 32-byte hash truncated straight into `Fr::from_bytes` rejects
    /// roughly half of all outputs (BLS12-381's scalar field is ~255 bits,
    /// so a uniform 256-bit value is about as likely to land at or above the
    /// modulus as below it) -- that's not a rare edge case to special-case
    /// away, it's a coin flip on every single call. Squeezing 64 bytes and
    /// reducing mod r (`Fr::from_bytes_wide`) is the standard fix and never
    /// fails.
    pub fn squeeze_challenge(&mut self) -> BbsResult<Fr> {
        // squeeze_bytes resets hash_state as a side effect; squeeze on a
        // fork so squeeze_challenge stays non-destructive to `self`, same
        // as the old single-shot finalize() did.
        let wide = self.fork().squeeze_bytes(64);
        let mut challenge_bytes = [0u8; 64];
        challenge_bytes.copy_from_slice(&wide);
        Ok(Fr::from_bytes_wide(&challenge_bytes))
    }

    /// Squeeze multiple bytes (for arbitrary challenge generation)
    pub fn squeeze_bytes(&mut self, length: usize) -> Vec<u8> {
        // Guard against zero-length requests: nothing to squeeze, and we
        // must not touch the hash state.
        if length == 0 {
            return Vec::new();
        }

        let mut output = Vec::with_capacity(length);
        let mut hasher = Sha256::new();
        hasher.update(self.hash_state.finalize_reset());

        while output.len() < length {
            let hash = hasher.clone().finalize();
            let remaining = length - output.len();
            let to_add = remaining.min(hash.len());
            // Explicit bounds check: `to_add` is always <= hash.len() (32),
            // so this slice can never panic.
            if to_add == 0 || to_add > hash.len() {
                break;
            }
            output.extend_from_slice(&hash[..to_add]);
            hasher.update(&hash);
        }

        output.truncate(length);
        output
    }

    /// Create independent instance for batch operations
    pub fn fork(&self) -> Transcript {
        Transcript {
            domain_separator: self.domain_separator.clone(),
            hash_state: self.hash_state.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_transcript_deterministic() {
        let mut t1 = Transcript::new(b"test-domain");
        t1.append(b"label1", b"data1");
        let c1 = t1.squeeze_challenge().unwrap();

        let mut t2 = Transcript::new(b"test-domain");
        t2.append(b"label1", b"data1");
        let c2 = t2.squeeze_challenge().unwrap();

        assert_eq!(c1, c2);
    }

    #[test]
    fn test_transcript_domain_separation() {
        let mut t1 = Transcript::new(b"domain1");
        t1.append(b"label", b"data");
        let c1 = t1.squeeze_challenge().unwrap();

        let mut t2 = Transcript::new(b"domain2");
        t2.append(b"label", b"data");
        let c2 = t2.squeeze_challenge().unwrap();

        assert_ne!(c1, c2);
    }

    #[test]
    fn test_transcript_append_order_matters() {
        let mut t1 = Transcript::new(b"test");
        t1.append(b"label1", b"data1");
        t1.append(b"label2", b"data2");
        let c1 = t1.squeeze_challenge().unwrap();

        let mut t2 = Transcript::new(b"test");
        t2.append(b"label2", b"data2");
        t2.append(b"label1", b"data1");
        let c2 = t2.squeeze_challenge().unwrap();

        assert_ne!(c1, c2);
    }

    #[test]
    fn test_transcript_byte_squeezing() {
        let mut t = Transcript::new(b"test");
        t.append(b"data", b"test");
        let bytes = t.squeeze_bytes(64);
        assert_eq!(bytes.len(), 64);
    }

    #[test]
    fn test_squeeze_bytes_zero_length() {
        let mut t = Transcript::new(b"test");
        t.append(b"data", b"test");
        let bytes = t.squeeze_bytes(0);
        assert!(bytes.is_empty());
    }

    #[test]
    fn test_squeeze_bytes_various_lengths() {
        for len in [0usize, 1, 31, 32, 33, 63, 64, 65, 128] {
            let mut t = Transcript::new(b"test");
            t.append(b"data", b"test");
            let bytes = t.squeeze_bytes(len);
            assert_eq!(bytes.len(), len);
        }
    }

    #[test]
    fn test_squeeze_challenge_never_panics() {
        // Regression for #2093: squeeze_challenge must never panic,
        // regardless of transcript contents or repeated squeezing.
        let mut t = Transcript::new(b"fuzz-regression");
        t.append(b"", b"");
        for i in 0..64u32 {
            t.append(b"label", &i.to_le_bytes());
            let _ = t.squeeze_challenge().unwrap();
        }
    }

    #[test]
    fn test_append_empty_and_large_labels() {
        let mut t = Transcript::new(b"test");
        t.append(b"", b"");
        t.append(&[0u8; 1024], &[1u8; 1024]);
        let c = t.squeeze_challenge().unwrap();
        let mut t2 = Transcript::new(b"test");
        t2.append(b"", b"");
        t2.append(&[0u8; 1024], &[1u8; 1024]);
        assert_eq!(c, t2.squeeze_challenge().unwrap());
    }
}
