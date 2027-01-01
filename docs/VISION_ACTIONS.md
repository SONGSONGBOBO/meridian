# Meridian Vision 动作规则、Pico 2 与 Jev（G 范围）

本文档说明 `apps/web/src/modules/vision/actions/` 与
`crates/meridian-server/src/vision/jev.rs` 的安全边界、数据结构、协议和测试方式。
实现只面向本机、用户拥有或获授权的离线游戏与测试素材；不操作真实设备或真实游戏，
不提供验证码、安全挑战、登录绕过，也不自动执行任何键鼠动作。

## 1. 规则与离线决策

规则按项目独立保存在浏览器本机存储中：

- 存储键：`meridian.vision.actions.v1:<encodeURIComponent(projectId)>`
- 存储内容：仅规则配置（名称、类别编号、可选文字条件、阈值、去抖帧数、优先级、
  冷却、有效期和受限动作白名单）。不保存证据日志、图片、OCR 识别结果或令牌。
- 每个项目最多 64 条规则；损坏或越界数据在加载时丢弃，不执行未知动作。
- 证据日志仅存在于当前页面内存，最多 60 条，界面倒序显示最近 30 条。
  日志只记录状态、规则名称、类别名称、数值置信度、是否满足文字条件与处置结果；
  永不记录 OCR 原文、图片、令牌或 Jev 请求/响应正文。

### 规则字段

| 字段 | 含义 |
| --- | --- |
| `classIds` | 同时满足的类别编号非空集合（AND 关系），支持角色、技能图标、场景及自定义类别 |
| `textContains` | 可选本地 OCR 包含匹配；与所有类别条件同时满足（AND），大小写不敏感并做 NFKC 规范化 |
| `confidenceThreshold` | 0–1；每个必需类别至少一个检测框及可选文字都需达到该门槛 |
| `consecutiveFrames` | 1–120；同一观测连续命中达到帧数后才生成建议 |
| `priority` | 0–1000；数值越大越优先 |
| `cooldownMs` | 0–3,600,000；人工确认发送后，该规则在冷却期内不再生成建议 |
| `expiresAt` | `null` 或毫秒时间戳；到期后不再匹配 |
| `action` | 仅允许受限单键轻触或当前指针位置单次鼠标点击 |

多规则同时满足时按以下稳定顺序选择：优先级降序、匹配置信度降序、创建时间升序、
规则编号升序。未达到连续帧的规则返回 `debouncing`，冷却中的规则返回 `cooldown`，
过期规则返回 `expired`。

验证/登录/安全挑战通过以下任一信号触发 `blocked`，优先级高于规则匹配：

1. 观测 `blocked=true`（由识别端点再次校验）；
2. 检测到安全类别（默认 `verification_required`，以及验证、验证码、登录、人机验证等类别名）；
3. 本地 OCR 命中验证码、安全验证、人机验证、登录、2FA、验证人类等挑战短语。

触发后规则暂停、串口断开、待确认动作清除、Jev 请求中止且禁用，界面明确提示人工接管。
安全类别不能被绑定为动作条件。

### 受限动作白名单

- 键盘：`W/A/S/D/Q/E/R/F/1–6/空格` 的单个非修饰键轻触，时长 30–200 ms；
- 鼠标：`left/right/middle` 在当前指针位置单次点击，时长 30–200 ms。

明确拒绝：组合键、修饰键单独发送、任意键名、脚本/命令、文本注入、滚轮/拖拽、
屏幕坐标控制、系统快捷键、全局扫描或后台自动发送。

## 2. 前端界面与交互安全

入口：`apps/web/src/modules/vision/actions/ActionPanel.tsx`（named export `ActionPanel`），
props 为：

```ts
{
  project: Project;
  observation: Observation | null;
  frameId: number;
  jevConfigured: boolean;
  live: boolean;
  onStop: () => void;
}
```

### 用户流程

1. 在“规则列表”新建或编辑规则，选择多个类别、可选文字条件与参数，保存到当前项目。
2. “模拟当前识别帧（不发送）”用全新状态按规则最大连续帧数重复计算，只做离线预览，
   不影响实时计数，也不连接设备。
3. 识别面板传入新观测时，`frameId` 必须递增且不可复用；重复或回退的帧号会被忽略。
4. 实时画面中先让规则连续命中并达到置信门槛，界面显示唯一建议。
5. 在活动共享会话中点击“授权连接 Pico 2”，浏览器 Web Serial 弹出明确选择框；
   连接后必须等待设备以 `WELCOME` 声明受限能力。
6. 对当前建议点击“审阅并准备单次确认”，再在限时确认卡片中点击“确认发送 1 次”。
   确认卡片默认 6 秒过期；每次动作生成新的 1 秒有效一次性令牌，不排队、不重试。
7. 发送后从点击时刻开始进入规则冷却；任何新帧、新规则或状态变化都可能使待确认失效。

### 禁止发送条件

以下任一条件成立时，不生成确认、不清空状态为“已武装”，并禁止发送：

