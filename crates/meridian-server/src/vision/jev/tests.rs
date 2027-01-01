use super::*;
use crate::vision::jev::protocol::{
    build_request_payload, parse_decision_response, validate_request, ABSTAIN_ID, ABSTAIN_LABEL,
    MAX_RESPONSE_BYTES, MODEL,
};
use meridian_core::CoreError;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn valid_body() -> Value {
    json!({
        "facts": [
            "schema=meridian.vision.jev.v1",
            "mode=live",
            "candidate.0.confidence=0.910",
            "candidate.0.text_condition=not_required"
        ],
        "candidates": [
            { "id": "rule_alpha", "label": "技能就绪时轻触 W" },
            { "id": "rule_beta", "label": "单次鼠标左键点击" }
        ],
        "consent": true
    })
}

fn allowed_ids() -> Vec<String> {
    vec![
        "rule_alpha".to_string(),
        "rule_beta".to_string(),
        ABSTAIN_ID.to_string(),
    ]
}

#[test]
fn requires_explicit_consent_and_rejects_extra_fields() {
    let mut missing_consent = valid_body();
    missing_consent.as_object_mut().unwrap().remove("consent");
    assert!(matches!(
        validate_request(&missing_consent),
        Err(CoreError::BadRequest(_))
    ));

    let mut denied = valid_body();
    denied["consent"] = json!(false);
    let error = validate_request(&denied).unwrap_err();
    assert!(matches!(&error, CoreError::BadRequest(_)));
    assert!(error.to_string().contains("同意"));

    for key in ["image", "frame", "endpoint", "token", "logs", "ocrText"] {
        let mut body = valid_body();
        body[key] = json!("anything");
        let error = validate_request(&body).unwrap_err();
        assert!(
            matches!(error, CoreError::BadRequest(_)),
            "unexpected {key}"
        );
    }
}

#[test]
fn facts_only_accept_structured_non_sensitive_values() {
    for fact in [
        "验证码 1234",
        "mode=live preview",
        "mode=Bearer secret",
        "token=abcdef",
        "candidate.0.image_url=https://example.test/a.png",
        "candidate.0.ocr=hello",
        "candidate.0.log=hello",
        "mode=data:image/png;base64,AAAA",
        "mode=line\nbreak",
        "Mode=live",
        "=live",
        "mode=",
    ] {
        let mut body = valid_body();
        body["facts"] = json!([fact]);
        let error = validate_request(&body).unwrap_err();
        assert!(
            matches!(error, CoreError::BadRequest(_)),
            "fact should be rejected: {fact}"
        );
    }
    let mut too_many = valid_body();
    too_many["facts"] = json!((0..50)
        .map(|index| format!("n{index}=1"))
        .collect::<Vec<_>>());
    assert!(matches!(
        validate_request(&too_many),
        Err(CoreError::BadRequest(_))
    ));
}

#[test]
fn candidate_ids_are_bounded_and_abstain_is_always_injected() {
    for candidates in [
        json!([]),
        json!([{ "id": "../escape", "label": "bad" }]),
        json!([{ "id": "rule_alpha\n", "label": "bad" }]),
        json!([{ "id": "rule_alpha", "label": "" }]),
        json!([{ "id": "rule_alpha", "label": "line\nbreak" }]),
        json!([
            { "id": "rule_alpha", "label": "one" },
            { "id": "rule_alpha", "label": "two" }
        ]),
        json!([
            { "id": "rule_1", "label": "one" },
            { "id": "rule_2", "label": "two" },
            { "id": "rule_3", "label": "three" },
            { "id": "rule_4", "label": "four" },
            { "id": "rule_5", "label": "five" }
        ]),
        json!([{ "id": ABSTAIN_ID, "label": "custom abstain" }]),
    ] {
        let mut body = valid_body();
        body["candidates"] = candidates;
        assert!(matches!(
            validate_request(&body),
            Err(CoreError::BadRequest(_))
        ));
    }

    let mut body = valid_body();
    body["candidates"] = json!([
        { "id": ABSTAIN_ID, "label": "被篡改的 abstain" },
        { "id": "rule_alpha", "label": "技能就绪时轻触 W" }
    ]);
    let (_, candidates) = validate_request(&body).unwrap();
    assert_eq!(candidates.len(), 2);
    assert_eq!(candidates[0].id, "rule_alpha");
    assert_eq!(candidates[1].id, ABSTAIN_ID);
    assert_eq!(candidates[1].label, ABSTAIN_LABEL);
}

