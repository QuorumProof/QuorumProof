
extern crate alloc;

use alloc::vec::Vec;
use sha2::{Sha256, Digest};
use crate::primitives::Fr;
use crate::errors::{BbsError, BbsResult};

/// Maximum number of bytes a single `squeeze_bytes` call may request.
/// Bounds allocation so fuzz-driven inputs cannot trigger huge allocations.
pub const MAX_SQUEEZE_BYTES: usize = 1024;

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
        // Length-encoding prevents collision attacks. Use 64-bit lengths so
        // large labels/data cannot silently truncate (and collide) via `as u32`.
        self.hash_state.update(&(label.len() as u64).to_le_bytes());
        self.hash_state.update(label);
        self.hash_state.update(&(data.len() as u64).to_le_bytes());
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
        let wide = self.fork().squeeze_bytes(64)?;
        let mut challenge_bytes = [0u8; 64];
        // `squeeze_bytes` guarantees exactly `length` bytes on success, but
        // guard defensively so a mismatch can never panic here.
        if wide.len() != challenge_bytes.len() {
            return Err(BbsError::TranscriptError);
        }
        challenge_bytes.copy_from_slice(&wide);
        Ok(Fr::from_bytes_wide(&challenge_bytes))
    }

    /// Squeeze multiple bytes (for arbitrary challenge generation).
    ///
    /// Returns an error for zero-length requests or requests exceeding
    /// [`MAX_SQUEEZE_BYTES`] so fuzz-driven lengths cannot panic or cause
    /// unbounded allocation.
    pub fn squeeze_bytes(&mut self, length: usize) -> BbsResult<Vec<u8>> {
        if length == 0 || length > MAX_SQUEEZE_BYTES {
            return Err(BbsError::TranscriptError);
        }

        let mut output = Vec::with_capacity(length);
        let mut hasher = Sha256::new();
        hasher.update(self.hash_state.finalize_reset());

        while output.len() < length {
            let hash = hasher.clone().finalize();
            let to_add = (length - output.len()).min(32);
            output.extend_from_slice(&hash[..to_add]);
            hasher.update(&hash);
        }

        output.truncate(length);
        Ok(output)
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
        let bytes = t.squeeze_bytes(64).unwrap();
        assert_eq!(bytes.len(), 64);
    }

    #[test]
    fn test_transcript_squeeze_zero_length_errors() {
        let mut t = Transcript::new(b"test");
        assert!(t.squeeze_bytes(0).is_err());
    }

    #[test]
    fn test_transcript_squeeze_oversized_errors() {
        let mut t = Transcript::new(b"test");
        assert!(t.squeeze_bytes(MAX_SQUEEZE_BYTES + 1).is_err());
        assert!(t.squeeze_bytes(usize::MAX).is_err());
        assert!(t.squeeze_bytes(MAX_SQUEEZE_BYTES).is_ok());
    }
}
