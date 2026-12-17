//! `process.run`：在这台机器上跑一个程序直到退出，交回退出码和输出。线上形状见
//! `smelt_runtime_client::protocol::process`。
//!
//! 程序和它拉起的子进程放在一棵进程树里（Unix 进程组、Windows Job），超时整棵杀掉。
//! 环境按登录 shell 铺（从 Finder 启动的运行时 `PATH` 只有系统目录，`node`、`git` 的
//! 钩子都找不到），调用方给的变量叠在上面。

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::io::{self, Read, Write};
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, OnceLock, mpsc::{self, RecvTimeoutError}};
use std::thread;
use std::time::{Duration, Instant};

use smelt_runtime_client::protocol::process::{
    PROCESS_OUTPUT_LIMIT, PROCESS_RUN_DEFAULT_TIMEOUT_MS, PROCESS_RUN_MAX_TIMEOUT_MS,
    PROCESS_STDIN_LIMIT, ProcessEventsParams, ProcessEventsResult, ProcessKillParams,
    ProcessKillResult, ProcessOutputChunk, ProcessRunParams, ProcessRunResult, ProcessStartParams,
    ProcessStartResult, ProcessStdinParams, ProcessStdinResult, ProcessStream,
};
use smelt_sys::process::ProcessTree;

/// 程序退出后，留着输出管道的后代进程被杀掉，再等管道关上最多这么久。
const DRAIN_AFTER_KILL: Duration = Duration::from_secs(2);
/// 交互式会话 `process.start` 的默认超时（5 分钟）。
const INTERACTIVE_DEFAULT_TIMEOUT_MS: u64 = 5 * 60_000;
/// `process.events` 长等待上限（短于插件 `call` 的 60s 超时）。
const EVENTS_WAIT: Duration = Duration::from_secs(20);
/// 超过这么久没人来取事件或输入，后续操作清理时顺带杀掉遗留进程树。
const ABANDONED_AFTER: Duration = Duration::from_secs(120);

#[derive(Debug, PartialEq, Eq)]
pub enum ProcessRunError {
    /// 参数本身不成立：程序名为空、工作目录不是绝对路径、超时超出范围。
    Invalid(String),
    /// 程序或工作目录不存在。
    NotFound(String),
    PermissionDenied(String),
    Io(String),
}

impl std::fmt::Display for ProcessRunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) | Self::Io(message) => f.write_str(message),
            Self::NotFound(program) => write!(f, "{program} wasn't found"),
            Self::PermissionDenied(program) => write!(f, "No permission to run {program}"),
        }
    }
}

impl std::error::Error for ProcessRunError {}

fn prepare_command(
    program_name: &str,
    args: &[String],
    cwd: Option<&str>,
    env: &BTreeMap<String, String>,
    timeout_ms: u64,
    pipe_stdin: bool,
) -> Result<(Command, Duration), ProcessRunError> {
    if program_name.trim().is_empty() {
        return Err(ProcessRunError::Invalid("program is empty".into()));
    }
    if timeout_ms == 0 || timeout_ms > PROCESS_RUN_MAX_TIMEOUT_MS {
        return Err(ProcessRunError::Invalid(format!(
            "timeout_ms must be between 1 and {PROCESS_RUN_MAX_TIMEOUT_MS}"
        )));
    }
    // 按子进程那份 PATH 找程序：Windows 上 `Command` 只补 `.exe`，npm 装的 `npx`、各家
    // CLI 是 `.cmd`。找不到保留原名，让下面的 spawn 报 `not_found`。
    let search_path = match env.get("PATH") {
        Some(path) => Cow::Borrowed(path.as_str()),
        None => crate::login_env::login_path(),
    };
    let program = crate::acp_conn::resolve_in_path(program_name, &search_path)
        .unwrap_or_else(|| program_name.to_owned());
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(if pipe_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = cwd {
        if !Path::new(cwd).is_absolute() {
            return Err(ProcessRunError::Invalid(format!(
                "{cwd} isn't an absolute path"
            )));
        }
        if !Path::new(cwd).is_dir() {
            return Err(ProcessRunError::NotFound(cwd.to_owned()));
        }
        command.current_dir(cwd);
    }
    crate::login_env::apply_login_environment(
        &mut command,
        env.iter().map(|(k, v)| (k.as_str(), v.as_str())),
    );
    Ok((command, Duration::from_millis(timeout_ms)))
}

fn spawn_tree(mut command: Command, program_name: &str) -> Result<ProcessTree, ProcessRunError> {
    ProcessTree::spawn_no_window(&mut command).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => ProcessRunError::NotFound(program_name.to_owned()),
        io::ErrorKind::PermissionDenied => {
            ProcessRunError::PermissionDenied(program_name.to_owned())
        }
        _ => ProcessRunError::Io(format!("couldn't start {program_name}: {error}")),
    })
}