#[test]
fn builds_fixed_model_choice_schema_with_structured_json_state() {
    let (facts, candidates) = validate_request(&valid_body()).unwrap();
    let prepared = build_request_payload(&facts, &candidates).unwrap();
    let body = prepared.request_body.as_object().unwrap();
    assert_eq!(body.len(), 3);
    assert_eq!(body["model"], MODEL);
    assert_eq!(MODEL, "jev-1.16");
    assert_eq!(
        ENDPOINT,
        "https://opencode.ai/inference/systemone/v1/systemone"
    );
    assert!(body["state"].is_string());
    let state: Value = serde_json::from_str(body["state"].as_str().unwrap()).unwrap();
    assert_eq!(state["schema"], "meridian.vision.jev.v1");
    assert_eq!(state["facts"], json!(facts));

    let action = &body["questions"]["action"];
    assert_eq!(action["type"], "choice");
    assert!(action["instructions"].as_str().unwrap().contains("建议"));
    let criteria = action["criteria"].as_object().unwrap();
    assert_eq!(criteria.len(), 3);
    assert!(criteria.contains_key("rule_alpha"));
    assert!(criteria.contains_key("rule_beta"));
    assert_eq!(criteria[ABSTAIN_ID], ABSTAIN_LABEL);
    assert!(prepared.allowed_ids.iter().any(|id| id == ABSTAIN_ID));

    let serialized = serde_json::to_string(&prepared.request_body).unwrap();
    assert!(!serialized.contains("image"));
    assert!(!serialized.contains("base64"));
    assert!(!serialized.contains("Bearer"));
}

#[test]
fn parses_choice_and_confidence_strictly_with_whitelist_and_abstain() {
    let allowed = allowed_ids();
    let valid = json!({
        "model": "jev-1.16",
        "answers": {
            "action": {
                "type": "choice",
                "choice": "rule_beta",
                "confidence": 0.82,
                "probabilities": { "rule_beta": 0.91, "rule_alpha": 0.09, "abstain": 0.0 }
            }
        }
    });
    let parsed = parse_decision_response(valid.to_string().as_bytes(), &allowed).unwrap();
    assert_eq!(parsed.choice, "rule_beta");
    assert!((parsed.confidence - 0.82).abs() < 1e-9);

    let abstain = json!({
        "answers": { "action": { "type": "choice", "choice": "abstain", "confidence": 1.0 } }
    });
    assert_eq!(
        parse_decision_response(abstain.to_string().as_bytes(), &allowed)
            .unwrap()
            .choice,
        "abstain"
    );

    for (label, response) in [
        (
            "unknown choice",
            json!({ "answers": { "action": { "type": "choice", "choice": "shell", "confidence": 1.0 } } }),
        ),
        (
            "wrong type",
            json!({ "answers": { "action": { "type": "noul", "choice": "rule_alpha", "confidence": 1.0 } } }),
        ),
        (
            "confidence too high",
            json!({ "answers": { "action": { "type": "choice", "choice": "rule_alpha", "confidence": 1.1 } } }),
        ),
        (
            "confidence negative",
            json!({ "answers": { "action": { "type": "choice", "choice": "rule_alpha", "confidence": -0.1 } } }),
        ),
        (
            "missing confidence",
            json!({ "answers": { "action": { "type": "choice", "choice": "rule_alpha" } } }),
        ),
        (
            "missing action",
            json!({ "answers": { "other": { "type": "choice", "choice": "rule_alpha", "confidence": 1.0 } } }),
        ),
    ] {
        let error = parse_decision_response(response.to_string().as_bytes(), &allowed).unwrap_err();
        assert!(
            matches!(error, CoreError::ToolUnavailable(_)),
            "expected unavailable for {label}"
        );
    }
    assert!(parse_decision_response(b"{not json}", &allowed).is_err());
    assert!(parse_decision_response(&vec![b' '; MAX_RESPONSE_BYTES + 1], &allowed).is_err());
}

