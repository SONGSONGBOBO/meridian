use super::Input;
use std::{net::SocketAddr, path::Path, process::Stdio};
use tokio::process::Command;

const INVALID: &str = "直播协议与输入地址不匹配";
// The (shorter) probe deadline can distinguish a stalled source from a
// malformed one. Running streams still have a finite socket read timeout.
const IO_TIMEOUT_US: &str = "12000000";
// Generic HTTP must never auto-detect a playlist, SDP, concat script or image
// sequence. Known types are also pinned with -f. No input can open local files.
const MEDIA_FORMATS: &str = "mpegts,flv,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpeg,avi";

impl Input {
    fn source(&self, cmd: &mut Command) -> Result<(), String> {
        if self.url.len() > 8192
            || self
                .url
                .chars()
                .any(|c| c.is_control() || c.is_whitespace() || c == '\\' || c == '#')
        {
            return Err(INVALID.into());
        }
        let (scheme, rest) = self.url.split_once("://").ok_or(INVALID)?;
        let authority = rest.split(['/', '?']).next().ok_or(INVALID)?;
        if authority.is_empty() || authority.contains('@') {
            return Err(INVALID.into());
        }
        let kind = self.protocol.as_str();
        if matches!(kind, "http" | "hls" | "dash" | "ts" | "flv") {
            // The owner's loopback server resolves redirects and rewrites every
            // manifest URI. FFmpeg's protocol whitelist alone cannot pin hosts.
            let address = authority.parse::<SocketAddr>().map_err(|_| INVALID)?;
            if scheme != "http" || !address.ip().is_loopback() || address.port() == 0 {
                return Err(INVALID.into());
            }
            // Only HLS can use the AES-128 wrapper. Its key and media still
            // travel over the same validated loopback HTTP bridge.
            let protocols = if kind == "hls" {
                "http,tcp,crypto"
            } else {
                "http,tcp"
            };
            cmd.args([
                "-protocol_whitelist",
                protocols,
                "-rw_timeout",
                IO_TIMEOUT_US,
            ]);
            match kind {
                "ts" => {
                    cmd.args(["-f", "mpegts"]);
                }
                "flv" => {
                    cmd.args(["-f", "flv"]);
                }
                "hls" => {
                    cmd.args([
                        "-f",
                        "hls",
                        "-seg_format_options",
                        "format_whitelist=mpegts,mov,mp4,m4a,3gp,3g2,mj2,aac,ac3,eac3,mp3",
                    ]);
                }
                "dash" => {
                    cmd.args(["-f", "dash"]);
                }
                _ => {
                    cmd.args(["-format_whitelist", MEDIA_FORMATS]);
                }
            }
        } else {
            // The host has independently authorized the native IP/port. Query
            // parameters can override FFmpeg options (including listener mode).
            if scheme != kind || rest.contains('?') {
                return Err(INVALID.into());
            }
            match kind {
                "udp" => {
                    cmd.args([
                        "-protocol_whitelist",
                        "udp",
                        "-f",
                        "mpegts",
                        "-overrun_nonfatal",
                        "1",
                        "-timeout",
                        IO_TIMEOUT_US,
                    ]);
                }
                "rtp" => {
                    cmd.args([
                        "-protocol_whitelist",
                        "rtp,udp",
                        "-f",
                        "rtp",
                        "-allowed_media_types",
                        "video+audio",
                        "-listen_timeout",
                        "8",
                    ]);
                }
                "rtsp" => {
                    cmd.args([
                        "-protocol_whitelist",
                        "tcp",
                        "-f",
                        "rtsp",
                        "-rtsp_transport",
                        "tcp",
                        "-allowed_media_types",
                        "video+audio",
                        "-timeout",
                        IO_TIMEOUT_US,
                    ]);
                }
                "rtmp" => {
                    cmd.args([
                        "-protocol_whitelist",
                        "rtmp,tcp",
                        "-f",
                        "flv",
                        "-rw_timeout",
                        IO_TIMEOUT_US,
                    ]);
                }
                "srt" => {
                    cmd.args([
                        "-protocol_whitelist",
                        "srt",
                        "-f",
                        "mpegts",
                        "-mode",
                        "caller",
                        "-timeout",
                        IO_TIMEOUT_US,
                    ]);
                }
                _ => return Err(INVALID.into()),
            }
        }
        cmd.arg("-i").arg(&self.url);
        Ok(())
    }

    pub(super) fn command(&self, ffmpeg: &Path, encoder: Option<&str>) -> Result<Command, String> {
        let mut cmd = Command::new(ffmpeg);
        cmd.kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // CREATE_NO_WINDOW
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);
        // Never log the token-bearing command line or forward it through a
        // proxy inherited from the desktop environment.
        for key in [
            "FFREPORT",
            "http_proxy",
            "HTTP_PROXY",
            "https_proxy",
            "HTTPS_PROXY",
            "all_proxy",
            "ALL_PROXY",
        ] {
            cmd.env_remove(key);
        }
        cmd.args([
            "-nostdin",
            "-hide_banner",
            "-nostats",
            "-loglevel",
            "error",
            "-n",
            "-abort_on",
            "empty_output",
            "-fflags",
            "+genpts+discardcorrupt",
            "-dts_delta_threshold",
            "1",
            "-analyzeduration",
            "2000000",
            "-probesize",
            "5000000",
        ]);
        match encoder {
            Some("h264_nvenc") => {
                cmd.args(["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]);
            }
            Some("h264_qsv") => {
                cmd.args(["-hwaccel", "qsv", "-hwaccel_output_format", "qsv"]);
            }
            Some("h264_amf") => {
                // On hybrid Windows hosts the default D3D adapter can belong
                // to another vendor, which cannot supply surfaces to AMF.
                #[cfg(windows)]
                cmd.args([
                    "-init_hw_device",
                    "d3d11va=amd:,vendor_id=0x1002",
                    "-hwaccel",
                    "d3d11va",
                    "-hwaccel_device",
                    "amd",
                ]);
                #[cfg(not(windows))]
                cmd.args(["-hwaccel", "auto"]);
            }
            Some("h264_videotoolbox") => {
                cmd.args(["-hwaccel", "videotoolbox"]);
            }
            Some("h264_vaapi") => {
                cmd.args(["-hwaccel", "vaapi", "-hwaccel_output_format", "vaapi"]);
            }
            _ => {}
        }
        self.source(&mut cmd)?;
        Ok(cmd)
    }
}
