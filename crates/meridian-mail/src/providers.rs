use serde::{Deserialize, Serialize};

use crate::Result;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Auth {
    Password,
    AppPassword,
}

use Auth::{AppPassword, Password};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: &'static str,
    pub label: &'static str,
    pub domains: &'static [&'static str],
    pub imap: &'static str,
    pub smtp: &'static str,
    pub modes: &'static [Auth],
    pub credential: &'static str,
    pub hint: &'static str,
    pub help: Option<&'static str>,
    pub validity_days: Option<u32>,
    pub identify: bool,
}

const NETEASE_HINT: &str =
    "网页版进入设置 → POP3/SMTP/IMAP，开启 IMAP/SMTP，完成验证并新增客户端授权码。";
const NETEASE_HELP: &str = "https://help.mail.126.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac2a5feb28b66796d3b";
const SINA_HINT: &str =
    "在网页版设置中开启 IMAP/SMTP，完成手机验证后生成授权码。重置后旧码会失效。";

// The same directory drives both the form and the actual TLS connection.
// An empty domain list means explicit selection for company-owned domains.
macro_rules! provider {
    (@modes "aliyun") => { &[Password] };
    (@modes "189") => { &[Password, AppPassword] };
    (@modes "exmail") => { &[AppPassword, Password] };
    (@modes "ali-enterprise") => { &[AppPassword, Password] };
    (@modes "netease-enterprise") => { &[AppPassword, Password] };
    (@modes $other:literal) => { &[AppPassword] };
    ($id:tt, $label:literal, $domains:expr, $host:literal, $credential:literal,
     $hint:expr, $help:expr, $identify:literal, $days:expr) => {
        Provider {
            id: $id,
            modes: provider!(@modes $id),
            label: $label,
            domains: $domains,
            imap: concat!("imap.", $host),
            smtp: concat!("smtp.", $host),
            credential: $credential,
            hint: $hint,
            help: Some($help),
            identify: $identify,
            validity_days: $days,
        }
    };
}

pub static PROVIDERS: &[Provider] = &[
    provider!("qq", "QQ 邮箱", &["qq.com", "foxmail.com", "vip.qq.com"], "qq.com", "客户端授权码",
        "在 QQ 邮箱网页版打开设置 → 账号与安全 → 安全设置，开启 IMAP/SMTP，验证身份后生成 16 位授权码。修改 QQ 密码后需重新生成。",
        "https://help.mail.qq.com/detail/106/985", false, None),
    provider!("wechat", "微信邮箱（QQ 邮箱托管）", &[], "qq.com", "客户端授权码",
        "仅适用于网页版明确显示 QQ 邮箱收发服务器的微信邮箱。进入设置 → 账号与安全 → 安全设置，开启协议并用绑定的微信扫码生成授权码。",
        "https://help.mail.qq.com/detail/106/985", false, None),
    provider!("189", "中国电信 189", &["189.cn"], "189.cn", "客户端专用密码",
        "在 189 邮箱网页版开启 IMAP/SMTP。若安全设置要求客户端专用密码，请先生成并选择专用密码，否则可使用邮箱登录密码。",
        "https://mail.189.cn/", false, None),
    provider!("ali-enterprise", "阿里企业邮箱", &[], "qiye.aliyun.com", "三方客户端安全密码",
        "请管理员允许第三方客户端并开通 IMAP/SMTP。网页端设置 → 账户与安全 → 账户安全，生成三方客户端安全密码。未启用且企业允许时可用邮箱密码。",
        "https://help.aliyun.com/zh/document_detail/444269.html", false, None),
    provider!("aliyun", "阿里云个人邮箱", &["aliyun.com"], "aliyun.com", "邮箱登录密码",
        "仅用于阿里云免费个人邮箱。请确认允许第三方客户端收发，企业域名请选择阿里企业邮箱。",
        "https://help.aliyun.com/zh/document_detail/465545.html", false, None),
    provider!("163", "网易 163", &["163.com"], "163.com", "客户端授权码",
        NETEASE_HINT, NETEASE_HELP, true, None),
    provider!("126", "网易 126", &["126.com"], "126.com", "客户端授权码",
        NETEASE_HINT, NETEASE_HELP, true, None),
    provider!("yeah", "网易 Yeah", &["yeah.net"], "yeah.net", "客户端授权码",
        NETEASE_HINT, NETEASE_HELP, true, None),
    provider!("exmail", "腾讯企业邮箱", &[], "exmail.qq.com", "客户端专用密码",
        "开启 IMAP/SMTP，在网页版设置 → 邮箱绑定中生成客户端专用密码。未开启安全登录且企业允许时可用邮箱密码。",
        "https://hiflow.tencent.com/document/applications/tencent-exmail/", false, None),
    provider!("netease-enterprise", "网易企业邮箱", &[], "qiye.163.com", "客户端授权密码",
        "在企业邮箱网页版打开客户端设置，开启 IMAP/SMTP 和客户端授权密码。若企业分配了专用服务器，请选择自定义。",
        "https://consumer.huawei.com/cn/support/content/zh-cn16081272/", true, None),
    provider!("feishu", "飞书邮箱", &[], "feishu.cn", "第三方客户端专用密码",
        "请管理员开启第三方邮箱客户端登录权限，再到飞书桌面端邮箱设置中生成专用密码。",
        "https://www.feishu.cn/hc/zh-CN/articles/902478147400-在第三方邮箱客户端登录飞书邮箱", false, None),
    provider!("139", "中国移动 139", &["139.com"], "139.com", "客户端授权码",
        "在账号与安全 → 邮箱协议设置开启 IMAP/SMTP，完成短信验证并获取授权码。新码有效期为 90 天，请以官网显示日期为准。",
        "https://help.mail.10086.cn/statichtml/22/Content/1234606.html", false, Some(90)),
    provider!("sina", "新浪邮箱 · sina.com", &["sina.com"], "sina.com", "客户端授权码",
        SINA_HINT, "https://help.sina.com.cn/comquestiondetail/view/1566/", false, None),
    provider!("sina-cn", "新浪邮箱 · sina.cn", &["sina.cn"], "sina.cn", "客户端授权码",
        SINA_HINT, "https://help.sina.com.cn/comquestiondetail/view/1566/", false, None),
    provider!("sina-vip", "新浪 VIP · vip.sina.com", &["vip.sina.com"], "vip.sina.com", "客户端授权码",
        SINA_HINT, "https://help.sina.com.cn/comquestiondetail/view/160/", false, None),
    provider!("sina-vip-cn", "新浪 VIP · vip.sina.cn", &["vip.sina.cn"], "vip.sina.cn", "客户端授权码",
        SINA_HINT, "https://help.sina.com.cn/comquestiondetail/view/160/", false, None),
    Provider {
        modes: &[AppPassword, Password],
        id: "custom", label: "自定义服务器", domains: &[], imap: "", smtp: "",
        credential: "客户端专用密码", hint: "仅支持加密连接。请向邮箱管理员核实两个服务器域名，同一份凭据将发送到这两台服务器。",
        help: None, identify: false, validity_days: None,
    },
];