#[test]
fn api_key_precedence_trims_and_ignores_empty_values() {
    assert_eq!(
        api_key_from(Some(" primary ".to_string()), Some("fallback".to_string())),
        Some("primary".to_string())
    );
    assert_eq!(
        api_key_from(Some("   ".to_string()), Some(" fallback ".to_string())),
        Some("fallback".to_string())
    );
    assert_eq!(api_key_from(None, Some(String::new())), None);
}

#[test]
fn rate_limiter_enforces_min_interval_and_window_budget() {
    let mut limiter = RateLimiter::default();
    let base = Instant::now();
    for index in 0..MAX_PER_WINDOW {
        assert!(limiter
            .check_and_record(base + Duration::from_secs((index as u64) * 2))
            .is_ok());
    }
    let interval_error = limiter
        .check_and_record(base + Duration::from_secs(19))
        .unwrap_err();
    assert!(interval_error > 0);
    let window_error = limiter
        .check_and_record(base + Duration::from_secs(20))
        .unwrap_err();
    assert!(window_error > 0);
    assert!(limiter
        .check_and_record(base + Duration::from_secs(60))
        .is_ok());
    assert!(limiter
        .check_and_record(base + Duration::from_secs(61))
        .is_err());
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

async fn read_http_request(stream: &mut TcpStream) -> String {
    let mut buffer = Vec::new();
    let mut temp = [0u8; 1024];
    let header_end = loop {
        let read = stream.read(&mut temp).await.unwrap();
        assert!(read > 0);
        buffer.extend_from_slice(&temp[..read]);
        if let Some(index) = find_subsequence(&buffer, b"\r\n\r\n") {
            break index + 4;
        }
    };
    let headers = String::from_utf8_lossy(&buffer[..header_end]).to_ascii_lowercase();
    let content_length = headers
        .lines()
        .find_map(|line| line.strip_prefix("content-length:"))
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    while buffer.len() < header_end + content_length {
        let read = stream.read(&mut temp).await.unwrap();
        assert!(read > 0);
        buffer.extend_from_slice(&temp[..read]);
    }
    String::from_utf8(buffer).unwrap()
}

#[tokio::test]
async fn http_send_uses_bearer_json_and_never_follows_redirects() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let redirect_target = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let target_address = redirect_target.local_addr().unwrap();
    let (facts, candidates) = validate_request(&valid_body()).unwrap();
    let prepared = build_request_payload(&facts, &candidates).unwrap();
    let expected_body = prepared.request_body.clone();

    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let request = tokio::time::timeout(Duration::from_secs(2), read_http_request(&mut socket))
            .await
            .unwrap();
        let response = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{target_address}/redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        socket.write_all(response.as_bytes()).await.unwrap();
        socket.shutdown().await.unwrap();
        request
    });

    let client = build_http_client().unwrap();
    let endpoint = format!("http://{address}/v1/systemone");
    let result = send_request_to(
        &client,
        &endpoint,
        "test-secret-key",
        &prepared.request_body,
    )
    .await;
    let error = result.unwrap_err();
    assert!(matches!(&error, CoreError::ToolUnavailable(_)));
    assert!(error.to_string().contains("302"));

    let request = server.await.unwrap();
    let lower = request.to_ascii_lowercase();
    assert!(request.starts_with("POST /v1/systemone HTTP/1.1"));
    assert!(lower.contains("authorization: bearer test-secret-key"));
    assert!(lower.contains("content-type: application/json"));
    let body_text = request.split_once("\r\n\r\n").unwrap().1;
    let body: Value = serde_json::from_str(body_text).unwrap();
    assert_eq!(body, expected_body);

    let redirected =
        tokio::time::timeout(Duration::from_millis(250), redirect_target.accept()).await;
    assert!(redirected.is_err(), "redirect target must not be contacted");
}
