//! Shared notes and price levels attached to completed diary trades.
//!
//! The diary used to be strictly read-only. Traders (and anyone reviewing a
//! public diary) can now leave a note or mark a level on a closed round trip.
//! The data belongs to the diary OWNER (`nick`), not to the author, so every
//! viewer sees the same annotations; the author is kept only as a label.
//!
//! Storage is one small JSON file under `data/` (or `SIMCCXT_DATA_DIR`). The
//! server is the only writer, and the file is rewritten atomically after every
//! change, so a crash cannot leave a half-written journal.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

const VERSION: u64 = 1;
const MAX_TEXT_CHARS: usize = 500;
const MAX_LABEL_CHARS: usize = 80;
const MAX_AUTHOR_CHARS: usize = 40;
const MAX_TRADE_KEY_CHARS: usize = 300;
const MAX_NICK_CHARS: usize = 128;
const MAX_ITEMS_PER_NICK: usize = 2000;
const MAX_ITEMS_PER_TRADE: usize = 30;

/// Where the journal lives. `SIMCCXT_DATA_DIR` lets a deployment move it away
/// from the working directory; `data/` is already the machine-local cache dir
/// (gitignored) used by the rest of the project.
pub fn default_path() -> PathBuf {
    let dir = std::env::var_os("SIMCCXT_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("data"));
    dir.join("diary-annotations.json")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn text_len(value: &str) -> usize {
    value.chars().count()
}

/// Why a diary-note mutation was refused: bad input (400) or the journal file
/// could not be written (500). The handler maps this straight to a status.
#[derive(Debug, PartialEq)]
pub enum NotesError {
    Rejected(String),
    Storage(String),
}

impl NotesError {
    fn rejected(message: impl Into<String>) -> Self {
        Self::Rejected(message.into())
    }

    pub fn status(&self) -> u16 {
        match self {
            Self::Rejected(_) => 400,
            Self::Storage(_) => 500,
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::Rejected(message) | Self::Storage(message) => message,
        }
    }
}

fn has_control(value: &str) -> bool {
    value.chars().any(|c| c.is_control())
}

fn clean_author(value: &Value) -> String {
    let author = value
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_AUTHOR_CHARS)
        .collect::<String>();
    if author.is_empty() {
        "гость".to_string()
    } else {
        author
    }
}

fn trade_key(value: &Value) -> Result<String, NotesError> {
    let key = value.as_str().unwrap_or("").trim();
    if key.is_empty() {
        return Err(NotesError::rejected("не указана сделка"));
    }
    if text_len(key) > MAX_TRADE_KEY_CHARS || has_control(key) {
        return Err(NotesError::rejected("некорректный ключ сделки"));
    }
    Ok(key.to_string())
}

fn note_text(value: &Value) -> Result<String, NotesError> {
    let text = value.as_str().unwrap_or("").trim();
    if text.is_empty() {
        return Err(NotesError::rejected("текст заметки пуст"));
    }
    if text_len(text) > MAX_TEXT_CHARS {
        return Err(NotesError::rejected(format!("заметка длиннее {MAX_TEXT_CHARS} символов")));
    }
    Ok(text.to_string())
}

fn level_label(value: &Value) -> Result<String, NotesError> {
    let label = value.as_str().unwrap_or("").trim();
    if text_len(label) > MAX_LABEL_CHARS {
        return Err(NotesError::rejected(format!("подпись длиннее {MAX_LABEL_CHARS} символов")));
    }
    if has_control(label) {
        return Err(NotesError::rejected("некорректная подпись уровня"));
    }
    Ok(label.to_string())
}

fn level_price(value: &Value) -> Result<f64, NotesError> {
    let price = value.as_f64().ok_or_else(|| NotesError::rejected("не указана цена уровня"))?;
    if !price.is_finite() || price <= 0.0 || price > 1e15 {
        return Err(NotesError::rejected("некорректная цена уровня"));
    }
    Ok(price)
}

/// Optional chart anchor price (older notes had no position).
fn optional_price(value: Option<&Value>) -> Result<Option<f64>, NotesError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value) => level_price(value).map(Some),
    }
}

