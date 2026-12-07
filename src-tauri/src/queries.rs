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

/// A key (`connection id/database`) as a file name: hex of its bytes, so any database name is safe and the file maps
/// back to exactly one key.
fn file_of(dir: &Path, key: &str) -> PathBuf {
    let hex: String = key.bytes().map(|b| format!("{b:02x}")).collect();
    dir.join(DIR).join(format!("{hex}.json"))
}

pub fn load(dir: &Path) -> Loaded {
    let mut out = Loaded::default();
    let Ok(files) = std::fs::read_dir(dir.join(DIR)) else { return out };
    let mut files: Vec<PathBuf> = files.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).collect();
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
        DbError::input(format!("Your queries could not be saved: {e}"))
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
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
