//! Only empty Noise handshakes are ever processed as early data. Application
//! messages run after Split(), with independent send/receive keys and counters.
use super::{Credentials, DENIED, TOO_LARGE};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use snow::{Builder, HandshakeState, TransportState};
use zeroize::Zeroizing;

const PATTERN: &str = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";
pub(super) const HELLO: usize = 32 + 16; // X25519 ephemeral + tag
const FRAME: usize = 60 * 1024;
const TAG: usize = 16;
const MAX_JSON: usize = 32 * 1024 * 1024;
pub(super) const MAX_WIRE: usize = MAX_JSON + MAX_JSON.div_ceil(FRAME) * TAG;

#[derive(Serialize, Deserialize)]
pub(super) enum Command {
    Accept(String),
    Exchange(Value),
    Revoke,
    Notify,
}

// A denied operation is encrypted too. Internal errors are never forwarded.
pub(super) type Reply = Result<Value, ()>;

pub(super) struct Channel {
    pub id: String,
    cipher: TransportState,
}

fn handshake(
    keys: &Credentials,
    initiator: bool,
    notify: bool,
) -> Result<HandshakeState, snow::Error> {
    let peer = &keys.lease.peer;
    // Both endpoints know these fields from enrollment and local pairing.
    // The workspace binding becomes mandatory as soon as the code is used.
    let mut context = format!(
        "meridian/group-sync/v1/{}/{}/{}/{}",
        peer.group, peer.peer, peer.origin, keys.lease.binding
    );
    // Reverse connections carry only a wake-up, never data or permissions.
    if notify {
        context.push_str("/notification");
    }
    let builder = Builder::new(PATTERN.parse()?)
        .psk(0, &keys.secret)?
        .prologue(context.as_bytes())?;
    if initiator {
        builder.build_initiator()
    } else {
        builder.build_responder()
    }
}

fn send_hello(state: &mut HandshakeState) -> Result<Vec<u8>, String> {
    let mut msg = vec![0; HELLO];
    if state.write_message(&[], &mut msg).map_err(|_| DENIED)? != HELLO {
        return Err(DENIED.into());
    }
    Ok(msg)
}

fn read_hello(state: &mut HandshakeState, msg: &[u8]) -> Result<(), String> {
    if msg.len() != HELLO
        || state
            .read_message(msg, &mut [0; HELLO])
            .map_err(|_| DENIED)?
            != 0
    {
        return Err(DENIED.into());
    }
    Ok(())
}

fn split(state: HandshakeState) -> Result<Channel, String> {
    // Noise's public channel binding identifies this single, fresh handshake.
    let id = hex::encode(state.get_handshake_hash());
    Ok(Channel {
        id,
        cipher: state.into_transport_mode().map_err(|_| DENIED)?,
    })
}

pub(super) fn start(keys: &Credentials) -> Result<(HandshakeState, Vec<u8>), String> {
    let mut state = handshake(keys, true, false).map_err(|_| DENIED)?;
    let msg = send_hello(&mut state)?;
    Ok((state, msg))
}

pub(super) fn respond(keys: &Credentials, msg: &[u8]) -> Result<(Channel, Vec<u8>), String> {
    let mut state =
        handshake(keys, false, keys.lease.peer.host_origin.is_some()).map_err(|_| DENIED)?;
    read_hello(&mut state, msg)?;
    let reply = send_hello(&mut state)?;
    Ok((split(state)?, reply))
}

pub(super) fn start_notification(keys: &Credentials) -> Result<(HandshakeState, Vec<u8>), String> {
    let mut state = handshake(keys, true, true).map_err(|_| DENIED)?;
    let msg = send_hello(&mut state)?;
    Ok((state, msg))
}

pub(super) fn finish(mut state: HandshakeState, msg: &[u8]) -> Result<Channel, String> {
    read_hello(&mut state, msg)?;
    split(state)
}

struct LimitedJson(Zeroizing<Vec<u8>>);

impl std::io::Write for LimitedJson {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if buf.len() > MAX_JSON - self.0.len() {
            return Err(std::io::Error::other(TOO_LARGE));
        }
        self.0.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Channel {
    // Noise caps individual messages at 65535 bytes. All but the final frame
    // have a fixed size. Authenticate the aggregate length on *every* frame so
    // a prefix that ends at a frame boundary cannot become a different message.
    pub fn seal<T: Serialize>(&mut self, message: &T) -> Result<Vec<u8>, String> {
        let mut json = LimitedJson(Zeroizing::new(Vec::new()));
        serde_json::to_writer(&mut json, message).map_err(|_| TOO_LARGE)?;
        let len = json.0.len() + json.0.len().div_ceil(FRAME) * TAG;
        let aad = (len as u64).to_be_bytes();
        let mut out = vec![0; len];
        for (plain, dst) in json.0.chunks(FRAME).zip(out.chunks_mut(FRAME + TAG)) {
            self.cipher
                .write_message_with_additional_data(&aad, plain, dst)
                .map_err(|_| DENIED)?;
        }
        Ok(out)
    }

    pub fn open<T: DeserializeOwned>(&mut self, body: &[u8]) -> Result<T, String> {
        if body.is_empty() || body.len() > MAX_WIRE {
            return Err(DENIED.into());
        }
        let aad = (body.len() as u64).to_be_bytes();
        let mut out = Zeroizing::new(vec![0; body.len()]);
        let mut pos = 0;
        for part in body.chunks(FRAME + TAG) {
            if part.len() <= TAG {
                return Err(DENIED.into());
            }
            pos += self
                .cipher
                .read_message_with_additional_data(&aad, part, &mut out[pos..])
                .map_err(|_| DENIED)?;
        }
        serde_json::from_slice(&out[..pos]).map_err(|_| DENIED.into())
    }
}