/// Optional chart anchor time (bar timestamp in milliseconds).
fn optional_time(value: Option<&Value>) -> Result<Option<u64>, NotesError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let time = value
                .as_u64()
                .ok_or_else(|| NotesError::rejected("некорректное время заметки"))?;
            if time == 0 || time > 1_000_000_000_000_000 {
                return Err(NotesError::rejected("некорректное время заметки"));
            }
            Ok(Some(time))
        }
    }
}

fn valid_nick(nick: &str) -> bool {
    !nick.trim().is_empty() && text_len(nick) <= MAX_NICK_CHARS && !has_control(nick)
}

/// The on-disk journal, plus its in-memory copy. One instance is shared by all
/// HTTP handlers behind a mutex.
pub struct DiaryNotes {
    path: PathBuf,
    seq: u64,
    items: Vec<Value>,
}

impl DiaryNotes {
    pub fn load(path: PathBuf) -> Self {
        let (seq, items) = match std::fs::read_to_string(&path) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(value) => {
                    let seq = value.get("seq").and_then(Value::as_u64).unwrap_or(0);
                    let items = value
                        .get("items")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    (seq, items)
                }
                Err(error) => {
                    eprintln!(
                        "[diary] {} не разобран ({error}); начинаю с пустого журнала",
                        path.display()
                    );
                    (0, Vec::new())
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (0, Vec::new()),
            Err(error) => {
                eprintln!(
                    "[diary] не удалось прочитать {} ({error}); журнал будет только в памяти",
                    path.display()
                );
                (0, Vec::new())
            }
        };
        Self { path, seq, items }
    }

    /// Annotations of ONE diary owner, oldest first.
    pub fn list(&self, nick: &str) -> Vec<Value> {
        if !valid_nick(nick) {
            return Vec::new();
        }
        self.items
            .iter()
            .filter(|item| item.get("nick").and_then(Value::as_str) == Some(nick))
            .cloned()
            .collect()
    }

    /// Apply one mutation (`add_note`, `add_level`, `delete`) and return the
    /// owner's new list. On a write failure the in-memory state is rolled back,
    /// so the API never reports a note that would vanish on restart.
    pub fn apply(&mut self, nick: &str, body: &Value) -> Result<Vec<Value>, NotesError> {
        if !valid_nick(nick) {
            return Err(NotesError::rejected("некорректный ник"));
        }
        let action = body
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| NotesError::rejected("неизвестное действие"))?;
        let before = self.items.clone();

        match action {
            "delete" => {
                let id = body.get("id").and_then(Value::as_str).unwrap_or("");
                let found = self.items.iter().position(|item| {
                    item.get("id").and_then(Value::as_str) == Some(id)
                        && item.get("nick").and_then(Value::as_str) == Some(nick)
                });
                match found {
                    Some(at) => {
                        self.items.remove(at);
                    }
                    None => return Err(NotesError::rejected("заметка не найдена")),
                }
            }
            "add_note" => {
                let key = trade_key(body.get("trade_key").unwrap_or(&Value::Null))?;
                let text = note_text(body.get("text").unwrap_or(&Value::Null))?;
                let price = optional_price(body.get("price"))?;
                let time_ms = optional_time(body.get("time_ms"))?;
                self.ensure_room(nick, &key)?;
                let id = self.next_id();
                let mut item = json!({
                    "id": id,
                    "nick": nick,
                    "kind": "note",
                    "trade_key": key,
                    "text": text,
                    "author": clean_author(body.get("author").unwrap_or(&Value::Null)),
                    "created_ms": now_ms(),
                });
                if let Some(price) = price {
                    item["price"] = json!(price);
                }
                if let Some(time_ms) = time_ms {
                    item["time_ms"] = json!(time_ms);
                }
                self.items.push(item);
            }
            "move" => {
                let id = body.get("id").and_then(Value::as_str).unwrap_or("");
                if id.is_empty() {
                    return Err(NotesError::rejected("не указана заметка"));
                }
                let price = level_price(body.get("price").unwrap_or(&Value::Null))?;
                let time_ms = optional_time(body.get("time_ms"))?;
                let found = self.items.iter().position(|item| {
                    item.get("id").and_then(Value::as_str) == Some(id)
                        && item.get("nick").and_then(Value::as_str) == Some(nick)
                });
                let Some(at) = found else {
                    return Err(NotesError::rejected("заметка не найдена"));
                };
                let kind = self.items[at]
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if let Some(object) = self.items[at].as_object_mut() {
                    object.insert("price".to_string(), json!(price));
                    // A level only moves vertically; a floating note also
                    // remembers the bar it was dragged to.
                    if kind == "note" {
                        if let Some(time_ms) = time_ms {
                            object.insert("time_ms".to_string(), json!(time_ms));
                        }
                    }
                }
            }
            "add_level" => {
                let key = trade_key(body.get("trade_key").unwrap_or(&Value::Null))?;
                let price = level_price(body.get("price").unwrap_or(&Value::Null))?;
                let label = level_label(body.get("label").unwrap_or(&Value::Null))?;
                self.ensure_room(nick, &key)?;
                let id = self.next_id();
                self.items.push(json!({
                    "id": id,
                    "nick": nick,
                    "kind": "level",
                    "trade_key": key,
                    "price": price,
                    "label": label,
                    "author": clean_author(body.get("author").unwrap_or(&Value::Null)),
                    "created_ms": now_ms(),
                }));
            }
            other => return Err(NotesError::rejected(format!("неизвестное действие «{other}»"))),
        }

