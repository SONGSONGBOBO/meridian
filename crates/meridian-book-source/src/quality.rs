//! Reject unusable responses before they can be presented or persisted.
//! A failed page cancels the chapter, including any preceding partial pages.
use crate::{err, Result};

pub fn check_text(text: &str) -> Result<()> {
    let text = text.trim();
    if text.is_empty() {
        return err("正文规则未匹配，请检查网页或更新书源");
    }
    if text.len() < 1800 {
        let hints = [
            "请登录后阅读",
            "登录后查看完整章节",
            "请先登录后继续阅读",
            "购买本章后继续阅读",
            "本章为付费章节",
            "会员登录后，可在网页畅读全文",
            "请完成安全验证",
            "请完成验证码",
            "访问过于频繁",
            "Just a moment...",
            "Verify you are human",
            "Enable JavaScript and cookies to continue",
        ];
        if hints.iter().any(|s| text.contains(s)) {
            return err("原站要求验证或订阅，未保存此章");
        }
    }
    // Only statistics, never try to decode a site's custom fonts.
    let mut count = 0;
    let mut private = 0;
    let mut invalid = 0;
    let mut unusual = 0;
    let mut common = 0;
    for c in text.chars().take(8192) {
        if c.is_whitespace() {
            continue;
        }
        count += 1;
        match c {
            '\u{e000}'..='\u{f8ff}' | '\u{f0000}'..='\u{ffffd}' | '\u{100000}'..='\u{10fffd}' => {
                private += 1
            }
            '\u{fffd}' | '\0' => invalid += 1,
            '\u{20000}'..='\u{323af}' => unusual += 1,
            '的' | '一' | '是' | '之' | '了' | '不' | '在' | '有' | '他' | '人' | '我' | '也'
            | '和' | '这' | '说' => common += 1,
            _ => {}
        }
    }
    if (private >= 4 && private * 10 >= count)
        || (invalid >= 3 && invalid * 16 >= count)
        || (unusual >= 100 && unusual * 2 > count && common == 0)
    {
        return err("正文含大量无法正常显示的字符，请更换可读版本");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_interstitials_and_custom_font_placeholders() {
        for invalid in [
            "",
            " \n",
            "请登录后阅读",
            "Just a moment...",
            "\u{fffd}\u{fffd}\u{fffd}",
            "第一章\u{ef00}\u{ec03}\u{ed01}\u{ed23}",
        ] {
            assert!(check_text(invalid).is_err(), "{invalid:?}");
        }
        assert!(check_text(&"\u{20000}".repeat(300)).is_err());
        for good in [
            "序",
            "完",
            "讲到登录后，他停了一下。",
            "今日は良い天気。",
            "A small title.",
            "罕用字\u{20000}有时会出现。",
        ] {
            assert!(check_text(good).is_ok());
        }
    }
}
