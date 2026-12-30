use super::batch::Pending;
use std::time::{Duration, Instant};

pub(super) const DEBOUNCE: Duration = Duration::from_millis(250);
pub(super) const MAX_BATCH_DELAY: Duration = Duration::from_secs(1);
pub(super) const PLAYBACK_RECHECK: Duration = Duration::from_millis(250);
const FIRST_CHECKPOINT_QUIET: Duration = Duration::from_secs(30);
const CHECKPOINT_INTERVAL: Duration = Duration::from_secs(300);

#[derive(Default)]
pub(super) struct CheckpointSchedule {
    pub(super) due: Option<Instant>,
    last_saved: Option<Instant>,
    retry_after: Option<Instant>,
}

impl CheckpointSchedule {
    pub(super) fn note_change(&mut self, now: Instant) {
        let mut due = now + FIRST_CHECKPOINT_QUIET;
        if let Some(last) = self.last_saved {
            due = due.max(last + CHECKPOINT_INTERVAL);
        }
        if let Some(retry) = self.retry_after {
            due = due.max(retry);
        }
        self.due = Some(due);
    }

    pub(super) fn saved(&mut self, now: Instant) {
        self.last_saved = Some(now);
        self.retry_after = None;
        self.due = None;
    }

    pub(super) fn failed(&mut self, now: Instant) {
        let retry = now + CHECKPOINT_INTERVAL;
        self.retry_after = Some(retry);
        self.due = Some(retry);
    }
}

pub(super) fn next_wake(
    now: Instant,
    paused: bool,
    pending: &Pending,
    last_event: Option<Instant>,
    first_event: Option<Instant>,
    checkpoint_due: Option<Instant>,
) -> Option<Instant> {
    if paused {
        return (!pending.is_empty() || pending.dirty || checkpoint_due.is_some())
            .then_some(now + PLAYBACK_RECHECK);
    }
    let mut wake = checkpoint_due;
    if !pending.is_empty() {
        let quiet = last_event.unwrap_or(now) + DEBOUNCE;
        let bounded = first_event.unwrap_or(now) + MAX_BATCH_DELAY;
        let due = quiet.min(bounded);
        wake = Some(wake.map_or(due, |current| current.min(due)));
    }
    if pending.dirty {
        wake = Some(now);
    }
    wake
}
