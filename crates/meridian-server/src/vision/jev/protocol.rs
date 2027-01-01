use meridian_core::CoreError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

pub(super) const MODEL: &str = "jev-1.16";
pub(super) const ENDPOINT: &str = "https://opencode.ai/inference/systemone/v1/systemone";
pub(super) const ABSTAIN_ID: &str = "abstain";
pub(super) const ABSTAIN_LABEL: &str =
    "信息不足、证据冲突、处于暂停或人工接管状态，或不应采取动作时选择 abstain";
pub(super) const MAX_FACTS: usize = 48;
pub(super) const MAX_CANDIDATE_RULES: usize = 4;
pub(super) const MAX_CANDIDATES: usize = MAX_CANDIDATE_RULES + 1;
pub(super) const MAX_FACT_LEN: usize = 200;
pub(super) const MAX_LABEL_LEN: usize = 160;
pub(super) const MAX_STATE_BYTES: usize = 16 * 1024;
pub(super) const MAX_RESPONSE_BYTES: usize = 64 * 1024;

const INSTRUCTIONS: &str = "仅作为本机游戏测试的动作建议。只根据 state 中的非敏感结构化事实，在 criteria 给定的候选规则中选择一条建议，或选择 abstain。不要假定可以执行动作；结果不会自动执行。遇到验证、登录、挑战、暂停、急停、人工接管或证据不足时，必须选择 abstain。";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct DecisionRequest {
    facts: Vec<String>,
    candidates: Vec<CandidateInput>,
    consent: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CandidateInput {
    id: String,
    label: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Candidate {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug)]
pub(super) struct PreparedDecision {
    pub request_body: Value,
    pub allowed_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub(super) struct Decision {
    pub choice: String,
    pub confidence: f64,
}

#[derive(Serialize)]
struct StateDocument<'a> {
    schema: &'static str,
    facts: &'a [String],
}

fn is_safe_fact(fact: &str) -> bool {
    if fact.is_empty() || fact.len() > MAX_FACT_LEN || !fact.is_ascii() {
        return false;
    }
    let Some((key, value)) = fact.split_once('=') else {
        return false;
    };
    if key.is_empty() || key.len() > 64 || value.is_empty() || value.len() > 96 {
        return false;
    }
    let mut key_chars = key.chars();
    let Some(first_key) = key_chars.next() else {
        return false;
    };
    if !first_key.is_ascii_lowercase() {
        return false;
    }
    if !key_chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '.')
    {
        return false;
    }
    if key.split(['.', '_']).any(|segment| {
        matches!(
            segment,
            "token"
                | "secret"
                | "password"
                | "authorization"
                | "apikey"
                | "image"
                | "frame"
                | "ocr"
                | "log"
                | "bearer"
                | "credential"
        )
    }) {
        return false;
    }
    value
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | ',' | ':' | '/' | '-'))
}

