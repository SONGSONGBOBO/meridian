use super::media::delivery::mp4;
pub use super::media::delivery::{relative_range, Delivery};
use super::{
    bili,
    catalog::{Episode, Route},
    indexed,
    net::Remote,
    playlist, Lab, Result, INVALID,
};
use serde_json::{json, Value};
fn coverage(data: &mut Value, declared: Option<f64>) {
    data["declaredDuration"] = json!(declared);
    data["preview"] = json!(declared
        .zip(data["duration"].as_f64())
        .is_some_and(|(full, actual)| actual + 3.0 < full && actual < full * 0.97));
}
async fn one(lab: &Lab, route: &Route, height: u32) -> Result<Delivery> {
    match route {
        Route::Mp4(src) => mp4(&lab.net, src).await,
        Route::Hls(src) => playlist::load(&lab.net, src, height).await,
        Route::Bili(ep) => {
            let (choice, declared) = bili::resolve(lab, ep, height).await?;
            let mut d = match choice {
                bili::Selection::Split(pair) => indexed::convert(&lab.net, *pair).await?,
                bili::Selection::Combined { src, title, height } => {
                    let mut d = mp4(&lab.net, &src).await?;
                    d.details["title"] = json!(title);
                    d.details["height"] = json!(height);
                    d
                }
            };
            coverage(&mut d.details, declared);
            Ok(d)
        }
        Route::FixturePair => {
            let port = lab.fixture.ok_or(INVALID)?;
            indexed::convert(
                &lab.net,
                bili::Pair {
                    video: Remote::fixture(port, "video.mp4"),
                    audio: Remote::fixture(port, "audio.mp4"),
                    height: 360,
                    width: 640,
                    codec: "avc1.4d401e".into(),
                    title: String::new(),
                    heights: vec![360],
                },
            )
            .await
        }
    }
}

pub async fn prepare(lab: &Lab, ep: &Episode, first: usize, height: u32) -> Result<Delivery> {
    let mut error = INVALID;
    let mut attempts = 0;
    for (i, route) in ep.select(first)? {
        attempts += 1;
        match one(lab, route, height).await {
            Ok(mut d) => {
                d.details["line"] = json!(i);
                d.details["attempts"] = json!(attempts);
                return Ok(d);
            }
            Err(e) => {
                if e.0 == "rate" {
                    return Err(e);
                }
                error = e;
            }
        }
    }
    Err(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn short_playable_files_are_not_evidence_of_whole_episodes() {
        for (duration, full, preview) in [
            (360.236, 1559.87, true),
            (180.181, 1463.124, true),
            (1559.76, 1559.96, false),
            (82.269, 82.0, false),
        ] {
            let mut result = json!({"duration":duration});
            coverage(&mut result, Some(full));
            assert_eq!(result["preview"], preview);
        }
    }
}
