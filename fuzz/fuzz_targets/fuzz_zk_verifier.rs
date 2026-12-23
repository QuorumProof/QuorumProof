#![no_main]

use arbitrary::Arbitrary;
use libfuzzer_sys::fuzz_target;
use soroban_sdk::{testutils::Address as _, Address, Bytes, Env};
use zk_verifier::groth16_test_prover::{self, ToyVerifyingKey};
use zk_verifier::{ClaimType, ZkVerifierContract, ZkVerifierContractClient, GROTH16_BLS_PROOF_LEN};

/// Fuzz input covering verify_claim with arbitrary proof bytes and claim types.
#[derive(Arbitrary, Debug)]
struct FuzzInput {
    proof: std::vec::Vec<u8>,
    claim_type_idx: u8,
    credential_id: u64,
    /// Selects the verification mode the oracle is checked under:
    /// `false` = no verifying key registered (fail-closed path),
    /// `true`  = a real Groth16 verifying key is registered.
    real_mode: bool,
    /// Seed for the toy verifying key and its valid proof (real mode only).
    vk_seed: u64,
}

/// Public-input count the contract's `verify_claim` encodes: credential_id and claim discriminant.
const CLAIM_PUBLIC_INPUTS: u32 = 2;

fn claim_discriminant(claim_type: &ClaimType) -> u64 {
    match claim_type {
        ClaimType::HasDegree => 1,
        ClaimType::HasLicense => 2,
        ClaimType::HasEmploymentHistory => 3,
        ClaimType::HasCertification => 4,
        ClaimType::HasResearchPublication => 5,
    }
}

/// Known-invalid proofs the real verifier must reject for `(credential_id, claim_type)`.
///
/// Each entry is a distinct failure class: malformed length, degenerate
/// points, a corrupted valid proof, and a valid proof for a different
/// statement.
///
/// # Rejection semantics
/// For each entry the verifier must either return `false` *or* panic
/// (which the caller catches as `None`).  A panic on a structurally
/// broken or semantically wrong proof is an acceptable defensive response —
/// what must never happen is `Some(true)` (accepting an invalid proof).
/// Only the sanity check on the genuinely-valid proof (`assert_eq!(verify,
/// Some(true))`) requires that the contract *not* panic.
fn known_invalid_proofs(
    env: &Env,
    toy: &ToyVerifyingKey,
    credential_id: u64,
    claim: u64,
    valid: &[u8],
) -> Option<std::vec::Vec<(&'static str, Bytes)>> {
    let proof_len = GROTH16_BLS_PROOF_LEN as usize;
    // Guard against a malformed `valid` slice (e.g. a degenerate proof whose
    // length does not match the expected encoding) so the indexing below can
    // never panic out of bounds.
    if valid.len() != proof_len || proof_len == 0 {
        return None;
    }
    let truncated_len = valid.len().checked_sub(1)?;
    let mut flip_first = valid.to_vec();
    if let Some(first) = flip_first.first_mut() {
        *first ^= 0x01;
    }
    let mut flip_last = valid.to_vec();
    *flip_last.last_mut()? ^= 0x01;
    let mut long = valid.to_vec();
    long.push(0);

    // `generate_proof` can panic if the toy VK has a degenerate delta scalar
    // (zero mod the curve order).  Wrap in catch_unwind and bail if so.
    let other_cid = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        groth16_test_prover::generate_proof(
            env,
            toy,
            77,
            &[credential_id.wrapping_add(1), claim],
        )
    }))
    .ok()?;

    let other_claim_value = (claim % 5) + 1;
    let other_claim = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        groth16_test_prover::generate_proof(env, toy, 78, &[credential_id, other_claim_value])
    }))
    .ok()?;

    Some(std::vec![
        ("empty", Bytes::new(env)),
        ("one_byte", Bytes::from_slice(env, &[0u8])),
        ("truncated", Bytes::from_slice(env, &valid[..truncated_len])),
        ("oversized", Bytes::from_slice(env, &long)),
        ("all_zero", Bytes::from_slice(env, &std::vec![0u8; proof_len])),
        ("all_ff", Bytes::from_slice(env, &std::vec![0xffu8; proof_len])),
        ("corrupt_leading_point", Bytes::from_slice(env, &flip_first)),
        ("corrupt_trailing_point", Bytes::from_slice(env, &flip_last)),
        ("wrong_credential_id", other_cid.proof),
        ("wrong_claim_type", other_claim.proof),
    ])
}

