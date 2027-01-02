//! Common MP4 and HLS media transport for the workbench and isolated test tool.
pub mod delivery;
pub mod mp4;
pub mod net;
pub mod playlist;

pub type Result<T> = std::result::Result<T, Error>;
#[derive(Debug, Clone, Copy)]
pub struct Error(pub &'static str, pub &'static str);
pub const EXPIRED: Error = Error("expired", "播放会话已过期，请重新读取目录。");
pub const FAILED: Error = Error("upstream", "来源未响应或暂时不可用，请稍后重试。");
pub const INVALID: Error = Error("invalid", "请检查作品地址或片单格式。");
pub const RESTRICTED: Error = Error("restricted", "来源未提供公开播放权限，已停止读取。");
pub const UNSUPPORTED: Error = Error("unsupported", "暂不支持这个媒体格式或播放方式。");
