//! Server events published to SSE subscribers.

use crate::models::{now_ms, Millis};
use crate::service::AppService;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerEvent {
    pub kind: String,
    pub at: Millis,
}

impl AppService {
    pub fn subscribe(&self) -> broadcast::Receiver<ServerEvent> {
        self.inner.events.subscribe()
    }

    pub(crate) fn publish(&self, kind: &str) {
        let _ = self.inner.events.send(ServerEvent {
            kind: kind.to_string(),
            at: now_ms(),
        });
    }
}
