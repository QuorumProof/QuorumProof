// Fuzz testing for credential issuance
// Run with: cargo fuzz run fuzz_issue_credential

#![no_main]
use libfuzzer_sys::fuzz_target;
use soroban_sdk::{Bytes, Env, Address};

// Mock contract for fuzzing
mod contract {
    use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Bytes, Env, String, Vec};

    #[contracterror]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
    pub enum ContractError {
        CredentialNotFound = 1,
        InvalidInput = 2,
        Overflow = 3,
        DuplicateRequest = 4,
        RateLimited = 5,
    }

    #[contracttype]
    #[derive(Clone, Debug, Eq, PartialEq)]
    pub enum CredentialStatus {
        Valid = 0,
        Suspended = 1,
        Revoked = 2,
    }

    #[contracttype]
    #[derive(Clone)]
    pub struct Credential {
        pub id: u64,
        pub subject: Address,
        pub issuer: Address,
        pub credential_type: u32,
        pub metadata_hash: Bytes,
        pub revoked: bool,
        pub suspended: bool,
        pub status: CredentialStatus,
        pub expires_at: Option<u64>,
        pub version: u32,
    }

    #[contracttype]
    pub enum DataKey {
        Credential(u64),
        CredentialCount,
        Nonce(u64),
    }

    #[contract]
    pub struct QuorumProofContract;

    #[contractimpl]
    impl QuorumProofContract {
        pub fn issue_credential(
            env: Env,
            issuer: Address,
            subject: Address,
            credential_type: u32,
            metadata_hash: Bytes,
            expires_at: Option<u64>,
            _nonce: u64,
        ) -> Result<u64, ContractError> {
            // Validate inputs
            if metadata_hash.is_empty() {
                return Err(ContractError::InvalidInput);
            }

            // Reject duplicate requests (same nonce already processed)
            if env
                .storage()
                .persistent()
                .get::<_, bool>(&DataKey::Nonce(_nonce))
                .unwrap_or(false)
            {
                return Err(ContractError::DuplicateRequest);
            }

            // Get next credential ID without panicking on storage errors
            let count: u64 = match env.storage().persistent().get(&DataKey::CredentialCount) {
                Some(v) => v,
                None => 0,
            };

            // Checked arithmetic: return structured error instead of panicking
            let id = match count.checked_add(1) {
                Some(id) => id,
                None => return Err(ContractError::Overflow),
            };

            // Create credential
            let credential = Credential {
                id,
                subject,
                issuer,
                credential_type,
                metadata_hash,
                revoked: false,
                suspended: false,
                status: CredentialStatus::Valid,
                expires_at,
                version: 1,
            };

            // Store credential
            env.storage()
                .persistent()
                .set(&DataKey::Credential(id), &credential);
            env.storage()
                .persistent()
                .set(&DataKey::CredentialCount, &id);
            env.storage()
                .persistent()
                .set(&DataKey::Nonce(_nonce), &true);

            Ok(id)
        }

        pub fn get_credential(env: Env, credential_id: u64) -> Result<Credential, ContractError> {
            match env
                .storage()
                .persistent()
                .get(&DataKey::Credential(credential_id))
            {
                Some(cred) => Ok(cred),
                None => Err(ContractError::CredentialNotFound),
            }
        }

        /// Batch issuance: returns a structured error instead of panicking on
        /// duplicate/rate-limited requests or arithmetic overflow.
        pub fn issue_batch(
            env: Env,
            issuer: Address,
            subject: Address,
            credential_type: u32,
            metadata_hashes: Vec<Bytes>,
            expires_at: Option<u64>,
            base_nonce: u64,
        ) -> Result<Vec<u64>, ContractError> {
            if metadata_hashes.is_empty() {
                return Err(ContractError::InvalidInput);
            }

            let mut ids = Vec::new(&env);
            for (i, metadata_hash) in metadata_hashes.iter().enumerate() {
                let nonce = match base_nonce.checked_add(i as u64) {
                    Some(n) => n,
                    None => return Err(ContractError::Overflow),
                };
                let id = Self::issue_credential(
                    env.clone(),
                    issuer.clone(),
                    subject.clone(),
                    credential_type,
                    metadata_hash,
                    expires_at,
                    nonce,
                )?;
                ids.push_back(id);
            }
            Ok(ids)
        }
    }
}

