use super::{safe_reference, MAX_URL};
use chrono::{DateTime, Utc};
use url::Url;

const BAD_TEMPLATE: &str = "回看模板无效或包含不支持的占位符";
const BAD_RANGE: &str = "回看时间范围无效";

pub(super) fn expand(
    template: &str,
    original: &str,
    start: i64,
    end: i64,
    now: i64,
) -> Result<String, String> {
    // Match playback's seven-day window and one-minute clock-skew allowance.
    if start < 0
        || start >= now
        || start < now.saturating_sub(7 * 86_400)
        || end <= start
        || end > now.saturating_add(60)
        || now > 253_402_300_799
    {
        return Err(BAD_RANGE.into());
    }
    if !safe_reference(template)
        || !safe_reference(original)
        || original.chars().any(char::is_whitespace)
    {
        return Err(BAD_TEMPLATE.into());
    }
    let base = Url::parse(original).map_err(|_| BAD_TEMPLATE)?;
    check_url(&base)?;
    // An original URL is only allowed as the base, never interpolated into a
    // third-party query or host. Don't process tokens inside signed URLs.
    let mut rest = template.trim();
    for prefix in ["{url}", "${url}", "{original}", "${original}"] {
        if let Some(suffix) = rest.strip_prefix(prefix) {
            if !suffix.starts_with(['?', '&']) {
                return Err(BAD_TEMPLATE.into());
            }
            rest = suffix;
            break;
        }
    }
    let mut output = String::new();
    if let Some(query) = rest.strip_prefix(['?', '&']) {
        output.push_str(original);
        if base.query().is_none() {
            output.push('?');
        } else if !original.ends_with(['?', '&']) {
            output.push('&');
        }
        rest = query;
    }
    let mut substituted = false;
    while let Some(open) = rest.find(['{', '}']) {
        if rest.as_bytes()[open] != b'{' {
            return Err(BAD_TEMPLATE.into());
        }
        let before = &rest[..open];
        output.push_str(before.strip_suffix('$').unwrap_or(before));
        let (key, tail) = rest[open + 1..].split_once('}').ok_or(BAD_TEMPLATE)?;
        rest = tail;
        if key.len() > 128 {
            return Err(BAD_TEMPLATE.into());
        }
        output.push_str(&value(key, start, end, now)?);
        substituted = true;
        if output.len() > MAX_URL {
            return Err(BAD_TEMPLATE.into());
        }
    }
    output.push_str(rest);
    if !substituted || !safe_reference(&output) || output.chars().any(char::is_whitespace) {
        return Err(BAD_TEMPLATE.into());
    }
    let url = base.join(&output).map_err(|_| BAD_TEMPLATE)?;
    check_url(&url)?;
    Ok(url.to_string())
}

fn check_url(url: &Url) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.as_str().len() > MAX_URL
    {
        return Err(BAD_TEMPLATE.into());
    }
    Ok(())
}

fn value(key: &str, start: i64, end: i64, now: i64) -> Result<String, String> {
    if let Some(pattern) = key.strip_prefix("(b)") {
        return date(start, pattern);
    }
    if let Some(pattern) = key.strip_prefix("(e)") {
        return date(end, pattern);
    }
    let (name, format) = match key.split_once(':') {
        Some((name, format)) => (name, Some(format)),
        None => (key, None),
    };
    let stamp = match name {
        "start" | "utc" => start,
        "end" | "utcend" => end,
        "now" | "timestamp" | "lutc" => now,
        "Y" | "m" | "d" | "H" | "M" | "S" if format.is_none() => return date(start, name),
        "duration" | "offset" => {
            let divisor = format.unwrap_or("1");
            if !divisor.bytes().all(|b| b.is_ascii_digit()) {
                return Err(BAD_TEMPLATE.into());
            }
            let divisor: i64 = divisor
                .parse()
                .ok()
                .filter(|&n| n > 0)
                .ok_or(BAD_TEMPLATE)?;
            let seconds = if name == "duration" {
                end - start
            } else {
                now - start
            };
            return Ok((seconds / divisor).to_string());
        }
        _ => return Err(BAD_TEMPLATE.into()),
    };
    match format {
        Some(pattern) => date(stamp, pattern),
        None => Ok(stamp.to_string()),
    }
}

