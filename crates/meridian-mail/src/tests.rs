//! Local TLS fixtures only. Test certificates are trusted by this Mail instance
//! and are never installed into the system or compiled into production clients.
#[path = "desktop_tests.rs"]
mod desktop_tests;
use super::*;
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering::SeqCst},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufStream},
    net::{TcpListener, TcpStream},
};
use tokio_rustls::{
    rustls::{self, pki_types::PrivatePkcs8KeyDer},
    server::TlsStream,
    TlsAcceptor,
};

const PASSWORD: &str = "synthetic-Pass-1";

#[cfg(windows)]
#[test]
#[ignore = "round-trip a unique temporary synthetic credential in Windows Credential Manager"]
fn native_vault_smoke() {
    use crate::store::Vault;
    let key = format!("test-{}", uuid::Uuid::new_v4());
    let vault = store::OsVault;
    vault.put(&key, PASSWORD).unwrap();
    let ok = vault.read(&key).is_ok_and(|s| s.as_str() == PASSWORD);
    vault.remove(&key).unwrap();
    assert!(ok);
    assert!(matches!(
        keyring::Entry::new("com.meridian.workbench.mail", &key)
            .unwrap()
            .get_password(),
        Err(keyring::Error::NoEntry)
    ));
}

#[tokio::test]
async fn renewal_preserves_old_login_until_accepted_and_can_forget_persistent_secret() {
    let (dir, mail, seen) = fixture(false).await;
    let vault = MemoryVault::default();
    let db = dir.path().join("mail-v1");
    *mail.store.lock().unwrap() = Store::new(db.clone(), Box::new(vault.clone()));
    let account = add(&mail, "139", true).await;
    seen.reject_smtp.store(true, SeqCst);
    let status = mail.recheck(account.id.clone()).await.unwrap();
    assert!(status.imap.is_none() && status.smtp.is_some() && status.ticket.is_none());
    assert!(seen.sends.lock().unwrap().is_empty());
    seen.reject_smtp.store(false, SeqCst);
    let denied = mail
        .check(account.identity.clone(), "not-accepted".into())
        .await
        .unwrap();
    assert!(denied.ticket.is_none());
    assert_eq!(mail.accounts().await.unwrap().len(), 1);
    mail.send(account.id.clone(), draft(), vec![])
        .await
        .unwrap();
    assert_eq!(seen.sends.lock().unwrap().len(), 1);
    let ticket = mail
        .check(account.identity, PASSWORD.into())
        .await
        .unwrap()
        .ticket
        .unwrap();
    let updated = mail
        .accept(
            ticket,
            false,
            Some(account.id.clone()),
            Some("2027-03-01".into()),
        )
        .await
        .unwrap();
    assert_eq!(updated.id, account.id);
    assert!(!updated.remembered);
    assert!(vault.0.lock().unwrap().is_empty());
    let mut restarted = Store::new(db, Box::new(vault));
    restarted.load().unwrap();
    assert!(restarted.accounts().is_empty());
    assert!(mail.list(updated.id, "INBOX".into(), 0).await.is_ok());
}
const HEADER: &str = "From: Alice <alice@example.org>\r\nTo: me@qq.com\r\nSubject: =?UTF-8?B?5rWL6K+V?=\r\nDate: Fri, 1 Jan 2027 10:00:00 +0800\r\nMessage-ID: <fixture@local.test>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=demo\r\n\r\n";
const BODY: &str = "--demo\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<p>正文</p><img src=\"https://invalid.example/t\" />\r\n--demo\r\nContent-Type: text/plain; name=test.txt\r\nContent-Disposition: attachment; filename=test.txt\r\nContent-Transfer-Encoding: base64\r\n\r\nYWJj\r\n--demo--\r\n";