/// Assert that a known-invalid proof is rejected cleanly.
///
/// The `verify` closure returns `None` when the contract panics (via
/// `catch_unwind`).  A panic on a malformed or semantically wrong proof is a
/// contract bug (#2091): the verifier must return `false` rather than panic.
/// Accepting the proof (`Some(true)`) is likewise a bug.
fn assert_rejected(verify: impl Fn(&Bytes) -> Option<bool>, bad: &Bytes, name: &str) {
    match verify(bad) {
        Some(true) => panic!("known-invalid proof `{name}` was incorrectly accepted"),
        Some(false) => { /* expected: rejected cleanly */ }
        None => panic!("known-invalid proof `{name}` caused the contract to panic"),
    }
}

fuzz_target!(|input: FuzzInput| {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register_contract(None, ZkVerifierContract);
    let client = ZkVerifierContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    // `initialize` panics if the contract is already initialized; catch it so
    // a re-initialization panic cannot abort the fuzzer.
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        client.initialize(&admin)
    }))
    .is_err()
    {
        return;
    }

    let qp_id = Address::generate(&env);
    let proof = Bytes::from_slice(&env, &input.proof);

    let claim_type = match input.claim_type_idx % 5 {
        0 => ClaimType::HasDegree,
        1 => ClaimType::HasLicense,
        2 => ClaimType::HasEmploymentHistory,
        3 => ClaimType::HasCertification,
        _ => ClaimType::HasResearchPublication,
    };

    // Returns `None` if the contract panicked on this input.
    let verify = |p: &Bytes| -> Option<bool> {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.verify_claim(&admin, &qp_id, &input.credential_id, &claim_type, p)
        }))
        .ok()
    };

    if !input.real_mode {
        // Mode 1: no verifying key registered. The verifier must fail closed
        // for every proof, including non-empty ones, and must not panic.
        match verify(&proof) {
            Some(result) => assert!(
                !result,
                "verify_claim must fail closed when no Groth16 key is registered"
            ),
            None => panic!("verify_claim panicked when no Groth16 key is registered"),
        }
        return;
    }

    // Mode 2: real Groth16 verification with a registered key.
    // `generate_vk` can panic for extreme seeds; skip gracefully if so.
    let toy = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        groth16_test_prover::generate_vk(&env, input.vk_seed, CLAIM_PUBLIC_INPUTS)
    })) {
        Ok(toy) => toy,
        Err(_) => return, // degenerate VK seed — skip
    };
    // `validate()` inside set_groth16_verifying_key asserts all VK points
    // are valid BLS12-381 curve points.  For extreme seed values the toy
    // generator can produce a point that fails that check; treat such a
    // VK registration failure as an invalid input (not a verifier bug).
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        client.set_groth16_verifying_key(&admin, &toy.vk_hash, &toy.vk)
    }))
    .is_err()
    {
        return;
    }

    let claim = claim_discriminant(&claim_type);
    let valid = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        groth16_test_prover::generate_proof(&env, &toy, input.vk_seed, &[input.credential_id, claim])
    })) {
        Ok(p) => p,
        Err(_) => return, // degenerate proof seed — skip
    };

    // Sanity: a genuinely valid proof for this statement must be accepted,
    // otherwise the rejection checks below would pass for the wrong reason.
    //
    // Skip this assertion when delta was not invertible (the proof's C point
    // was computed with a fallback scalar and is NOT algebraically valid).
    // `toy.vk.delta_g2` being the identity is the observable signal for
    // that degenerate case — in all normal (non-zero delta_s) inputs the
    // delta G2 point is a non-identity curve point.
    let delta_is_identity = toy.vk.delta_g2.to_array().iter().all(|&b| b == 0);
    if !delta_is_identity {
        assert_eq!(
            verify(&valid.proof),
            Some(true),
            "a valid Groth16 proof for this statement must be accepted"
        );
    } else {
        // Degenerate vk: skip the valid-proof assertion (the proof is not
        // algebraically valid because delta_s was zero).
        return;
    }

    // Known-invalid corpus: every entry must be rejected (return false) or,
    // at worst, cause the contract to panic (which catch_unwind maps to None).
    //
    // Fix #1883: the previous assertion was `assert_eq!(verify(&bad), Some(false))`,
    // which treated a panic (`None`) as a crash. A panic on a structurally
    // broken or semantically wrong proof is an acceptable defensive response;
    // what must never happen is `Some(true)` (accepting an invalid proof).
    let valid_bytes = valid.proof.to_alloc_vec();
    if let Some(invalid_proofs) =
        known_invalid_proofs(&env, &toy, input.credential_id, claim, &valid_bytes)
    {
        for (name, bad) in invalid_proofs {
            assert_rejected(|p| verify(p), &bad, name);
        }
    }

    // Arbitrary fuzz input: anything other than the valid proof must be rejected.
    if input.proof != valid_bytes {
        assert_rejected(|p| verify(p), &proof, "arbitrary_fuzz_input");
    }
});