        if let Err(error) = self.save() {
            self.items = before;
            return Err(error);
        }
        Ok(self.list(nick))
    }

    fn ensure_room(&self, nick: &str, trade_key: &str) -> Result<(), NotesError> {
        let mine = self.items.iter().filter(|item| {
            item.get("nick").and_then(Value::as_str) == Some(nick)
        });
        let mut total = 0usize;
        let mut on_trade = 0usize;
        for item in mine {
            total += 1;
            if item.get("trade_key").and_then(Value::as_str) == Some(trade_key) {
                on_trade += 1;
            }
        }
        if total >= MAX_ITEMS_PER_NICK {
            return Err(NotesError::rejected("в дневнике слишком много заметок"));
        }
        if on_trade >= MAX_ITEMS_PER_TRADE {
            return Err(NotesError::rejected("к этой сделке уже слишком много пометок"));
        }
        Ok(())
    }

    fn next_id(&mut self) -> String {
        self.seq = self.seq.wrapping_add(1);
        format!("{}-{}", now_ms(), self.seq)
    }

    fn save(&self) -> Result<(), NotesError> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| NotesError::Storage(format!("не удалось создать {}: {error}", parent.display())))?;
        }
        let body = json!({
            "version": VERSION,
            "seq": self.seq,
            "items": self.items,
        });
        let text = serde_json::to_string(&body)
            .map_err(|error| NotesError::Storage(format!("не удалось сериализовать заметки: {error}")))?;
        let tmp = tmp_path(&self.path);
        std::fs::write(&tmp, text.as_bytes())
            .map_err(|error| NotesError::Storage(format!("не удалось записать {}: {error}", tmp.display())))?;
        std::fs::rename(&tmp, &self.path).map_err(|error| {
            NotesError::Storage(format!(
                "не удалось заменить {}: {error}",
                self.path.display()
            ))
        })
    }
}

