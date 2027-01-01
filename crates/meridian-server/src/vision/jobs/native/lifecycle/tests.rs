use super::*;
use std::future::Future;
use std::pin::Pin;
use std::sync::mpsc;
use std::task::{Context, Waker};
use std::thread::{self, ThreadId};
use std::time::Duration;
use tokio::sync::oneshot;

const TEST_TIMEOUT: Duration = Duration::from_secs(5);

struct DropSignal {
    entered: Option<oneshot::Sender<ThreadId>>,
    finish: Option<mpsc::Receiver<()>>,
}

impl Drop for DropSignal {
    fn drop(&mut self) {
        if let Some(entered) = self.entered.take() {
            let _ = entered.send(thread::current().id());
        }
        if let Some(finish) = self.finish.take() {
            let _ = finish.recv_timeout(TEST_TIMEOUT);
        }
    }
}

async fn bounded<F: Future>(future: F) -> F::Output {
    tokio::time::timeout(TEST_TIMEOUT, future)
        .await
        .expect("native lifecycle stalled")
}

fn assert_pending(future: Pin<&mut impl Future>) {
    let mut context = Context::from_waker(Waker::noop());
    assert!(future.poll(&mut context).is_pending());
}

#[test]
fn each_engine_expires_at_its_own_deadline() {
    let due = Instant::now();
    let slot = || Slot {
        resident: Some(Resident {
            engine: (),
            deadline: due,
        }),
    };
    let (mut detector, mut text) = (slot(), slot());
    let used = detector
        .resident
        .as_mut()
        .unwrap()
        .use_engine(|_| Instant::now());
    let extended = detector.deadline().unwrap();
    assert!(extended >= used + SERVE_IDLE_TIMEOUT);
    text.expire(due - Duration::from_nanos(1));
    assert!(text.resident.is_some());
    detector.expire(due);
    text.expire(due);
    assert!(text.resident.is_none());
    assert_eq!(detector.deadline(), Some(extended));
    detector.expire(extended);
    assert!(detector.resident.is_none());
}

#[tokio::test]
async fn a_slow_ocr_call_does_not_delay_detection_or_allow_another_ocr_call() {
    let detector = Engine::<usize>::default();
    let ocr = Engine::<()>::default();
    let shutdown = CancellationToken::new();
    let (start, started) = oneshot::channel();
    let (release, finish) = mpsc::channel();
    let mut text = Box::pin(ocr.run(&shutdown, move |_| {
        start.send(()).unwrap();
        finish.recv_timeout(TEST_TIMEOUT).unwrap();
        Ok(())
    }));
    bounded(async {
        tokio::select! {
            result = &mut text => panic!("OCR ended early: {result:?}"),
            result = started => result.unwrap(),
        }
    })
    .await;
    assert_pending(Box::pin(ocr.run(&shutdown, |_| Ok(()))).as_mut());
    for expected in 1..=3 {
        let value = bounded(detector.run(&shutdown, |engine| {
            Ok(engine
                .get_or_insert_with(|| Resident::new(0))
                .use_engine(|value| {
                    *value += 1;
                    *value
                }))
        }))
        .await
        .unwrap();
        assert_eq!(value, expected);
    }
    release.send(()).unwrap();
    bounded(text).await.unwrap();
    shutdown.cancel();
}

#[tokio::test]
async fn reaper_holds_only_the_expiring_lease_until_drop_finishes() {
    for populated in [false, true] {
        let slot = Arc::new(Mutex::new(Slot {
            resident: populated.then(|| {
                Resident::new(DropSignal {
                    entered: None,
                    finish: None,
                })
            }),
        }));
        let (changed, updates) = watch::channel(());
        let shutdown = CancellationToken::new();
        let mut reaper = Box::pin(reap(slot.clone(), updates, shutdown.clone()));
        assert_pending(reaper.as_mut());
        let (dropping, dropped) = oneshot::channel();
        let (release, finish) = mpsc::channel();
        let mut lease = Lease::new(slot.clone().lock_owned().await, changed.clone());
        lease.slot.resident = Some(Resident {
            engine: DropSignal {
                entered: Some(dropping),
                finish: Some(finish),
            },
            deadline: Instant::now(),
        });
        drop(lease);
        let drop_thread = bounded(async {
            tokio::select! {
                result = dropped => result.unwrap(),
                _ = &mut reaper => panic!("reaper exited with the pool still open"),
            }
        })
        .await;
        assert_ne!(drop_thread, thread::current().id());
        assert!(slot.try_lock().is_err());
        bounded(Engine::<()>::default().run(&shutdown, |_| Ok(())))
            .await
            .unwrap();
        release.send(()).unwrap();
        assert!(bounded(slot.lock()).await.resident.is_none());
        shutdown.cancel();
        bounded(reaper).await;
        assert!(slot.lock().await.deadline().is_none());
    }
}

