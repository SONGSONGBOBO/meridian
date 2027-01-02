//! Bounded, local operational data. No film names, viewers, query strings,
//! media addresses or bearer tokens go in these rows.
use super::{catalog::Format, now, search::Ref, Result, Vod};
use meridian_core::AppService;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, time::Instant};
use url::Url;

pub(super) async fn init(svc: &AppService) -> Result<()> {
    let pool = svc.pool();
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS vod_health(
        seq INTEGER PRIMARY KEY,root TEXT NOT NULL,source TEXT NOT NULL,lane TEXT NOT NULL,
        phase TEXT NOT NULL,ok INTEGER NOT NULL,ms INTEGER NOT NULL,height INTEGER NOT NULL,
        checked INTEGER NOT NULL,
        FOREIGN KEY(root,source) REFERENCES vod_sources(root,id) ON DELETE CASCADE
    )",
    )
    .execute(pool)
    .await?;
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS vod_health_recent ON vod_health(root,source,phase,seq)",
    )
    .execute(pool)
    .await?;
    Ok(())
}
pub(super) fn label(url: &str, format: Format, label: &str) -> String {
    // Different episodes of one provider may rotate tokens or change files.
    let origin = Url::parse(url)
        .map(|s| s.origin().ascii_serialization())
        .unwrap_or_default();
    let kind = match format {
        Format::Mp4 => "mp4",
        Format::Webm => "webm",
        Format::Hls => "hls",
    };
    format!("{:x}", Sha256::digest(format!("{origin}\n{kind}\n{label}")))
}
pub struct Sample<'a> {
    pub phase: &'static str,
    pub lane: &'a str,
    pub ok: bool,
    pub ms: u64,
    pub height: u32,
}
impl<'a> Sample<'a> {
    pub fn timed(phase: &'static str, lane: &'a str, ok: bool, start: Instant) -> Self {
        Self {
            phase,
            lane,
            ok,
            ms: start.elapsed().as_millis() as u64,
            height: 0,
        }
    }
}
impl Vod {
    pub async fn record(&self, reference: &Ref, s: Sample<'_>) {
        // Statistics must never block an otherwise valid read on a DB error.
        let _ = self.retain_sample(reference, s).await;
    }
    async fn retain_sample(&self, r: &Ref, s: Sample<'_>) -> Result<()> {
        let root = self.root().await?;
        let mut tx = self.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query(
            "INSERT INTO vod_health (root,source,lane,phase,ok,ms,height,checked)
            SELECT root,id,?,?,?,?,?,? FROM vod_sources WHERE root=? AND id=? AND version=?",
        )
        .bind(s.lane)
        .bind(s.phase)
        .bind(s.ok)
        .bind(s.ms.min(180000) as i64)
        .bind(s.height.min(16384) as i64)
        .bind(now())
        .bind(root)
        .bind(&r.key)
        .bind(&r.version)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM vod_health WHERE root=? AND source=? AND phase=? AND seq<=
            (SELECT seq FROM vod_health WHERE root=? AND source=? AND phase=? ORDER BY seq DESC LIMIT 1 OFFSET 32)")
            .bind(root).bind(&r.key).bind(s.phase).bind(root).bind(&r.key).bind(s.phase).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }
    pub async fn health(&self) -> Result<Health> {
        type Event = (String, String, String, bool, i64, i64, i64);
        let rows=sqlx::query_as::<_,Event>("SELECT source,lane,phase,ok,ms,height,checked FROM vod_health WHERE root=? AND checked>=? ORDER BY seq")
            .bind(self.root().await?).bind(now()-30*86400).fetch_all(self.svc.pool()).await?;
        let mut out = Health::default();
        for (source, lane, phase, ok, ms, height, at) in rows {
            let entry = out.sources.entry(source).or_default();
            let measure = match phase.as_str() {
                "search" => &mut entry.search,
                "play" => &mut entry.play,
                _ => &mut entry.read,
            };
            measure.add(ok, ms, height, at);
            if !lane.is_empty() {
                let pair = entry.lanes.entry(lane).or_default();
                if phase == "play" {
                    &mut pair.1
                } else {
                    &mut pair.0
                }
                .add(ok, ms, height, at);
            }
        }
        Ok(out)
    }
}
#[derive(Default)]
struct Record {
    count: usize,
    recent: usize,
    ms: Vec<i64>,
    height: i64,
    time: i64,
}
impl Record {
    fn add(&mut self, ok: bool, ms: i64, height: i64, time: i64) {
        self.time = time;
        self.count += 1;
        if ok {
            self.ms.push(ms);
            self.recent = 0;
            self.height = self.height.max(height)
        } else {
            self.recent += 1
        }
    }
    fn median(&self) -> i64 {
        if self.ms.is_empty() {
            return 0;
        }
        let mut values = self.ms.clone();
        values.sort_unstable();
        values[values.len() / 2]
    }
    fn view(&self) -> Value {
        json!({"count":self.count,"success":self.ms.len(),"failureStreak":self.recent,
              "medianMs":self.median(),"maxHeight":self.height,"updatedAt":self.time})
    }
    fn rank(&self, slow: i64) -> u8 {
        if self.recent >= 2 || (self.count >= 4 && self.ms.len() * 2 < self.count) {
            return 3;
        }
        if self.recent >= 1 {
            return 2;
        }
        if self.count < 2 {
            return 1;
        }
        if self.median() > slow {
            return 2;
        }
        if self.ms.len() * 5 >= self.count * 4 {
            0
        } else {
            1
        }
    }
}
#[derive(Default)]
struct PerSource {
    search: Record,
    read: Record,
    play: Record,
    lanes: HashMap<String, (Record, Record)>,
}
#[derive(Default)]
pub struct Health {
    sources: HashMap<String, PerSource>,
}
impl Health {
    pub fn view(&self, source: &str) -> Option<Value> {
        self.sources.get(source).map(|v| {
            json!({"search":v.search.view(),"read":v.read.view(),"play":v.play.view(),
            "state":match self.rank(source){3=>"unstable",2=>"slow",0=>"good",_=>"learning"}})
        })
    }
    pub fn rank(&self, source: &str) -> u8 {
        let Some(v) = self.sources.get(source) else {
            return 1;
        };
        if v.search.recent >= 2 || v.read.recent >= 2 || v.play.recent >= 2 {
            return 3;
        }
        if v.play.count > 0 {
            return v.play.rank(6000);
        }
        if v.read.count > 0 {
            return v.read.rank(5000);
        }
        v.search.rank(4000)
    }
    pub fn lane(&self, source: &str, key: &str) -> u8 {
        let Some((reads, plays)) = self.sources.get(source).and_then(|v| v.lanes.get(key)) else {
            return 1;
        };
        if reads.recent >= 2 {
            return 3;
        }
        if plays.count > 0 {
            plays.rank(6000)
        } else {
            reads.rank(5000)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn samples_are_scoped_by_origin_not_temporary_media_urls() {
        let a = label("https://cdn.example.org/1.mp4?t=a", Format::Mp4, "a");
        let b = label("https://cdn.example.org/2.mp4?t=b", Format::Mp4, "a");
        assert_eq!(a, b);
        assert_ne!(a, label("https://cdn.example.org/2.mp4", Format::Hls, "a"));
        assert!(!a.contains("cdn"));
    }
    #[test]
    fn latency_and_failures_are_different_from_first_frames() {
        let mut r = Record::default();
        assert_eq!(r.rank(6000), 1);
        for ms in [1000, 2300, 7200] {
            r.add(true, ms, 720, 1)
        }
        assert_eq!(r.rank(6000), 0);
        assert_eq!(r.median(), 2300);
        r.add(false, 0, 0, 2);
        r.add(false, 0, 0, 3);
        assert_eq!(r.rank(6000), 3);
        assert_eq!(r.median(), 2300);
    }
}