fuzz_target!(|data: &[u8]| {
    if data.len() < 32 {
        return; // Need minimum data for fuzzing
    }

    let env = Env::default();
    env.mock_all_auths();

    // Parse fuzz input
    let issuer = Address::generate(&env);
    let subject = Address::generate(&env);
    let credential_type = u32::from_le_bytes([data[0], data[1], data[2], data[3]]);
    let expires_at = if data[4] > 128 {
        Some(u64::from_le_bytes([
            data[5], data[6], data[7], data[8], data[9], data[10], data[11], data[12],
        ]))
    } else {
        None
    };

    // Metadata hash from remaining data
    let metadata_hash = Bytes::from_slice(&env, &data[13..]);

    // Skip if metadata is empty (invalid)
    if metadata_hash.is_empty() {
        return;
    }

    // Try to issue credential
    let contract_id = env.register_contract(None, contract::QuorumProofContract);
    let client = contract::QuorumProofContractClient::new(&env, &contract_id);

    if let Ok(id) = client.issue_credential(&issuer, &subject, &credential_type, &metadata_hash, &expires_at, &0u64) {
        // Verify credential was stored correctly
        if let Ok(cred) = client.get_credential(&id) {
            assert_eq!(cred.id, id);
            assert_eq!(cred.subject, subject);
            assert_eq!(cred.issuer, issuer);
            assert_eq!(cred.credential_type, credential_type);
            assert_eq!(cred.metadata_hash, metadata_hash);
            assert!(!cred.revoked);
            assert_eq!(cred.expires_at, expires_at);
        }
    }

    // Duplicate nonce must return a structured error, not panic
    let _ = client.issue_credential(&issuer, &subject, &credential_type, &metadata_hash, &expires_at, &0u64);

    // Batch issuance must never panic on arbitrary input
    let mut hashes = soroban_sdk::Vec::new(&env);
    hashes.push_back(metadata_hash.clone());
    let _ = client.issue_batch(&issuer, &subject, &credential_type, &hashes, &expires_at, &1u64);

    // Missing credential must return CredentialNotFound, not panic
    let _ = client.get_credential(&u64::MAX);
});

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[test]
    fn minimized_crash_input_does_not_panic() {
        // Minimized input from fuzz_batch_operations crash (#2090)
        let data: &[u8] = &[0u8; 32];
        let env = Env::default();
        env.mock_all_auths();

        let issuer = Address::generate(&env);
        let subject = Address::generate(&env);
        let metadata_hash = Bytes::from_slice(&env, &data[13..]);
        let contract_id = env.register_contract(None, contract::QuorumProofContract);
        let client = contract::QuorumProofContractClient::new(&env, &contract_id);

        // Duplicate nonce returns DuplicateRequest instead of panicking
        assert!(client
            .issue_credential(&issuer, &subject, &0u32, &metadata_hash, &None, &0u64)
            .is_ok());
        assert_eq!(
            client.issue_credential(&issuer, &subject, &0u32, &metadata_hash, &None, &0u64),
            Err(contract::ContractError::DuplicateRequest)
        );

        // Missing credential returns CredentialNotFound
        assert_eq!(
            client.get_credential(&u64::MAX),
            Err(contract::ContractError::CredentialNotFound)
        );

        // Batch issuance with duplicate nonces returns structured error
        let mut hashes = soroban_sdk::Vec::new(&env);
        hashes.push_back(metadata_hash.clone());
        assert_eq!(
            client.issue_batch(&issuer, &subject, &0u32, &hashes, &None, &0u64),
            Err(contract::ContractError::DuplicateRequest)
        );
    }
}
