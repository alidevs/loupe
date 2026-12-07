// Saved queries: the text of every query page, per connection and database, in Loupe's data folder. They used to live in
// the webview's localStorage, which is capped (about 5 MB for all of Loupe) and fails silently when full; a file has no
// such limit, and each save is atomic: a new file, flushed, renamed over the old one, then the folder flushed. After a
// crash a connection's queries are the last saved ones or the ones before, never half of either.
//
// The window owns the content (src/data/queries.ts): it sends a connection/database's whole entry as JSON, and gets
// every entry back at launch. Saves for one entry are sent one after another by the window, never concurrently.
use crate::error::{DbError, Res};
use serde::Serialize;
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};

const DIR: &str = "queries";

/// One saved entry, as the window sent it.
#[derive(Serialize, Debug, PartialEq)]
pub struct Entry {
    pub key: String,
    pub saved: Value,
}

/// What a launch reads: every entry, and the files that could not be read (kept aside, never overwritten).
#[derive(Serialize, Debug, Default)]
pub struct Loaded {
    pub entries: Vec<Entry>,
    pub unreadable: Vec<String>,
}

/// A key (`connection id/database`) as a file name: its SHA-256 in hex, so any database name, however long, gives a
/// valid name of one length (the key itself is kept inside the file).
fn file_of(dir: &Path, key: &str) -> PathBuf {
    use sha2::Digest;
    let hex: String = sha2::Sha256::digest(key.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    dir.join(DIR).join(format!("{hex}.json"))
}

pub fn load(dir: &Path) -> Loaded {
    let mut out = Loaded::default();
    let Ok(files) = std::fs::read_dir(dir.join(DIR)) else { return out };
    let mut files: Vec<PathBuf> = files.flatten().map(|e| e.path()).collect();
    // A save cut short (Loupe killed mid-write) leaves its temporary file; the entry itself is whole. One older than a
    // minute is no save in flight (a reload reads while the page it replaces may still be saving).
    for f in files.iter().filter(|p| p.extension().is_some_and(|x| x == "tmp")) {
        if std::fs::metadata(f).and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|a| a > std::time::Duration::from_secs(60))) {
            let _ = std::fs::remove_file(f);
        }
    }
    files.retain(|p| p.extension().is_some_and(|x| x == "json"));
    files.sort();
    for f in files {
        let parsed = std::fs::read(&f).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| {
            let key = v.get("key")?.as_str()?.to_string();
            let saved = v.get("saved")?.clone();
            Some(Entry { key, saved })
        });
        match parsed {
            Some(e) => out.entries.push(e),
            None => {
                // Never read again and never overwritten: a save for its key writes a new file next to it.
                let aside = f.with_extension(format!("unreadable-{}", crate::history::now_ms()));
                let _ = std::fs::rename(&f, &aside);
                out.unreadable.push(aside.to_string_lossy().into_owned());
            }
        }
    }
    out
}