fn identity(id: &str) -> Identity {
    let p = provider(id).unwrap();
    Identity {
        auth: None,
        custom: None,
        address: format!("me@{}", p.domains.first().unwrap_or(&"example.org")),
        provider: id.into(),
        imap: if id == "custom" {
            "in.example.org"
        } else {
            p.imap
        }
        .into(),
        smtp: if id == "custom" {
            "out.example.org"
        } else {
            p.smtp
        }
        .into(),
    }
}

#[derive(Default)]
struct Observed {
    upgraded: AtomicBool,
    reject_upgrade: AtomicBool,
    moved: AtomicBool,
    no_move: AtomicBool,
    uidplus: AtomicBool,
    idle: AtomicBool,
    delivered: AtomicBool,
    ids: AtomicUsize,
    test_auth: AtomicUsize,
    sends: Mutex<Vec<String>>,
    reject_imap: AtomicBool,
    reject_smtp: AtomicBool,
    drop_after_data: AtomicBool,
    validity: AtomicU32,
    stores: AtomicUsize,
}

type Socket = BufStream<TlsStream<TcpStream>>;

async fn reply(socket: &mut Socket, data: &str) {
    socket.write_all(data.as_bytes()).await.unwrap();
    socket.flush().await.unwrap();
}

async fn imap(mut s: Socket, seen: Arc<Observed>) {
    if !seen.upgraded.load(SeqCst) {
        reply(&mut s, "* OK local fixture\r\n").await;
    }
    let raw = format!("{HEADER}{BODY}");
    let mut line = String::new();
    loop {
        line.clear();
        if s.read_line(&mut line).await.unwrap_or(0) == 0 {
            break;
        }
        let (tag, cmd) = line.trim_end().split_once(' ').unwrap();
        let mut data = String::new();
        let mut status = "OK";
        if cmd.starts_with("LOGIN ") {
            if !cmd.contains(PASSWORD) || seen.reject_imap.load(SeqCst) {
                status = "NO rejected synthetic-Pass-1";
            }
        } else if cmd.starts_with("ID ") {
            assert!(cmd.contains("\"name\" \"Meridian\""));
            seen.ids.fetch_add(1, SeqCst);
            data = "* ID NIL\r\n".into();
        } else if cmd.starts_with("EXAMINE ") || cmd.starts_with("SELECT ") {
            data = format!(
                "* 1 EXISTS\r\n* OK [UIDVALIDITY {}] valid\r\n",
                seen.validity.load(SeqCst)
            );
        } else if cmd == "CAPABILITY" {
            let mode = if seen.no_move.load(SeqCst) {
                ""
            } else if seen.uidplus.load(SeqCst) {
                " UIDPLUS"
            } else {
                " MOVE"
            };
            let idle = if seen.idle.load(SeqCst) { " IDLE" } else { "" };
            data = format!("* CAPABILITY IMAP4rev1{mode}{idle}\r\n");
        } else if cmd == "IDLE" {
            reply(&mut s, "+ idling\r\n* 2 EXISTS\r\n").await;
            let mut done = String::new();
            if s.read_line(&mut done).await.unwrap_or(0) == 0 {
                return;
            }
            assert_eq!(done.trim(), "DONE");
            seen.delivered.store(true, SeqCst);
        } else if cmd == "UID SEARCH UID 42" {
            data = if seen.moved.load(SeqCst) {
                "* SEARCH\r\n"
            } else {
                "* SEARCH 42\r\n"
            }
            .into();
        } else if cmd == "UID MOVE 42 \"Trash\"" || cmd == "UID EXPUNGE 42" {
            seen.moved.store(true, SeqCst);
        } else if cmd == "UID COPY 42 \"Trash\"" || cmd == "UID STORE 42 +FLAGS.SILENT (\\Deleted)"
        {
            assert!(seen.uidplus.load(SeqCst));
        } else if cmd.starts_with("LIST ") {
            data = "* LIST (\\HasNoChildren) \"/\" INBOX\r\n* LIST () \"/\" \"&XfJT0ZAB-\"\r\n* LIST (\\Noselect) \"/\" Hidden\r\n".into();
        } else if cmd.starts_with("FETCH 1:1 ") && cmd.contains("BODY.PEEK[HEADER]") {
            data = format!("* 1 FETCH (UID 42 FLAGS (\\Flagged) RFC822.SIZE {} BODY[HEADER]<0> {{{}}}\r\n{HEADER})\r\n", raw.len(), HEADER.len());
        } else if cmd == "UID FETCH 42 (UID RFC822.SIZE)" {
            data = format!("* 1 FETCH (UID 42 RFC822.SIZE {})\r\n", raw.len());
        } else if cmd.starts_with("UID FETCH 42 (UID BODY.PEEK[]") {
            data = format!(
                "* 1 FETCH (UID 42 BODY[]<0> {{{}}}\r\n{raw})\r\n",
                raw.len()
            );
        } else if cmd == "UID STORE 42 +FLAGS (\\Seen)" {
            seen.stores.fetch_add(1, SeqCst);
            data = "* 1 FETCH (UID 42 FLAGS (\\Seen \\Flagged))\r\n".into();
        } else {
            panic!("unexpected IMAP operation");
        }
        if seen.delivered.load(SeqCst) {
            data = data.replace("UID 42", "UID 43");
        }
        reply(&mut s, &format!("{data}{tag} {status} done\r\n")).await;
    }
}

