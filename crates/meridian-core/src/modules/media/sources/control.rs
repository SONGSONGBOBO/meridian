use crate::{models::MediaIndexRequest, CoreError};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

const PLAYBACK_TTL: Duration = Duration::from_secs(35);
const MAX_PLAYBACK_SESSIONS: usize = 64;
const MAX_SESSION_LEN: usize = 128;

struct PlaybackState {
    sessions: HashMap<String, Instant>,
    ttl: Duration,
}

/// Shared in-memory controls for scans, watchers, maintenance and playback.
pub(crate) struct MediaControl {
    config: RwLock<Option<crate::models::MediaSourceConfig>>,
    manual_paused: AtomicBool,
    cleared_paused: AtomicBool,
    playback: Mutex<PlaybackState>,
    cancel_epoch: AtomicU64,
    busy: AtomicBool,
    maintenance_blocks_playback: AtomicBool,
    watch_revision: AtomicU64,
    watching: AtomicBool,
    watch_error: RwLock<Option<String>>,
    cached_sizes: RwLock<Option<(u64, u64)>>,
}

impl Default for MediaControl {
    fn default() -> Self {
        Self {
            config: RwLock::new(None),
            manual_paused: AtomicBool::new(false),
            cleared_paused: AtomicBool::new(false),
            playback: Mutex::new(PlaybackState {
                sessions: HashMap::new(),
                ttl: PLAYBACK_TTL,
            }),
            cancel_epoch: AtomicU64::new(0),
            busy: AtomicBool::new(false),
            maintenance_blocks_playback: AtomicBool::new(false),
            watch_revision: AtomicU64::new(0),
            watching: AtomicBool::new(false),
            watch_error: RwLock::new(None),
            cached_sizes: RwLock::new(None),
        }
    }
}

pub(super) struct MediaBusyGuard<'a> {
    control: &'a MediaControl,
    blocks_playback: bool,
}

impl Drop for MediaBusyGuard<'_> {
    fn drop(&mut self) {
        if self.blocks_playback {
            self.control
                .maintenance_blocks_playback
                .store(false, Ordering::Release);
        }
        self.control.busy.store(false, Ordering::Release);
    }
}

pub(super) struct MediaControlSnapshot {
    pub(super) config: Option<crate::models::MediaSourceConfig>,
    pub(super) paused: bool,
    pub(super) playback_paused: bool,
    pub(super) watching: bool,
    pub(super) watch_error: Option<String>,
}

impl MediaControl {
    pub(crate) fn config(&self) -> Option<crate::models::MediaSourceConfig> {
        self.config
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub(crate) fn paused(&self) -> bool {
        self.paused_excluding_playback() || self.playback_paused()
    }

    pub(crate) fn cancel_epoch(&self) -> u64 {
        self.cancel_epoch.load(Ordering::Acquire)
    }

    pub(crate) fn watch_status(&self, watching: bool, error: Option<String>) {
        self.watching
            .store(watching && error.is_none(), Ordering::Release);
        *self
            .watch_error
            .write()
            .unwrap_or_else(|error| error.into_inner()) = error;
    }

    pub(crate) fn watch_revision(&self) -> u64 {
        self.watch_revision.load(Ordering::Acquire)
    }

    pub(crate) fn busy(&self) -> bool {
        self.busy.load(Ordering::Acquire)
    }

    pub(super) fn manual_paused(&self) -> bool {
        self.manual_paused.load(Ordering::Acquire)
    }

    pub(super) fn set_manual_paused(&self, paused: bool) {
        self.manual_paused.store(paused, Ordering::Release);
    }

    pub(super) fn paused_excluding_playback(&self) -> bool {
        self.manual_paused() || self.cleared_paused.load(Ordering::Acquire)
    }

    pub(super) fn set_cleared_pause(&self, paused: bool) {
        self.cleared_paused.store(paused, Ordering::Release);
    }

    pub(super) fn clear_cleared_pause(&self) {
        self.cleared_paused.store(false, Ordering::Release);
    }

    pub(crate) fn playback_paused(&self) -> bool {
        let now = Instant::now();
        let mut playback = self
            .playback
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        playback.sessions.retain(|_, deadline| *deadline > now);
        !playback.sessions.is_empty()
    }

    /// Returns true only when playback transitions from idle to paused.
    pub(super) fn start_playback(&self, session: &str) -> Result<bool, CoreError> {
        let now = Instant::now();
        let mut playback = self
            .playback
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        playback.sessions.retain(|_, deadline| *deadline > now);
        let was_paused = !playback.sessions.is_empty();
        let is_new = !playback.sessions.contains_key(session);
        if is_new && self.maintenance_blocks_playback.load(Ordering::Acquire) {
            return Err(CoreError::conflict("媒体索引维护进行中，请稍后开始播放"));
        }
        if is_new && playback.sessions.len() >= MAX_PLAYBACK_SESSIONS {
            return Err(CoreError::conflict("同时播放的共享视频数量已达上限"));
        }
        let deadline = now + playback.ttl;
        playback.sessions.insert(session.to_string(), deadline);
        Ok(!was_paused)
    }

    /// Returns true only when the last active playback session exits.
    pub(super) fn stop_playback(&self, session: &str) -> bool {
        let now = Instant::now();
        let mut playback = self
            .playback
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        playback.sessions.retain(|_, deadline| *deadline > now);
        let was_paused = !playback.sessions.is_empty();
        playback.sessions.remove(session);
        if playback.sessions.is_empty() {
            self.forget_sizes();
            was_paused
        } else {
            false
        }
    }

    pub(super) fn cached_sizes(&self) -> Option<(u64, u64)> {
        *self
            .cached_sizes
            .read()
            .unwrap_or_else(|error| error.into_inner())
    }

    pub(super) fn remember_sizes(&self, sizes: (u64, u64)) {
        *self
            .cached_sizes
            .write()
            .unwrap_or_else(|error| error.into_inner()) = Some(sizes);
    }

    pub(crate) fn forget_sizes(&self) {
        *self
            .cached_sizes
            .write()
            .unwrap_or_else(|error| error.into_inner()) = None;
    }

    pub(super) fn bump_cancel_epoch(&self) {
        self.cancel_epoch.fetch_add(1, Ordering::AcqRel);
    }

    pub(super) fn bump_watch_revision(&self) {
        self.watch_revision.fetch_add(1, Ordering::AcqRel);
    }

    pub(super) fn replace_config(&self, config: Option<crate::models::MediaSourceConfig>) {
        *self
            .config
            .write()
            .unwrap_or_else(|error| error.into_inner()) = config;
    }

    pub(super) fn try_busy(&self) -> Option<MediaBusyGuard<'_>> {
        self.busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| MediaBusyGuard {
                control: self,
                blocks_playback: false,
            })
    }

    pub(super) fn try_maintenance_busy(&self) -> Option<MediaBusyGuard<'_>> {
        self.try_busy().map(|mut guard| {
            self.maintenance_blocks_playback
                .store(true, Ordering::Release);
            guard.blocks_playback = true;
            guard
        })
    }

    pub(super) fn snapshot(&self) -> MediaControlSnapshot {
        let playback_paused = self.playback_paused();
        MediaControlSnapshot {
            config: self.config(),
            paused: self.paused_excluding_playback() || playback_paused,
            playback_paused,
            watching: self.watching.load(Ordering::Acquire),
            watch_error: self
                .watch_error
                .read()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
        }
    }
}