pub fn run(params: &ProcessRunParams) -> Result<ProcessRunResult, ProcessRunError> {
    let timeout_ms = params.timeout_ms.unwrap_or(PROCESS_RUN_DEFAULT_TIMEOUT_MS);
    if let Some(stdin) = &params.stdin
        && stdin.len() > PROCESS_STDIN_LIMIT
    {
        return Err(ProcessRunError::Invalid(format!(
            "stdin must be at most {PROCESS_STDIN_LIMIT} bytes"
        )));
    }
    let (command, timeout) = prepare_command(
        &params.program,
        &params.args,
        params.cwd.as_deref(),
        &params.env,
        timeout_ms,
        params.stdin.is_some(),
    )?;
    let deadline = Instant::now() + timeout;

    let mut tree = spawn_tree(command, &params.program)?;

    if let (Some(stdin_text), Some(mut stdin_pipe)) = (&params.stdin, tree.take_stdin()) {
        let bytes = stdin_text.as_bytes().to_vec();
        let _ = thread::Builder::new()
            .name("smelt-process-run-stdin".into())
            .spawn(move || {
                let _ = stdin_pipe.write_all(&bytes);
                drop(stdin_pipe);
            });
    }
    let (stdout, stderr) = tree.take_output();
    let (tx, rx) = mpsc::channel();
    spawn_reader(stdout, 0, tx.clone());
    spawn_reader(stderr, 1, tx);

    let timed_out = !smelt_sys::process_wait::wait_child_exit(tree.pid(), timeout);
    if timed_out {
        let _ = tree.kill();
    }
    let status = tree
        .wait()
        .map_err(|error| ProcessRunError::Io(format!("couldn't wait for the process: {error}")))?;

    // 程序退了，输出管道可能还被它留下的后代开着；到截止时间就连它们一起杀掉，不无限等。
    let mut outputs: [Option<Captured>; 2] = [None, None];
    let mut killed = timed_out;
    while outputs.iter().any(Option::is_none) {
        let wait = if killed {
            DRAIN_AFTER_KILL
        } else {
            deadline.saturating_duration_since(Instant::now())
        };
        match rx.recv_timeout(wait) {
            Ok((index, captured)) => outputs[index] = Some(captured),
            Err(RecvTimeoutError::Timeout) if !killed => {
                let _ = tree.kill();
                killed = true;
            }
            Err(_) => break,
        }
    }
    let [stdout, stderr] = outputs.map(Option::unwrap_or_default);
    Ok(ProcessRunResult {
        code: if timed_out { None } else { status.code() },
        truncated: stdout.truncated || stderr.truncated,
        stdout: String::from_utf8_lossy(&stdout.bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
        timed_out,
    })
}

#[derive(Default)]
struct Captured {
    bytes: Vec<u8>,
    truncated: bool,
}

/// 读到管道关上。超出上限的读掉丢弃：不读的话子进程会卡在写上。
fn spawn_reader(
    pipe: Option<impl Read + Send + 'static>,
    index: usize,
    tx: mpsc::Sender<(usize, Captured)>,
) {
    let _ = thread::Builder::new()
        .name("smelt-process-run-output".into())
        .spawn(move || {
            let mut captured = Captured::default();
            if let Some(mut pipe) = pipe {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match pipe.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let room = PROCESS_OUTPUT_LIMIT - captured.bytes.len();
                            if n > room {
                                captured.truncated = true;
                            }
                            captured.bytes.extend_from_slice(&buf[..n.min(room)]);
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                }
            }
            let _ = tx.send((index, captured));
        });
}

// ---- 交互式子进程会话（process.start / process.events / process.stdin / process.kill） ----

struct InteractiveSession {
    pid: u32,
    stdin: Mutex<Option<ChildStdin>>,
    chunks: Vec<ProcessOutputChunk>,
    total_bytes: usize,
    open_readers: usize,
    process_exited: bool,
    code: Option<i32>,
    timed_out: bool,
    last_touch: Instant,
    killed: bool,
}

impl InteractiveSession {
    fn is_done(&self) -> bool {
        self.process_exited && self.open_readers == 0
    }
}

struct InteractiveSessions {
    entries: Mutex<HashMap<String, Arc<InteractiveSessionEntry>>>,
}