async fn smtp(mut s: Socket, seen: Arc<Observed>) {
    if !seen.upgraded.load(SeqCst) {
        reply(&mut s, "220 local.test ready\r\n").await;
    }
    let mut line = String::new();
    loop {
        line.clear();
        if s.read_line(&mut line).await.unwrap_or(0) == 0 {
            break;
        }
        let response = if line.starts_with("EHLO ") {
            "250-local.test\r\n250-8BITMIME\r\n250 AUTH PLAIN\r\n"
        } else if line.starts_with("AUTH PLAIN ") {
            use base64::{engine::general_purpose::STANDARD, Engine};
            seen.test_auth.fetch_add(1, SeqCst);
            let bytes = STANDARD
                .decode(line.split_whitespace().last().unwrap())
                .unwrap();
            if !bytes.ends_with(PASSWORD.as_bytes()) || seen.reject_smtp.load(SeqCst) {
                "535 synthetic-Pass-1 denied\r\n"
            } else {
                "235 authenticated\r\n"
            }
        } else if line == "NOOP\r\n"
            || line.starts_with("MAIL FROM:")
            || line.starts_with("RCPT TO:")
        {
            "250 OK\r\n"
        } else if line == "DATA\r\n" {
            reply(&mut s, "354 go ahead\r\n").await;
            let mut data = String::new();
            loop {
                line.clear();
                assert!(s.read_line(&mut line).await.unwrap() > 0);
                if line == ".\r\n" {
                    break;
                }
                data.push_str(&line);
            }
            seen.sends.lock().unwrap().push(data);
            if seen.drop_after_data.load(SeqCst) {
                return;
            }
            "250 accepted\r\n"
        } else if line == "QUIT\r\n" {
            reply(&mut s, "221 bye\r\n").await;
            return;
        } else {
            panic!("unexpected SMTP operation");
        };
        reply(&mut s, response).await;
    }
}

