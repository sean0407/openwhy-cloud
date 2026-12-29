// CONTRACT.md 的型別、錯誤代碼與上限。只有定義，沒有功能。

export type Account = { id: string; email: string };
export type Kind = 'interview' | 'practice' | 'prep';

/** expiresAt：epoch 毫秒 */
export type Grant = { interview: string; account: string; kind: Kind; expiresAt: number };

/** micros＝百萬分之一美元 */
export type Usage = { model: string; input: number; output: number; cacheRead: number; cacheWrite: number; micros: number };

/** 通過檢查、可以轉送的 messages 內容；除了這幾個欄位不得有別的 */
export type Checked = {
  model: string;
  max_tokens: number;
  stream: true;
  messages: unknown[];
  system?: unknown;
  thinking?: unknown;
  output_config?: unknown;
};

export interface Auth {
  /** 只查記憶體狀態，不查資料庫 */
  identify(request: Request): Promise<Account | null>;
  /** 從資料庫重讀停用與登入狀態；資料庫連不上，或場次那一半還沒收到，丟 ApiError('unavailable') */
  reload(accountId: string): Promise<void>;
}

export interface Quota {
  /** 可以查資料庫 */
  open(a: Account, id: string, kind: Kind): Promise<{ grant: Grant; charged: boolean }>;
  /** 用 id 找開著的場次；不查資料庫；沒有或不是自己的丟 404，已結束或到期丟 409 */
  grant(a: Account, id: string): Promise<Grant>;
  /** 送往 AI 之前呼叫；call 是這一題自己的隨機編號，reserve 是這一題最多花多少（micros）；不查資料庫；不行就丟 ApiError */
  allow(g: Grant, call: string, reserve: number): Promise<void>;
  /** 扣場；可重複呼叫，只算一次；失敗要能補做，不擋住文字 */
  firstText(g: Grant): Promise<void>;
  /** 每次 allow（包括被拒的）剛好一次；null＝不記費用；同一個 call 重送不重複算。
   * texted＝這一題送出過文字：釋放占用的同一步先扣場，和 firstText 走同一個只算一次的扣場 */
  settle(g: Grant, call: string, usage: Usage | null, texted: boolean): Promise<void>;
  end(a: Account, id: string): Promise<{ charged: boolean }>;
}

export interface Relay {
  send(g: Grant, body: Checked, signal: AbortSignal): Promise<Response>;
}

export const ERRORS = {
  bad_request: { status: 400, message: '送出的內容不對。' },
  signed_out: { status: 401, message: '請重新登入。' },
  signup_stopped: { status: 403, message: '目前暫停新的註冊，已經有帳號的人照常登入。' },
  agreement_required: { status: 403, message: '請先在 App 閱讀並同意最新的隱私權告知與服務條款。' },
  no_interviews_left: { status: 402, message: '場次已經用完。' },
  not_found: { status: 404, message: '找不到這個項目。' },
  conflict: { status: 409, message: '這一場已經結束，或編號已用在別的用途。' },
  too_large: { status: 413, message: '內容太大。' },
  daily_limit: { status: 429, message: '今天的次數用完了，明天再試。' },
  spend_limit: { status: 429, message: '已到費用上限，AI 暫停使用。' },
  too_fast: { status: 429, message: '送得太快了，請稍後再試。' },
  ai_failed: { status: 502, message: 'AI 沒有回應，請再試一次。' },
  ai_stopped: { status: 503, message: 'AI 目前暫停，其他功能照常。' },
  unavailable: { status: 503, message: '服務暫時不能用，請稍後再試。' },
} as const;

export type ErrorCode = keyof typeof ERRORS;

/** 錯誤回應固定是 {"error":{"code","message"}} */
export type ErrorBody = { error: { code: ErrorCode; message: string } };

/** 已經開始轉送後才出錯時，送出這一段然後結束 */
export const STREAM_ERROR = 'event: error\ndata: {"type":"error","error":{"type":"ai_failed"}}\n\n';