#[tokio::test]
async fn disconnect_leaves_started_work_leased_and_discards_a_waiting_call() {
    let sessions = Engine::<usize>::default();
    let shutdown = CancellationToken::new();
    let (start, started) = oneshot::channel();
    let (release, finish) = mpsc::channel();
    let mut first = Box::pin(sessions.run(&shutdown, move |resident| {
        start.send(()).unwrap();
        finish.recv_timeout(TEST_TIMEOUT).unwrap();
        *resident = Some(Resident::new(17));
        Ok(())
    }));
    bounded(async {
        tokio::select! {
            result = &mut first => panic!("inference ended early: {result:?}"),
            result = started => result.unwrap(),
        }
    })
    .await;
    drop(first);

    let mut waiting = Box::pin(sessions.run(&shutdown, |_| -> Result<(), CoreError> {
        panic!("a disconnected waiter ran inference")
    }));
    assert_pending(waiting.as_mut());
    drop(waiting);

    assert!(sessions.slot.try_lock().is_err());
    release.send(()).unwrap();
    let reused = bounded(sessions.run(&shutdown, |resident| {
        Ok(resident.as_mut().unwrap().use_engine(|value| *value))
    }))
    .await
    .unwrap();
    assert_eq!(reused, 17);
    assert_eq!(sessions.changed.receiver_count(), 1);
}

#[tokio::test]
async fn shutdown_rejects_waiters_and_reaps_after_active_inference() {
    let sessions = Engine::<DropSignal>::default();
    let shutdown = CancellationToken::new();
    let (start, started) = oneshot::channel();
    let (release, finish) = mpsc::channel();
    let (dropping, mut dropped) = oneshot::channel();
    let mut active = Box::pin(sessions.run(&shutdown, move |resident| {
        *resident = Some(Resident::new(DropSignal {
            entered: Some(dropping),
            finish: None,
        }));
        start.send(()).unwrap();
        finish.recv_timeout(TEST_TIMEOUT).unwrap();
        Ok(())
    }));
    bounded(async {
        tokio::select! {
            result = &mut active => panic!("inference ended early: {result:?}"),
            result = started => result.unwrap(),
        }
    })
    .await;
    let mut waiting = Box::pin(sessions.run(&shutdown, |_| -> Result<(), CoreError> {
        panic!("a queued request ran during shutdown")
    }));
    assert_pending(waiting.as_mut());

    shutdown.cancel();
    assert!(matches!(bounded(active).await, Err(CoreError::Conflict(_))));
    assert!(matches!(
        bounded(waiting).await,
        Err(CoreError::Conflict(_))
    ));
    assert!(sessions.slot.try_lock().is_err());
    assert!(matches!(
        dropped.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));

    release.send(()).unwrap();
    assert_ne!(bounded(dropped).await.unwrap(), thread::current().id());
    assert!(bounded(sessions.slot.lock()).await.resident.is_none());
}

#[tokio::test]
async fn shutdown_during_idle_teardown_prevents_a_new_inference() {
    let sessions = Engine::<DropSignal>::default();
    let shutdown = CancellationToken::new();
    let (dropping, dropped) = oneshot::channel();
    let (release, finish) = mpsc::channel();
    sessions.slot.lock().await.resident = Some(Resident {
        engine: DropSignal {
            entered: Some(dropping),
            finish: Some(finish),
        },
        deadline: Instant::now(),
    });

    let (start, started) = oneshot::channel();
    let mut call = Box::pin(sessions.run(&shutdown, move |_| {
        start.send(()).unwrap();
        Ok(())
    }));
    bounded(async {
        tokio::select! {
            result = &mut call => panic!("inference ended early: {result:?}"),
            result = dropped => result.unwrap(),
        }
    })
    .await;
    shutdown.cancel();
    assert!(matches!(bounded(call).await, Err(CoreError::Conflict(_))));
    release.send(()).unwrap();

    assert!(bounded(started).await.is_err());
    assert!(bounded(sessions.slot.lock()).await.resident.is_none());
}

#[tokio::test]
async fn dropping_pool_releases_resident_engines() {
    let sessions = Engine::<DropSignal>::default();
    let shutdown = CancellationToken::new();
    let (dropping, dropped) = oneshot::channel();
    sessions
        .run(&shutdown, move |resident| {
            *resident = Some(Resident::new(DropSignal {
                entered: Some(dropping),
                finish: None,
            }));
            Ok(())
        })
        .await
        .unwrap();
    drop(sessions);
    assert_ne!(bounded(dropped).await.unwrap(), thread::current().id());
}