async fn fixture(wrong_name: bool) -> (tempfile::TempDir, Mail, Arc<Observed>) {
    let tmp = tempfile::tempdir().unwrap();
    let seen = Arc::new(Observed::default());
    seen.validity.store(7, SeqCst);
    let mut names = vec!["in.example.org".to_owned(), "out.example.org".to_owned()];
    if !wrong_name {
        for p in PROVIDERS.iter().filter(|p| !p.smtp.is_empty()) {
            names.extend([p.imap.to_owned(), p.smtp.to_owned()]);
        }
    }
    let cert = rcgen::generate_simple_self_signed(names).unwrap();
    let der = cert.cert.der().clone();
    let key = PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der());
    #[allow(deprecated)]
    let ring = rustls::crypto::ring::default_provider();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(ring))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![der.clone()], key.into())
        .unwrap();
    let tls = TlsAcceptor::from(Arc::new(config));
    let mut ports = Vec::new();
    for incoming in [true, false] {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        ports.push(server.local_addr().unwrap().port());
        let (tls, seen) = (tls.clone(), seen.clone());
        tokio::spawn(async move {
            while let Ok((stream, _)) = server.accept().await {
                let (tls, seen) = (tls.clone(), seen.clone());
                tokio::spawn(async move {
                    let stream = if seen.upgraded.load(SeqCst) {
                        let mut raw = BufStream::new(stream);
                        let mut line = String::new();
                        if incoming {
                            raw.write_all(b"* OK IMAP\r\n").await.unwrap();
                            raw.flush().await.unwrap();
                            raw.read_line(&mut line).await.unwrap();
                            let (tag, command) = line.trim_end().split_once(' ').unwrap();
                            assert_eq!(command, "STARTTLS");
                            let status = if seen.reject_upgrade.load(SeqCst) {
                                "NO"
                            } else {
                                "OK"
                            };
                            raw.write_all(format!("{tag} {status} upgrade\r\n").as_bytes())
                                .await
                                .unwrap();
                        } else {
                            raw.write_all(b"220 local.test ready\r\n").await.unwrap();
                            raw.flush().await.unwrap();
                            raw.read_line(&mut line).await.unwrap();
                            assert!(line.starts_with("EHLO "));
                            raw.write_all(b"250-local.test\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n")
                                .await
                                .unwrap();
                            raw.flush().await.unwrap();
                            line.clear();
                            raw.read_line(&mut line).await.unwrap();
                            assert_eq!(line.trim(), "STARTTLS");
                            let response = if seen.reject_upgrade.load(SeqCst) {
                                "454 denied\r\n"
                            } else {
                                "220 ready\r\n"
                            };
                            raw.write_all(response.as_bytes()).await.unwrap();
                        }
                        raw.flush().await.unwrap();
                        if seen.reject_upgrade.load(SeqCst) {
                            return;
                        }
                        raw.into_inner()
                    } else {
                        stream
                    };
                    if let Ok(s) = tls.accept(stream).await {
                        if incoming {
                            imap(BufStream::new(s), seen).await;
                        } else {
                            smtp(BufStream::new(s), seen).await;
                        }
                    }
                });
            }
        });
    }
    let mut mail = Mail::new(tmp.path().into());
    mail.transport.fixture = Some((ports[0], ports[1], der.to_vec()));
    (tmp, mail, seen)
}

#[tokio::test]
async fn all_directory_entries_use_separate_authenticated_tls_probes_without_sending() {
    let (_dir, mail, seen) = fixture(false).await;
    for p in PROVIDERS {
        let checked = mail.check(identity(p.id), PASSWORD.into()).await.unwrap();
        assert_eq!(checked.imap, None, "{}", p.id);
        assert_eq!(checked.smtp, None, "{}", p.id);
        mail.discard(&checked.ticket.unwrap());
    }
    assert_eq!(seen.ids.load(SeqCst), 4);
    assert_eq!(seen.test_auth.load(SeqCst), PROVIDERS.len());
    assert!(seen.sends.lock().unwrap().is_empty());
    assert!(mail.accounts().await.unwrap().is_empty());
}

#[tokio::test]
async fn hostname_mismatch_fails_before_credentials_are_used() {
    let (_dir, mail, seen) = fixture(true).await;
    let checked = mail.check(identity("163"), PASSWORD.into()).await.unwrap();
    assert!(checked.imap.is_some() && checked.smtp.is_some() && checked.ticket.is_none());
    assert_eq!(seen.test_auth.load(SeqCst), 0);
    assert_eq!(seen.ids.load(SeqCst), 0);
}

