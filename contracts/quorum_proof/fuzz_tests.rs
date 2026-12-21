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
    }

    #[contracttype]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
    pub enum CredentialStatus {
        Valid = 0,
        Suspended = 1,
        Revoked = 2,
        Expired = 3,
    }

    #[contracttype]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
    pub enum CredentialStatus {
        Valid = 0,
        Revoked = 1,
        Suspended = 2,
        Expired = 3,
    }

    #[contracttype]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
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
            if metadata_hash.is_empty() || credential_type == 0 {
                return Err(ContractError::InvalidInput);
            }

            // Reject already-expired credentials at issuance time
            if let Some(exp) = expires_at {
                if exp <= env.ledger().timestamp() {
                    return Err(ContractError::InvalidInput);
                }
            }

            // Get next credential ID using checked arithmetic
            let count: u64 = env
                .storage()
                .persistent()
                .get(&DataKey::CredentialCount)
                .unwrap_or(0);

            let id = count.checked_add(1).ok_or(ContractError::InvalidInput)?;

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
            env.storage()
                .persistent()
                .get(&DataKey::Credential(credential_id))
                .ok_or(ContractError::CredentialNotFound)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_zero_credential_type() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, contract::QuorumProofContract);
        let client = contract::QuorumProofContractClient::new(&env, &contract_id);
        let issuer = Address::generate(&env);
        let subject = Address::generate(&env);
        let metadata_hash = Bytes::from_slice(&env, &[1u8, 2, 3]);
        let res = client.issue_credential(&issuer, &subject, &0u32, &metadata_hash, &None, &0u64);
        assert_eq!(res, Err(contract::ContractError::InvalidInput));
    }

    #[test]
    fn rejects_already_expired_credential() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, contract::QuorumProofContract);
        let client = contract::QuorumProofContractClient::new(&env, &contract_id);
        let issuer = Address::generate(&env);
        let subject = Address::generate(&env);
        let metadata_hash = Bytes::from_slice(&env, &[1u8, 2, 3]);
        let res = client.issue_credential(
            &issuer,
            &subject,
            &1u32,
            &metadata_hash,
            &Some(0u64),
            &0u64,
        );
        assert_eq!(res, Err(contract::ContractError::InvalidInput));
    }

    #[test]
    fn rejects_empty_metadata_hash() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, contract::QuorumProofContract);
        let client = contract::QuorumProofContractClient::new(&env, &contract_id);
        let issuer = Address::generate(&env);
        let subject = Address::generate(&env);
        let metadata_hash = Bytes::new(&env);
        let res = client.issue_credential(&issuer, &subject, &1u32, &metadata_hash, &None, &0u64);
        assert_eq!(res, Err(contract::ContractError::InvalidInput));
    }

    #[test]
    fn handles_count_overflow() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, contract::QuorumProofContract);
        env.as_contract(&contract_id, || {
            env.storage()
                .persistent()
                .set(&contract::DataKey::CredentialCount, &u64::MAX);
        });
        let client = contract::QuorumProofContractClient::new(&env, &contract_id);
        let issuer = Address::generate(&env);
        let subject = Address::generate(&env);
        let metadata_hash = Bytes::from_slice(&env, &[1u8, 2, 3]);
        let res = client.issue_credential(&issuer, &subject, &1u32, &metadata_hash, &None, &0u64);
        assert_eq!(res, Err(contract::ContractError::Overflow));
    }

    #[test]
    fn get_missing_credential_returns_error() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, contract::QuorumProofContract);
        let client = contract::QuorumProofContractClient::new(&env, &contract_id);
        let res = client.get_credential(&42u64);
        assert_eq!(res, Err(contract::ContractError::CredentialNotFound));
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

    // Skip invalid credential types (must be >= 1)
    if credential_type == 0 {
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
            assert!(!cred.suspended);
            assert_eq!(cred.status, contract::CredentialStatus::Valid);
            assert_eq!(cred.version, 1);
            assert_eq!(cred.expires_at, expires_at);
            assert_eq!(cred.version, 1);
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