- `live=false`（静态图片/视频回放只允许规则和协议预览）；
- 页面隐藏、组件卸载或切换项目/识别源/模型；
- 启用目标检测和 OCR 时，同帧文字尚未完成核对。新一轮文字核对开始时会取消之前的确认和待返回的 Jev 建议。只有完整配对的帧才参与规则累计。场景切换确认后旧配对即失效。技能状态栏是独立采样的展示统计，规则不使用历史技能摘要代替同一帧的检测框。
- 观测缺失，或从采帧开始已经超过 2 秒。采集、传输、模型加载和推理都计入这一期限。相邻帧间隔超过 2 秒时，连续命中从头累计。
- `observation.blocked=true` 或本地检测到验证/登录/挑战状态；
- 规则暂停、急停锁定、规则冷却中；
- 未完成 Pico 2 握手、设备未声明对应能力；
- 没有后续明确的单次确认，或确认已过期、建议已变化。

“急停并停止捕获”会同时：设置急停锁存、暂停规则、清除确认、中止 Jev 请求、
断开并解除串口、记录脱敏证据并调用 `onStop`。解除急停后仍保持暂停，
必须重新继续规则、重新连接并再次确认。

### Pico 2 目标机警示

Pico 2 发出的键鼠会作用于它连接的目标机。界面明确提示：

> 只将设备连接到已获授权的独立目标电脑；不要在同一台当前操作的电脑上确认，
> 避免误触当前窗口。

Meridian 浏览器层不发送 OS 级 HID、不调用系统键鼠 API，只通过受限串口协议把
单次动作交给 Pico 2 固件；真实固件和目标游戏不在本实现的自动化测试范围内。

## 3. Pico 2 可回放串口协议

协议实现按职责拆分：

- `protocol.ts`：动作白名单、二进制帧、CRC32、流式分帧与载荷校验；
- `transport.ts`：`SerialChannel`、Web Serial 适配、内存 Mock 设备；
- `session.ts`：握手、单次动作、ACK/NACK、超时、解除武装与协议回放；
- `serial.ts`：统一导出兼容入口。

### 帧格式（v1）

所有整数为大端序（Big Endian）：

| 偏移 | 长度 | 字段 |
| --- | --- | --- |
| 0 | 4 | 魔数 `MRV1`（`4d 52 56 31`） |
| 4 | 1 | 协议版本 `0x01` |
| 5 | 1 | 帧类型 |
| 6 | 2 | 帧序号 `u16` |
| 8 | 2 | JSON 载荷长度 `u16`（最大 1024 字节） |
| 10 | N | UTF-8 JSON 对象载荷 |
| 10+N | 4 | CRC32（IEEE，覆盖偏移 4..10+N） |

帧类型：

| 值 | 类型 | 方向 | 说明 |
| --- | --- | --- | --- |
| `0x01` | `hello` | 主机 → Pico | 协议版本、会话 ID、32 位十六进制随机数、能力列表 |
| `0x02` | `welcome` | Pico → 主机 | 回显会话/随机数、设备/固件 ID、能力列表 |
| `0x10` | `action` | 主机 → Pico | 单个受限动作、序号、一次性令牌、签发/过期时间 |
| `0x11` | `ack` | Pico → 主机 | 序号与令牌匹配的动作已接受 |
| `0x12` | `nack` | Pico → 主机 | 拒绝及原因（如 `expired`、`replayed_token`、`sequence_error`） |

`action` 载荷示例：

```json
{
  "protocol": 1,
  "session": "a1b2c3d4e5f60718",
  "seq": 1,
  "token": "0123456789abcdef0123456789abcdef",
  "issuedAt": 1790000000000,
  "notAfter": 1790000001000,
  "action": { "kind": "keyTap", "key": "KeyW", "holdMs": 60 }
}
```

约束：

- 动作只允许 `keyTap` 或 `mouseClick`，不接受任意载荷、脚本、数组按键或额外字段。
- 握手必须同时匹配会话与随机数，且设备能力非空；默认要求 `keyTap` / `mouseClick`。
- 动作序号严格递增；同一令牌不可重用；`notAfter - issuedAt <= 2000 ms`，
  主机实际使用 `ACTION_TTL_MS = 1000 ms`；过期、乱序、重放均 NACK。
- 握手超时 1500 ms，ACK 超时 1200 ms；超时或 NACK 后连接解除武装，不重发、不重排队。
- 急停、页面隐藏、离开活动会话、验证状态、切换项目或卸载会解锁待处理 Promise
  并关闭通道；迟到 ACK 被忽略，不会更新状态或重新启用发送。
- 浏览器不支持 Web Serial 时显示明确原因，仍可运行内存协议模拟；
  不会请求权限、扫描端口或自动连接设备。

### 内存模拟与协议回放

`MockPicoChannel` 和 `simulateProtocolSession` 不访问 `navigator.serial`、不产生 HID。
“运行协议模拟（Mock）”展示固定步骤 `HELLO → WELCOME → ACTION → ACK/NACK`、
每帧序号、摘要及十六进制字节，可用于固件联调前的可回放对照。