async fn add(mail: &Mail, id: &str, remember: bool) -> Account {
    let check = mail.check(identity(id), PASSWORD.into()).await.unwrap();
    assert_eq!(check.imap, None);
    assert_eq!(check.smtp, None);
    let ticket = check.ticket.unwrap();
    let account = mail
        .accept(ticket.clone(), remember, None, None)
        .await
        .unwrap();
    assert!(mail.accept(ticket, remember, None, None).await.is_err());
    account
}

fn draft() -> Draft {
    Draft {
        to: vec!["receiver@example.org".into()],
        cc: vec![],
        bcc: vec![],
        subject: "测试".into(),
        text: "hello".into(),
        in_reply_to: Some("fixture@local.test".into()),
    }
}

#[tokio::test]
async fn read_mark_attach_send_and_handle_ambiguous_delivery() {
    let (dir, mail, seen) = fixture(false).await;
    let id = add(&mail, "qq", false).await.id;
    let page = mail.list(id.clone(), "INBOX".into(), 0).await.unwrap();
    assert_eq!(page.validity, 7);
    assert_eq!(page.folders.len(), 2);
    assert_eq!(page.folders[1].name, "已发送");
    let m = &page.messages[0];
    assert_eq!(m.header.subject, "测试");
    assert_eq!(m.header.from, "alice@example.org");
    assert!(!m.seen && m.starred);
    let item = Locator {
        folder: "INBOX".into(),
        validity: 7,
        uid: m.uid,
    };
    let letter = mail.read(id.clone(), item.clone()).await.unwrap();
    assert!(letter.text.contains("正文"));
    assert!(!letter.text.contains("<img"));
    assert_eq!(letter.attachments[0].name, "test.txt");
    let f = mail.attachment(id.clone(), item.clone(), 0).await.unwrap();
    assert_eq!(f.bytes, b"abc");
    assert_eq!(seen.stores.load(SeqCst), 0);
    mail.mark(id.clone(), item.clone(), Mark::Seen, true)
        .await
        .unwrap();
    seen.validity.store(8, SeqCst);
    assert!(mail
        .mark(id.clone(), item.clone(), Mark::Seen, true)
        .await
        .is_err());
    assert_eq!(seen.stores.load(SeqCst), 1);
    assert!(mail.read(id.clone(), item).await.is_err());

    mail.send(id.clone(), draft(), vec![f]).await.unwrap();
    seen.drop_after_data.store(true, SeqCst);
    let err = mail.send(id.clone(), draft(), vec![]).await.unwrap_err();
    assert!(err.contains("待核实"));
    {
        let messages = seen.sends.lock().unwrap();
        assert_eq!(messages.len(), 2);
        assert!(
            messages[0].contains("test.txt")
                && messages[0].contains("In-Reply-To: <fixture@local.test>")
        );
        assert!(messages[0].contains("From: me@qq.com"));
    }
    let second = Mail::new(dir.path().into());
    assert!(second.accounts().await.unwrap().is_empty());
    mail.remove(id.clone()).await.unwrap();
    assert!(mail.send(id, draft(), vec![]).await.is_err());
}

#[tokio::test]
async fn independent_failures_no_secret_reflection_expired_and_cancelled_tickets() {
    let (_dir, mail, seen) = fixture(false).await;
    seen.reject_imap.store(true, SeqCst);
    let partial = mail.check(identity("qq"), PASSWORD.into()).await.unwrap();
    assert!(partial.imap.is_some() && partial.smtp.is_none());
    let ticket = partial.ticket.unwrap();
    mail.discard(&ticket);
    assert!(mail.accept(ticket, false, None, None).await.is_err());
    seen.reject_smtp.store(true, SeqCst);
    let denied = mail.check(identity("qq"), PASSWORD.into()).await.unwrap();
    assert!(denied.imap.is_some() && denied.smtp.is_some() && denied.ticket.is_none());
    assert!(!serde_json::to_string(&denied).unwrap().contains(PASSWORD));
    seen.reject_imap.store(false, SeqCst);
    let partial = mail.check(identity("qq"), PASSWORD.into()).await.unwrap();
    assert!(partial.smtp.is_some() && partial.imap.is_none());
    mail.pending.lock().unwrap().as_mut().unwrap().created -= TICKET_LIFETIME;
    assert!(mail
        .accept(partial.ticket.unwrap(), false, None, None)
        .await
        .is_err());
}

