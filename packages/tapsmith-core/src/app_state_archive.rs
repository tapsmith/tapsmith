//! Reading a saved app-state archive on the host, before a restore touches
//! the app: whether it can be read to its end, and which platform saved it.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;

use flate2::bufread::GzDecoder;

use crate::ios::device::KEYCHAIN_ARCHIVE_MEMBER;

/// The file every iOS simulator data container holds at its root.
const IOS_CONTAINER_METADATA: &str = ".com.apple.mobile_container_manager.metadata.plist";

/// Read the archive at `path` to its end, checksums included. `Err` says why
/// it can't be restored on Android, naming the file.
pub async fn check_android_archive(path: &str) -> Result<(), String> {
    match read_to_end(path).await {
        Ok(Origin::Other) => Ok(()),
        Ok(Origin::Ios) => Err(format!(
            "{path} was saved from an iOS app, so it can't be restored on Android. Save the \
             app's state on Android, to a file of its own"
        )),
        Err(Fault::Unreadable(e)) => Err(format!(
            "{path} can't be read ({e}). Check the path and the file's permissions"
        )),
        Err(Fault::Damaged(why)) => Err(format!(
            "{path} is not a readable app state archive ({why}). Save it again with saveAppState()"
        )),
    }
}

/// Whether the archive just saved to `path` is whole. Before Android 11 the
/// device's tar exits with 0 when its gzip could not write the file. `Err`
/// says what is wrong with it.
pub async fn check_saved_archive(path: &str) -> Result<(), String> {
    match read_to_end(path).await {
        Ok(_) => Ok(()),
        Err(Fault::Unreadable(e)) => Err(e.to_string()),
        Err(Fault::Damaged(why)) => Err(why),
    }
}

/// Why an archive could not be read to its end.
enum Fault {
    /// The file itself can't be read.
    Unreadable(io::Error),
    /// The file is not a whole archive.
    Damaged(String),
}

async fn read_to_end(path: &str) -> Result<Origin, Fault> {
    let path = path.to_string();
    tokio::task::spawn_blocking(move || {
        let file = open(Path::new(&path)).map_err(Fault::Unreadable)?;
        inspect(file).map_err(Fault::Damaged)
    })
    .await
    .unwrap_or_else(|e| Err(Fault::Unreadable(io::Error::other(e))))
}

/// Open the file and read its first bytes: a directory opens, and only then
/// fails to be read.
fn open(path: &Path) -> io::Result<BufReader<File>> {
    let mut file = BufReader::new(File::open(path)?);
    file.fill_buf()?;
    Ok(file)
}

/// Unpacks gzip data as the device does: every member, one after another, and
/// nothing after the last. flate2's `GzDecoder` stops after the first member,
/// and its `MultiGzDecoder` fails on padding after the last.
struct GzipMembers<R>(Option<GzDecoder<R>>);

impl<R: BufRead> Read for GzipMembers<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        while let Some(member) = &mut self.0 {
            let n = member.read(buf)?;
            if n > 0 || buf.is_empty() {
                return Ok(n);
            }
            // The first byte of the gzip magic number starts another member.
            let more = member.get_mut().fill_buf()?.first() == Some(&0x1f);
            self.0 = self
                .0
                .take()
                .filter(|_| more)
                .map(|member| GzDecoder::new(member.into_inner()));
        }
        Ok(0)
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Origin {
    Ios,
    /// Android, as far as the archive shows: nothing in one marks it as such.
    Other,
}

fn inspect(file: impl BufRead) -> Result<Origin, String> {
    let mut gzip = GzipMembers(Some(GzDecoder::new(file)));
    let mut entries = 0usize;
    let mut origin = Origin::Other;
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
            // Only names no Android app has. `Library` and `Documents` are
            // not among them: an app may give its directories any name.
            if let Some(KEYCHAIN_ARCHIVE_MEMBER | IOS_CONTAINER_METADATA) = top {
                origin = Origin::Ios;
            }
        }
    }
    // The tar data ends before the gzip data does: read on to its checksum.
    io::copy(&mut gzip, &mut io::sink()).map_err(|e| e.to_string())?;
    if entries == 0 {
        return Err("it holds no files".to_string());
    }
    Ok(origin)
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

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(bytes).unwrap();
        gz.finish().unwrap()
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
            &["./Documents/b", "./.tapsmith-keychain/keychain-2-debug.db"][..],
            &["./.com.apple.mobile_container_manager.metadata.plist"][..],
        ] {
            let message = check(&archive(members)).await.expect_err("iOS archive");
            assert!(message.contains("was saved from an iOS app"), "{message}");
        }
    }

    #[tokio::test]
    async fn an_android_app_may_use_ios_directory_names() {
        let bytes = archive(&["./Library/Preferences/a.plist", "./Documents/b"]);
        assert_eq!(check(&bytes).await, Ok(()));
    }

    /// A gzip file may be several members after one another, and the device
    /// reads them all.
    #[tokio::test]
    async fn every_gzip_member_is_read() {
        let mut tar = Vec::new();
        let whole = archive(&["./files/a", "./files/b"]);
        flate2::read::GzDecoder::new(whole.as_slice())
            .read_to_end(&mut tar)
            .unwrap();
        // Split inside the first file's contents.
        let (first, second) = (gzip(&tar[..1024]), gzip(&tar[1024..]));
        let both = [first.clone(), second.clone()].concat();
        assert_eq!(check(&both).await, Ok(()));
        for len in [1, 5, second.len() / 2, second.len() - 4] {
            let cut = [&first[..], &second[..len]].concat();
            assert!(check(&cut).await.is_err(), "{len} bytes of the second");
            // The tar data is whole here, and only the file is not.
            let cut = [&whole[..], &second[..len]].concat();
            assert!(check(&cut).await.is_err(), "{len} bytes after a whole one");
        }
    }

    #[tokio::test]
    async fn what_follows_the_gzip_data_is_ignored_as_the_device_does() {
        for trailing in [&[0u8; 512][..], b"not gzip"] {
            let bytes = [&archive(&["./files/a"])[..], trailing].concat();
            assert_eq!(check(&bytes).await, Ok(()));
        }
    }

    #[tokio::test]
    async fn a_path_that_cannot_be_read_is_not_called_a_bad_archive() {
        let dir = tempfile::tempdir().unwrap();
        for path in [dir.path().to_path_buf(), dir.path().join("missing")] {
            let path = path.to_string_lossy();
            let message = check_android_archive(&path).await.expect_err("unreadable");
            assert!(
                message.starts_with(&format!("{path} can't be read (")),
                "{message}"
            );
            assert!(!message.contains("saveAppState"), "{message}");
        }
    }
}