fn is_safe_candidate_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 || !id.is_ascii() {
        return false;
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn normalize_candidates(raw: Vec<CandidateInput>) -> Result<Vec<Candidate>, CoreError> {
    if raw.is_empty() || raw.len() > MAX_CANDIDATES {
        return Err(CoreError::bad_request(format!(
            "candidates 必须包含 1 到 {MAX_CANDIDATE_RULES} 个规则候选（可附带 abstain）"
        )));
    }
    let mut candidates = Vec::with_capacity(raw.len() + 1);
    let mut seen = std::collections::HashSet::new();
    let mut real_candidates = 0usize;
    for item in raw {
        if !is_safe_candidate_id(&item.id) {
            return Err(CoreError::bad_request(
                "候选规则 id 仅允许受限 ASCII 标识符",
            ));
        }
        if item.id.eq_ignore_ascii_case(ABSTAIN_ID) {
            continue;
        }
        if !seen.insert(item.id.clone()) {
            return Err(CoreError::bad_request("候选规则 id 不能重复"));
        }
        let label = item.label.trim();
        if label.is_empty()
            || label.chars().count() > MAX_LABEL_LEN
            || label.chars().any(char::is_control)
        {
            return Err(CoreError::bad_request(
                "候选规则名称必须为 1 到 160 个可打印字符",
            ));
        }
        candidates.push(Candidate {
            id: item.id,
            label: label.to_string(),
        });
        real_candidates += 1;
    }
    if real_candidates == 0 {
        return Err(CoreError::bad_request("至少需要一个动作候选规则"));
    }
    if real_candidates > MAX_CANDIDATE_RULES {
        return Err(CoreError::bad_request(format!(
            "规则候选不能超过 {MAX_CANDIDATE_RULES} 个"
        )));
    }
    candidates.push(Candidate {
        id: ABSTAIN_ID.to_string(),
        label: ABSTAIN_LABEL.to_string(),
    });
    Ok(candidates)
}

pub(super) fn validate_request(body: &Value) -> Result<(Vec<String>, Vec<Candidate>), CoreError> {
    let input: DecisionRequest = serde_json::from_value(body.clone()).map_err(|_| {
        CoreError::bad_request("Jev 请求格式无效；只允许 facts、candidates、consent")
    })?;
    if !input.consent {
        return Err(CoreError::bad_request(
            "调用 Jev 必须由用户明确同意单次请求",
        ));
    }
    if input.facts.is_empty() || input.facts.len() > MAX_FACTS {
        return Err(CoreError::bad_request(format!(
            "facts 必须包含 1 到 {MAX_FACTS} 条结构化事实"
        )));
    }
    let mut facts = Vec::with_capacity(input.facts.len());
    for fact in input.facts {
        let trimmed = fact.trim();
        if !is_safe_fact(trimmed) {
            return Err(CoreError::bad_request(
                "facts 仅允许 key=value 形式的非敏感结构化事实，禁止自由文本、OCR 原文、控制字符或日志",
            ));
        }
        facts.push(trimmed.to_string());
    }
    let candidates = normalize_candidates(input.candidates)?;
    Ok((facts, candidates))
}

pub(super) fn build_request_payload(
    facts: &[String],
    candidates: &[Candidate],
) -> Result<PreparedDecision, CoreError> {
    let state = serde_json::to_string(&StateDocument {
        schema: "meridian.vision.jev.v1",
        facts,
    })?;
    if state.len() > MAX_STATE_BYTES {
        return Err(CoreError::bad_request("结构化摘要超过 Jev state 大小限制"));
    }
    let mut criteria = Map::new();
    for candidate in candidates {
        criteria.insert(candidate.id.clone(), Value::String(candidate.label.clone()));
    }
    let body = json!({
        "model": MODEL,
        "state": state,
        "questions": {
            "action": {
                "type": "choice",
                "instructions": INSTRUCTIONS,
                "criteria": Value::Object(criteria),
            }
        }
    });
    let allowed_ids = candidates
        .iter()
        .map(|candidate| candidate.id.clone())
        .collect();
    Ok(PreparedDecision {
        request_body: body,
        allowed_ids,
    })
}

pub(super) fn parse_decision_response(
    bytes: &[u8],
    allowed_ids: &[String],
) -> Result<Decision, CoreError> {
    if bytes.is_empty() || bytes.len() > MAX_RESPONSE_BYTES {
        return Err(CoreError::ToolUnavailable(
            "Jev 响应为空或超过大小限制".to_string(),
        ));
    }
    let root: Value = serde_json::from_slice(bytes)
        .map_err(|_| CoreError::ToolUnavailable("Jev 返回了无效 JSON".to_string()))?;
    let Some(answers) = root.get("answers").and_then(Value::as_object) else {
        return Err(CoreError::ToolUnavailable(
            "Jev 响应缺少 answers".to_string(),
        ));
    };
    let Some(action) = answers.get("action").and_then(Value::as_object) else {
        return Err(CoreError::ToolUnavailable(
            "Jev 响应缺少 answers.action".to_string(),
        ));
    };
    if let Some(answer_type) = action.get("type") {
        if answer_type.as_str() != Some("choice") {
            return Err(CoreError::ToolUnavailable(
                "Jev 返回的不是 choice 答案".to_string(),
            ));
        }
    }
    let Some(choice) = action.get("choice").and_then(Value::as_str) else {
        return Err(CoreError::ToolUnavailable(
            "Jev 响应缺少 answers.action.choice".to_string(),
        ));
    };
    let allowed = allowed_ids.iter().any(|id| id == choice) || choice == ABSTAIN_ID;
    if !allowed {
        return Err(CoreError::ToolUnavailable(
            "Jev 返回了未授权候选，已拒绝该建议".to_string(),
        ));
    }
    let Some(confidence) = action.get("confidence").and_then(Value::as_f64) else {
        return Err(CoreError::ToolUnavailable(
            "Jev 响应缺少 answers.action.confidence".to_string(),
        ));
    };
    if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
        return Err(CoreError::ToolUnavailable(
            "Jev 置信度不在 0 到 1 范围内".to_string(),
        ));
    }
    Ok(Decision {
        choice: choice.to_string(),
        confidence,
    })
}