#[derive(Clone, Default)]
struct MemoryVault(Arc<Mutex<BTreeMap<String, Secret>>>);
impl store::Vault for MemoryVault {
    fn read(&self, key: &str) -> Result<Secret> {
        self.0.lock().unwrap().get(key).cloned().ok_or("missing")
    }
    fn put(&self, key: &str, secret: &str) -> Result<()> {
        self.0
            .lock()
            .unwrap()
            .insert(key.into(), Secret::new(secret.into()));
        Ok(())
    }
    fn remove(&self, key: &str) -> Result<()> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

#[tokio::test]
async fn persistence_is_vault_only_and_bound_to_both_servers() {
    let (dir, mail, _) = fixture(false).await;
    let vault = MemoryVault::default();
    let db = dir.path().join("mail-v1");
    *mail.store.lock().unwrap() = Store::new(db.clone(), Box::new(vault.clone()));
    let a = add(&mail, "custom", true).await;
    assert!(!serde_json::to_string(&a).unwrap().contains(PASSWORD));
    let bytes = std::fs::read(db.join("mail.sqlite")).unwrap();
    assert!(!bytes
        .windows(PASSWORD.len())
        .any(|b| b == PASSWORD.as_bytes()));
    let mut store = Store::new(db.clone(), Box::new(vault.clone()));
    store.load().unwrap();
    assert_eq!(store.credential(&a.id).unwrap().1.as_str(), PASSWORD);
    let mut other = a.identity.clone();
    other.smtp = "elsewhere.example.org".into();
    assert!(store
        .save(
            other.clone(),
            Secret::new("new".into()),
            true,
            Some(a.id.clone()),
            None,
            SessionCache::default()
        )
        .is_err());
    let edit = rusqlite::Connection::open(db.join("mail.sqlite")).unwrap();
    edit.execute(
        "UPDATE accounts SET identity=?1",
        [serde_json::to_string(&other).unwrap()],
    )
    .unwrap();
    let mut altered = Store::new(db, Box::new(vault.clone()));
    altered.load().unwrap();
    assert!(altered.credential(&a.id).is_err());
    store.remove(&a.id).unwrap();
    assert!(vault.0.lock().unwrap().is_empty());
}

#[test]
fn rejects_wrong_presets_overrides_injection_and_insecure_endpoints() {
    for (field, value) in [
        ("provider", "163"),
        ("smtp", "smtp.example.com"),
        ("imap", "imap.example.com"),
    ] {
        let mut a = identity("qq");
        match field {
            "provider" => a.provider = value.into(),
            "smtp" => a.smtp = value.into(),
            _ => a.imap = value.into(),
        }
        assert!(a.checked().is_err());
    }
    for host in [
        "127.0.0.1",
        "localhost",
        "mail.host:143",
        "http://mail.host",
        "mail.host\r\n",
    ] {
        let mut a = identity("custom");
        a.imap = host.into();
        assert!(a.checked().is_err());
    }
    let mut d = draft();
    d.subject = "Hi\r\nBcc: elsewhere@example.org".into();
    assert!(message::compose("me@qq.com", d, vec![]).is_err());
    let mut d = draft();
    d.to = vec!["me@example.org\r\nBcc: x@example.org".into()];
    assert!(message::compose("me@qq.com", d, vec![]).is_err());
}
