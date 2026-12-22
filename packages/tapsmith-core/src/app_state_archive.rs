//! Reading a saved app-state archive on the host, before a restore touches
//! the app: whether it can be read to its end, and which platform saved it.

use std::io::Read;
use std::path::Path;

use crate::ios::device::KEYCHAIN_ARCHIVE_MEMBER;

/// The file every iOS data container holds at its root.
const IOS_CONTAINER_METADATA: &str = ".com.apple.mobile_container_manager.metadata.plist";

/// Read the archive at `path` to its end, checksum included. `Err` says why
/// it can't be restored on Android, naming the file.
pub async fn check_android_archive(path: &str) -> Result<(), String> {
    let owned = path.to_string();
    let result = tokio::task::spawn_blocking(move || inspect(Path::new(&owned)))
        .await
        .unwrap_or_else(|e| Err(format!("the check did not finish: {e}")));
    match result {
        Ok(Origin::Ios) => Err(format!(
            "{path} was saved from an iOS app, so it can't be restored on Android. Save the \
             app's state on Android, to a file of its own"
        )),
        Ok(Origin::Other) => Ok(()),
        Err(why) => Err(format!(
            "{path} is not a readable app state archive ({why}). Save it again with saveAppState()"
        )),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Origin {
    Ios,
    Other,
}

fn inspect(path: &Path) -> Result<Origin, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut gzip = flate2::read::GzDecoder::new(std::io::BufReader::new(file));
    let mut entries = 0usize;
    let (mut ios_marker, mut library, mut documents) = (false, false, false);
    {
        let mut archive = tar::Archive::new(&mut gzip);
        for entry in archive.entries().map_err(|e| e.to_string())? {
            // Advancing to the next entry reads this one's contents.
            let entry = entry.map_err(|e| e.to_string())?;
            entries += 1;
            let path = entry.path().map_err(|e| e.to_string())?;
            let top = path.components().find_map(|c| match c {
                std::path::Component::Normal(name) => name.to_str(),
                _ => None,
            });
            match top {
                Some(KEYCHAIN_ARCHIVE_MEMBER | IOS_CONTAINER_METADATA) => ios_marker = true,
                Some("Library") => library = true,
                Some("Documents") => documents = true,
                _ => {}
            }
        }
    }
    // The tar data ends before the gzip stream does: read on to its checksum.
    std::io::copy(&mut gzip.by_ref(), &mut std::io::sink()).map_err(|e| e.to_string())?;
    if entries == 0 {
        return Err("it holds no files".to_string());
    }
    Ok(if ios_marker || (library && documents) {
        Origin::Ios
    } else {
        Origin::Other
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn archive(members: &[&str]) -> Vec<u8> {
        let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut tar = tar::Builder::new(gz);
        for name in members {
            // Incompressible enough that a truncated archive loses contents.
            let body: Vec<u8> = (0..4096u32)
                .flat_map(|i| i.wrapping_mul(2_654_435_761).to_le_bytes())
                .collect();
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o600);
            tar.append_data(&mut header, name, body.as_slice()).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    async fn check(bytes: &[u8]) -> Result<(), String> {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        file.write_all(bytes).unwrap();
        let path = file.path().to_string_lossy().to_string();
        let result = check_android_archive(&path).await;
        if let Err(message) = &result {
            assert!(message.contains(&path), "names the archive: {message}");
        }
        result
    }

    #[tokio::test]
    async fn a_saved_archive_is_accepted() {
        let bytes = archive(&["./shared_prefs/a.xml", "./databases/b.db"]);
        assert_eq!(check(&bytes).await, Ok(()));
    }

    #[tokio::test]
    async fn an_archive_that_ends_early_is_refused() {
        let bytes = archive(&["./shared_prefs/a.xml", "./databases/b.db"]);
        for len in [0, 5, bytes.len() / 2, bytes.len() - 4] {
            let message = check(&bytes[..len]).await.expect_err("truncated");
            assert!(message.contains("not a readable app state archive"));
        }
    }

    #[tokio::test]
    async fn damaged_and_foreign_files_are_refused() {
        let mut damaged = archive(&["./files/a"]);
        let middle = damaged.len() / 2;
        damaged[middle] ^= 0xff;
        assert!(check(&damaged).await.is_err());
        assert!(check(b"not an archive").await.is_err());
        let empty = check(&archive(&[])).await.expect_err("empty");
        assert!(empty.contains("it holds no files"), "{empty}");
    }

    #[tokio::test]
    async fn an_ios_archive_is_refused_by_name() {
        for members in [
            &["./Library/Preferences/a.plist", "./Documents/b"][..],
            &["./Documents/b", "./.tapsmith-keychain/keychain-2-debug.db"][..],
            &["./.com.apple.mobile_container_manager.metadata.plist"][..],
        ] {
            let message = check(&archive(members)).await.expect_err("iOS archive");
            assert!(message.contains("was saved from an iOS app"), "{message}");
        }
        // One such name alone is an Android app's own business.
        assert_eq!(check(&archive(&["./Library/x"])).await, Ok(()));
    }
}