## 4. Jev 1.16 决策建议

### 固定服务配置

- 模型：`jev-1.16`
- 固定端点：`POST https://opencode.ai/inference/systemone/v1/systemone`
- 鉴权：`Authorization: Bearer <token>`
- 密钥读取顺序：`MERIDIAN_OPENCODE_API_KEY`，其次 `OPENCODE_API_KEY`
- 禁止自定义端点；不提供代理/透传字段。
- Rust `reqwest` 显式使用 `redirect::Policy::none()`，不跟随任何重定向；
  连接超时 5 秒、整体超时 12 秒，响应体上限 64 KiB，不自动重试。

后端只接受以下顶层字段（`deny_unknown_fields`）：

```json
{
  "facts": ["schema=meridian.vision.jev.v1", "mode=live"],
  "candidates": [{ "id": "rule_id", "label": "规则名称" }],
  "consent": true
}
```

`consent` 必须为 `true`，每次前端请求都由用户在界面上明确点击“同意并发送 1 次”。
后端将 `facts` 放入结构化 JSON 字符串作为 `state`：

```json
{"schema":"meridian.vision.jev.v1","facts":["..."]}
```

请求向 OpenCode 提交 System One `choice` 问题：

```json
{
  "model": "jev-1.16",
  "state": "{\"schema\":\"meridian.vision.jev.v1\",\"facts\":[\"mode=live\"]}",
  "questions": {
    "action": {
      "type": "choice",
      "instructions": "仅作为本机游戏测试的动作建议……",
      "criteria": {
        "rule_id": "规则名称",
        "abstain": "信息不足、证据冲突……选择 abstain"
      }
    }
  }
}
```

### 输入防护与隐私

- 前后端均只接受 `key=value` 非敏感结构化事实；键限定 ASCII 小写、数字、点/下划线，
  值限定短 ASCII 词法（布尔、数值、编号、枚举、比例/动作签名），拒绝空白、控制字符、
  CJK 自由文本、超长值与可疑图像/令牌/日志键。
- 不使用自定义端点；服务端在建请求前拒绝多余顶层字段。
- 永不发送：原图、帧数据、OCR 原文、验证码/挑战图文、访问令牌、服务日志、证据日志、
  URL 或任意自定义模板。
- 候选项最多 4 个规则候选（可附带 1 个 `abstain`，前后端上限一致），始终注入规范 `abstain`；
  调用方伪造的 `abstain` 标签会被丢弃。响应中的 `choice` 必须属于本次候选或 `abstain`，
  否则直接拒绝，不猜测、不映射。
- 响应仅读取 `answers.action.choice` 与 `answers.action.confidence`；
  `type` 若存在必须为 `choice`，置信度必须为 0–1 有限数值。
- 前后端限频独立实施：后端最短间隔 2 秒、每分钟最多 10 次；
  前端默认最短间隔 5 秒、每分钟最多 6 次。失败不自动重试。

### 默认关闭与无密钥预览

- 界面开关默认关闭；启用后也不会在观测变化时自动请求，必须点击一次“同意并发送 1 次”。
- `jevConfigured=false` 时不发网络请求，可使用“无密钥模拟预览”，界面明确提示设置上述环境变量。
- 静态图片/回放、观测缺失或过期、暂停、急停、人工接管、页面隐藏时不可请求；
  请求中遇到这些状态会立刻 `AbortController.abort()`，迟到响应被忽略。
- Jev 返回只显示为建议与置信度；不会自动生成确认、不会调用串口，也不会改变规则状态。
  用户若希望执行动作，仍要走“审阅并准备单次确认 → 确认发送 1 次”的独立路径。

## 5. 测试与本地验证

已提供且不访问真实 API/设备/游戏：

- `node --test apps/web/tests/vision-actions.test.mjs`
  - 规则校验、项目隔离存储、AND/文字条件/置信门槛、去抖、优先级、冷却、过期、
    暂停/急停、验证/登录/挑战暂停与证据脱敏；
  - 发送门禁、帧 CRC/流式编解码、动作白名单、Mock 握手/ACK/重放/过期/超时无重试、
    解除武装后迟到 ACK 忽略；
  - Jev facts 与后端 48 条上限一致、候选+abstain、响应白名单、限频与模拟预览；
    界面源码存在目标机警示与人工确认/默认关闭文案。
- `cargo test -p meridian-server --features vision vision::jev`
  - `consent` 与未知字段、事实白名单、候选/abstain、固定 `jev-1.16` choice 请求结构；
  - 响应解析与白名单/置信度/大小限制、密钥优先级、前后端限频；
  - 本地回环 HTTP 测试验证 Bearer、JSON 请求体、禁重定向且目标地址未被访问。

未执行的验证：真实 Pico 2 固件、Web Serial 硬件、任何真实游戏、OpenCode 真实 API、
实操键鼠输出。上述验收由主控在授权设备的独立目标机上另行安排。