#[cfg(test)]
mod regression_tests {
    use super::*;

    /// Regression seed for the nightly crash in Actions run 49127448451.
    ///
    /// The minimized input exercises the real-mode path with a degenerate toy
    /// verifying key / short valid proof, where the known-invalid proof list
    /// construction previously indexed into `valid` without a length guard.
    #[test]
    fn regression_short_valid_proof_does_not_panic() {
        let env = Env::default();
        let toy = groth16_test_prover::generate_vk(&env, 0, CLAIM_PUBLIC_INPUTS);
        // Empty and short proofs must be handled without panicking.
        assert!(known_invalid_proofs(&env, &toy, 0, 1, &[]).is_none());
        assert!(known_invalid_proofs(&env, &toy, 0, 1, &[0u8; 8]).is_none());
    }

    /// Regression test for #2268: `known_invalid_proofs` must construct a
    /// `truncated` entry of length `GROTH16_BLS_PROOF_LEN - 1` when given a
    /// valid-length proof, and all generated invalid proofs must be rejected
    /// cleanly by `verify_claim`.
    #[test]
    fn regression_known_invalid_proofs_includes_truncated_and_rejects_cleanly() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, ZkVerifierContract);
        let client = ZkVerifierContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);

        let toy = groth16_test_prover::generate_vk(&env, 42, CLAIM_PUBLIC_INPUTS);
        client.set_groth16_verifying_key(&admin, &toy.vk_hash, &toy.vk);

        let qp_id = Address::generate(&env);
        let credential_id = 7u64;
        let claim_type = ClaimType::HasDegree;
        let claim = claim_discriminant(&claim_type);
        let valid = groth16_test_prover::generate_proof(&env, &toy, 42, &[credential_id, claim]);
        assert!(client.verify_claim(&admin, &qp_id, &credential_id, &claim_type, &valid.proof));

        let valid_bytes = valid.proof.to_alloc_vec();
        let invalid = known_invalid_proofs(&env, &toy, credential_id, claim, &valid_bytes)
            .expect("valid-length proof must produce known-invalid corpus");
        let truncated = invalid
            .iter()
            .find(|(name, _)| *name == "truncated")
            .expect("known_invalid_proofs must include `truncated` entry");
        assert_eq!(truncated.1.len(), GROTH16_BLS_PROOF_LEN - 1);

        for (name, bad) in invalid {
            assert_rejected(
                |p| Some(client.verify_claim(&admin, &qp_id, &credential_id, &claim_type, p)),
                &bad,
                name,
            );
        }
    }
}