struct InteractiveSessionEntry {
    state: Mutex<InteractiveSession>,
    changed: Condvar,
}

impl InteractiveSessionEntry {
    fn terminate(&self) {
        let pid = {
            let mut st = self
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if st.killed {
                return;
            }
            st.killed = true;
            *st.stdin.lock().unwrap_or_else(|e| e.into_inner()) = None;
            st.pid
        };
        let _ = smelt_sys::process::terminate_pid(pid);
        self.changed.notify_all();
    }
}

fn sessions() -> &'static InteractiveSessions {
    static SESSIONS: OnceLock<InteractiveSessions> = OnceLock::new();
    SESSIONS.get_or_init(|| InteractiveSessions {
        entries: Mutex::new(HashMap::new()),
    })
}

fn prune_abandoned_locked(map: &mut HashMap<String, Arc<InteractiveSessionEntry>>) {
    let mut dropped = Vec::new();
    map.retain(|_, entry| {
        let stale = entry
            .state
            .lock()
            .map(|st| st.last_touch.elapsed() >= ABANDONED_AFTER)
            .unwrap_or(true);
        if stale {
            dropped.push(entry.clone());
        }
        !stale
    });
    for entry in dropped {
        entry.terminate();
    }
}

fn session_entry(session_id: &str) -> Result<Arc<InteractiveSessionEntry>, ProcessRunError> {
    let mut map = sessions()
        .entries
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    prune_abandoned_locked(&mut map);
    map.get(session_id)
        .cloned()
        .ok_or_else(|| ProcessRunError::NotFound(format!("process session {session_id}")))
}