pub(super) fn playback_session(request: &MediaIndexRequest) -> Result<&str, CoreError> {
    let session = request
        .session
        .as_deref()
        .ok_or_else(|| CoreError::bad_request("播放动作缺少 session"))?;
    if session.is_empty()
        || session.len() > MAX_SESSION_LEN
        || !session
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(CoreError::bad_request("无效的播放 session"));
    }
    Ok(session)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_tracks_pause_origins_playback_transitions_and_expiry() {
        let control = MediaControl::default();
        assert_eq!(
            control.playback.lock().unwrap().ttl,
            Duration::from_secs(35)
        );
        assert!(!control.paused());

        control.set_manual_paused(true);
        control.set_cleared_pause(true);
        assert!(control.paused());
        control.set_manual_paused(false);
        assert!(control.paused());
        control.clear_cleared_pause();
        assert!(!control.paused());

        assert!(control.start_playback("page").unwrap());
        assert!(!control.start_playback("page").unwrap());
        assert!(control.paused());
        assert!(control.stop_playback("page"));
        assert!(!control.stop_playback("page"));
        assert!(!control.paused());

        {
            let mut playback = control.playback.lock().unwrap();
            playback.ttl = Duration::from_millis(20);
        }
        assert!(control.start_playback("short").unwrap());
        std::thread::sleep(Duration::from_millis(35));
        assert!(!control.paused());

        {
            let mut playback = control.playback.lock().unwrap();
            playback.ttl = Duration::from_secs(35);
        }
        for index in 0..MAX_PLAYBACK_SESSIONS {
            control.start_playback(&format!("session-{index}")).unwrap();
        }
        assert!(matches!(
            control.start_playback("overflow"),
            Err(CoreError::Conflict(_))
        ));
        assert!(!control.stop_playback("session-0"));
        control.start_playback("overflow").unwrap();
        control.clear_cleared_pause();
        for index in 1..MAX_PLAYBACK_SESSIONS {
            control.stop_playback(&format!("session-{index}"));
        }
        control.stop_playback("overflow");
        assert!(!control.paused());

        let busy = control.try_busy().unwrap();
        assert!(control.busy());
        assert!(control.try_busy().is_none());
        drop(busy);
        assert!(!control.busy());

        let maintenance = control.try_maintenance_busy().unwrap();
        assert!(matches!(
            control.start_playback("during-maintenance"),
            Err(CoreError::Conflict(_))
        ));
        drop(maintenance);
        assert!(control.start_playback("after-maintenance").unwrap());
        control.stop_playback("after-maintenance");
    }

    #[test]
    fn playback_session_requires_a_bounded_safe_identifier() {
        let valid = MediaIndexRequest {
            action: "playing".into(),
            session: Some("page_1.abc-123".into()),
        };
        assert_eq!(playback_session(&valid).unwrap(), "page_1.abc-123");
        for session in [None, Some(String::new()), Some("bad/session".into())] {
            let invalid = MediaIndexRequest {
                action: "playing".into(),
                session,
            };
            assert!(matches!(
                playback_session(&invalid),
                Err(CoreError::BadRequest(_))
            ));
        }
        let too_long = MediaIndexRequest {
            action: "playing".into(),
            session: Some("a".repeat(MAX_SESSION_LEN + 1)),
        };
        assert!(playback_session(&too_long).is_err());
    }
}
