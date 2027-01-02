//! Disposable listeners for scripts/vod/devices.mjs. Bind loopback only.
//! No on-disk user credentials, saved profile or external services are used.
#[cfg(feature = "videos")]
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    use meridian_core::{
        models::AccessScope, platform::share::ShareDeviceStore, AppService, CoreConfig,
    };
    use meridian_server::{spawn_server, ServerOptions};
    use std::io::Write;
    anyhow::ensure!(
        std::env::var("MERIDIAN_VOD_DISPOSABLE").as_deref() == Ok("1"),
        "Run from the isolated client harness"
    );
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("db");
    let mut cfg = CoreConfig::new(temp.path().join("files"), &path);
    cfg.discover_tools = false;
    let svc = AppService::new(cfg).await?;
    let devices = ShareDeviceStore::open(&path);
    let mobile = devices.create(Some("手机")).map_err(anyhow::Error::msg)?;
    let tv = devices.create(Some("电视")).map_err(anyhow::Error::msg)?;
    let third = devices.create(Some("未选中")).map_err(anyhow::Error::msg)?;
    let host_key = uuid::Uuid::new_v4().simple().to_string();
    let local = spawn_server(svc.clone(), ServerOptions::embedded(&host_key)).await?;
    let mut options = ServerOptions::embedded("");
    options.token = None;
    options.share_devices = Some(devices.clone());
    options.access_mode = Some(AccessScope::Remote);
    let remote = spawn_server(svc, options).await?;
    // Read this one line over a private pipe only. Its tokens expire on exit.
    println!(
        "{}",
        serde_json::json!({"local":local.base_url,"remote":remote.base_url,"admin":host_key,
        "phone":mobile.token,"phoneId":mobile.id,"tv":tv.token,"tvId":tv.id,"other":third.token})
    );
    std::io::stdout().flush()?;
    tokio::task::spawn_blocking(move || {
        for line in std::io::stdin().lines().map_while(std::result::Result::ok) {
            if line == "revoke" {
                if devices.revoke(&mobile.id).is_err() {
                    break;
                }
                println!("revoked");
            } else {
                break;
            }
        }
    })
    .await?;
    remote.abort().await;
    local.abort().await;
    Ok(())
}
#[cfg(not(feature = "videos"))]
fn main() {}
