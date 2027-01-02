//! Each LAN router has its own bounded set of single-use Noise channels. No
//! session or replay counter is restored when a listener restarts.
use super::{keys::Lease, wire::Channel};
use axum::http::StatusCode;
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const SESSION_TTL: Duration = Duration::from_secs(90);
const BUSY: StatusCode = StatusCode::TOO_MANY_REQUESTS;
const DENIED: StatusCode = StatusCode::FORBIDDEN;

pub(super) struct Session {
    pub lease: Lease,
    pub channel: Channel,
    address: IpAddr,
    until: Instant,
}

impl Session {
    pub fn expired(&self) -> bool {
        self.until <= Instant::now()
    }
}

// Keep the memory budget occupied until Hyper drops the final buffer, even
// when a peer is very slow to read a large encrypted response.
pub(super) struct Transfer {
    pub data: Vec<u8>,
    pub _permit: OwnedSemaphorePermit,
}

impl AsRef<[u8]> for Transfer {
    fn as_ref(&self) -> &[u8] {
        &self.data
    }
}

#[derive(Default)]
struct Slots {
    attempts: HashMap<IpAddr, (Instant, u32)>,
    seen: HashMap<Vec<u8>, Instant>,
    waiting: HashMap<String, Session>,
}

pub(super) struct Listener {
    slots: Mutex<Slots>,
    pub handshakes: Semaphore,
    pub transfers: Arc<Semaphore>,
}

impl Listener {
    pub fn new() -> Self {
        Self {
            slots: Mutex::default(),
            handshakes: Semaphore::new(8),
            transfers: Arc::new(Semaphore::new(4)),
        }
    }

    pub fn admit(&self, address: IpAddr) -> Result<(), StatusCode> {
        let mut slots = self.slots.lock().map_err(|_| DENIED)?;
        let now = Instant::now();
        slots.attempts.retain(|_, (until, _)| *until > now);
        if slots.attempts.len() >= 128 && !slots.attempts.contains_key(&address) {
            return Err(BUSY);
        }
        let (_, remaining) = slots
            .attempts
            .entry(address)
            .or_insert((now + Duration::from_secs(30), 180));
        *remaining = remaining.checked_sub(1).ok_or(BUSY)?;
        Ok(())
    }

    pub fn insert(
        &self,
        address: IpAddr,
        hello: &[u8],
        lease: Lease,
        channel: Channel,
    ) -> Result<(), StatusCode> {
        let mut slots = self.slots.lock().map_err(|_| DENIED)?;
        let now = Instant::now();
        slots.seen.retain(|_, until| *until > now);
        slots.waiting.retain(|_, session| session.until > now);
        if slots.seen.contains_key(hello) || slots.waiting.contains_key(&channel.id) {
            return Err(DENIED);
        }
        if slots.seen.len() >= 4096
            || slots.waiting.len() >= 64
            || slots
                .waiting
                .values()
                .filter(|v| v.lease.peer.peer == lease.peer.peer)
                .count()
                >= 8
        {
            return Err(BUSY);
        }
        let until = now + SESSION_TTL;
        slots.seen.insert(hello.to_vec(), until);
        slots.waiting.insert(
            channel.id.clone(),
            Session {
                lease,
                channel,
                address,
                until,
            },
        );
        Ok(())
    }

    pub fn take(&self, address: IpAddr, id: &str) -> Result<Session, StatusCode> {
        let mut slots = self.slots.lock().map_err(|_| DENIED)?;
        if slots.waiting.get(id).is_none_or(|s| s.address != address) {
            return Err(DENIED);
        }
        // Take before reading even the first byte. Two concurrent posts can
        // never both authenticate a command or advance the same cipher state.
        slots
            .waiting
            .remove(id)
            .filter(|s| s.until > Instant::now())
            .ok_or(DENIED)
    }
}
