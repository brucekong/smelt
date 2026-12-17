// Antigravity 多账户插件对外的约定：视图 id、命令 id、事件名与策略枚举。

export const OWNER = "smelt.antigravity-accounts";

/** 设置页视图：配置 Antigravity Google 账户与切号策略。 */
export const SETTINGS_NAME = "settings";
export const SETTINGS_VIEW = `${OWNER}/${SETTINGS_NAME}`;

/** 供其它插件（如对话输入框）读取和切换账户的命令。 */
export const GET_STATE_CMD_NAME = "get-state";
export const GET_STATE_CMD = `${OWNER}/${GET_STATE_CMD_NAME}`;

export const SELECT_CMD_NAME = "select";
export const SELECT_CMD = `${OWNER}/${SELECT_CMD_NAME}`;

export const SYNC_CMD_NAME = "sync";
export const SYNC_CMD = `${OWNER}/${SYNC_CMD_NAME}`;

export const ADD_CMD_NAME = "add";
export const ADD_CMD = `${OWNER}/${ADD_CMD_NAME}`;

export const RESTART_SESSIONS_CMD_NAME = "restart-sessions";
export const RESTART_SESSIONS_CMD = `${OWNER}/${RESTART_SESSIONS_CMD_NAME}`;

/** 账户列表、当前激活账户或策略变更后广播给其它插件。 */
export const ACCOUNTS_CHANGED_EVENT = `${OWNER}/changed`;

/** 切号时对运行中 agy 会话的处理策略。 */
export const RUNNING_SESSION_POLICIES = ["restart_idle", "keep_running", "ask"];
export const DEFAULT_RUNNING_SESSION_POLICY = "restart_idle";
