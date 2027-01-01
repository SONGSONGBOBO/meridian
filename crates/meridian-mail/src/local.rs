//! SQLite mail index, cached MIME and drafts. Session-only accounts use a
//! separate in-memory schema even if the desktop remembers other accounts.
use super::{inbox::Summary, message::FileInfo, store::Store, *};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;

const ERROR: &str = "本机邮件库操作失败，请检查磁盘空间";
pub const SENT: &str = "\0local-sent";
type DbResult<T> = rusqlite::Result<T>;

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Preferences {
    pub background: bool,
    pub rules: Vec<Rule>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Rule {
    pub keyword: String,
    pub label: String,
}
#[derive(Serialize, Deserialize)]
pub struct Note {
    pub key: String,
    pub subject: String,
    pub content: String,
    pub updated: i64,
}
#[derive(Serialize)]
pub struct Row {
    pub id: String,
    pub item: Locator,
    pub summary: Summary,
    pub files: Vec<FileInfo>,
    pub label: String,
    pub cached: bool,
}
#[derive(Deserialize)]
pub struct LocalQuery {
    pub id: Option<String>,
    pub kind: String,
    pub text: String,
    pub page: u32,
}
#[derive(Serialize)]
pub struct LocalPage {
    pub rows: Vec<Row>,
    pub pages: u32,
    pub total: u32,
}

pub(crate) fn init(db: &Connection) -> Result<()> {
    db.execute_batch(
        "PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY; ATTACH ':memory:' AS ram;",
    )
    .map_err(|_| ERROR)?;
    for schema in ["main", "ram"] {
        db.execute_batch(&format!("
            CREATE TABLE IF NOT EXISTS {schema}.items (
              account TEXT,folder TEXT,validity INTEGER,uid INTEGER,stamp INTEGER,summary TEXT,
              search TEXT, body TEXT DEFAULT '',raw BLOB,files TEXT DEFAULT '[]',label TEXT DEFAULT '',
              PRIMARY KEY(account,folder,validity,uid));
            CREATE INDEX IF NOT EXISTS {schema}.mail_sizes ON items(account,folder,length(raw)) WHERE raw IS NOT NULL;
            CREATE INDEX IF NOT EXISTS {schema}.mail_date ON items(stamp DESC);
            CREATE TABLE IF NOT EXISTS {schema}.notes (
              account TEXT,key TEXT,subject TEXT,content TEXT,updated INTEGER,PRIMARY KEY(account,key));
            CREATE TABLE IF NOT EXISTS {schema}.preferences (account TEXT PRIMARY KEY,config TEXT);"))
            .map_err(|_|ERROR)?;
    }
    db.execute_batch(
        "CREATE TEMP VIEW all_items AS SELECT * FROM main.items UNION ALL SELECT * FROM ram.items;",
    )
    .map_err(|_| ERROR)
}

pub(crate) fn erase(db: &Connection, id: &str) -> Result<()> {
    for schema in ["main", "ram"] {
        for table in ["items", "notes", "preferences"] {
            db.execute(
                &format!("DELETE FROM {schema}.{table} WHERE account=?"),
                [id],
            )
            .map_err(|_| ERROR)?;
        }
    }
    Ok(())
}

pub(crate) fn transfer(db: &Connection, id: &str, remember: bool) -> Result<()> {
    let (src, dest) = if remember {
        ("ram", "main")
    } else {
        ("main", "ram")
    };
    for table in ["items", "notes", "preferences"] {
        db.execute(
            &format!("INSERT INTO {dest}.{table} SELECT * FROM {src}.{table} WHERE account=?"),
            [id],
        )
        .map_err(|_| ERROR)?;
        db.execute(&format!("DELETE FROM {src}.{table} WHERE account=?"), [id])
            .map_err(|_| ERROR)?;
    }
    Ok(())
}

fn json(t: &impl Serialize) -> Result<String> {
    serde_json::to_string(t).map_err(|_| ERROR)
}
fn classify(p: &Preferences, text: &str) -> String {
    p.rules
        .iter()
        .find(|r| text.contains(&r.keyword.to_lowercase()))
        .map(|r| r.label.clone())
        .unwrap_or_default()
}
fn searchable(h: &message::Header) -> String {
    format!(
        "{}\n{}\n{}\n{}\n{}",
        h.subject,
        h.sender,
        h.from,
        h.to,
        h.cc.join(",")
    )
    .to_lowercase()
}

impl Store {
    pub(crate) fn schema(&self, id: &str) -> Result<&'static str> {
        self.accounts
            .get(id)
            .map(|a| if a.remembered { "main" } else { "ram" })
            .ok_or("邮箱账号已移除")
    }
    pub(crate) fn conn(&self) -> Result<&Connection> {
        self.db.as_ref().ok_or(ERROR)
    }
    pub(crate) fn prefs(&self, id: &str) -> Result<Preferences> {
        let s = self.schema(id)?;
        let value: Option<String> = self
            .conn()?
            .query_row(
                &format!("SELECT config FROM {s}.preferences WHERE account=?"),
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| ERROR)?;
        value
            .map(|v| serde_json::from_str(&v).map_err(|_| ERROR))
            .unwrap_or(Ok(Preferences::default()))
    }
    fn settings(&mut self, id: &str, mut prefs: Preferences) -> Result<()> {
        if prefs.rules.len() > 32 {
            return Err("最多 32 条分类规则");
        }
        for r in &mut prefs.rules {
            r.keyword = r.keyword.trim().to_owned();
            r.label = r.label.trim().to_owned();
            if r.keyword.is_empty()
                || r.label.is_empty()
                || r.keyword.len() > 360
                || r.label.len() > 100
            {
                return Err("请检查分类关键词和分类名");
            }
        }
        let s = self.schema(id)?;
        let txn = self.conn()?.unchecked_transaction().map_err(|_| ERROR)?;
        txn.execute(
            &format!("INSERT OR REPLACE INTO {s}.preferences VALUES (?,?)"),
            params![id, json(&prefs)?],
        )
        .map_err(|_| ERROR)?;
        txn.execute(
            &format!("UPDATE {s}.items SET label='' WHERE account=?"),
            [id],
        )
        .map_err(|_| ERROR)?;
        for rule in prefs.rules.iter().rev() {
            txn.execute(
                &format!("UPDATE {s}.items SET label=? WHERE account=? AND instr(search,?)>0"),
                params![rule.label, id, rule.keyword.to_lowercase()],
            )
            .map_err(|_| ERROR)?;
        }
        txn.commit().map_err(|_| ERROR)
    }

    pub(crate) fn index(&mut self, id: &str, folder: &str, page: &Page) -> Result<()> {
        let s = self.schema(id)?;
        let prefs = self.prefs(id)?;
        let txn = self.conn()?.unchecked_transaction().map_err(|_| ERROR)?;
        txn.execute(
            &format!("DELETE FROM {s}.items WHERE account=? AND folder=? AND (validity!=? OR ?=0)"),
            params![id, folder, page.validity, page.total],
        )
        .map_err(|_| ERROR)?;
        let sql=format!("INSERT INTO {s}.items(account,folder,validity,uid,stamp,summary,search,label)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account,folder,validity,uid)
            DO UPDATE SET summary=excluded.summary,search=excluded.search,label=excluded.label,stamp=excluded.stamp");
        for m in &page.messages {
            let search = searchable(&m.header);
            txn.execute(
                &sql,
                params![
                    id,
                    folder,
                    page.validity,
                    m.uid,
                    m.header.date.unwrap_or(0),
                    json(m)?,
                    search,
                    classify(&prefs, &search)
                ],
            )
            .map_err(|_| ERROR)?;
        }
        txn.commit().map_err(|_| ERROR)
    }

    pub(crate) fn has_body(&self, id: &str, item: &Locator) -> Result<bool> {
        let schema = self.schema(id)?;
        self.conn()?.query_row(&format!("SELECT EXISTS(SELECT 1 FROM {schema}.items WHERE account=? AND folder=? AND validity=? AND uid=? AND raw IS NOT NULL)"),
                params![id,item.folder,item.validity,item.uid],|row|row.get(0)).map_err(|_|ERROR)
    }

    pub(crate) fn remaining(&self, id: &str) -> Result<u64> {
        let schema = self.schema(id)?;
        let limit: u64 = if schema == "main" {
            1024 * 1024 * 1024
        } else {
            64 * 1024 * 1024
        };
        let used:u64=self.conn()?.query_row(&format!("SELECT coalesce(sum(length(raw)),0) FROM {schema}.items WHERE account=? AND folder!=? AND raw IS NOT NULL"),
            params![id,SENT],|row|row.get(0)).map_err(|_|ERROR)?;
        Ok(limit.saturating_sub(used))
    }

    pub(crate) fn cached(&self, id: &str, item: &Locator) -> Result<Option<Vec<u8>>> {
        let s = self.schema(id)?;
        self.conn()?.query_row(&format!("SELECT raw FROM {s}.items WHERE account=? AND folder=? AND validity=? AND uid=? AND raw IS NOT NULL"),
            params![id,item.folder,item.validity,item.uid],|r|r.get(0)).optional().map_err(|_|ERROR)
    }
    pub(crate) fn cache_raw(
        &self,
        id: &str,
        item: &Locator,
        raw: &[u8],
        letter: &Letter,
    ) -> Result<()> {
        let s = self.schema(id)?;
        let db = self.conn()?;
        if item.folder != SENT
            && !self.has_body(id, item)?
            && self.remaining(id)? < raw.len() as u64
        {
            return Err("离线缓存已满，请清理缓存或使用记住账号功能");
        }
        let files = json(&letter.attachments)?;
        db.execute(&format!("UPDATE {s}.items SET raw=?,body=?,files=? WHERE account=? AND folder=? AND validity=? AND uid=?"),
            params![raw,format!("{}\n{}",letter.text,files).to_lowercase(),files,id,item.folder,item.validity,item.uid]).map_err(|_|ERROR)?;
        Ok(())
    }
    pub(crate) fn sent(&mut self, id: &str, raw: Vec<u8>) -> Result<()> {
        let s = self.schema(id)?;
        let letter = message::parse(&raw)?;
        let uid: u32 = self
            .conn()?
            .query_row(
                &format!(
                    "SELECT coalesce(max(uid),0)+1 FROM {s}.items WHERE account=? AND folder=?"
                ),
                params![id, SENT],
                |r| r.get(0),
            )
            .map_err(|_| ERROR)?;
        self.index(
            id,
            SENT,
            &Page {
                folders: vec![],
                messages: vec![Summary {
                    uid,
                    size: Some(raw.len() as u32),
                    seen: true,
                    starred: false,
                    header: letter.header.clone(),
                }],
                total: uid,
                validity: 1,
                page: 0,
                pages: 1,
            },
        )?;
        self.cache_raw(
            id,
            &Locator {
                folder: SENT.into(),
                validity: 1,
                uid,
            },
            &raw,
            &letter,
        )
    }
    pub(crate) fn forget(&self, id: &str, item: &Locator) -> Result<()> {
        let s = self.schema(id)?;
        self.conn()?
            .execute(
                &format!(
                    "DELETE FROM {s}.items WHERE account=? AND folder=? AND validity=? AND uid=?"
                ),
                params![id, item.folder, item.validity, item.uid],
            )
            .map_err(|_| ERROR)?;
        Ok(())
    }
    pub(crate) fn set_flag(&self, id: &str, item: &Locator, mark: Mark, value: bool) -> Result<()> {
        let s = self.schema(id)?;
        let field = match mark {
            Mark::Seen => "seen",
            Mark::Starred => "starred",
        };
        self.conn()?.execute(&format!("UPDATE {s}.items SET summary=json_set(summary,'$.{field}',json(?)) WHERE account=? AND folder=? AND validity=? AND uid=?"),
            params![value.to_string(),id,item.folder,item.validity,item.uid]).map_err(|_|ERROR)?;
        Ok(())
    }
    fn search(&self, q: &LocalQuery) -> Result<LocalPage> {
        if let Some(id) = &q.id {
            self.schema(id)?;
        }
        let filter = match q.kind.as_str() {
            "inbox" => "folder='INBOX'",
            "attachments" => "files!='[]'",
            "starred" => "json_extract(summary,'$.starred')=1",
            "unread" => "json_extract(summary,'$.seen')=0",
            "sent" => "folder=?3",
            "labels" => "label!=''",
            "all" => "1",
            _ => return Err("未知的邮箱视图"),
        };
        let condition=format!("(?1 IS NULL OR account=?1) AND (instr(search,?2)>0 OR instr(body,?2)>0 OR instr(lower(label),?2)>0)
            AND ({filter}) AND ?3 IS NOT NULL");
        let needle = q.text.trim().to_lowercase();
        let db = self.conn()?;
        let total: u32 = db
            .query_row(
                &format!("SELECT count(*) FROM all_items WHERE {condition}"),
                params![q.id, needle, SENT],
                |r| r.get(0),
            )
            .map_err(|_| ERROR)?;
        let pages = total.div_ceil(30).max(1);
        let mut stmt=db.prepare(&format!("SELECT account,folder,validity,uid,summary,files,label,raw IS NOT NULL FROM all_items WHERE {condition}
            ORDER BY stamp DESC,account,folder,uid DESC LIMIT 30 OFFSET ?4")).map_err(|_|ERROR)?;
        let mut rows = stmt
            .query(params![q.id, needle, SENT, q.page.min(pages - 1) * 30])
            .map_err(|_| ERROR)?;
        let mut result = Vec::new();
        while let Some(r) = rows.next().map_err(|_| ERROR)? {
            let make = || -> DbResult<Row> {
                let summary: String = r.get(4)?;
                let files: String = r.get(5)?;
                Ok(Row {
                    id: r.get(0)?,
                    item: Locator {
                        folder: r.get(1)?,
                        validity: r.get(2)?,
                        uid: r.get(3)?,
                    },
                    summary: serde_json::from_str(&summary)
                        .map_err(|_| rusqlite::Error::InvalidQuery)?,
                    files: serde_json::from_str(&files)
                        .map_err(|_| rusqlite::Error::InvalidQuery)?,
                    label: r.get(6)?,
                    cached: r.get(7)?,
                })
            };
            result.push(make().map_err(|_| ERROR)?);
        }
        Ok(LocalPage {
            rows: result,
            total,
            pages,
        })
    }
}

impl Mail {
    pub async fn search(&self, query: LocalQuery) -> Result<LocalPage> {
        self.access(move |s| s.search(&query)).await
    }
    pub async fn preferences(
        &self,
        id: String,
        settings: Option<Preferences>,
    ) -> Result<Preferences> {
        self.access(move |s| {
            if let Some(p) = settings {
                s.settings(&id, p)?;
            }
            s.prefs(&id)
        })
        .await
    }
    pub async fn clear_cache(&self, id: String) -> Result<()> {
        self.access(move |s| {
            let schema = s.schema(&id)?;
            s.conn()?
                .execute(
                    &format!("DELETE FROM {schema}.items WHERE account=? AND folder!=?"),
                    params![id, SENT],
                )
                .map_err(|_| ERROR)?;
            Ok(())
        })
        .await
    }
    pub async fn notes(&self, id: String, key: Option<String>) -> Result<Vec<Note>> {
        self.access(move|s|{
            let schema=s.schema(&id)?;
            let mut stmt=s.conn()?.prepare(&format!("SELECT key,subject,CASE WHEN ?2 IS NULL THEN '' ELSE content END,updated FROM {schema}.notes
                WHERE account=?1 AND (?2 IS NULL OR key=?2) ORDER BY updated DESC")).map_err(|_|ERROR)?;
            let list=stmt.query_map(params![id,key],|r|Ok(Note{key:r.get(0)?,subject:r.get(1)?,content:r.get(2)?,updated:r.get(3)?})).map_err(|_|ERROR)?;
            list.collect::<DbResult<Vec<_>>>().map_err(|_|ERROR)
        }).await
    }
    pub async fn save_note(&self, id: String, key: String, note: Option<Note>) -> Result<()> {
        self.access(move |s| {
            let schema = s.schema(&id)?;
            if key.is_empty() || key.len() > 80 {
                return Err("草稿标识无效");
            }
            if let Some(n) = note {
                if n.key != key || n.content.len() > 20 * 1024 * 1024 || n.subject.len() > 4096 {
                    return Err("草稿内容过长");
                }
                s.conn()?
                    .execute(
                        &format!(
                            "INSERT OR REPLACE INTO {schema}.notes VALUES (?,?,?,?,unixepoch())"
                        ),
                        params![id, key, n.subject, n.content],
                    )
                    .map_err(|_| ERROR)?;
            } else {
                s.conn()?
                    .execute(
                        &format!("DELETE FROM {schema}.notes WHERE account=? AND key=?"),
                        params![id, key],
                    )
                    .map_err(|_| ERROR)?;
            }
            Ok(())
        })
        .await
    }
}
