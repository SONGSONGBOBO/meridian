use super::*;
use crate::providers::{Auth, Custom};

fn query(kind: &str, text: &str) -> LocalQuery {
    LocalQuery {
        id: None,
        kind: kind.into(),
        text: text.into(),
        page: 0,
    }
}

#[tokio::test]
async fn ui_modes_enforced_no_silent_fallback_and_legacy_key_survives() {
    let (dir, mail, seen) = fixture(false).await;
    let mut qq = identity("qq");
    qq.auth = Some(Auth::Password);
    assert!(mail.check(qq, PASSWORD.into()).await.is_err());
    assert_eq!(seen.test_auth.load(SeqCst), 0);
    for p in PROVIDERS {
        assert!(!p.modes.is_empty());
        for auth in p.modes {
            let mut a = identity(p.id);
            a.auth = Some(*auth);
            let c = mail.check(a, PASSWORD.into()).await.unwrap();
            assert!(c.imap.is_none() && c.smtp.is_none());
        }
    }
    let vault = MemoryVault::default();
    let path = dir.path().join("mail-v1");
    *mail.store.lock().unwrap() = Store::new(path.clone(), Box::new(vault.clone()));
    let acc = add(&mail, "ali-enterprise", true).await;
    let mut login = acc.identity;
    login.auth = Some(Auth::Password);
    let c = mail.check(login, PASSWORD.into()).await.unwrap();
    mail.accept(c.ticket.unwrap(), true, Some(acc.id.clone()), None)
        .await
        .unwrap();
    let mut reopened = Store::new(path, Box::new(vault.clone()));
    reopened.load().unwrap();
    let (a, _, _) = reopened.credential(&acc.id).unwrap();
    assert_eq!(a.identity.auth, Some(Auth::Password));
    assert_eq!(vault.0.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn starttls_is_mandatory_before_login() {
    let (_dir, mail, seen) = fixture(false).await;
    let mut a = identity("custom");
    a.custom = Some(Custom {
        imap_port: 143,
        smtp_port: 587,
        imap_starttls: true,
        smtp_starttls: true,
        username: "alternate".into(),
    });
    seen.upgraded.store(true, SeqCst);
    seen.reject_upgrade.store(true, SeqCst);
    let c = mail.check(a.clone(), PASSWORD.into()).await.unwrap();
    assert!(c.ticket.is_none());
    assert_eq!(seen.test_auth.load(SeqCst), 0);
    seen.reject_upgrade.store(false, SeqCst);
    let c = mail.check(a, PASSWORD.into()).await.unwrap();
    assert_eq!(c.smtp, None);
    assert_eq!(c.imap, None);
}

#[tokio::test]
async fn offline_index_drafts_body_search_rules_sent_and_memory_isolation() {
    let (dir, mail, seen) = fixture(false).await;
    let vault = MemoryVault::default();
    let path = dir.path().join("mail-v1");
    *mail.store.lock().unwrap() = Store::new(path.clone(), Box::new(vault.clone()));
    let first = add(&mail, "qq", true).await;
    let second = add(&mail, "163", false).await;
    for a in [&first, &second] {
        let task = mail.synchronize(a.id.clone(), true, |_| {}).await.unwrap();
        assert_eq!((task.indexed, task.downloaded), (2, 2));
        mail.save_note(
            a.id.clone(),
            "one".into(),
            Some(Note {
                key: "one".into(),
                subject: "草稿".into(),
                content: "test content".into(),
                updated: 0,
            }),
        )
        .await
        .unwrap();
    }
    assert_eq!(mail.search(query("inbox", "正文")).await.unwrap().total, 2);
    assert_eq!(
        mail.search(query("attachments", "test.txt"))
            .await
            .unwrap()
            .total,
        4
    );
    let id = first.id;
    mail.preferences(
        id.clone(),
        Some(Preferences {
            background: true,
            rules: vec![local::Rule {
                keyword: "ALICE".into(),
                label: "项目".into(),
            }],
        }),
    )
    .await
    .unwrap();
    let hits = mail.search(query("labels", "项目")).await.unwrap();
    assert_eq!(hits.total, 2);
    let item = hits.rows[0].item.clone();
    let again = mail.synchronize(id.clone(), true, |_| {}).await.unwrap();
    assert_eq!(again.downloaded, 0);
    let mut draft = draft();
    draft.bcc.push("private@example.org".into());
    assert!(mail.send(id.clone(), draft, vec![]).await.unwrap());
    assert!(!seen.sends.lock().unwrap()[0].contains("private@example.org"));
    assert_eq!(mail.search(query("sent", "hello")).await.unwrap().total, 1);
    *mail.store.lock().unwrap() = Store::new(path, Box::new(vault));
    assert_eq!(
        mail.search(query("attachments", "")).await.unwrap().total,
        2
    );
    assert!(mail.notes(second.id, None).await.is_err());
    let notes = mail.notes(id.clone(), Some("one".into())).await.unwrap();
    assert_eq!(notes[0].content, "test content");
    assert!(mail.preferences(id.clone(), None).await.unwrap().background);
    let letter = mail.local_read(id.clone(), item.clone()).await.unwrap();
    assert!(letter.text.contains("正文"));
    assert_eq!(
        mail.attachment(id.clone(), item.clone(), 0)
            .await
            .unwrap()
            .bytes,
        b"abc"
    );
    mail.clear_cache(id.clone()).await.unwrap();
    assert!(mail.local_read(id.clone(), item).await.is_err());
    assert_eq!(mail.search(query("all", "")).await.unwrap().total, 1);
    mail.remove(id).await.unwrap();
    assert_eq!(mail.search(query("all", "")).await.unwrap().total, 0);
}

#[tokio::test]
async fn server_moves_only_selected_uid_and_refuses_unsafe_expunge() {
    let (_dir, mail, seen) = fixture(false).await;
    let a = add(&mail, "qq", false).await;
    let item = Locator {
        folder: "INBOX".into(),
        validity: 7,
        uid: 42,
    };
    seen.no_move.store(true, SeqCst);
    assert!(mail
        .relocate(a.id.clone(), item.clone(), "Trash".into())
        .await
        .unwrap_err()
        .contains("安全"));
    assert!(!seen.moved.load(SeqCst));
    seen.no_move.store(false, SeqCst);
    for plus in [true, false] {
        seen.moved.store(false, SeqCst);
        seen.uidplus.store(plus, SeqCst);
        mail.list(a.id.clone(), "INBOX".into(), 0).await.unwrap();
        mail.relocate(a.id.clone(), item.clone(), "Trash".into())
            .await
            .unwrap();
        assert!(seen.moved.load(SeqCst));
        assert_eq!(mail.search(query("all", "")).await.unwrap().total, 0);
    }
}

#[tokio::test]
async fn idle_does_not_notify_for_old_mail() {
    let (_dir, mail, seen) = fixture(false).await;
    let a = add(&mail, "qq", false).await;
    seen.idle.store(true, SeqCst);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        mail.monitor(a.id, move |n, idle| {
            let _ = tx.send((n, idle));
        })
        .await
    });
    for n in [0, 1] {
        assert_eq!(
            timeout(Duration::from_secs(10), rx.recv()).await.unwrap(),
            Some((n, true))
        );
    }
    task.abort();
}

#[test]
fn formatting_retained_but_forms_remote_requests_and_scripts_stripped() {
    let raw=b"Content-Type: text/html; charset=utf-8\r\n\r\n<script>alert(1)</script><img src=https://example.org><form><input></form><table style='background:url(https://example.org)'><tr><td onclick='x()'><b>ok</b></td></tr></table>";
    let html = message::parse(raw).unwrap().html.unwrap();
    assert!(html.contains("<b>ok</b>") && html.contains("<table>"));
    for prohibited in [
        "script",
        "img",
        "form",
        "input",
        "example.org",
        "style",
        "onclick",
    ] {
        assert!(!html.contains(prohibited));
    }
}
