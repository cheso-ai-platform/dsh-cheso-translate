import { createHash } from 'node:crypto';
import { ChesoAuthorization, LoginRequired } from './auth';

export class ChesoApiError extends Error {
  constructor(readonly status: number, readonly code?: number, readonly retryAfter?: number) {
    super(`Cheso API 请求失败（HTTP ${status}${code ? `，错误码 ${code}` : ''}）`);
  }
}

export class FixedTokenRejected extends Error {
  readonly code = 'fixed_token_rejected';

  constructor() {
    super('Cheso 拒绝了配置的 API token。请更新或移除 DSH 配置中的 token 或启动环境中的 CHESO_API_TOKEN，然后重启 DSH。');
  }
}

export class AccountChanged extends Error {
  constructor() { super('请切回提交这份文件时使用的 Cheso 账号。'); }
}

export type PreviewGrant = {
  preview_session: string;
  expires_at: string;
  version: number;
};

type RequestOptions = {
  body?: object;
  method?: 'POST';
  signal?: AbortSignal;
  timeoutMs?: number;
  devSet?: string;
  account?: string;
  /** Tracks whether a request was dispatched and has not been explicitly rejected for authorization. */
  onUnconfirmed?: (unconfirmed: boolean) => void;
};

type WhoAmI = { user?: { username?: string; user_id?: string | number } };

function accountLabel(username: string, userId: string) {
  if (!username) return 'ID …' + userId.slice(-4);
  const at = username.indexOf('@');
  if (at > 0) return username.slice(0, Math.min(2, at)) + '***' + username.slice(at);
  // Numeric usernames are common. Only mask mainland mobile or explicit international formats.
  const phone = username.replace(/[ ()-]/g, '');
  if (/^(?:(?:86)?1[3-9]\d{9}|\+[1-9]\d{6,14})$/.test(phone)) return '***' + phone.slice(-4);
  return username;
}

export class ChesoApi {
  private identity?: { token: string; account: string; label: string };

  constructor(
    readonly base: string,
    readonly auth: ChesoAuthorization,
    private readonly fixedToken: () => string | undefined,
  ) {}

  get usesFixedToken(): boolean {
    return Boolean(this.fixedToken());
  }

  /** 发送带站点凭据的 API 请求，解析业务响应。OAuth 凭据收到 401 时刷新后重试一次。 */
  request<T>(path: string, options: RequestOptions & { allowEmpty: true }): Promise<T | undefined>;
  request<T>(path: string, options?: RequestOptions): Promise<T>;
  async request<T>(path: string, options: RequestOptions & { allowEmpty?: boolean } = {}): Promise<T | undefined> {
    const signal = this.requestSignal(options.signal, options.timeoutMs);
    return this.withToken(signal, async token => {
      if (options.account && options.account !== await this.identify(token, signal)) throw new AccountChanged();
      return this.send<T>(path, token, signal, options);
    });
  }

  account(signal?: AbortSignal, recheck = false): Promise<string> {
    const requestSignal = this.requestSignal(signal);
    return this.withToken(requestSignal, token => this.identify(token, requestSignal, recheck));
  }

  accountLabel(account: string) {
    return this.identity?.account === account ? this.identity.label : undefined;
  }

  private requestSignal(signal?: AbortSignal, timeoutMs = 30_000) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  private async withToken<T>(signal: AbortSignal, run: (token: string) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const fixed = this.fixedToken();
    const token = fixed || await this.auth.token(signal);
    try {
      return await run(token);
    } catch (error) {
      if (!(error instanceof ChesoApiError) || error.status !== 401) throw error;
      if (fixed) {
        if (this.identity?.token === fixed) this.identity = undefined;
        throw new FixedTokenRejected();
      }
    }
    // Retry only after an explicit authentication rejection, using the same account check again.
    const refreshed = await this.auth.token(signal, token);
    try { return await run(refreshed); }
    catch (error) {
      if (error instanceof ChesoApiError && error.status === 401) throw new LoginRequired();
      throw error;
    }
  }

  private async identify(token: string, signal: AbortSignal, recheck = false): Promise<string> {
    if (!recheck && this.identity?.token === token) return this.identity.account;
    const user = (await this.send<WhoAmI>('/api/v1/whoami', token, signal, {}))?.user;
    const id = user?.user_id;
    const userId = typeof id === 'string' ? id.trim() : typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : '';
    const username = typeof user?.username === 'string' ? user.username.trim() : '';
    const subject = userId ? `id:${userId}` : username ? `username:${username}` : undefined;
    if (!subject) throw new Error('Cheso 未返回可识别的账号信息。');
    const account = createHash('sha256').update(subject).digest('hex');
    this.identity = { token, account, label: accountLabel(username, userId) };
    return account;
  }

  private async send<T>(path: string, token: string, signal: AbortSignal, {
    body, method, devSet, onUnconfirmed, allowEmpty,
  }: RequestOptions & { allowEmpty?: boolean }): Promise<T | undefined> {
    signal.throwIfAborted();
    const encoded = body ? JSON.stringify(body) : undefined;
    onUnconfirmed?.(true);
    const response = await fetch(this.base + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: {
        'x-cheso-token': token,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(devSet ? { 'X-Dev-Set': devSet } : {}),
      },
      body: encoded, redirect: 'error', cache: 'no-store', signal,
    });
    if (response.status === 401) {
      onUnconfirmed?.(false);
      await response.body?.cancel().catch(() => {});
      throw new ChesoApiError(401);
    }
    const raw = await response.text();
    if (response.ok && raw.length === 0 && allowEmpty) return;
    let payload;
    try { payload = JSON.parse(raw); }
    catch { payload = null; }
    // Cheso 也会在成功的 HTTP 响应中通过非零业务错误码报告失败。
    if (!response.ok || typeof payload?.code === 'number' && payload.code !== 0) {
      const header = response.headers.get('retry-after')?.trim();
      const retryAfter = !header ? 0 : /^\d+$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000);
      throw new ChesoApiError(response.status, payload?.code, retryAfter > 0 ? retryAfter : undefined);
    }
    if (!payload || typeof payload !== 'object') throw new ChesoApiError(response.status);
    // 兼容带 data 外层的响应和直接返回业务对象的接口。
    return (payload.data ?? payload) as T;
  }

  /** 由 Manager 核对读权限，为指定文件版本签发短期预览会话。 */
  previewSession(fileId: string, { version, signal, devSet }: {
    version?: number; signal?: AbortSignal; devSet?: string;
  } = {}): Promise<PreviewGrant> {
    return this.request('/api/v1/files/download_url', {
      body: { file_id: fileId, version, for_preview: true }, signal, devSet,
    });
  }

}
