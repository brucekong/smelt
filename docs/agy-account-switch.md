# agy（Antigravity）多账号切换的感知与跟随

需求梳理 + 方案。结论先说：**同一个 agy 安装下，"切账号" = 重写钥匙串里的那一份 OAuth 凭据，
已在跑的东西都不会自己跟上**——smelt 侧有两个洞：会话进程（`agy acp`）只在启动时读一次凭据，
侧栏额度的后台刷新永远复用内存里缓存的 token。要补的是「读得到当前账号 + 会话能一键重启到新账号
+ 额度跟着账号走」。

## 用户场景与结论

- 用户在 agy TUI 里重新登录（浏览器 OAuth）来换 Google 账号，换完希望：
  - 当前 smelt 对话**能一键切到最新的账号**继续，且上下文不丢；
  - 侧栏额度**及时变成新账号的数字**，并能一眼看出是哪个号。
- 已确认的取舍：
  - 检测到账号变化**只提示，不自动重启**（不打断正在跑的轮次）；
  - 换号按钮作用在**当前对话**；
  - 额度行显示 `Antigravity · 邮箱前缀`，悬停看完整邮箱。

## 现状（代码事实）

| 环节 | 现状 | 问题 |
| --- | --- | --- |
| 会话凭据 | 每个 agy 对话一个 `agy acp` 子进程，启动时从钥匙串（`svce=gemini`, `acct=antigravity`）读一次凭据，进程内一直用 | 外部换号对已开会话完全不可见 |
| 换号入口 | 只有「强制重启」（`plugins/conversation/index.tsx` 的 `onForceRestart` / 结束态 `restartOrReconnect` → `acpRestart` → `DaemonOperation::AcpRestart` → `smeltd/src/acp_host.rs::restart_acp_session_from_client`） | 语义是"卡住了救我"，不提示账号，也没把"换号"当用途 |
| 重启语义 | `relaunch_recorded_acp_runtime` 用 resume id 重新拉起（`agy --conversation`），上下文保留 | 复用即可，成本很低 |
| 额度取数 | `smelt-core/src/antigravity_quota.rs` 只从钥匙串 payload 取 `access_token` | payload 里的 `id_token_email` 被丢掉，没有账号身份 |
| 额度刷新 | `plugins/quota/model.js` 5 分钟一轮；`smelt-core/src/quota_credentials.rs` 里 `CredentialAccess::Background` 命中缓存直接返回旧 token，**钥匙串被写过也不重读**；只有 `UserInitiated`（用户点某一家额度）才重读 | 旧 token 没过期就不会 401 → 侧栏可以一直显示上一个账号的数字 |
| 额度展示 | `ProviderQuota` 只有窗口百分比 | 切了号也看不出是哪个号在算 |

已有可用素材（不需要碰钥匙串）：

- `~/.gemini/antigravity-cli/antigravity-oauth-token`：`id_token_email` + `token.access_token/expiry`，
  agy 写回钥匙串时同时写这个文件（mtime 跟着变）；
- `quota_credentials::keychain_changed_at()`：登录钥匙串文件 mtime；
- `agy usage --json`：按当前账号直查额度，不走钥匙串（约 6.5s，只适合兜底）。

**注意**：agy 定期刷新 access token 也会重写这两个文件，所以 **mtime 变化 ≠ 换号，必须比 `id_token_email`**。

## 方案

### 1. 账号身份读取（新增 `crates/smelt-core/src/agy_account.rs`）

```rust
pub struct AgyAccount { pub email: String, pub source: AccountSource }
pub fn current_agy_account() -> Option<AgyAccount>;
```

- 优先读 `antigravity-oauth-token` 的 `id_token_email`（无弹窗、快）；
- 文件不可用时兜底：`agy usage --json` 的账号字段，最后才是钥匙串（可能弹窗，只在用户主动操作路径上）；
- 只在内存里留 email，不写库、不进日志。

### 2. 会话记住"启动时用的账号"

- `AcpSession` 启动/重启成功时抓一次 `current_agy_account()`，存进会话元数据（`launch_account_email`），
  随会话快照下发；
- 按钮状态按它算，不按历史消息算。

### 3. 一键换号（当前对话）

- 新操作 `agy_account.switch { session_id }`：
  - 读当前账号，和 `launch_account_email` 比；
  - 不同 → 走 `restart_acp_session_from_client`（复用现有重启 + resume），成功后更新 `launch_account_email`；
  - 相同 → 返回 `no_change`，**不重启进程**；
- UI：输入框工具条（和模型/权限/重启一组）加按钮，三种态：
  - 正常：`st…331`（当前账号），悬停显示完整邮箱 + "点此切到最新登录的账号"；
  - 有差异：高亮 `st…331 → xy…88`，标题"切到 xxx"；
  - 切换中：转圈禁用。

### 4. 账号变化感知（只提示）

- 轻量 watcher：`antigravity-oauth-token` 的 mtime 变了就解析 email 比一次（每 15–30s，或跟额度 5 分钟一轮一起做）；
- 变化时给该机器上所有 agy 会话推一条状态，会话里显示提示条：
  「agy 账号已切换为 xy…88，[用新账号继续]」——点按钮才重启，不自动打断。

### 5. 侧栏额度跟随账号

- `fetch_antigravity_quota` 返回里带 `account_email`；`quota_cache` 落盘时一并存；
- 后台刷新时若 `current_agy_account().email != 缓存里的 account_email` → 走 `UserInitiated` 那条路径重读凭据 + 重查（一次性，不引入每轮钥匙串访问）；
- 侧栏额度行显示 `Antigravity · st…331`，悬停完整邮箱；设置页给明确的"重新读取凭据"入口（现在藏在点 chip 这个隐含操作里）。

## 边界情况

- **同邮箱重新登录**（token 变了）：不重启进程，也不提示；
- **换号时正在跑一轮**：不自动重启，提示条等用户点；
- **多会话**：当前需求只切当前对话，其余会话各自显示提示条（后续可加"全部切换"）；
- **aget 未安装/未登录**：按钮置灰，不读钥匙串；
- **钥匙串弹窗**：后台路径只读文件，读钥匙串只发生在用户点按钮/手动刷新时。

## 验收标准

1. TUI 换号后 ≤30s，已开的 agy 会话出现提示条并写明新号邮箱；
2. 点"切换"后该会话 ≤3s 用新号继续，历史与上下文不丢，工具条显示新号；
3. 同一时间窗内侧栏 antigravity 额度变成新号数字，并显示新号邮箱前缀；
4. 未换号时点按钮**不**重启进程（PID、启动时间不变）；
5. agy 自己刷新 token（邮箱不变）不触发任何提示或重启。

## 待办拆分（估算）

- `agy_account.rs` + 单测（读文件 / 兜底 / 无凭据）：小；
- 会话元数据 + 快照字段 + `agy_account.switch` 协议：中（协议改动要走 `smelt-runtime-client/src/protocol`）；
- 输入框按钮 + 提示条 + i18n：中；
- 额度侧 email 透传 + 变化触发重读 + 侧栏展示：中；
- watcher 与去抖：小。
