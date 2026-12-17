//! `process.run`：在运行时那台机器上跑一个程序，等它结束，交回退出码和输出。
//!
//! 和 `fs.*` 一样不按项目限范围：调用方（插件、手机、配对的机器）本来就可信，能写文件就
//! 能跑程序。程序按那台机器的登录 shell 环境找（`PATH` 等），`env` 叠加在上面。只给一问
//! 一答：可一次性喂一段 `stdin` 随即关闭、不推流式输出，要交互的用终端。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::control::{ControlCall, ControlMethod};

/// 跑一个程序直到退出。程序不存在报 `not_found`；超时整棵进程树被杀掉，`timed_out` 为真。
pub enum ProcessRunCall {}

impl ControlCall for ProcessRunCall {
    type Params = ProcessRunParams;
    type Result = ProcessRunResult;

    const METHOD: ControlMethod = ControlMethod::ProcessRun;
}

/// `process.run` 的默认等待时间。比插件 `call` 默认的 60 秒短，超时的结果才回得到调用方。
pub const PROCESS_RUN_DEFAULT_TIMEOUT_MS: u64 = 30_000;
/// `timeout_ms` 最多这么长，超过报 `invalid_params`。
pub const PROCESS_RUN_MAX_TIMEOUT_MS: u64 = 30 * 60_000;
/// stdout、stderr 各自最多交回这么多字节，多出来的读掉丢弃，`truncated` 为真。
pub const PROCESS_OUTPUT_LIMIT: usize = 8 * 1024 * 1024;
/// 一次性喂给子进程 stdin 的上限，超过报 `invalid_params`。
pub const PROCESS_STDIN_LIMIT: usize = 1024 * 1024;

/// 启动交互式子进程（`process.start`），配合 `process.events` / `process.stdin` / `process.kill`
/// 进行有来有回的命令行交互；客户端超时不来取事件会自动清理。
pub enum ProcessStartCall {}

impl ControlCall for ProcessStartCall {
    type Params = ProcessStartParams;
    type Result = ProcessStartResult;

    const METHOD: ControlMethod = ControlMethod::ProcessStart;
}

/// 长等待并取出交互式子进程的增量输出与退出状态。
pub enum ProcessEventsCall {}

impl ControlCall for ProcessEventsCall {
    type Params = ProcessEventsParams;
    type Result = ProcessEventsResult;

    const METHOD: ControlMethod = ControlMethod::ProcessEvents;
}

/// 向交互式子进程的 stdin 写入一段文本，可选随后关闭 stdin。
pub enum ProcessStdinCall {}

impl ControlCall for ProcessStdinCall {
    type Params = ProcessStdinParams;
    type Result = ProcessStdinResult;

    const METHOD: ControlMethod = ControlMethod::ProcessStdin;
}

/// 终止交互式子进程树并清理会话。
pub enum ProcessKillCall {}

impl ControlCall for ProcessKillCall {
    type Params = ProcessKillParams;
    type Result = ProcessKillResult;

    const METHOD: ControlMethod = ControlMethod::ProcessKill;
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessStartParams {
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessStartResult {
    pub session_id: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessEventsParams {
    pub session_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProcessStream {
    Stdout,
    Stderr,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessOutputChunk {
    pub stream: ProcessStream,
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessEventsResult {
    #[serde(default)]
    pub chunks: Vec<ProcessOutputChunk>,
    pub exited: bool,
    pub code: Option<i32>,
    pub timed_out: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessStdinParams {
    pub session_id: String,
    pub data: String,
    #[serde(default)]
    pub close: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessStdinResult {}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessKillParams {
    pub session_id: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessKillResult {}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessRunParams {
    /// 程序：绝对路径，或在登录 shell 的 `PATH` 里找的名字。
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// 工作目录，绝对路径。不给是运行时自己的工作目录。
    #[serde(default)]
    pub cwd: Option<String>,
    /// 叠加在登录 shell 环境上的变量。
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// 一次性写入子进程 stdin 并立即关闭（避免敏感参数暴露在命令行参数里）。
    #[serde(default)]
    pub stdin: Option<String>,
    /// 最多等多少毫秒，不给是 [`PROCESS_RUN_DEFAULT_TIMEOUT_MS`]。
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessRunResult {
    /// 退出码。被信号结束（含超时被杀）时没有。
    pub code: Option<i32>,
    /// 按 UTF-8 解码，不合法的字节换成 U+FFFD。
    pub stdout: String,
    pub stderr: String,
    /// 到时间还没结束，已经被杀掉。
    pub timed_out: bool,
    /// stdout 或 stderr 超过 [`PROCESS_OUTPUT_LIMIT`]，只交回了前面一段。
    pub truncated: bool,
}
