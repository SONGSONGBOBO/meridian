use serde::{Deserialize, Serialize};

pub(crate) const DEFAULT_CLASSES: [&str; 7] = [
    "player",
    "enemy",
    "skill_ready",
    "skill_cooldown",
    "scene",
    "text",
    "verification_required",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Project {
    pub id: String,
    pub name: String,
    pub revision: u64,
    pub classes: Vec<String>,
    pub images: Vec<Sample>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Sample {
    pub id: String,
    pub name: String,
    pub group: String,
    pub width: u32,
    pub height: u32,
    pub reviewed: bool,
    pub boxes: Vec<BoxLabel>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BoxLabel {
    pub class_id: u32,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectSummary {
    pub id: String,
    pub name: String,
    pub revision: u64,
    pub count: u64,
    pub reviewed: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectsResponse {
    pub projects: Vec<ProjectSummary>,
    pub binary_frames: bool,
    pub backends: serde_json::Value,
    pub python_configured: bool,
    pub jev_configured: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateProjectRequest {
    pub name: String,
    #[serde(default)]
    pub classes: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateProjectRequest {
    pub revision: u64,
    pub name: String,
    pub classes: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct RevisionQuery {
    pub revision: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct UploadImageQuery {
    pub revision: u64,
    pub name: String,
    #[serde(default)]
    pub group: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadImageResponse {
    pub revision: u64,
    pub image: Sample,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateImageRequest {
    pub revision: u64,
    pub boxes: Vec<BoxLabel>,
    pub reviewed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteImageResponse {
    pub revision: u64,
}

pub(super) fn validation_groups(project: &Project) -> Vec<String> {
    let mut groups: Vec<String> = project
        .images
        .iter()
        .filter(|image| image.reviewed)
        .map(|image| image.group.clone())
        .collect();
    groups.sort();
    groups.dedup();
    if groups.len() < 2 {
        return Vec::new();
    }
    let validation_count = groups.len().div_ceil(5);
    groups.split_off(groups.len() - validation_count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str, group: &str, reviewed: bool) -> Sample {
        Sample {
            id: id.to_string(),
            name: id.to_string(),
            group: group.to_string(),
            width: 64,
            height: 64,
            reviewed,
            boxes: Vec::new(),
        }
    }

    #[test]
    fn validation_groups_use_last_fifth_of_sorted_reviewed_groups() {
        let project = Project {
            id: "a".repeat(32),
            name: "demo".to_string(),
            revision: 1,
            classes: vec!["player".to_string()],
            images: vec![
                sample(&"1".repeat(32), "zeta", true),
                sample(&"2".repeat(32), "alpha", true),
                sample(&"3".repeat(32), "beta", true),
                sample(&"4".repeat(32), "gamma", true),
                sample(&"5".repeat(32), "delta", true),
                sample(&"6".repeat(32), "epsilon", true),
                sample(&"7".repeat(32), "omega", false),
            ],
        };
        assert_eq!(validation_groups(&project), vec!["gamma", "zeta"]);

        let single = Project {
            images: vec![
                sample(&"1".repeat(32), "only", true),
                sample(&"2".repeat(32), "only", true),
            ],
            ..project
        };
        assert!(validation_groups(&single).is_empty());
    }
}