// Numeric calendar fields only. Don't pass an untrusted format directly to
// chrono: unknown directives can cause Display to fail or insert newlines.
fn date(stamp: i64, mut pattern: &str) -> Result<String, String> {
    let time = DateTime::<Utc>::from_timestamp(stamp, 0).ok_or(BAD_RANGE)?;
    let mut out = String::new();
    let mut has_field = false;
    while !pattern.is_empty() {
        if let Some(tail) = pattern
            .strip_prefix("%20")
            .or_else(|| pattern.strip_prefix(' '))
        {
            out.push_str("%20");
            pattern = tail;
            continue;
        }
        if let Some(tail) = pattern.strip_prefix("'T'") {
            out.push('T');
            pattern = tail;
            continue;
        }
        let ch = pattern.as_bytes()[0];
        if matches!(ch, b'-' | b'_' | b'.' | b'/' | b':' | b'T' | b'Z') {
            out.push(ch as char);
            pattern = &pattern[1..];
            continue;
        }
        let (field, format) = [
            ("yyyy", "%Y"),
            ("YYYY", "%Y"),
            ("MM", "%m"),
            ("dd", "%d"),
            ("DD", "%d"),
            ("HH", "%H"),
            ("hh", "%H"),
            ("mm", "%M"),
            ("ss", "%S"),
            ("%Y", "%Y"),
            ("%m", "%m"),
            ("%d", "%d"),
            ("%H", "%H"),
            ("%M", "%M"),
            ("%S", "%S"),
            ("Y", "%Y"),
            ("m", "%m"),
            ("d", "%d"),
            ("H", "%H"),
            ("M", "%M"),
            ("S", "%S"),
        ]
        .into_iter()
        .find(|(token, _)| pattern.starts_with(token))
        .ok_or(BAD_TEMPLATE)?;
        out.push_str(&time.format(format).to_string());
        pattern = &pattern[field.len()..];
        has_field = true;
    }
    if !has_field {
        return Err(BAD_TEMPLATE.into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::catchup_url;
    use super::{BAD_RANGE, MAX_URL};

    const START: i64 = 1_704_078_245; // 2024-01-01 03:04:05 UTC
    const END: i64 = START + 5400;
    const NOW: i64 = START + 9000;
    const SOURCE: &str = "https://tv.example/live/a.m3u8?sig=PRIVATE%2Bvalue";

    fn render(template: &str) -> Result<String, String> {
        catchup_url(template, SOURCE, START, END, NOW)
    }

    #[test]
    fn signed_query_survives_append_and_variables_use_epoch_seconds() {
        let expected =
            format!("{SOURCE}&start={START}&end={END}&now={NOW}&length=5400&minutes=90&offset=150");
        for template in [
            "?start={utc}&end={utcend}&now={lutc}&length={duration}&minutes={duration:60}&offset={offset:60}",
            "&start=${start}&end=${end}&now=${timestamp}&length=${duration}&minutes={duration:60}&offset={offset:60}",
            "{url}?start={start}&end={end}&now={now}&length={duration}&minutes={duration:60}&offset={offset:60}",
        ] {
            assert_eq!(render(template).unwrap(), expected);
        }
        let plain = catchup_url("&s={start}", "https://tv.example/one", START, END, NOW).unwrap();
        assert_eq!(plain, format!("https://tv.example/one?s={START}"));
    }

    #[test]
    fn relative_and_absolute_urls_support_explicit_numeric_date_formats() {
        assert_eq!(
            render("../replay/{Y}-{m}-{d}/{H}{M}{S}.ts?offset={offset}").unwrap(),
            "https://tv.example/replay/2024-01-01/030405.ts?offset=9000"
        );
        assert_eq!(
            render("https://archive.example/a?start={utc:YmdHM}&end=${end:Ymd-H-M}").unwrap(),
            "https://archive.example/a?start=202401010304&end=20240101-04-34"
        );
        assert_eq!(
            render("/vod?playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}").unwrap(),
            "https://tv.example/vod?playseek=20240101030405-20240101043405"
        );
        assert_eq!(
            render("vod?day={start:yyyy-MM-dd HH:mm:ss}&now={now:%Y-%m-%dT%H:%M:%SZ}").unwrap(),
            "https://tv.example/live/vod?day=2024-01-01%2003:04:05&now=2024-01-01T05:34:05Z"
        );
    }

    #[test]
    fn invalid_or_overflowing_ranges_are_errors() {
        for (start, end, now) in [
            (4, 4, 5),
            (8, 7, 9),
            (1, 70, 9),
            (100, 120, 100),
            (1, 100_000, 604_802),
            (-1, 1, 2),
            (i64::MIN, i64::MAX, i64::MAX),
            (1, 2, i64::MAX),
        ] {
            assert_eq!(
                catchup_url("?s={start}", SOURCE, start, end, now).unwrap_err(),
                BAD_RANGE
            );
        }
        assert!(catchup_url("?s={utc}", SOURCE, 1, 604_861, 604_801).is_ok());
    }

    #[test]
    fn rejects_untrusted_templates_without_leaking_source_or_substituting_credentials() {
        for template in [
            "",
            "?s=",
            "?s={unknown}",
            "?s={start",
            "?s={{utc}}",
            "?s=}{now}",
            "?s={duration:0}",
            "?s={duration:-1}",
            "?s={offset:1.5}",
            "?s={duration:}",
            "?s={utc:%Q}",
            "?s={utc:%n}",
            "?s={utc:}",
            "?s={utc:坏}",
            "file:///PRIVATE/{utc}",
            "https://u:PRIVATE@tv.example/{utc}",
            "https://evil.example/?url={url}&s={utc}",
            "?s={utc}\r\nAuthorization: PRIVATE",
            "?s={utc}|Cookie=PRIVATE",
            "?s={utc}#fragment",
        ] {
            let err = render(template).unwrap_err();
            assert!(!err.contains("PRIVATE") && !err.contains("tv.example"));
        }
        assert!(render(&format!("?s={{utc}}{}", "x".repeat(MAX_URL))).is_err());
        assert!(render(&format!("?s={}", "{utc}".repeat(1000))).is_err());
    }
}
