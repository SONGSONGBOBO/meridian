//! Best-effort DNS-SD for the lifetime of a desktop LAN listener.
use mdns_sd::{DaemonEvent, IfKind, IfPredicate, ServiceDaemon, ServiceInfo, UnregisterStatus};
use meridian_core::AppService;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const SERVICE_TYPE: &str = "_meridian._tcp.local.";

fn lan_address(ip: Ipv4Addr) -> bool {
    // Match the LAN ranges accepted by share groups, excluding loopback.
    ip.is_private() || matches!(ip.octets(), [100, 64..=127, _, _])
}

fn listener_ip(has_devices: bool, addr: SocketAddr) -> Option<Ipv4Addr> {
    match addr.ip() {
        IpAddr::V4(ip) if has_devices && (ip.is_unspecified() || lan_address(ip)) => Some(ip),
        _ => None,
    }
}

fn allowed_interface(bound: Ipv4Addr, ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V4(ip) if lan_address(ip) && (bound.is_unspecified() || bound == ip))
}

fn service_info(id: Uuid, port: u16) -> mdns_sd::Result<ServiceInfo> {
    let id = id.simple().to_string();
    let instance = format!("Meridian {}", id[..8].to_ascii_uppercase());
    let hostname = format!("meridian-{id}.local.");
    let txt = [("id", id.as_str()), ("version", env!("CARGO_PKG_VERSION"))];
    let mut info = ServiceInfo::new(SERVICE_TYPE, &instance, &hostname, "", port, &txt[..])?
        .enable_addr_auto();
    // Bound stale records after a crash or a missed goodbye.
    info.set_host_ttl(60)?;
    info.set_other_ttl(60)?;
    Ok(info)
}

pub(crate) fn spawn(
    service: &AppService,
    has_devices: bool,
    addr: SocketAddr,
    shutdown: &CancellationToken,
) -> Option<JoinHandle<()>> {
    let bound = listener_ip(has_devices, addr)?;
    let service = service.clone();
    let shutdown = shutdown.clone();
    Some(tokio::spawn(async move {
        if let Err(error) = advertise(service, bound, addr.port(), shutdown).await {
            tracing::warn!(%error, "mDNS unavailable; connect using the LAN address");
        }
    }))
}

// The daemon owns a separate OS thread. Stop it on every exit path, including
// a failed registration or the Tokio runtime cancelling the task.
struct Daemon(ServiceDaemon);

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.shutdown();
    }
}

async fn advertise(
    service: AppService,
    bound: Ipv4Addr,
    port: u16,
    shutdown: CancellationToken,
) -> anyhow::Result<()> {
    let identity = tokio::select! {
        biased;
        _ = shutdown.cancelled() => return Ok(()),
        result = crate::identity::load(&service) => result?,
    };
    let info = service_info(identity.server_id, port)?;
    let name = info.get_fullname().to_owned();
    let daemon = Daemon(ServiceDaemon::new()?);
    // Filter before registering. Auto-addressing then tracks adapter and DHCP
    // changes without advertising a different adapter on a single-IP bind.
    daemon
        .0
        .disable_interface(IfKind::Predicate(IfPredicate::new(move |interface| {
            !allowed_interface(bound, interface.ip())
        })))?;
    let events = daemon.0.monitor()?;
    daemon.0.register(info)?;
    loop {
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => break,
            event = events.recv_async() => {
                if let DaemonEvent::Error(error) = event? {
                    tracing::warn!(%error, "mDNS error; connect using the LAN address");
                }
            }
        }
    }
    // Wait for the goodbye before a root switch reuses this instance name.
    let reply = daemon.0.unregister(&name)?;
    let status = tokio::time::timeout(Duration::from_secs(1), reply.recv_async()).await??;
    if matches!(status, UnregisterStatus::NotFound) {
        tracing::warn!(?status, "mDNS service was not registered");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_desktop_lan_listeners_advertise_on_their_own_interfaces() {
        let wildcard = "0.0.0.0:1122".parse().unwrap();
        assert_eq!(listener_ip(false, wildcard), None);
        let any = listener_ip(true, wildcard).unwrap();
        for addr in [
            "127.0.0.1:1122",
            "[::1]:1122",
            "[::]:1122",
            "169.254.1.2:1122",
            "198.18.0.1:1122",
            "203.0.113.1:1122",
        ] {
            let addr: SocketAddr = addr.parse().unwrap();
            assert_eq!(listener_ip(true, addr), None);
            assert!(!allowed_interface(any, addr.ip()));
        }
        let lan = "192.168.1.3:1122".parse().unwrap();
        let other = "10.0.0.2".parse().unwrap();
        let bound = listener_ip(true, lan).unwrap();
        assert!(allowed_interface(bound, lan.ip()));
        assert!(!allowed_interface(bound, other));
        assert!(allowed_interface(any, lan.ip()));
        assert!(allowed_interface(any, other));
    }

    #[test]
    fn dns_sd_contains_only_the_public_id_and_version() {
        let id = Uuid::new_v4();
        let info = service_info(id, 42657).unwrap();
        let id = id.simple().to_string();
        assert_eq!(info.get_type(), "_meridian._tcp.local.");
        assert_eq!(info.get_port(), 42657);
        assert!(info.is_addr_auto());
        assert_eq!(info.get_hostname(), format!("meridian-{id}.local."));
        assert_eq!(
            info.get_fullname(),
            format!("Meridian {}.{SERVICE_TYPE}", id[..8].to_ascii_uppercase())
        );
        assert_eq!(info.get_properties().len(), 2);
        assert_eq!(info.get_property_val_str("id"), Some(id.as_str()));
        assert_eq!(
            info.get_property_val_str("version"),
            Some(env!("CARGO_PKG_VERSION"))
        );
    }
}