pub fn provider(id: &str) -> Result<&'static Provider> {
    PROVIDERS
        .iter()
        .find(|p| p.id == id)
        .ok_or("请选择邮箱服务商")
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    pub address: String,
    pub provider: String,
    pub imap: String,
    pub smtp: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<Auth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom: Option<Custom>,
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Custom {
    pub imap_port: u16,
    pub smtp_port: u16,
    pub imap_starttls: bool,
    pub smtp_starttls: bool,
    pub username: String,
}

fn valid_host(name: &str) -> bool {
    name.len() <= 253
        && name.contains('.')
        && name.bytes().any(|b| b.is_ascii_alphabetic())
        && name.split('.').all(|part| {
            (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

pub(crate) fn valid_address(input: &str) -> bool {
    input.len() <= 254
        && input.is_ascii()
        && !input
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
        && input.parse::<lettre::Address>().is_ok()
        && input
            .rsplit_once('@')
            .is_some_and(|(_, host)| valid_host(host))
}

impl Identity {
    pub(crate) fn bound(&self) -> Self {
        // Auth labels do not change protocol endpoints. Preserve the v1 credential key.
        Self {
            auth: None,
            ..self.clone()
        }
    }
    pub(crate) fn username(&self) -> &str {
        self.custom
            .as_ref()
            .map(|c| c.username.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.address)
    }
    pub(crate) fn checked(mut self) -> Result<Self> {
        self.address = self.address.trim().to_owned();
        self.imap.make_ascii_lowercase();
        self.smtp.make_ascii_lowercase();
        if !valid_address(&self.address) {
            return Err("请填写完整的邮箱地址");
        }
        let p = provider(&self.provider)?;
        if self.auth.is_some_and(|a| !p.modes.contains(&a)) {
            return Err("此服务商不支持所选认证方式");
        }
        if let Some(c) = &self.custom {
            if p.id != "custom"
                || c.imap_port == 0
                || c.smtp_port == 0
                || c.username.len() > 254
                || c.username.chars().any(char::is_control)
            {
                return Err("自定义服务器设置无效");
            }
        }
        let (_, domain) = self.address.rsplit_once('@').unwrap();
        if p.id != "custom" {
            if !p.domains.is_empty() && !p.domains.iter().any(|d| domain.eq_ignore_ascii_case(d)) {
                return Err("邮箱地址与所选服务商不匹配");
            }
            if self.imap != p.imap || self.smtp != p.smtp {
                return Err("服务器地址与所选服务商不匹配");
            }
        }
        if !valid_host(&self.imap) || !valid_host(&self.smtp) {
            return Err("请填写完整服务器域名，不含协议、端口或路径");
        }
        Ok(self)
    }

    pub(crate) fn identify(&self) -> bool {
        provider(&self.provider).is_ok_and(|p| p.identify)
            || matches!(
                self.imap.as_str(),
                "imap.163.com" | "imap.126.com" | "imap.yeah.net" | "imap.qiye.163.com"
            )
    }
}