/// Writes one entry. `saved` is the entry as JSON text, as the window sent it: checked to be an object, stored as is.
pub fn save(dir: &Path, key: &str, saved: &str) -> Res<()> {
    if key.is_empty() || !serde_json::from_str::<Value>(saved).is_ok_and(|v| v.is_object()) {
        return Err(DbError::input("Nothing to save."));
    }
    let folder = dir.join(DIR);
    let path = file_of(dir, key);
    let tmp = folder.join(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
    let body = format!(r#"{{"key":{},"saved":{saved}}}"#, serde_json::to_string(key).expect("a string serializes"));
    (|| {
        std::fs::create_dir_all(&folder)?;
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        f.write_all(body.as_bytes())?;
        f.sync_all()?;
        std::fs::rename(&tmp, &path)?;
        std::fs::File::open(&folder)?.sync_all()
    })()
    .map_err(|e: std::io::Error| {
        let _ = std::fs::remove_file(&tmp);
        DbError::input(e.to_string())
    })
}

/* Commands -------------------------------------------------------------------- */

#[tauri::command]
pub async fn queries_load(app: tauri::State<'_, crate::App>) -> Res<Loaded> {
    let dir = app.dir();
    tokio::task::spawn_blocking(move || load(&dir)).await.map_err(|e| DbError::new("db", e.to_string()))
}

#[tauri::command]
pub async fn queries_save(app: tauri::State<'_, crate::App>, key: String, saved: String) -> Res<()> {
    let dir = app.dir();
    tokio::task::spawn_blocking(move || save(&dir, &key, &saved)).await.map_err(|e| DbError::new("db", e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn entries_round_trip_and_a_bad_file_is_kept_aside() {
        let dir = std::env::temp_dir().join(format!("loupe-queries-{}", uuid::Uuid::new_v4().simple()));
        let big = "select 1;\n".repeat(600_000); // 6 MB: more than localStorage ever held
        let entry = |text: &str| json!({ "tabs": [{ "id": "q1", "name": "Query 1", "text": text }], "active": "q1", "next": 2 }).to_string();
        save(&dir, "c1/assessments", &entry(&big)).unwrap();
        save(&dir, "c1/db with / and ü", &json!({ "tabs": [], "active": "", "next": 1 }).to_string()).unwrap();
        save(&dir, "c1/assessments", &entry("select 2")).unwrap();
        let got = load(&dir);
        assert_eq!(got.entries.len(), 2);
        let a = got.entries.iter().find(|e| e.key == "c1/assessments").unwrap();
        assert_eq!(a.saved["tabs"][0]["text"], "select 2", "the last save wins");
        assert!(got.entries.iter().any(|e| e.key == "c1/db with / and ü"));
        // No temporary file is left behind.
        assert!(std::fs::read_dir(dir.join(DIR)).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().starts_with('.')));

        // A damaged file is moved aside, reported, and the others still load.
        std::fs::write(file_of(&dir, "c2/x"), b"{ half").unwrap();
        let got = load(&dir);
        assert_eq!((got.entries.len(), got.unreadable.len()), (2, 1));
        assert!(Path::new(&got.unreadable[0]).exists());
        assert!(load(&dir).unreadable.is_empty(), "reported once, then left alone");
        // Refused: no key, or not an entry.
        assert!(save(&dir, "", "{}").is_err() && save(&dir, "k", "[1]").is_err() && save(&dir, "k", "{ half").is_err());
        // A database name far longer than a file name may be (a MySQL name of 200 Arabic letters) saves as any other.
        let long = format!("c1/{}", "ب".repeat(200));
        save(&dir, &long, &entry("select 3")).unwrap();
        assert!(load(&dir).entries.iter().any(|e| e.key == long));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn entry(n: usize, size: usize) -> String {
        json!({ "tabs": [{ "id": "q1", "name": "Query 1", "text": format!("-- version {n}\n{}", "x".repeat(size)) }], "active": "q1", "next": 2 }).to_string()
    }
    /// The version a saved entry holds, if it is whole.
    fn version(e: &Entry) -> Option<usize> {
        e.saved["tabs"][0]["text"].as_str()?.strip_prefix("-- version ")?.split('\n').next()?.parse().ok()
    }

    /// Saves of many entries at once, and of one entry from several threads, each leave whole files: every entry loads,
    /// holds one of the versions written to it, and no temporary file is left.
    #[test]
    fn concurrent_saves_leave_whole_entries() {
        let dir = std::env::temp_dir().join(format!("loupe-queries-{}", uuid::Uuid::new_v4().simple()));
        std::thread::scope(|s| {
            for t in 0..8 {
                let dir = &dir;
                s.spawn(move || {
                    for n in 0..100 {
                        save(dir, &format!("c/db{t}"), &entry(n, 20_000)).unwrap();
                        save(dir, "c/shared", &entry(t * 1000 + n, 50_000)).unwrap();
                    }
                });
            }
        });
        let got = load(&dir);
        assert!(got.unreadable.is_empty());
        assert_eq!(got.entries.len(), 9);
        for e in &got.entries {
            let v = version(e).unwrap_or_else(|| panic!("{} is not whole", e.key));
            if e.key != "c/shared" {
                assert_eq!(v, 99, "{}: saves from one thread are in order, the last one stays", e.key);
            }
        }
        assert!(std::fs::read_dir(dir.join(DIR)).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().starts_with('.')));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A process killed while it saves (SIGKILL, at random moments, 30 times) leaves the entry whole: the version
    /// before or the one being saved, never a mix, and the next launch removes what the save left half done.
    #[test]
    fn a_kill_mid_save_leaves_the_last_whole_version() {
        if let Ok(dir) = std::env::var("LOUPE_QUERIES_WRITER") {
            // The child: saves 2 MB versions of one entry, numbered on from what is saved, until it is killed.
            let dir = Path::new(&dir);
            let from = load(dir).entries.first().and_then(version).unwrap_or(0) + 1;
            for n in from..=usize::MAX {
                save(dir, "c/db", &entry(n, 2_000_000)).unwrap();
            }
        }
        let dir = std::env::temp_dir().join(format!("loupe-queries-{}", uuid::Uuid::new_v4().simple()));
        save(&dir, "c/db", &entry(0, 2_000_000)).unwrap();
        let mut last = 0;
        for round in 0..30 {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "queries::tests::a_kill_mid_save_leaves_the_last_whole_version", "--nocapture"])
                .env("LOUPE_QUERIES_WRITER", &dir)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            std::thread::sleep(std::time::Duration::from_millis(40 + (round * 37) % 160));
            child.kill().unwrap();
            child.wait().unwrap();
            let got = load(&dir);
            assert!(got.unreadable.is_empty(), "round {round}: {:?}", got.unreadable);
            let v = version(&got.entries[0]).expect("whole");
            assert!(got.entries[0].saved["tabs"][0]["text"].as_str().unwrap().len() > 2_000_000, "round {round}: cut short");
            assert!(v >= last, "round {round}: version {v} after {last}");
            last = v;
            // What the save cut short left: at most its one temporary file, which a later launch removes.
            let tmp: Vec<PathBuf> = std::fs::read_dir(dir.join(DIR)).unwrap().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "tmp")).collect();
            assert!(tmp.len() <= 1, "round {round}: {tmp:?}");
            for t in &tmp {
                std::fs::File::options().write(true).open(t).unwrap().set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(120)).unwrap();
            }
            load(&dir);
            assert!(std::fs::read_dir(dir.join(DIR)).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().starts_with('.')), "round {round}");
        }
        assert!(last > 0, "the child never got a save done");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