fn tmp_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".tmp");
    PathBuf::from(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> (DiaryNotes, PathBuf) {
        // Tests run in parallel: two stores created in the same millisecond
        // used to share a directory, and one test's cleanup deleted the
        // other's journal mid-write. A process-local counter keeps them apart.
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let seq = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "simccxt-diary-notes-{}-{}-{}",
            std::process::id(),
            now_ms(),
            seq
        ));
        let path = dir.join("notes.json");
        (DiaryNotes::load(path.clone()), path)
    }

    fn note(key: &str, text: &str) -> Value {
        json!({"action":"add_note","trade_key":key,"text":text,"author":"Аня"})
    }

    #[test]
    fn adds_lists_and_deletes_per_owner() {
        let (mut store, path) = temp_store();
        let items = store.apply("Бык", &note("BTC|1-2|100|200", "хороший вход")).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["kind"], "note");
        assert_eq!(items[0]["text"], "хороший вход");
        assert_eq!(items[0]["author"], "Аня");

        let level = store
            .apply(
                "Бык",
                &json!({"action":"add_level","trade_key":"BTC|1-2|100|200","price":64123.5,"label":"сопротивление"}),
            )
            .unwrap();
        assert_eq!(level.len(), 2);
        assert_eq!(level[1]["kind"], "level");

        assert!(store.list("Медведь").is_empty());
        let id = items[0]["id"].as_str().unwrap();
        let left = store.apply("Бык", &json!({"action":"delete","id":id})).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0]["kind"], "level");

        // Reload proves the file really holds the surviving level.
        let reloaded = DiaryNotes::load(path.clone());
        assert_eq!(reloaded.list("Бык").len(), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn rejects_empty_and_oversized_values() {
        let (mut store, path) = temp_store();
        assert!(store.apply("Бык", &note("k", "  ")).is_err());
        assert!(store
            .apply("Бык", &note("k", &"я".repeat(MAX_TEXT_CHARS + 1)))
            .is_err());
        assert!(store
            .apply(
                "Бык",
                &json!({"action":"add_level","trade_key":"k","price":0})
            )
            .is_err());
        assert!(store
            .apply(
                "Бык",
                &json!({"action":"add_note","trade_key":"","text":"x"})
            )
            .is_err());
        assert!(store.apply("", &note("k", "x")).is_err());
        assert!(store.list("Бык").is_empty());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn caps_items_per_trade() {
        let (mut store, path) = temp_store();
        for i in 0..MAX_ITEMS_PER_TRADE {
            store
                .apply("Бык", &note("BTC|1-2|100|200", &format!("запись {i}")))
                .unwrap();
        }
        assert!(store
            .apply("Бык", &note("BTC|1-2|100|200", "лишняя"))
            .is_err());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn notes_and_levels_can_be_moved_after_placement() {
        let (mut store, path) = temp_store();
        let items = store
            .apply(
                "Бык",
                &json!({
                    "action":"add_note",
                    "trade_key":"BTC|1-2|100|200",
                    "text":"плавающий текст",
                    "price":64123.5,
                    "time_ms":1_700_000_000_000u64,
                    "author":"Аня"
                }),
            )
            .unwrap();
        assert_eq!(items[0]["price"], 64123.5);
        assert_eq!(items[0]["time_ms"], 1_700_000_000_000u64);
        let note_id = items[0]["id"].as_str().unwrap().to_string();

        let moved = store
            .apply(
                "Бык",
                &json!({
                    "action":"move",
                    "id":note_id,
                    "price":64200.25,
                    "time_ms":1_700_000_300_000u64
                }),
            )
            .unwrap();
        assert_eq!(moved[0]["price"], 64200.25);
        assert_eq!(moved[0]["time_ms"], 1_700_000_300_000u64);

        let with_level = store
            .apply(
                "Бык",
                &json!({"action":"add_level","trade_key":"BTC|1-2|100|200","price":64000,"label":"уровень"}),
            )
            .unwrap();
        let level_id = with_level[1]["id"].as_str().unwrap().to_string();
        let moved_level = store
            .apply("Бык", &json!({"action":"move","id":level_id,"price":64050.75}))
            .unwrap();
        assert_eq!(moved_level[1]["price"], 64050.75);

        // Another owner cannot touch this diary's annotations.
        assert!(store
            .apply("Медведь", &json!({"action":"move","id":note_id,"price":1.0}))
            .is_err());
        // Invalid positions are rejected without changing the journal.
        assert!(store
            .apply("Бык", &json!({"action":"move","id":note_id,"price":0}))
            .is_err());
        assert!(store
            .apply("Бык", &json!({"action":"move","id":note_id,"price":64100,"time_ms":-1}))
            .is_err());

        let reloaded = DiaryNotes::load(path.clone());
        let kept = reloaded.list("Бык");
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0]["price"], 64200.25);
        assert_eq!(kept[1]["price"], 64050.75);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_new_note_does_not_touch_another_owners_list() {
        let (mut store, path) = temp_store();
        store.apply("Бык", &note("BTC|1-2|100|200", "моя")).unwrap();
        store.apply("Медведь", &note("ETH|3-4|100|200", "чужая")).unwrap();
        let bull = store.list("Бык");
        assert_eq!(bull.len(), 1);
        assert_eq!(bull[0]["text"], "моя");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
