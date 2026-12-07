import { describeTimeout } from "./timeouts.js";
import type { ModelConnectionIdentity } from "./protocol.js";

const TOOL_ACTIONS = new Map<string, string>(Object.entries({
  tabs: "查看标签页", list_tabs: "查看标签页", get_active_tab: "确认当前页面", open_tab: "打开标签页", switch_tab: "切换标签页", close_tab: "关闭标签页",
  navigate: "打开页面", snapshot: "读取页面", screenshot: "查看页面截图", read_page: "读取页面", read_element: "读取页面内容", read_elements: "读取页面内容",
  observe_page: "查看页面", network: "查看网页请求", video_captions: "读视频字幕", judge_browser_action: "判断页面操作", capture_page_material: "保存页面原文", browser_loop: "操作网页",
  click: "点击", double_click: "双击", drag: "拖动", html5_drag: "拖动", hover: "定位元素", fill: "填写", type_text: "输入文字", paste: "粘贴",
  press_key: "按键", key_down: "按键", key_up: "按键", mouse_down: "按住鼠标", mouse_up: "松开鼠标", release_held_inputs: "松开按住的键", wheel: "滚动页面",
  scroll: "滚动页面", select_option: "选择选项", upload_file: "上传文件", read_attachment: "读取内容", answer_ui_guide: "准备界面", page_operation: "填写并核对", page_translation: "翻译网页",
  browser_run: "连续操作网页", wait_for: "等待页面", check: "核对页面", assert: "核对条件", sleep: "等待", arm_event: "等待页面事件", wait_event: "等待页面事件", disarm_event: "停止等待",
  accept_dialog: "确认弹窗", dismiss_dialog: "关闭弹窗", download_url: "下载文件",
  js: "检查页面", cdp: "调用浏览器", mark: "标注页面", clear_marks: "清除标注", page_skim: "在原页标重点", page_transform: "整理页面", guide_step: "在网页上教你", ask_user_to_point: "等你在页面上点选", fetch: "读取网页数据",
  browser_request: "发送网络请求", artifacts: "生成文件", saveFile: "保存文件", remember_user_preference: "记住偏好", user_memory: "查看记忆",
  spawn_worker: "安排助手", list_workers: "查看助手", stop_worker: "让助手暂停", post: "发送消息", await_message: "等待助手结果", share_tab: "安排同页协作",
  take_tab: "接手页面", worker_tabs: "调整页面归属", task_goals: "核对目标", task_status: "核对进度", record_task_results: "整理剩余步骤",
  resolve_unknown_result: "核对结果", send_user_message: "整理回答",
}));

export function toolAction(name: string): string {
  return TOOL_ACTIONS.get(name) ?? "处理这一步";
}

