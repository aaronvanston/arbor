//! Compute's two files beside config.toml: the providers' keys, and the links agents record between a sandbox and
//! the machine and session that started it. Both are written to a temporary file only you can read and moved over
//! the old one under a lock, the way the phone alert secrets are, so neither is ever half written or lost to a
//! second save at once.

use super::ComputeProviderId;
use crate::core_config::replace_file_atomically;
use crate::core_runtime::{core_base_dir, path_to_string};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Not in the Keychain: every update re-signs the app, so macOS would ask again after each one and the background
/// round would stop until someone answered.
const SECRETS_FILE: &str = "compute-secrets.json";
pub(super) const CLAIMS_FILE: &str = "compute-claims.json";
static SECRETS_LOCK: Mutex<()> = Mutex::new(());
static CLAIMS_LOCK: Mutex<()> = Mutex::new(());

/// A provider's API key. It never prints, so a `{:?}` anywhere can't leak it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct ComputeKey(String);

impl ComputeKey {
    pub(crate) fn new(key: &str) -> ComputeKey {
        ComputeKey(key.trim().to_string())
    }

    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ComputeKey {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("ComputeKey([hidden])")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Endpoint {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub key: ComputeKey,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Datacenter {
    pub dc_id: String,
    pub name: String,
    pub cluster_id: Option<String>,
    pub endpoints: Vec<Endpoint>,
    #[serde(default)]
    pub migrated: bool,
}

pub(super) fn valid_display_name(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 64 && name.chars().all(|c| c.is_alphanumeric() || " -_".contains(c))
}

pub(super) fn opaque_id() -> Result<String, String> {
    let mut bytes = [0; 12];
    getrandom::fill(&mut bytes).map_err(|_| "Couldn't create a connection ID.".to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct ComputeSecrets {
    version: u8,
    pub(super) keys: BTreeMap<ComputeProviderId, ComputeKey>,
    pub(super) datacenters: Vec<Datacenter>,
}

pub(crate) fn secrets_path() -> Result<PathBuf, String> {
    Ok(core_base_dir()?.join(SECRETS_FILE))
}

pub(crate) fn claims_path() -> Result<PathBuf, String> {
    Ok(core_base_dir()?.join(CLAIMS_FILE))
}

/// The saved keys, or none before the first is saved.
pub(crate) fn read_secrets(path: &Path) -> Result<ComputeSecrets, String> {
    let _guard = SECRETS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let (file, migrated) = load(path)?;
    if migrated {
        save(path, &file)?;
    }
    Ok(file)
}

// Allocate the legacy namespace once, under the same lock as every save. Never overwrite an
// unknown future format, even when the only change requested is a Boat key rotation.
fn load(path: &Path) -> Result<(ComputeSecrets, bool), String> {
    let content = match fs::read(path) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok((ComputeSecrets { version: 2, ..Default::default() }, false))
        }
        Err(error) => return Err(format!("Couldn’t read the saved Compute keys in {}: {error}", path_to_string(path))),
    };
    let invalid = || format!("The saved Compute keys in {} can’t be read. Check the file version.", path_to_string(path));
    let mut file: ComputeSecrets = serde_json::from_slice(&content).map_err(|_| invalid())?;
    let migrated = file.version < 2;
    if file.version > 2 || (migrated && !file.datacenters.is_empty()) {
        return Err(invalid());
    }
    if let Some(key) = file.keys.remove(&ComputeProviderId::Proxmox) {
        if !migrated {
            return Err(invalid());
        }
        file.datacenters.push(Datacenter {
            dc_id: opaque_id()?,
            name: "Proxmox".into(),
            cluster_id: None,
            endpoints: vec![Endpoint { id: opaque_id()?, label: None, key }],
            migrated: true,
        });
    }
    for (i, dc) in file.datacenters.iter().enumerate() {
        if dc.endpoints.is_empty()
            || dc.endpoints.len() > 8
            || dc.endpoints.iter().enumerate().any(|(j, endpoint)| {
                !super::proxmox::valid_pool(&endpoint.id)
                    || endpoint.label.as_deref().is_some_and(|s| !valid_display_name(s))
                    || dc.endpoints[..j].iter().any(|e| e.id == endpoint.id)
            })
            || (dc.migrated && file.datacenters[..i].iter().any(|d| d.migrated))
            || (dc.cluster_id.is_none() && (!dc.migrated || file.datacenters.len() != 1 || dc.endpoints.len() != 1))
            || !valid_display_name(&dc.name)
            || !super::proxmox::valid_pool(&dc.dc_id)
            || file.datacenters[..i].iter().any(|d| d.dc_id == dc.dc_id || (d.cluster_id.is_some() && d.cluster_id == dc.cluster_id))
        {
            return Err(invalid());
        }
    }
    file.version = 2;
    Ok((file, migrated))
}

fn save(path: &Path, secrets: &ComputeSecrets) -> Result<(), String> {
    let content = serde_json::to_vec_pretty(secrets).map_err(|_| "Failed to serialize the Compute keys".to_string())?;
    write_private(path, SECRETS_FILE, &content)
        .map_err(|error| format!("Couldn't save the Compute keys to {}: {error}", path_to_string(path)))
}

pub(super) fn update_secrets(path: &Path, change: impl FnOnce(&mut ComputeSecrets) -> Result<(), String>) -> Result<(), String> {
    let _guard = SECRETS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let (mut file, _) = load(path)?;
    change(&mut file)?;
    save(path, &file)
}

pub(crate) fn save_key(path: &Path, provider: ComputeProviderId, key: Option<&ComputeKey>) -> Result<(), String> {
    update_secrets(path, |file| {
        if provider == ComputeProviderId::Proxmox {
            return Err("Choose a datacenter first.".into());
        }
        if let Some(key) = key {
            file.keys.insert(provider, key.clone());
        } else {
            file.keys.remove(&provider);
        }
        Ok(())
    })
}

/// A link an agent recorded: this machine, and maybe this session, started this sandbox.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ComputeClaim {
    pub(crate) provider: ComputeProviderId,
    pub(crate) sandbox_id: String,
    pub(crate) machine: String,
    #[serde(default)]
    pub(crate) session: Option<String>,
    pub(crate) linked_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) guest: Option<super::ProxmoxGuestRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) lease_ms: Option<i64>,
}

