// Which files the window may touch. The window is a web page, so a path it sends proves nothing: every permission here
// comes from something only the user does in macOS itself (a save or open dialog, a file dropped on the window) or from
// a file Loupe has just written for them. The permission is checked before anything on disk is looked at, so a path the
// window was never given is refused with the same answer whether or not a file is there.
//
// Each permission is kept as the exact path string the window received, together with the identity (device, inode) of
// the file, or for a save of the folder, at the moment it was granted. A different spelling of the same file (`..`,
// `//`, a symlinked folder) is not the string that was granted, and a file swapped for another one or for a symlink
// afterwards no longer has the identity that was granted: a read checks the identity of the file it actually opened.
//
// The adversary here is the page (content Loupe displays running as script). Programs running as the user are outside
// Loupe's boundary (SECURITY.md); the identity checks narrow what such a program can redirect but are not meant to
// stop it, so the remaining gaps between a check and the system call after it are left as they are.
use crate::error::{DbError, Res};
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// One file (or folder) on one volume.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct FileId {
    dev: u64,
    ino: u64,
}

impl FileId {
    fn of(m: &std::fs::Metadata) -> Self {
        FileId { dev: m.dev(), ino: m.ino() }
    }

    /// Follows symlinks: what the user picked or dropped is the file the link leads to.
    fn at(path: &Path) -> io::Result<Self> {
        std::fs::metadata(path).map(|m| Self::of(&m))
    }
}

/// The folder a file at a path is written in, as it was when the write began.
pub struct Folder(FileId);

impl Folder {
    pub fn of(path: &Path) -> io::Result<Self> {
        FileId::at(path.parent().unwrap_or(Path::new("."))).map(Folder)
    }

    /// Whether `path`'s folder is still the folder the write began in: checked before the finished file is renamed
    /// into place, so a folder swapped during a long export does not receive it.
    pub fn still_holds(&self, path: &Path) -> bool {
        Folder::of(path).is_ok_and(|now| now.0 == self.0)
    }
}

pub const NOT_SAVED: &str = "Choose where to save the file first. Loupe writes only to a location picked in the save dialog.";
pub const NOT_DROPPED: &str = "Drop the SQL file on the query editor to open it. Loupe opens only a file you have dropped there.";
pub const NOT_IMPORTED: &str = "Choose the export file with Import connections… first. Loupe reads only the file picked in the dialog.";
pub const NOT_REVEALED: &str = "Finder can show only files Loupe saved for you.";
pub const NOT_CA: &str = "Pick the CA certificate with the Choose… button. Loupe reads only a certificate picked in the file dialog.";

#[derive(Default)]
struct State {
    /// Save dialog answers, with the folder each is in; spent when the write starts.
    save: HashMap<String, FileId>,
    /// The files of the last drop on the window; each spent when read.
    dropped: HashMap<String, FileId>,
    /// The file the import dialog returned last: previewed as often as needed, spent by the import.
    import: Option<Import>,
    /// Files Loupe wrote for the user during this launch: Finder may show them.
    written: HashMap<String, FileId>,
    /// CA certificates picked in the file dialog during this launch.
    ca: HashMap<String, FileId>,
}

/// Every lookup and removal happens under one lock, so two calls racing for one permission cannot both get it.
#[derive(Default)]
pub struct Grants(Mutex<State>);