export function plainStep(description: string): string {
  const cleaned = description
    .replace(/loc=\S+/g, "")
    .replace(/@\d+/g, "")
    .replace(/(^|\s)[#.][A-Za-z_][\w-]*(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

  const text = cleaned !== description.trim() && !/\s/.test(cleaned) && cleaned.length <= 6 ? `${cleaned}页面上的一项` : cleaned;
  const [head = "", ...rest] = text.split(" ");
  const plain = /^[a-z][a-z0-9_]*$/.test(head) ? [toolAction(head), ...rest].join(" ") : text;

  return plain || "处理这一步";
}

export function isProviderBusyError(message: string | undefined): boolean {
  return !!message && /concurrent request limit|too many concurrent|rate.?limit|\b429\b|overloaded|请求过于频繁|并发/i.test(message);
}

export function isQuotaError(message: string | undefined): boolean {
  return !!message && /insufficient_quota|quota exceeded|exceeded your current quota|usage.?limit|out of budget|billing|available balance|余额不足|额度(不足|用尽|已用完)/i.test(message);
}

export type ModelErrorKind = "auth" | "busy" | "quota" | "missing" | "network" | "other" | "unknown";

export function isModelTimeoutError(text: string): boolean {
  return /timeout|timed out|超时/i.test(text);
}

export interface ModelErrorCopy { kind: ModelErrorKind; title: string; copy: string; model?: string; modelConnection?: ModelConnectionIdentity; detail: string; accountLogin?: true }

export function describeModelError(raw: string): ModelErrorCopy | null {
  const head = /^模型请求最终失败(?:（([^）]+)）)?：/.exec(raw);

  if (!head) return null;
  const model = head[1];
  const text = raw.slice(head[0].length);

  const described = classifyModelError(text, model);
  const result: ModelErrorCopy = { ...described, detail: model ? `${text} · ${model}` : text };

  if (model) result.model = model;

  return result;
}

function classifyModelError(text: string, model: string | undefined): Pick<ModelErrorCopy, "kind" | "title" | "copy" | "accountLogin"> {
  const quota = { kind: "quota", title: "额度用完了", copy: "充值或等额度恢复后再试，或换个模型立刻继续。" } as const;
  const quotaWords = /quota|insufficient|余额|额度/i.test(text);

  if (isQuotaError(text)) return quota;

  const busy = { kind: "busy", title: "模型太忙了", copy: "请求太频繁，或同时请求太多。可以稍后再试，或换个模型立刻继续。" } as const;

  if (/concurrent request limit|too many concurrent/i.test(text) && !quotaWords) return busy;

  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid.{0,20}(api.?key|token)/i.test(text)) {
    if (model?.startsWith("openai-codex/")) return { kind: "auth", title: "ChatGPT 登录已失效", copy: "重新登录后再试。你的问题还在。", accountLogin: true };
    if (model?.startsWith("antigravity/")) return { kind: "auth", title: "Antigravity 需要登录", copy: "在「模型与语音」重新连接 Antigravity 后再试。", accountLogin: true };

    return { kind: "auth", title: "模型拒绝了请求", copy: "密钥无效，或这个密钥不能用当前模型。重试结果会一样，先换密钥。" };
  }

  if (isProviderBusyError(text) && !quotaWords) return busy;

  if (quotaWords) return quota;

  if (/new_sensitive|content[_ ]filter|content[_ ]policy|sensitive content|内容审核|敏感内容/i.test(text)) {
    return { kind: "missing", title: "模型的内容审核拦下了这次回答", copy: "同一个模型再试多半还会被拦，可以换个模型再问。" };
  }

  if (/\b404\b|not.?found|does not exist|不存在/i.test(text)) return { kind: "missing", title: "找不到这个模型", copy: "可能已下线，或当前账号没有权限。换一个模型就能继续。" };

  if (/\b5\d\d\b|overload|unavailable|bad gateway|internal server error/i.test(text)) return { kind: "busy", title: "模型服务暂时出错", copy: "对方繁忙或故障，已自动重试几次。可以稍后再试，或换个模型立刻继续。" };

  if (isModelTimeoutError(text)) {
    const timeout = describeTimeout(text);
    return { kind: "busy", title: timeout?.title ?? "模型没有回应", copy: timeout?.copy ?? "这次没有拿到回答。可以重试，或换个模型立刻继续。" };
  }

  if (/connection|network|fetch failed|failed to fetch|ECONN|ENOTFOUND|socket/i.test(text)) return { kind: "network", title: "连不上模型服务", copy: "网络断了，或服务商没有响应。进度没有丢。" };

  return { kind: "other", title: "模型这次没有给出回答", copy: "可以再试一次，或换个模型。" };
}

const DOWNLOAD_REASONS = new Map<string, string>(Object.entries({
  FILE_FAILED: "文件没能写入下载文件夹", FILE_ACCESS_DENIED: "没有权限写入下载文件夹", FILE_NO_SPACE: "磁盘空间不够",
  FILE_NAME_TOO_LONG: "文件名太长", FILE_TOO_LARGE: "文件太大", FILE_VIRUS_INFECTED: "文件被判定为有病毒", FILE_TRANSIENT_ERROR: "写文件时出了临时错误",
  FILE_BLOCKED: "浏览器拦下了这个文件", FILE_SECURITY_CHECK_FAILED: "文件没通过安全检查", FILE_TOO_SHORT: "文件不完整", FILE_HASH_MISMATCH: "文件内容校验不一致",
  FILE_SAME_AS_SOURCE: "目标文件和来源相同",
  NETWORK_FAILED: "网络中断", NETWORK_TIMEOUT: "网络超时", NETWORK_DISCONNECTED: "网络断开了", NETWORK_SERVER_DOWN: "对方服务器没有响应", NETWORK_INVALID_REQUEST: "请求无效",
  SERVER_FAILED: "对方服务器出错", SERVER_NO_RANGE: "对方服务器不支持续传", SERVER_BAD_CONTENT: "对方服务器没有这个文件", SERVER_UNAUTHORIZED: "对方服务器要求登录或授权",
  SERVER_CERT_PROBLEM: "对方服务器的证书有问题", SERVER_FORBIDDEN: "对方服务器拒绝了下载", SERVER_UNREACHABLE: "连不上对方服务器",
  SERVER_CONTENT_LENGTH_MISMATCH: "服务器传来的文件不完整", SERVER_CROSS_ORIGIN_REDIRECT: "下载被跳转到了别的网站",
  USER_CANCELED: "下载被取消了", USER_SHUTDOWN: "浏览器关闭时下载中断了", CRASH: "浏览器出错，下载中断了",
}));

export function plainDownloadError(code: string | null | undefined): string {
  return (code && DOWNLOAD_REASONS.get(code)) || "下载中断了";
}

const TOOL_ERROR_REASONS: Array<[RegExp, string]> = [
  [/上次填写后被改过|撤回不得覆盖用户后来的修改/, "你后来改过，没动"],
  [/fetch 请求失败|Failed to fetch|ERR_(NAME_NOT_RESOLVED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|CONNECTION_RESET|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|NETWORK_FAILED)/, "连不上这个地址"],
  [/结果未知|量不到位置|是否送达无法确认/, "结果未知"],
  [/timed out|超时/i, "这一步超时了"],
  [/已取消/, "已取消"],
  [/not connected|disconnected/i, "连接断开了"],
  [/ERR_(CERT|SSL)/, "页面证书有问题"],
  [/Download failed|下载未完成/i, "没下载成"],
  [/目标被|被其他元素覆盖/, "被别的东西挡住"],
  [/坐标处对象已替换|页面文档已变化|页面文档在读取期间|节点已离开文档|STALE_DOCUMENT|DECISION_STALE|TARGET_GONE|页面在读取期间变化|读取期间页面已刷新|内嵌页面.*变化|来源页面已导航|目标已失效/, "页面变了"],
  [/未找到目标|未找到元素|ref 已失效|ref \S+ 已失效|已过期|节点无法解析|节点没有可见元素|无法获取元素位置|无法获取操作坐标|无法确认目标位置|坐标处没有可命中|目标处没有可命中/, "没找到目标"],
  [/目标不可用/, "目标现在不可用"],
  [/不可见/, "目标不可见"],
  [/控制轮次已失效|原任务已停止|原任务已中止|worker 已停止/i, "任务已经变了"],
  [/页面现在归你/, "页面现在归你"],
  [/正在给另一个会话/, "页面正被另一个会话使用"],
  [/标签页 \S+ 已关闭|没有可用的活动标签页|没有可读取的页面/, "页面已经关了"],
  [/下拉框没有匹配选项/, "下拉框里没有这一项"],
  [/没有可读的正文|读不到这个页面的正文|没有可读文字/, "这一页没有可读的文字"],
  [/找不到文件/, "找不到这个文件"],
  [/未知工具/, "没有这个动作"],
];

export function plainToolError(errorText: string): string {
  const text = errorText.trim();

  if (!text) return "没做成";
  const timeout = describeTimeout(text);
  if (timeout) return timeout.copy;

  const blockedBy = /元素名字：<page-content[^>]*>\s*([^<]{1,40}?)\s*<\//.exec(text)?.[1]?.trim();
  if (blockedBy) return `被「${blockedBy.slice(0, 11)}」挡住`;

  const download = /^Download failed[^:]*:\s*([^.。\n]{1,20})/.exec(text)?.[1]?.trim();
  if (download && /[一-鿿]/.test(download)) return download;

  for (const [pattern, reason] of TOOL_ERROR_REASONS) if (pattern.test(text)) return reason;

  return "没做成";
}

const INTERNAL_ERROR_TEXT = /[{}[\]<>]|\b[a-z]{2,}[ _.:][a-z]{2,}\b|\b[A-Z]+_[A-Z_]+\b|\b(?:snapshot|ref|worker|selector|tabId|undefined|null|Error)\b/;

export function plainError(raw: unknown, fallback: string): string {
  const text = (raw instanceof Error ? raw.message : String(raw ?? "")).trim();

  return text && /[一-鿿]/.test(text) && !INTERNAL_ERROR_TEXT.test(text) ? text : fallback;
}

export const BLOCKED_CAUSES = ["unreachable", "missing", "refused", "unresponsive"] as const;

type BlockedCause = typeof BLOCKED_CAUSES[number];

const BLOCKED_REASONS: Record<BlockedCause, string> = {
  unreachable: "网站现在连不上，稍后可以让我再试",
  missing: "网站上没有要找的页面或内容",
  refused: "网站拒绝了访问，稍后可以让我再试",
  unresponsive: "页面上的按钮没有反应，这次做不成",
};

export function plainBlockedReason(cause: BlockedCause | null): string {
  return cause ? BLOCKED_REASONS[cause] : "网站那边出了问题，这次做不成";
}

function openedPageTitle(resultText: string): string | null {
  const json = /"title":"((?:[^"\\]|\\.)*)"/.exec(resultText);
  const line = json ? null : /^Navigation result: (\S+) — (.+?); document:/m.exec(resultText);
  let title = "";

  if (json) {
    try {
      title = String(JSON.parse(`"${json[1]}"`));
    } catch {
      return null;
    }
  } else if (line) {
    title = line[2] ?? "";
  }

  title = title.trim();

  if (!title || /^https?:\/\//.test(title)) return null;

  return title.length > 30 ? `${title.slice(0, 29)}…` : title;
}

export function toolEndForUi<T extends { kind: "tool_end"; name: string; isError: boolean; resultText?: string; reason?: string }>(event: T): Omit<T, "resultText"> & { pageTitle?: string; timeout?: { copy: string; retry: boolean } } {
  const { resultText, ...rest } = event;
  const text = resultText ?? "";
  const pageTitle = event.isError ? null : openedPageTitle(text);
  const timeout = event.isError ? describeTimeout(text) : null;

  return {
    ...rest,
    ...(event.isError && !event.reason ? { reason: plainToolError(text) } : {}),
    ...(pageTitle ? { pageTitle } : {}),
    ...(timeout ? { timeout: { copy: timeout.copy, retry: timeout.retry } } : {}),
  };
}
