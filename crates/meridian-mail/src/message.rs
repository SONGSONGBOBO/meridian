use crate::{providers::valid_address, Result};
use lettre::message::{header::ContentType, Attachment, Mailbox, MultiPart, SinglePart};
use mail_parser::MessageParser;
use serde::{Deserialize, Serialize};

pub const MAX_MAIL: usize = 20 * 1024 * 1024;
const MAX_FILES: usize = 10 * 1024 * 1024;

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Header {
    pub subject: String,
    pub sender: String,
    pub from: String,
    pub to: String,
    pub reply_to: String,
    #[serde(default)]
    pub cc: Vec<String>,
    pub date: Option<i64>,
    pub message_id: Option<String>,
}

fn clean(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(2048)
        .collect()
}

fn header(msg: &mail_parser::Message<'_>) -> Header {
    let first = msg.from().and_then(|list| list.first());
    let from = first.and_then(|m| m.address()).unwrap_or_default();
    let reply = msg
        .reply_to()
        .and_then(|list| list.first())
        .and_then(|m| m.address());
    Header {
        subject: clean(msg.subject().unwrap_or_default()),
        sender: clean(first.and_then(|m| m.name()).unwrap_or_default()),
        from: clean(from),
        to: msg
            .to()
            .map(|list| {
                list.mailboxes()
                    .filter_map(|m| m.address())
                    .take(50)
                    .map(clean)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default(),
        cc: msg
            .cc()
            .map(|list| {
                list.mailboxes()
                    .filter_map(|m| m.address())
                    .filter(|s| valid_address(s))
                    .take(50)
                    .map(clean)
                    .collect()
            })
            .unwrap_or_default(),
        reply_to: reply
            .or(Some(from))
            .filter(|a| valid_address(a))
            .unwrap_or_default()
            .to_owned(),
        date: msg.date().map(|d| d.to_timestamp()),
        message_id: msg
            .message_id()
            .filter(|id| valid_message_id(id))
            .map(str::to_owned),
    }
}

pub(crate) fn summary(raw: &[u8]) -> Header {
    MessageParser::default()
        .parse_headers(raw)
        .as_ref()
        .map(header)
        .unwrap_or_default()
}

#[derive(Serialize, Deserialize, Clone)]
pub struct FileInfo {
    pub name: String,
    pub size: usize,
}

#[derive(Serialize)]
pub struct Letter {
    #[serde(flatten)]
    pub header: Header,
    pub text: String,
    pub truncated: bool,
    pub html: Option<String>,
    pub warning: Option<&'static str>,
    pub attachments: Vec<FileInfo>,
}

fn file_name(name: Option<&str>) -> String {
    let value = clean(name.unwrap_or_default())
        .replace(['/', '\\', ':', '<', '>', '"', '|', '?', '*'], "_");
    let trimmed = value.trim_matches([' ', '.']);
    if trimmed.is_empty() {
        "附件.bin".into()
    } else {
        trimmed.chars().take(128).collect()
    }
}

pub(crate) fn parse(raw: &[u8]) -> Result<Letter> {
    let msg = MessageParser::default()
        .parse(raw)
        .ok_or("无法解析这封邮件")?;
    // Only a small formatting subset survives. No URLs, images, style or events.
    let html = msg
        .html_body()
        .filter(|p| p.is_content_type("text", "html"))
        .filter_map(|p| p.text())
        .next()
        .filter(|s| s.len() <= 1024 * 1024)
        .map(|html| {
            ammonia::Builder::new()
                .tags(
                    [
                        "div",
                        "p",
                        "br",
                        "span",
                        "hr",
                        "b",
                        "strong",
                        "i",
                        "em",
                        "u",
                        "s",
                        "pre",
                        "code",
                        "blockquote",
                        "ul",
                        "ol",
                        "li",
                        "table",
                        "thead",
                        "tbody",
                        "tfoot",
                        "tr",
                        "td",
                        "th",
                        "h1",
                        "h2",
                        "h3",
                        "h4",
                        "h5",
                        "h6",
                        "sup",
                        "sub",
                    ]
                    .into_iter()
                    .collect(),
                )
                .generic_attributes(Default::default())
                .tag_attributes(Default::default())
                .link_rel(None)
                .clean(&html)
                .to_string()
        });
    let mut text = String::new();
    let mut truncated = false;
    for body in msg.text_bodies() {
        if !text.is_empty() {
            text.push('\n');
        }
        let left = (1024 * 1024usize).saturating_sub(text.len());
        text.push_str(&body[..body.floor_char_boundary(left.min(body.len()))]);
        if body.len() > left {
            truncated = true;
            break;
        }
    }
    Ok(Letter {
        header: header(&msg),
        html,
        warning: None,
        text,
        truncated,
        attachments: msg
            .attachments()
            .take(100)
            .map(|p| FileInfo {
                name: file_name(p.attachment_name()),
                size: p.decoded_len(),
            })
            .collect(),
    })
}

pub struct File {
    pub name: String,
    pub bytes: Vec<u8>,
}

pub(crate) fn attachment(raw: &[u8], index: usize) -> Result<File> {
    let msg = MessageParser::default()
        .parse(raw)
        .ok_or("无法解析这封邮件")?;
    let part = msg.attachments().take(100).nth(index).ok_or("附件不存在")?;
    Ok(File {
        name: file_name(part.attachment_name()),
        bytes: part.decoded().into_owned(),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub to: Vec<String>,
    pub cc: Vec<String>,
    #[serde(default)]
    pub bcc: Vec<String>,
    pub subject: String,
    pub text: String,
    pub in_reply_to: Option<String>,
}

fn valid_message_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() < 990
        && id.contains('@')
        && id
            .bytes()
            .all(|b| b.is_ascii_graphic() && b != b'<' && b != b'>')
}

fn mailbox(s: &str) -> Result<Mailbox> {
    if !valid_address(s) {
        return Err("邮箱地址格式不正确");
    }
    Ok(Mailbox::new(
        None,
        s.parse().map_err(|_| "邮箱地址格式不正确")?,
    ))
}

pub(crate) fn compose(address: &str, draft: Draft, files: Vec<File>) -> Result<lettre::Message> {
    if draft.to.is_empty() || draft.to.len() + draft.cc.len() + draft.bcc.len() > 50 {
        return Err("请填写收件人，总人数上限为 50");
    }
    if draft.subject.chars().any(char::is_control)
        || draft.subject.len() > 2048
        || draft.text.len() > 1024 * 1024
    {
        return Err("请检查主题是否含换行，正文上限为 1 MiB");
    }
    if files.len() > 10 || files.iter().map(|f| f.bytes.len()).sum::<usize>() > MAX_FILES {
        return Err("最多 10 个附件，合计上限 10 MiB");
    }
    let mut builder = lettre::Message::builder()
        .from(mailbox(address)?)
        .subject(draft.subject)
        .message_id(None);
    for addr in draft.to {
        builder = builder.to(mailbox(&addr)?);
    }
    for addr in draft.cc {
        builder = builder.cc(mailbox(&addr)?);
    }
    for addr in draft.bcc {
        builder = builder.bcc(mailbox(&addr)?);
    }
    if let Some(id) = draft.in_reply_to {
        if !valid_message_id(&id) {
            return Err("原邮件标识无效");
        }
        builder = builder
            .in_reply_to(format!("<{id}>"))
            .references(format!("<{id}>"));
    }
    let body = SinglePart::plain(draft.text);
    let result = if files.is_empty() {
        builder.singlepart(body)
    } else {
        let mut mixed = MultiPart::mixed().singlepart(body);
        for file in files {
            let ty = ContentType::parse("application/octet-stream").expect("static MIME type");
            mixed =
                mixed.singlepart(Attachment::new(file_name(Some(&file.name))).body(file.bytes, ty));
        }
        builder.multipart(mixed)
    };
    result.map_err(|_| "邮件格式不正确，请检查地址和主题")
}
