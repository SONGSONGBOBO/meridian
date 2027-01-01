//! A single lazily initialized engine. Detection and OCR each own one of these
//! so a long recognition pass or GPU teardown only occupies its own engine.
use super::super::infer::SERVE_IDLE_TIMEOUT;
use meridian_core::CoreError;
use std::future::pending;
use std::sync::{Arc, OnceLock};
use tokio::sync::{watch, Mutex, OwnedMutexGuard};
use tokio::time::{sleep_until, Instant};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};

#[cfg(test)]
mod tests;

pub(super) struct Resident<T> {
    pub(super) engine: T,
    deadline: Instant,
}

impl<T> Resident<T> {
    pub(super) fn new(engine: T) -> Self {
        Self {
            engine,
            deadline: Instant::now() + SERVE_IDLE_TIMEOUT,
        }
    }

    pub(super) fn use_engine<R>(&mut self, run: impl FnOnce(&mut T) -> R) -> R {
        let result = run(&mut self.engine);
        self.deadline = Instant::now() + SERVE_IDLE_TIMEOUT;
        result
    }
}

struct Slot<T: Send + 'static> {
    resident: Option<Resident<T>>,
}

impl<T: Send> Slot<T> {
    fn deadline(&self) -> Option<Instant> {
        self.resident.as_ref().map(|entry| entry.deadline)
    }

    fn expire(&mut self, now: Instant) {
        if self.deadline().is_some_and(|deadline| deadline <= now) {
            self.resident = None;
        }
    }
}

impl<T: Send> Drop for Slot<T> {
    fn drop(&mut self) {
        // If the async runtime stops before its reaper, keep the last
        // potentially expensive GPU resource drop off the runtime thread.
        if let Some(resident) = self.resident.take() {
            let _ = std::thread::Builder::new()
                .name("meridian-vision-release".into())
                .spawn(move || drop(resident));
        }
    }
}

pub(super) struct Engine<T: Send + 'static> {
    slot: Arc<Mutex<Slot<T>>>,
    changed: watch::Sender<()>,
    shutdown: OnceLock<CancellationToken>,
}

impl<T: Send> Default for Engine<T> {
    fn default() -> Self {
        let (changed, _) = watch::channel(());
        Self {
            slot: Arc::new(Mutex::new(Slot { resident: None })),
            changed,
            shutdown: OnceLock::new(),
        }
    }
}

struct Lease<T: Send + 'static> {
    slot: OwnedMutexGuard<Slot<T>>,
    changed: watch::Sender<()>,
    previous_deadline: Option<Instant>,
}

impl<T: Send> Lease<T> {
    fn new(slot: OwnedMutexGuard<Slot<T>>, changed: watch::Sender<()>) -> Self {
        Self {
            previous_deadline: slot.deadline(),
            slot,
            changed,
        }
    }
}

impl<T: Send> Drop for Lease<T> {
    fn drop(&mut self) {
        // A previously armed timer can handle extensions. Signal only
        // on a first load, earlier deadline or removal, not on every frame.
        let wake = match (self.previous_deadline, self.slot.deadline()) {
            (Some(old), Some(new)) => new < old,
            (None, None) => false,
            _ => true,
        };
        if wake {
            let _ = self.changed.send(());
        }
    }
}

fn closing() -> CoreError {
    CoreError::conflict("服务正在关闭")
}

impl<T: Send> Engine<T> {
    pub(super) async fn run<R: Send + 'static>(
        &self,
        shutdown: &CancellationToken,
        run: impl FnOnce(&mut Option<Resident<T>>) -> Result<R, CoreError> + Send + 'static,
    ) -> Result<R, CoreError> {
        let call = async {
            let slot = self.slot.clone().lock_owned().await;
            if shutdown.is_cancelled() {
                return Err(closing());
            }
            let pool_shutdown = self.shutdown.get_or_init(|| {
                tokio::spawn(reap(
                    self.slot.clone(),
                    self.changed.subscribe(),
                    shutdown.clone(),
                ));
                shutdown.clone()
            });
            if pool_shutdown.is_cancelled() {
                return Err(closing());
            }

            let changed = self.changed.clone();
            let pool_shutdown = pool_shutdown.clone();
            let shutdown = shutdown.clone();
            let job = tokio::task::spawn_blocking(move || {
                let cancelled = || pool_shutdown.is_cancelled() || shutdown.is_cancelled();
                if cancelled() {
                    return Err(closing());
                }
                let mut lease = Lease::new(slot, changed);
                // Requests can beat the reaper to the lock. Release any
                // expired engine first, under the same exclusive lease.
                lease.slot.expire(Instant::now());
                if cancelled() {
                    return Err(closing());
                }
                run(&mut lease.slot.resident)
            });
            // A caller can cancel queued work. Running work owns the slot
            // until the backend really returns, even on an HTTP disconnect.
            AbortOnDropHandle::new(job)
                .await
                .map_err(|_| CoreError::ToolUnavailable("ONNX 推理任务异常退出".into()))?
        };
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => Err(closing()),
            result = call => result,
        }
    }
}

async fn reap<T: Send>(
    shared: Arc<Mutex<Slot<T>>>,
    mut changed: watch::Receiver<()>,
    shutdown: CancellationToken,
) {
    loop {
        let slot = shared.clone().lock_owned().await;
        let closing = shutdown.is_cancelled() || changed.has_changed().is_err();
        let deadline = slot.deadline();
        if deadline.is_some_and(|deadline| closing || deadline <= Instant::now()) {
            let _ = tokio::task::spawn_blocking(move || {
                let mut slot = slot;
                if closing {
                    slot.resident = None;
                } else {
                    slot.expire(Instant::now());
                }
            })
            .await;
            if closing {
                return;
            }
            continue;
        }
        drop(slot);
        if closing {
            return;
        }

        tokio::select! {
            _ = shutdown.cancelled() => {}
            _ = changed.changed() => {}
            _ = async {
                match deadline {
                    Some(deadline) => sleep_until(deadline).await,
                    None => pending().await,
                }
            } => {}
        }
    }
}