/// The path as the window receives it.
pub fn shown(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn name(path: &str) -> String {
    Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Opens a granted file and checks it is still the file that was granted.
fn open_same(path: &str, id: FileId) -> Res<File> {
    let changed = || DbError::input(format!("{} changed after you chose it. Choose it again.", name(path)));
    let f = File::open(path).map_err(|e| DbError::input(format!("{} could not be read: {e}", name(path))))?;
    match f.metadata() {
        Ok(m) if FileId::of(&m) == id => Ok(f),
        _ => Err(changed()),
    }
}

impl Grants {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The save dialog returned `path`. None when its folder cannot be read (then nothing can be written there either).
    pub fn picked_save(&self, path: &Path) -> Option<String> {
        let folder = FileId::at(path.parent()?).ok()?;
        let key = shown(path);
        self.state().save.insert(key.clone(), folder);
        Some(key)
    }

    /// Spends the permission to write `path`. Refused when the dialog never returned it, it was spent already, or its
    /// folder is no longer the folder that was picked.
    pub fn take_save(&self, path: &str) -> Res<()> {
        let folder = self.state().save.remove(path).ok_or_else(|| DbError::input(NOT_SAVED))?;
        match Path::new(path).parent().map(FileId::at) {
            Some(Ok(now)) if now == folder => Ok(()),
            _ => Err(DbError::input("The folder you picked changed. Choose where to save the file again.")),
        }
    }

    /// Files dropped on the window (folders are not opened). The previous drop's files are no longer open to reading.
    pub fn dropped(&self, paths: &[PathBuf]) {
        let files = paths.iter().filter_map(|p| std::fs::metadata(p).ok().filter(|m| m.is_file()).map(|m| (shown(p), FileId::of(&m)))).collect();
        self.state().dropped = files;
    }

    /// Opens a dropped file, once.
    pub fn open_dropped(&self, path: &str) -> Res<File> {
        let id = self.state().dropped.remove(path).ok_or_else(|| DbError::input(NOT_DROPPED))?;
        open_same(path, id)
    }

    /// The import dialog returned `path`; it replaces any earlier pick.
    pub fn picked_import(&self, path: &Path) -> Option<String> {
        let id = FileId::at(path).ok()?;
        let key = shown(path);
        self.state().import = Some(Import { path: key.clone(), id, text: None });
        Some(key)
    }

    /// The picked import file's text, read once: the preview and the import work on the same bytes, so the import
    /// does exactly what the preview showed even if the file changes in between. `spend` ends the permission (the
    /// import itself).
    pub fn import_text(&self, path: &str, spend: bool) -> Res<Arc<str>> {
        let mut s = self.state();
        let Some(pick) = s.import.as_mut().filter(|i| i.path == path) else { return Err(DbError::input(NOT_IMPORTED)) };
        let text = match &pick.text {
            Some(t) => t.clone(),
            None => {
                let mut t = String::new();
                open_same(path, pick.id)?.read_to_string(&mut t).map_err(|_| DbError::input("This file is not valid JSON."))?;
                let t: Arc<str> = t.into();
                pick.text = Some(t.clone());
                t
            }
        };
        if spend {
            s.import = None;
        }
        Ok(text)
    }

    /// Loupe finished writing `path` for the user.
    pub fn wrote(&self, path: &Path) {
        if let Ok(id) = FileId::at(path) {
            self.state().written.insert(shown(path), id);
        }
    }

    /// Whether Finder may show `path`: a file Loupe wrote, still in place.
    pub fn may_reveal(&self, path: &str) -> Res<()> {
        let id = *self.state().written.get(path).ok_or_else(|| DbError::input(NOT_REVEALED))?;
        match FileId::at(Path::new(path)) {
            Ok(now) if now == id => Ok(()),
            _ => Err(DbError::input("Finder could not show that file. It may have been moved or deleted.")),
        }
    }

    /// The CA dialog returned `path`: a PEM certificate, recorded as the file it is now.
    pub fn picked_ca(&self, path: &Path) -> Res<String> {
        let key = shown(path);
        let f = File::open(path).map_err(|e| DbError::input(format!("{} could not be read: {e}", name(&key))))?;
        let id = f.metadata().map(|m| FileId::of(&m)).map_err(|e| DbError::input(format!("{} could not be read: {e}", name(&key))))?;
        pem(&key, f)?;
        self.state().ca.insert(key.clone(), id);
        Ok(key)
    }

    /// The certificate bytes a connection verifies its server with, for a CA path from the window: one already saved
    /// in a connection (the user chose it before), or one picked in the dialog that is still the same file. The driver
    /// is given these bytes, never the path, so it uses exactly the file that was checked.
    pub fn ca_pem(&self, path: &str, saved: &[crate::settings::ConnConfig]) -> Res<Vec<u8>> {
        let file = if saved.iter().any(|c| c.ssl_root_cert.as_deref() == Some(path)) {
            File::open(path).map_err(|e| DbError::input(format!("{} could not be read: {e}", name(path))))?
        } else {
            let id = *self.state().ca.get(path).ok_or_else(|| DbError::input(NOT_CA))?;
            open_same(path, id)?
        };
        pem(path, file)
    }
}

/// The picked import file and, once read, its text.
struct Import {
    path: String,
    id: FileId,
    text: Option<Arc<str>>,
}

/// The largest CA file read: a bundle of every public root is about 300 KB.
const MAX_CA: u64 = 4 * 1024 * 1024;

/// A file's bytes, if they hold a PEM certificate (what the driver expects).
fn pem(path: &str, f: File) -> Res<Vec<u8>> {
    let mut bytes = vec![];
    f.take(MAX_CA + 1).read_to_end(&mut bytes).map_err(|e| DbError::input(format!("{} could not be read: {e}", name(path))))?;
    if bytes.len() as u64 > MAX_CA || !bytes.windows(27).any(|w| w == b"-----BEGIN CERTIFICATE-----") {
        return Err(DbError::input(format!("{} is not a PEM certificate. Choose the CA file that starts with -----BEGIN CERTIFICATE-----.", name(path))));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("loupe-grants-{tag}-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    fn read(mut f: File) -> String {
        let mut s = String::new();
        f.read_to_string(&mut s).unwrap();
        s
    }

    #[test]
    fn saves_are_spent_once_and_only_when_picked() {
        let d = dir("save");
        let g = Grants::default();
        let picked = d.join("orders.csv");
        assert_eq!(g.take_save(&shown(&picked)).unwrap_err().message, NOT_SAVED, "a path the dialog never returned");
        let key = g.picked_save(&picked).unwrap();
        for other in [d.join("../").join(d.file_name().unwrap()).join("orders.csv"), d.join(".").join("orders.csv"), d.join("ORDERS.csv"), d.join(".zshrc")] {
            assert_eq!(g.take_save(&shown(&other)).unwrap_err().message, NOT_SAVED, "{other:?} is not the picked string");
        }
        assert!(g.take_save(&key).is_ok(), "the picked path, untouched by the refusals above");
        assert_eq!(g.take_save(&key).unwrap_err().message, NOT_SAVED, "and only once");
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_save_whose_folder_was_swapped_for_a_symlink_is_refused() {
        let (d, elsewhere) = (dir("swap"), dir("elsewhere"));
        let folder = d.join("out");
        std::fs::create_dir(&folder).unwrap();
        let g = Grants::default();
        let key = g.picked_save(&folder.join("a.csv")).unwrap();
        std::fs::remove_dir(&folder).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &folder).unwrap();
        assert!(g.take_save(&key).unwrap_err().message.contains("folder you picked changed"));
        std::fs::remove_dir_all(&d).unwrap();
        std::fs::remove_dir_all(&elsewhere).unwrap();
    }

    #[test]
    fn concurrent_takes_of_one_permission_succeed_once() {
        let d = dir("race");
        let g = std::sync::Arc::new(Grants::default());
        let key = g.picked_save(&d.join("a.csv")).unwrap();
        let wins = (0..16)
            .map(|_| {
                let (g, key) = (g.clone(), key.clone());
                std::thread::spawn(move || g.take_save(&key).is_ok())
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|t| t.join().unwrap())
            .filter(|ok| *ok)
            .count();
        assert_eq!(wins, 1);
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn dropped_files_open_once_and_only_the_last_drop() {
        let d = dir("drop");
        let (a, b, c) = (d.join("a.sql"), d.join("b.sql"), d.join("never.sql"));
        for p in [&a, &b, &c] {
            std::fs::write(p, format!("select '{}';", p.display())).unwrap();
        }
        let g = Grants::default();
        g.dropped(&[a.clone(), d.clone()]);
        // Same answer for a file that exists, one that does not, and a folder: nothing about the disk is revealed.
        for p in [shown(&c), shown(&d.join("missing.sql")), shown(&d)] {
            assert_eq!(g.open_dropped(&p).unwrap_err().message, NOT_DROPPED, "{p}");
        }
        assert!(read(g.open_dropped(&shown(&a)).unwrap()).contains("a.sql"));
        assert_eq!(g.open_dropped(&shown(&a)).unwrap_err().message, NOT_DROPPED, "spent");
        g.dropped(std::slice::from_ref(&a));
        g.dropped(std::slice::from_ref(&b));
        assert_eq!(g.open_dropped(&shown(&a)).unwrap_err().message, NOT_DROPPED, "an earlier drop no longer counts");
        assert!(g.open_dropped(&shown(&b)).is_ok());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_dropped_file_swapped_for_a_symlink_or_another_file_is_refused() {
        let d = dir("subst");
        let (a, secret) = (d.join("a.sql"), d.join("secret.sql"));
        std::fs::write(&a, "select 1;").unwrap();
        std::fs::write(&secret, "-- secret").unwrap();
        let g = Grants::default();
        g.dropped(std::slice::from_ref(&a));
        std::fs::remove_file(&a).unwrap();
        std::os::unix::fs::symlink(&secret, &a).unwrap();
        assert!(g.open_dropped(&shown(&a)).unwrap_err().message.contains("changed after you chose it"));
        // A symlink the user dropped themselves is fine: its target is what was dropped.
        g.dropped(std::slice::from_ref(&a));
        assert_eq!(read(g.open_dropped(&shown(&a)).unwrap()), "-- secret");
        // Replaced by a different file with the same name.
        let b = d.join("b.sql");
        std::fs::write(&b, "select 2;").unwrap();
        g.dropped(std::slice::from_ref(&b));
        std::fs::remove_file(&b).unwrap();
        std::fs::write(&b, "select 3;").unwrap();
        assert!(g.open_dropped(&shown(&b)).unwrap_err().message.contains("changed after you chose it"));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn an_import_is_previewed_freely_and_imported_once_from_the_same_bytes() {
        let d = dir("import");
        let (f, other) = (d.join("export.json"), d.join("other.json"));
        std::fs::write(&f, r#"{"v":1}"#).unwrap();
        std::fs::write(&other, "{}").unwrap();
        let g = Grants::default();
        assert_eq!(g.import_text(&shown(&f), false).unwrap_err().message, NOT_IMPORTED);
        let key = g.picked_import(&f).unwrap();
        assert_eq!(g.import_text(&shown(&other), false).unwrap_err().message, NOT_IMPORTED);
        assert_eq!(&*g.import_text(&key, false).unwrap(), r#"{"v":1}"#, "preview");
        // The file is rewritten in place (same inode) after the preview: the import still uses what was previewed.
        std::fs::OpenOptions::new().write(true).truncate(true).open(&f).unwrap().write_all(br#"{"v":2}"#).unwrap();
        assert_eq!(&*g.import_text(&key, false).unwrap(), r#"{"v":1}"#, "second preview");
        assert_eq!(&*g.import_text(&key, true).unwrap(), r#"{"v":1}"#, "import");
        assert_eq!(g.import_text(&key, true).unwrap_err().message, NOT_IMPORTED, "spent");
        g.picked_import(&f).unwrap();
        assert_eq!(&*g.import_text(&key, false).unwrap(), r#"{"v":2}"#, "a new pick reads the file again");
        g.picked_import(&other).unwrap();
        assert_eq!(g.import_text(&key, false).unwrap_err().message, NOT_IMPORTED, "a later pick replaces it");
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn finder_shows_only_files_loupe_wrote() {
        let d = dir("reveal");
        let (mine, theirs) = (d.join("mine.csv"), d.join("theirs.csv"));
        std::fs::write(&mine, "x").unwrap();
        std::fs::write(&theirs, "x").unwrap();
        let g = Grants::default();
        g.wrote(&mine);
        assert!(g.may_reveal(&shown(&mine)).is_ok() && g.may_reveal(&shown(&mine)).is_ok(), "not spent");
        assert_eq!(g.may_reveal(&shown(&theirs)).unwrap_err().message, NOT_REVEALED);
        assert_eq!(g.may_reveal(&shown(&d.join("missing.csv"))).unwrap_err().message, NOT_REVEALED);
        std::fs::remove_file(&mine).unwrap();
        assert!(g.may_reveal(&shown(&mine)).unwrap_err().message.contains("moved or deleted"));
        std::fs::remove_dir_all(&d).unwrap();
    }

    const CERT: &str = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

    #[test]
    fn ca_files_are_picked_or_already_saved_and_given_as_the_checked_bytes() {
        let d = dir("ca");
        let (picked, saved, other, junk) = (d.join("picked.pem"), d.join("saved.pem"), d.join("other.pem"), d.join("junk.pem"));
        for p in [&picked, &saved, &other] {
            std::fs::write(p, CERT).unwrap();
        }
        std::fs::write(&junk, "not a certificate").unwrap();
        let conns = [crate::settings::ConnConfig { ssl_root_cert: Some(shown(&saved)), ..Default::default() }];
        let g = Grants::default();
        assert_eq!(g.ca_pem(&shown(&saved), &conns).unwrap(), CERT.as_bytes(), "already in a saved connection");
        assert_eq!(g.ca_pem(&shown(&other), &conns).unwrap_err().message, NOT_CA);
        assert_eq!(g.ca_pem(&shown(&d.join("missing.pem")), &conns).unwrap_err().message, NOT_CA, "same answer");
        assert!(g.picked_ca(&junk).unwrap_err().message.contains("not a PEM certificate"));
        assert_eq!(g.ca_pem(&shown(&junk), &conns).unwrap_err().message, NOT_CA, "a refused pick grants nothing");
        let key = g.picked_ca(&picked).unwrap();
        assert_eq!(g.ca_pem(&key, &conns).unwrap(), CERT.as_bytes());
        assert!(g.ca_pem(&key, &conns).is_ok(), "tested, then saved");
        std::fs::remove_file(&picked).unwrap();
        std::os::unix::fs::symlink(&other, &picked).unwrap();
        assert!(g.ca_pem(&key, &conns).unwrap_err().message.contains("changed after you chose it"));
        std::fs::remove_dir_all(&d).unwrap();
    }
}