export class ApiError extends Error {
  status: number;
  code: ErrorCode;
  /** too_fast 時的 retry-after 秒數 */
  retryAfter?: number;
  constructor(code: ErrorCode, message: string = ERRORS[code].message, retryAfter?: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = ERRORS[code].status;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

export const MODELS: readonly string[] = ['claude-sonnet-5-6', 'claude-haiku-5-5'];
/** 每百萬 token 的美元（也就是每個 token 幾 micros） */
export type Price = { input: number; output: number; cacheRead: number; cacheWrite: number };
export const PRICES: Record<string, Price & { long?: Price & { from: number } }> = {
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  // long：結算時輸入＋快取讀＋快取寫合計「超過」from，整題改用這組（預扣在達到 from 時就用，寧可多）
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, long: { from: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } },
};

/** 一次呼叫的費用（micros，無條件進位成整數）。所有金額一律由這裡算。 */
export function costMicros(model: string, u: Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>): number {
  const base = PRICES[model];
  if (!base) throw new Error(`沒有單價：${model}`);
  const p = base.long && u.input + u.cacheRead + u.cacheWrite > base.long.from ? base.long : base;
  // 單價放大 1000 倍成整數再加總，避免浮點誤差讓進位多算 1
  const n = (price: number) => Math.round(price * 1000);
  return Math.ceil((u.input * n(p.input) + u.output * n(p.output) + u.cacheRead * n(p.cacheRead) + u.cacheWrite * n(p.cacheWrite)) / 1000);
}

/** 缺用量時的估算：送出的位元組數（不含圖片的 base64）除以幾、每張圖算多少 token */
export const ESTIMATE_BYTES_PER_TOKEN = 2;
export const ESTIMATE_IMAGE_TOKENS = 4784;
/** 一次 messages 最多幾張圖 */
export const MAX_IMAGES = 20;
/** 圖片只收這幾種 */
export const IMAGE_MEDIA_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
/** thinking.type 只收這兩種；thinking 只能有 type、display */
export const THINKING_TYPES: readonly string[] = ['adaptive', 'disabled'];
/** Google 登入的 state 多久過期 */
export const AUTH_STATE_MS = 10 * 60 * 1000;

export const MESSAGE_FIELDS =['model', 'max_tokens', 'system', 'messages', 'stream', 'thinking', 'output_config'] as const;
export const MAX_TOKENS: Record<Kind, number> = { interview: 4096, practice: 4096, prep: 16000 };
export const MAX_BODY_BYTES = 6 * 1024 * 1024;
/** interview 與 practice 合計 */
export const MAX_OPEN_INTERVIEWS = 2;
/** prep 另計 */
export const MAX_OPEN_PREP = 2;
export const PRACTICE_PER_DAY = 3;
export const PREP_PER_DAY = 10;
/** 同一帳號任意 60 秒內最多幾題 */
export const QUESTIONS_PER_WINDOW = 30;
export const QUESTION_WINDOW_MS = 60 * 1000;
/** 每日費用上限的預設值（可由設定調整），台灣日期、隔天歸零；到達就停 */
export const SPEND_PER_ACCOUNT_DAY_MICROS = 3_000_000;
export const SPEND_GLOBAL_DAY_MICROS = 20_000_000;
/** ow.audit.action 的值；admin＝其他管理動作。delete 那一筆不含身分 */
export const AUDIT_ACTIONS = ['login', 'logout', 'disable', 'delete', 'charge', 'admin'] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
export type AuditEntry = { account: string | null; action: AuditAction };
/** 「每天」以台灣時間計 */
export const DAY_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;
export const INTERVIEW_MS = 4 * 60 * 60 * 1000;
/** allow 後這麼久還沒 settle，就當作 Worker 中斷，不再占用場次 */
export const CALL_MS = 10 * 60 * 1000;
/** 一題從送出到結束最長多久，超過就中止並 settle */
export const SEND_MS = 5 * 60 * 1000;
/** messages 扣掉圖片的 base64 之後最大多少位元組 */
export const MAX_TEXT_BYTES = 400 * 1024;
/** refresh 從發出起多久沒用就失效 */
export const REFRESH_MS = 90 * 24 * 60 * 60 * 1000;
/** App 帶來的 state */
export const STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
export const CODE_MS = 60 * 1000;
