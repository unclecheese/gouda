use std::fs;
use std::io;
use std::path::Path;

// The one secret Rust holds: a 32-byte data key that stored integration tokens are encrypted under,
// kept in the OS keychain through the `keyring` crate. The service receives it in its environment.
//
// The file fallback is deliberate. Keychain item ACLs bind to the code signature, so while Gouda ships
// ad-hoc signed, every rebuild re-prompts or loses access. A dev build uses a 0600 file instead.

const SERVICE: &str = "gouda";
const ACCOUNT: &str = "data-key";
const FALLBACK: &str = "data.key";

fn generate() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("the OS refused to provide random bytes");
    hex::encode(bytes)
}

fn is_key(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn from_file(path: &Path) -> Option<String> {
    let value = fs::read_to_string(path).ok()?;
    let value = value.trim().to_string();
    is_key(&value).then_some(value)
}

fn to_file(path: &Path, key: &str) -> io::Result<()> {
    fs::write(path, key)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

/// The data key for this installation, creating it on first run. `use_keychain` is false for a dev
/// build, whose keychain ACL would not survive a rebuild.
pub fn data_key(user_data_dir: &Path, use_keychain: bool) -> String {
    let entry = use_keychain.then(|| keyring::Entry::new(SERVICE, ACCOUNT).ok()).flatten();
    if let Some(existing) = entry.as_ref().and_then(|e| e.get_password().ok()) {
        if is_key(&existing) {
            return existing;
        }
    }

    let fallback = user_data_dir.join(FALLBACK);
    // An existing fallback file beats minting a new key: tokens are already encrypted under it.
    if let Some(existing) = from_file(&fallback) {
        return existing;
    }

    let key = generate();
    if let Some(entry) = entry.as_ref() {
        if entry.set_password(&key).is_ok() {
            return key;
        }
    }
    if let Err(error) = to_file(&fallback, &key) {
        eprintln!("[keychain] could not store the data key: {error}");
    }
    key
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_is_sixty_four_lowercase_hex_digits() {
        let key = generate();
        assert!(is_key(&key), "{key}");
        assert!(!is_key(""));
        assert!(!is_key(&"a".repeat(63)));
        assert!(!is_key(&"A".repeat(64)));
        assert!(!is_key(&"z".repeat(64)));
    }

    #[test]
    fn the_fallback_file_round_trips_and_rejects_junk() {
        let dir = std::env::temp_dir().join(format!("gouda-key-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FALLBACK);
        let key = generate();
        to_file(&path, &key).unwrap();
        assert_eq!(from_file(&path).as_deref(), Some(key.as_str()));
        fs::write(&path, "not a key").unwrap();
        assert_eq!(from_file(&path), None);
        fs::remove_dir_all(&dir).ok();
    }
}
