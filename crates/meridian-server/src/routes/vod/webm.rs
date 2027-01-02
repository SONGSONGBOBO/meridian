//! Bounded WebM inspection. Read EBML metadata, never hunt for byte patterns
//! inside encoded frames. Encrypted/transformed tracks aren't supported.
use super::media::{
    delivery::{Asset, Delivery},
    net::{Net, Remote},
    Error, Result, RESTRICTED, UNSUPPORTED,
};
use serde_json::json;
use std::sync::Arc;

const BAD: Error = Error("webm", "无法识别 WebM 片头或索引，请尝试其他线路。");

fn vint(input: &mut &[u8], id: bool) -> Result<u64> {
    let first = *input.first().ok_or(BAD)?;
    let len = first.leading_zeros() as usize + 1;
    if len > if id { 4 } else { 8 } || input.len() < len {
        return Err(BAD);
    }
    let mut value = if id {
        first
    } else {
        first & (0x80u8 >> (len - 1)).wrapping_sub(1)
    } as u64;
    for x in &input[1..len] {
        value = (value << 8) | u64::from(*x)
    }
    *input = &input[len..];
    if !id && value == (1u64 << (7 * len)) - 1 {
        return Ok(u64::MAX);
    }
    Ok(value)
}
fn element<'a>(data: &mut &'a [u8]) -> Result<(u64, &'a [u8])> {
    let id = vint(data, true)?;
    let len = usize::try_from(vint(data, false)?).map_err(|_| BAD)?;
    if len > data.len() {
        return Err(BAD);
    }
    let (body, rest) = data.split_at(len);
    *data = rest;
    Ok((id, body))
}
fn uint(raw: &[u8]) -> Result<u64> {
    if raw.is_empty() || raw.len() > 8 {
        return Err(BAD);
    }
    Ok(raw.iter().fold(0, |n, v| (n << 8) | u64::from(*v)))
}
fn duration(mut data: &[u8]) -> Result<f64> {
    let mut scale = 1_000_000;
    let mut units = 0.0;
    while !data.is_empty() {
        let (id, b) = element(&mut data)?;
        match id {
            0x2ad7b1 => scale = uint(b)?,
            0x4489 => {
                units = match b.len() {
                    4 => f32::from_be_bytes(b.try_into().map_err(|_| BAD)?) as f64,
                    8 => f64::from_be_bytes(b.try_into().map_err(|_| BAD)?),
                    _ => return Err(BAD),
                }
            }
            _ => {}
        }
    }
    let n = units * scale as f64 / 1_000_000_000.0;
    if n > 0.0 && n < 86400.0 {
        Ok(n)
    } else {
        Err(BAD)
    }
}
#[derive(Default, Debug)]
struct Info {
    codec: Option<&'static str>,
    audio: bool,
    width: u64,
    height: u64,
    seconds: f64,
}
impl Info {
    fn track(&mut self, mut b: &[u8]) -> Result<()> {
        let mut kind = 0;
        let mut codec = &[][..];
        let (mut w, mut h) = (0, 0);
        while !b.is_empty() {
            let (id, mut bytes) = element(&mut b)?;
            match id {
                0x83 => kind = uint(bytes)?,
                0x86 => codec = bytes,
                0x6d80 => return Err(RESTRICTED),
                0xe0 => {
                    while !bytes.is_empty() {
                        match element(&mut bytes)? {
                            (0xb0, v) => w = uint(v)?,
                            (0xba, v) => h = uint(v)?,
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        match kind {
            1 => {
                let video = match codec {
                    b"V_VP8" => "VP8",
                    b"V_VP9" => "VP9",
                    b"V_AV1" => "AV1",
                    _ => return Err(UNSUPPORTED),
                };
                if w == 0 || h == 0 || w > 16384 || h > 16384 {
                    return Err(BAD);
                }
                if self.codec.is_none() {
                    self.codec = Some(video);
                    self.width = w;
                    self.height = h;
                }
            }
            2 => {
                if !matches!(codec, b"A_OPUS" | b"A_VORBIS") {
                    return Err(UNSUPPORTED);
                }
                self.audio = true;
            }
            _ => {}
        }
        Ok(())
    }
}
fn inspect(mut head: &[u8], total: u64) -> Result<Info> {
    let prefix = head.len();
    let (0x1a45dfa3, mut header) = element(&mut head)? else {
        return Err(UNSUPPORTED);
    };
    let mut doc = false;
    while !header.is_empty() {
        if let (0x4282, v) = element(&mut header)? {
            if v != b"webm" {
                return Err(UNSUPPORTED);
            }
            doc = true;
        }
    }
    if !doc || vint(&mut head, true)? != 0x18538067 {
        return Err(BAD);
    }
    let len = vint(&mut head, false)?;
    if len != u64::MAX {
        if len > total.saturating_sub((prefix - head.len()) as u64) {
            return Err(BAD);
        }
        head = &head[..len.min(head.len() as u64) as usize];
    }
    let mut info = Info::default();
    for _ in 0..128 {
        let (id, mut data) = element(&mut head)?;
        match id {
            0x1549a966 => info.seconds = duration(data)?,
            0x1654ae6b => {
                while !data.is_empty() {
                    if let (0xae, track) = element(&mut data)? {
                        info.track(track)?
                    }
                }
            }
            0x1f43b675 => return Err(BAD),
            _ => {}
        }
        if info.codec.is_some() && info.seconds > 0.0 {
            return Ok(info);
        }
    }
    Err(BAD)
}
pub(super) async fn load(net: &Net, src: &Remote) -> Result<Delivery> {
    let (head, n) = net.prefix(src, 65536).await?;
    let f = inspect(&head, n)?;
    let mut out = Delivery::default();
    out.push(Asset::File {
        src: Arc::new(src.clone()),
        mime: "video/webm",
        part: None,
    });
    out.details = json!({"format":"webm","engine":format!("WebM · {}",f.codec.ok_or(BAD)?),"bytes":n,"range":true,"duration":f.seconds,"audio":f.audio,"width":f.width,"height":f.height});
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn el(id: &[u8], data: &[u8]) -> Vec<u8> {
        assert!(data.len() < 127);
        [id, &[128 | data.len() as u8], data].concat()
    }
    fn header(extra: &[u8], value: f64) -> Vec<u8> {
        let doc = el(&0x1a45dfa3_u32.to_be_bytes(), &el(&[0x42, 0x82], b"webm"));
        let info = el(
            &0x1549a966_u32.to_be_bytes(),
            &el(&[0x44, 0x89], &value.to_be_bytes()),
        );
        let fields = [
            el(&[0x83], &[1]),
            el(&[0x86], b"V_VP9"),
            el(&[0xe0], &[0xb0, 0x82, 0x02, 0x80, 0xba, 0x82, 0x01, 0x68]),
            extra.to_vec(),
        ]
        .concat();
        let tracks = el(&0x1654ae6b_u32.to_be_bytes(), &el(&[0xae], &fields));
        [doc, vec![0x18, 0x53, 0x80, 0x67, 0xff], info, tracks].concat()
    }
    #[test]
    fn reads_duration_and_video_track_only() {
        let bytes = header(&[], 120500.);
        let info = inspect(&bytes, 100000).unwrap();
        assert_eq!(info.codec, Some("VP9"));
        assert_eq!(info.seconds, 120.5);
        assert_eq!((info.width, info.height, info.audio), (640, 360, false));
        for n in 0..bytes.len() {
            assert!(inspect(&bytes[..n], 100000).is_err())
        }
    }
    #[test]
    fn rejects_invalid_encrypted_and_missing_metadata() {
        assert_eq!(
            inspect(&header(&[0x6d, 0x80, 0x80], 1000.), 10000)
                .unwrap_err()
                .0,
            "restricted"
        );
        for seconds in [0., -1., f64::INFINITY, f64::NAN, 86_400_001.] {
            assert!(inspect(&header(&[], seconds), 10000).is_err())
        }
        assert!(inspect(b"webmV_VP9", 10).is_err());
        assert!(inspect(&[0; 1024], 1024).is_err());
    }
}
