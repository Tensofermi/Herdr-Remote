//! Local device keys in the same OpenSSH format used for authentication.

use russh::keys::{self, PrivateKey};

fn err(prefix: &str, e: impl std::fmt::Display) -> String {
    format!("{prefix}: {e}")
}

/// New ed25519 device key: (private OpenSSH text, public "ssh-ed25519 AAAA... comment").
pub fn keygen(comment: &str) -> Result<(crate::DeviceSecret, String), String> {
    let mut seed = zeroize::Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut *seed).map_err(|e| err("random", e))?;
    let pair = keys::ssh_key::private::Ed25519Keypair::from_seed(&seed);
    let key = PrivateKey::new(keys::ssh_key::private::KeypairData::Ed25519(pair), comment)
        .map_err(|e| err("key", e))?;
    let private = key
        .to_openssh(keys::ssh_key::LineEnding::LF)
        .map_err(|e| err("encode", e))?;
    let public = key
        .public_key()
        .to_openssh()
        .map_err(|e| err("encode", e))?;
    Ok((private, public))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_keys_round_trip_as_unencrypted_ed25519() {
        let (private, public) = keygen("device-test").unwrap();
        let key = PrivateKey::from_openssh(private.as_bytes()).unwrap();
        assert_eq!(key.algorithm(), keys::Algorithm::Ed25519);
        assert!(!key.is_encrypted());
        assert!(public.starts_with("ssh-ed25519 "));
        assert!(public.ends_with(" device-test"));
        assert_eq!(key.public_key().to_openssh().unwrap(), public);
        assert_ne!(keygen("device-test").unwrap().1, public);
    }
}