#[derive(Default, Serialize, Deserialize)]
struct ClaimsFile {
    #[serde(default)]
    claims: Vec<ComputeClaim>,
}

pub(crate) fn read_claims(path: &Path) -> Result<Vec<ComputeClaim>, String> {
    let content = match fs::read(path) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("Couldn’t read the sandbox links in {}: {error}", path_to_string(path))),
    };
    serde_json::from_slice::<ClaimsFile>(&content).map(|file| file.claims).map_err(|_| {
        format!("The sandbox links in {} can’t be read. Delete the file and link the sandboxes again.", path_to_string(path))
    })
}

/// Changes the links under the lock and saves them when `change` says it changed something. Returns them as saved.
pub(crate) fn update_claims(path: &Path, change: impl FnOnce(&mut Vec<ComputeClaim>) -> bool) -> Result<Vec<ComputeClaim>, String> {
    let _guard = CLAIMS_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut claims = read_claims(path)?;
    if change(&mut claims) {
        let content = serde_json::to_vec_pretty(&ClaimsFile { claims: claims.clone() })
            .map_err(|error| format!("Failed to serialize the sandbox links: {error}"))?;
        write_private(path, CLAIMS_FILE, &content)
            .map_err(|error| format!("Couldn't save the sandbox links to {}: {error}", path_to_string(path)))?;
    }
    Ok(claims)
}