fn spawn_stream_reader(
    pipe: Option<impl Read + Send + 'static>,
    stream: ProcessStream,
    entry: Arc<InteractiveSessionEntry>,
) {
    let _ = thread::Builder::new()
        .name("smelt-process-stream".into())
        .spawn(move || {
            if let Some(mut pipe) = pipe {
                let mut buf = [0u8; 8 * 1024];
                let mut utf8_tail: Vec<u8> = Vec::new();
                loop {
                    match pipe.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            utf8_tail.extend_from_slice(&buf[..n]);
                            let text = drain_valid_utf8(&mut utf8_tail, false);
                            if !text.is_empty() {
                                push_chunk(&entry, stream.clone(), text);
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                }
                if !utf8_tail.is_empty() {
                    let text = drain_valid_utf8(&mut utf8_tail, true);
                    if !text.is_empty() {
                        push_chunk(&entry, stream, text);
                    }
                }
            }
            let mut st = entry
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            st.open_readers = st.open_readers.saturating_sub(1);
            entry.changed.notify_all();
        });
}

fn drain_valid_utf8(buf: &mut Vec<u8>, flush: bool) -> String {
    match std::str::from_utf8(buf) {
        Ok(valid) => {
            let out = valid.to_owned();
            buf.clear();
            out
        }
        Err(err) => {
            let up_to = err.valid_up_to();
            let mut out = String::from_utf8_lossy(&buf[..up_to]).into_owned();
            if flush || err.error_len().is_some() {
                out.push_str(&String::from_utf8_lossy(&buf[up_to..]));
                buf.clear();
            } else {
                buf.drain(..up_to);
            }
            out
        }
    }
}

fn push_chunk(entry: &Arc<InteractiveSessionEntry>, stream: ProcessStream, text: String) {
    let mut st = entry
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let room = PROCESS_OUTPUT_LIMIT.saturating_sub(st.total_bytes);
    if room > 0 {
        let slice = if text.len() <= room {
            text
        } else {
            let mut end = room;
            while !text.is_char_boundary(end) && end > 0 {
                end -= 1;
            }
            text[..end].to_owned()
        };
        if !slice.is_empty() {
            st.total_bytes += slice.len();
            st.chunks.push(ProcessOutputChunk {
                stream,
                text: slice,
            });
            entry.changed.notify_all();
        }
    }
}

pub fn start(params: &ProcessStartParams) -> Result<ProcessStartResult, ProcessRunError> {
    let timeout_ms = params.timeout_ms.unwrap_or(INTERACTIVE_DEFAULT_TIMEOUT_MS);
    let (command, timeout) = prepare_command(
        &params.program,
        &params.args,
        params.cwd.as_deref(),
        &params.env,
        timeout_ms,
        true,
    )?;
    let mut tree = spawn_tree(command, &params.program)?;
    let pid = tree.pid();
    let stdin = tree.take_stdin();
    let (stdout, stderr) = tree.take_output();
    let session_id = uuid::Uuid::new_v4().simple().to_string();
    let entry = Arc::new(InteractiveSessionEntry {
        state: Mutex::new(InteractiveSession {
            pid,
            stdin: Mutex::new(stdin),
            chunks: Vec::new(),
            total_bytes: 0,
            open_readers: 2,
            process_exited: false,
            code: None,
            timed_out: false,
            last_touch: Instant::now(),
            killed: false,
        }),
        changed: Condvar::new(),
    });
    {
        let mut map = sessions()
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        prune_abandoned_locked(&mut map);
        map.insert(session_id.clone(), entry.clone());
    }

    spawn_stream_reader(stdout, ProcessStream::Stdout, entry.clone());
    spawn_stream_reader(stderr, ProcessStream::Stderr, entry.clone());

    let wait_entry = entry;
    let _ = thread::Builder::new()
        .name("smelt-process-wait".into())
        .spawn(move || {
            let timed_out = !smelt_sys::process_wait::wait_child_exit(pid, timeout);
            if timed_out {
                let _ = tree.kill();
            }
            let code = tree.wait().ok().and_then(|status| status.code());
            let mut st = wait_entry
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            st.process_exited = true;
            st.timed_out = timed_out;
            st.code = if timed_out { None } else { code };
            *st.stdin.lock().unwrap_or_else(|e| e.into_inner()) = None;
            wait_entry.changed.notify_all();
        });

    Ok(ProcessStartResult { session_id })
}

pub fn events(params: &ProcessEventsParams) -> Result<ProcessEventsResult, ProcessRunError> {
    let entry = session_entry(&params.session_id)?;
    let deadline = Instant::now() + EVENTS_WAIT;
    let mut st = entry
        .state
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    st.last_touch = Instant::now();
    loop {
        if !st.chunks.is_empty() || st.is_done() {
            break;
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        let (next_st, timeout_res) = entry
            .changed
            .wait_timeout(st, remaining)
            .unwrap_or_else(|error| error.into_inner());
        st = next_st;
        st.last_touch = Instant::now();
        if timeout_res.timed_out() {
            break;
        }
    }
    let chunks = std::mem::take(&mut st.chunks);
    let exited = st.is_done();
    let code = if exited { st.code } else { None };
    let timed_out = if exited { st.timed_out } else { false };
    drop(st);
    if exited {
        let mut map = sessions()
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        map.remove(&params.session_id);
    }
    Ok(ProcessEventsResult {
        chunks,
        exited,
        code,
        timed_out,
    })
}

pub fn write_stdin(params: &ProcessStdinParams) -> Result<ProcessStdinResult, ProcessRunError> {
    if params.data.len() > PROCESS_STDIN_LIMIT {
        return Err(ProcessRunError::Invalid(format!(
            "stdin must be at most {PROCESS_STDIN_LIMIT} bytes"
        )));
    }
    let entry = session_entry(&params.session_id)?;
    let stdin_lock = {
        let mut st = entry
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        st.last_touch = Instant::now();
        if st.process_exited || st.killed {
            return Err(ProcessRunError::Invalid(
                "process has already exited".into(),
            ));
        }
        st.stdin
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
    };
    let Some(mut pipe) = stdin_lock else {
        return Err(ProcessRunError::Invalid("stdin is already closed".into()));
    };
    if !params.data.is_empty() {
        pipe.write_all(params.data.as_bytes())
            .and_then(|()| pipe.flush())
            .map_err(|error| ProcessRunError::Io(format!("couldn't write stdin: {error}")))?;
    }
    if !params.close {
        let st = entry
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        *st.stdin.lock().unwrap_or_else(|e| e.into_inner()) = Some(pipe);
    }
    Ok(ProcessStdinResult {})
}

pub fn kill(params: &ProcessKillParams) -> Result<ProcessKillResult, ProcessRunError> {
    let removed = {
        let mut map = sessions()
            .entries
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        prune_abandoned_locked(&mut map);
        map.remove(&params.session_id)
    };
    if let Some(entry) = removed {
        entry.terminate();
    }
    Ok(ProcessKillResult {})
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn sh(script: &str) -> ProcessRunParams {
        ProcessRunParams {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            ..Default::default()
        }
    }

    #[test]
    fn captures_exit_code_and_both_streams() {
        let result = run(&sh("printf out; printf err >&2; exit 3")).unwrap();
        assert_eq!(result.code, Some(3));
        assert_eq!(result.stdout, "out");
        assert_eq!(result.stderr, "err");
        assert!(!result.timed_out);
        assert!(!result.truncated);
    }

    #[test]
    fn env_and_cwd_apply() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonicalize().unwrap();
        let mut params = sh("printf \"$SMELT_PROCESS_RUN_TEST:\"; pwd");
        params.cwd = Some(cwd.to_string_lossy().into_owned());
        params
            .env
            .insert("SMELT_PROCESS_RUN_TEST".into(), "hello".into());
        let result = run(&params).unwrap();
        assert_eq!(result.stdout.trim_end(), format!("hello:{}", cwd.display()));
    }

    #[test]
    fn timeout_kills_the_whole_tree() {
        let mut params = sh("sleep 30 & sleep 30");
        params.timeout_ms = Some(200);
        let started = Instant::now();
        let result = run(&params).unwrap();
        assert!(result.timed_out);
        assert_eq!(result.code, None);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn lingering_descendant_holding_the_pipe_does_not_hang() {
        // 父进程马上退出，后台子进程拿着 stdout 一直不关。
        let mut params = sh("printf done; sleep 30 &");
        params.timeout_ms = Some(300);
        let started = Instant::now();
        let result = run(&params).unwrap();
        assert_eq!(result.code, Some(0));
        assert!(!result.timed_out);
        assert_eq!(result.stdout, "done");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn missing_program_and_bad_params_are_reported() {
        let missing = ProcessRunParams {
            program: "/definitely/not/here/smelt-nope".into(),
            ..Default::default()
        };
        assert!(matches!(run(&missing), Err(ProcessRunError::NotFound(_))));

        let mut relative = sh("true");
        relative.cwd = Some("relative/dir".into());
        assert!(matches!(run(&relative), Err(ProcessRunError::Invalid(_))));

        let mut too_long = sh("true");
        too_long.timeout_ms = Some(PROCESS_RUN_MAX_TIMEOUT_MS + 1);
        assert!(matches!(run(&too_long), Err(ProcessRunError::Invalid(_))));

        let mut huge_stdin = sh("cat");
        huge_stdin.stdin = Some("x".repeat(PROCESS_STDIN_LIMIT + 1));
        assert!(matches!(run(&huge_stdin), Err(ProcessRunError::Invalid(_))));
    }

    #[test]
    fn pipes_stdin_and_closes_eof() {
        let mut params = sh("cat");
        params.stdin = Some("line1\nline2\n".into());
        let result = run(&params).unwrap();
        assert_eq!(result.code, Some(0));
        assert_eq!(result.stdout, "line1\nline2\n");
        assert!(!result.timed_out);
    }

    #[test]
    fn output_over_the_limit_is_truncated_without_blocking_the_child() {
        let limit = PROCESS_OUTPUT_LIMIT + 1024;
        let result = run(&sh(&format!("head -c {limit} /dev/zero"))).unwrap();
        assert_eq!(result.code, Some(0));
        assert!(result.truncated);
        assert_eq!(result.stdout.len(), PROCESS_OUTPUT_LIMIT);
    }

    #[test]
    fn interactive_session_streams_output_and_reads_stdin() {
        let started = start(&ProcessStartParams {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf 'link:https://example.test\\n'; IFS= read -r code; printf \"got:$code\\n\"".into(),
            ],
            ..Default::default()
        })
        .unwrap();

        let mut collected = String::new();
        let mut exited = false;
        while !collected.contains("link:https://example.test") {
            let ev = events(&ProcessEventsParams {
                session_id: started.session_id.clone(),
            })
            .unwrap();
            for chunk in ev.chunks {
                collected.push_str(&chunk.text);
            }
            if ev.exited {
                exited = true;
                break;
            }
        }
        assert!(!exited);

        write_stdin(&ProcessStdinParams {
            session_id: started.session_id.clone(),
            data: "auth-code-123\n".into(),
            close: true,
        })
        .unwrap();

        let code;
        loop {
            let ev = events(&ProcessEventsParams {
                session_id: started.session_id.clone(),
            })
            .unwrap();
            for chunk in ev.chunks {
                collected.push_str(&chunk.text);
            }
            if ev.exited {
                code = ev.code;
                break;
            }
        }
        assert_eq!(code, Some(0));
        assert!(collected.contains("got:auth-code-123"));
    }

    #[test]
    fn interactive_kill_stops_waiting_process() {
        let started = start(&ProcessStartParams {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "sleep 30".into()],
            ..Default::default()
        })
        .unwrap();
        kill(&ProcessKillParams {
            session_id: started.session_id.clone(),
        })
        .unwrap();
        assert!(matches!(
            events(&ProcessEventsParams {
                session_id: started.session_id,
            }),
            Err(ProcessRunError::NotFound(_))
        ));
    }
}
