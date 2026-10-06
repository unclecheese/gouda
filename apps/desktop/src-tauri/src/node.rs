use std::path::{Path, PathBuf};
use std::process::Command;

/// Type stripping is on by default from 22.18, and the service runs its TypeScript directly.
pub const MINIMUM: (u32, u32, u32) = (22, 18, 0);

pub fn parse_version(text: &str) -> Option<(u32, u32, u32)> {
    let mut parts = text.trim().trim_start_matches('v').split('.').map(|p| p.parse::<u32>().ok());
    Some((parts.next()??, parts.next()??, parts.next()??))
}

fn version_of(node: &Path) -> Option<(u32, u32, u32)> {
    let output = Command::new(node).arg("-v").output().ok()?;
    parse_version(&String::from_utf8_lossy(&output.stdout))
}

/// Every `node` on PATH, then nvm installs newest first, then the usual Homebrew locations. A GUI
/// launch and a shell with nvm's default loaded first both hide newer installs, so PATH alone isn't enough.
fn candidates() -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).map(|dir| dir.join("node")).collect())
        .unwrap_or_default();
    let nvm_dir = std::env::var_os("NVM_DIR")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".nvm")));
    if let Some(Ok(entries)) = nvm_dir.map(|dir| std::fs::read_dir(dir.join("versions/node"))) {
        let mut installs: Vec<(Option<(u32, u32, u32)>, PathBuf)> = entries
            .filter_map(Result::ok)
            .map(|entry| (parse_version(&entry.file_name().to_string_lossy()), entry.path().join("bin/node")))
            .collect();
        installs.sort_by(|a, b| b.0.cmp(&a.0));
        found.extend(installs.into_iter().map(|(_, path)| path));
    }
    found.push(PathBuf::from("/opt/homebrew/bin/node"));
    found.push(PathBuf::from("/usr/local/bin/node"));
    let mut unique = Vec::new();
    for path in found {
        if path.is_file() && !unique.contains(&path) {
            unique.push(path);
        }
    }
    unique
}

/// The Node to run the service with: `preferred` when given, otherwise the first new-enough install.
pub fn find(preferred: Option<&Path>) -> Result<PathBuf, String> {
    let (major, minor, patch) = MINIMUM;
    let needed = format!("Gouda needs Node {major}.{minor}.{patch} or newer");
    if let Some(node) = preferred {
        return match version_of(node) {
            Some(version) if version >= MINIMUM => Ok(node.to_path_buf()),
            Some((a, b, c)) => Err(format!("{needed}, but GOUDA_NODE ({}) is v{a}.{b}.{c}.", node.display())),
            None => Err(format!("{needed}, but GOUDA_NODE ({}) didn't run.", node.display())),
        };
    }
    let mut too_old = Vec::new();
    for node in candidates() {
        match version_of(&node) {
            Some(version) if version >= MINIMUM => return Ok(node),
            Some((a, b, c)) => too_old.push(format!("v{a}.{b}.{c} at {}", node.display())),
            None => {}
        }
    }
    if too_old.is_empty() {
        Err(format!("{needed}, and none was found. Install it (e.g. `brew install node`) or set GOUDA_NODE."))
    } else {
        Err(format!("{needed}. Found only {}. Install a newer one or set GOUDA_NODE.", too_old.join(", ")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_node_versions() {
        assert_eq!(parse_version("v20.20.2\n"), Some((20, 20, 2)));
        assert_eq!(parse_version("26.10.0"), Some((26, 10, 0)));
        assert_eq!(parse_version("node"), None);
    }

    #[test]
    fn compares_against_the_minimum() {
        assert!(parse_version("v20.20.2").unwrap() < MINIMUM);
        assert!(parse_version("v22.17.9").unwrap() < MINIMUM);
        assert!(parse_version("v22.18.0").unwrap() >= MINIMUM);
        assert!(parse_version("v24.19.0").unwrap() >= MINIMUM);
    }
}