/// Written to a temporary file only you can read, then moved over the old one, so the file is never half written or
/// open to other users.
fn write_private(path: &Path, name: &str, content: &[u8]) -> io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let directory = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(directory)?;
    let temporary = directory.join(format!(".{name}.tmp.{}.{}", std::process::id(), SEQUENCE.fetch_add(1, Ordering::Relaxed)));
    let written = (|| -> io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        // Exactly 0600, whatever the umask.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(content)?;
        file.sync_all()?;
        drop(file);
        replace_file_atomically(&temporary, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("arbor-compute-{name}-{}-{}", std::process::id(), rand_suffix()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn rand_suffix() -> u128 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    }

    #[test]
    fn legacy_file_migrates_once_without_losing_boat_or_exposing_endpoints() {
        for version in ["", "\"version\":1,"] {
            let dir = temp_dir("migration");
            let path = dir.join(SECRETS_FILE);
            fs::write(
                &path,
                format!(
                    r#"{{{version}"keys":{{"boat":"SECRET_BOAT","proxmox":"https://a.example.com|reader@lab!audit=SECRET_PVE"}}}}"#
                ),
            )
            .unwrap();
            let first = read_secrets(&path).unwrap();
            let dc = &first.datacenters[0];
            assert!(dc.migrated && dc.cluster_id.is_none());
            assert!(dc.endpoints[0].key.expose().ends_with("SECRET_PVE"));
            assert_eq!(first.keys[&ComputeProviderId::Boat].expose(), "SECRET_BOAT");
            assert!(!format!("{first:?}").contains("SECRET"));
            assert!(!format!("{first:?}").contains("example.com"));
            let raw: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(raw["version"], 2);
            assert!(raw["keys"].get("proxmox").is_none());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            }
            let links = dir.join(CLAIMS_FILE);
            fs::write(&links, r#"{"claims":[{"provider":"proxmox","sandboxId":"pve:500","machine":"cam-mbp","linkedAtMs":45}]}"#)
                .unwrap();
            let state = crate::compute::ComputeState::default();
            state.load_saved_keys(&path).unwrap();
            assert_eq!(read_claims(&links).unwrap()[0].sandbox_id, format!("pve:{}:500", dc.dc_id));
            assert_eq!(state.snapshot(50).providers.len(), 2);
            assert!(!serde_json::to_string(&state.snapshot(50)).unwrap().contains("SECRET"));
            save_key(&path, ComputeProviderId::Boat, None).unwrap();
            assert_eq!(&read_secrets(&path).unwrap().datacenters[0], dc);
            fs::write(&path, r#"{"version":3,"keys":{}}"#).unwrap();
            assert!(save_key(&path, ComputeProviderId::Boat, None).is_err());
            fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn v2_endpoint_labels_are_optional_and_validated_on_load() {
        let dir = temp_dir("labels");
        let path = dir.join(SECRETS_FILE);
        fs::write(&path, r#"{"version":2,"datacenters":[{"dc_id":"lab","name":"Lab","cluster_id":"abc","endpoints":[{"id":"one","key":"SECRET"}]}]}"#).unwrap();
        let label = |s: &str| update_secrets(&path, |file| {
            file.datacenters[0].endpoints[0].label = Some(s.into());
            Ok(())
        }).unwrap();
        assert!(read_secrets(&path).unwrap().datacenters[0].endpoints[0].label.is_none());
        label("West");
        assert_eq!(read_secrets(&path).unwrap().datacenters[0].endpoints[0].label.as_deref(), Some("West"));
        label("https://SECRET.example.com");
        assert!(!read_secrets(&path).unwrap_err().contains("SECRET"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_key_file_is_only_yours_and_forgetting_a_key_removes_it() {
        let dir = temp_dir("secrets");
        let path = dir.join(SECRETS_FILE);
        assert!(read_secrets(&path).unwrap().keys.is_empty());
        save_key(&path, ComputeProviderId::Boat, Some(&ComputeKey::new("  boat_fake_test_key_0001 "))).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let saved = read_secrets(&path).unwrap();
        assert_eq!(saved.keys[&ComputeProviderId::Boat].expose(), "boat_fake_test_key_0001");
        // The key never prints.
        assert!(!format!("{saved:?}").contains("boat_fake_test_key_0001"));
        save_key(&path, ComputeProviderId::Boat, None).unwrap();
        assert!(read_secrets(&path).unwrap().keys.is_empty());
        // No temporary files are left beside it.
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_unreadable_key_file_says_so_without_quoting_it() {
        let dir = temp_dir("broken");
        let path = dir.join(SECRETS_FILE);
        fs::write(&path, "{\"keys\":{\"boat\":\"boat_fake_secret_value_x\"").unwrap();
        let error = read_secrets(&path).unwrap_err();
        assert!(!error.contains("boat_fake_secret_value_x"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn claims_save_and_come_back() {
        let dir = temp_dir("claims");
        let path = dir.join(CLAIMS_FILE);
        let claim = ComputeClaim {
            provider: ComputeProviderId::Boat,
            sandbox_id: "bx_23456789".into(),
            machine: "cam-mbp".into(),
            session: Some("s-1".into()),
            linked_at_ms: 5,
            guest: None,
            lease_ms: None,
        };
        let saved = update_claims(&path, |claims| {
            claims.push(claim.clone());
            true
        })
        .unwrap();
        assert_eq!(saved, [claim.clone()]);
        assert_eq!(read_claims(&path).unwrap(), [claim]);
        // A change that changes nothing doesn't write.
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        update_claims(&path, |_| false).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
        fs::remove_dir_all(dir).unwrap();
    }
}
