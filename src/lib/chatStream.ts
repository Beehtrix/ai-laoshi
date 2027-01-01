// R3-4 受限同源文本流：SSE 分帧、序号重排、取消后迟到丢弃与中断结果（纯逻辑，可在本地隔离流中测试）

export type ChatStreamEvent =
  | { type: 'delta'; seq?: number; text: string }
  | { type: 'done'; seq?: number; model?: string; finishReason?: string }
  | { type: 'error'; seq?: number; code: string };

export interface ChatStreamOutcome {
  status: 'completed' | 'aborted' | 'interrupted';
  text: string;
  model?: string;
  finishReason?: string;
  code?: string;
}

export interface StreamReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array | string }>;
  cancel?: (reason?: unknown) => Promise<void> | void;
}

function validSeq(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

// SSE 分帧：只处理 data 行，按空行派发；任意网络切块与 CRLF 均可重组，半帧直接丢弃
export class SseFrameParser {
  private lineBuffer = '';
  private dataLines: string[] = [];
  private readonly onEvent: (event: ChatStreamEvent) => void;

  constructor(onEvent: (event: ChatStreamEvent) => void) {
    this.onEvent = onEvent;
  }

  push(text: string): void {
    if (!text) return;
    this.lineBuffer += text;
    let nl = this.lineBuffer.indexOf('\n');
    while (nl >= 0) {
      let line = this.lineBuffer.slice(0, nl);
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.handleLine(line);
      nl = this.lineBuffer.indexOf('\n');
    }
  }

  end(): void {
    // 流在半帧处断开：未以空行收尾的内容不可信，不能当作已核正文
    this.lineBuffer = '';
    this.dataLines = [];
  }

  private handleLine(line: string): void {
    if (line === '') {
      this.dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const idx = line.indexOf(':');
    const field = idx === -1 ? line : line.slice(0, idx);
    if (field !== 'data') return;
    let value = idx === -1 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    this.dataLines.push(value);
  }

  private dispatch(): void {
    if (this.dataLines.length === 0) return;
    const data = this.dataLines.join('\n');
    this.dataLines = [];
    this.emitData(data);
  }

  private emitData(data: string): void {
    if (data === '[DONE]') {
      this.onEvent({ type: 'done' });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      this.onEvent({ type: 'error', code: 'bad_frame' });
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      this.onEvent({ type: 'error', code: 'bad_frame' });
      return;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.type === 'delta') {
      if (typeof obj.text !== 'string') return;
      const seq = validSeq(obj.seq);
      this.onEvent({ type: 'delta', text: obj.text, ...(seq !== undefined ? { seq } : {}) });
      return;
    }
    if (obj.type === 'done') {
      const seq = validSeq(obj.seq);
      this.onEvent({
        type: 'done',
        ...(seq !== undefined ? { seq } : {}),
        ...(typeof obj.model === 'string' ? { model: obj.model } : {}),
        ...(typeof obj.finishReason === 'string' ? { finishReason: obj.finishReason } : {}),
      });
      return;
    }
    if (obj.type === 'error') {
      const seq = validSeq(obj.seq);
      this.onEvent({
        type: 'error',
        code: typeof obj.code === 'string' && obj.code ? obj.code : 'stream_error',
        ...(seq !== undefined ? { seq } : {}),
      });
      return;
    }
    // 兼容上游直通形状（旧式增量），仍受同源服务端约束
    if (Array.isArray(obj.choices)) {
      const choice = obj.choices[0] as Record<string, unknown> | undefined;
      if (choice && typeof choice === 'object') {
        const delta = choice.delta as Record<string, unknown> | undefined;
        const message = choice.message as Record<string, unknown> | undefined;
        const text =
          delta && typeof delta.content === 'string'
            ? delta.content
            : message && typeof message.content === 'string'
              ? message.content
              : '';
        if (text) this.onEvent({ type: 'delta', text });
        if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
          this.onEvent({ type: 'done', finishReason: choice.finish_reason });
        }
        return;
      }
    }
    this.onEvent({ type: 'error', code: 'bad_frame' });
  }
}

// 按服务端 seq 顺序应用增量：乱序先入缓冲，重复或过期序号忽略，错误/结束后迟到分片丢弃
export class ChatStreamAccumulator {
  text = '';
  model: string | undefined;
  finishReason: string | undefined;
  completed = false;
  error: string | undefined;
  closed = false;
  private nextSeq = 1;
  private readonly pending = new Map<number, ChatStreamEvent>();

  push(event: ChatStreamEvent): { delta: string; terminal?: 'done' | 'error'; applied: boolean } {
    if (this.closed) return { delta: '', applied: false };
    if (typeof event.seq === 'number') {
      if (event.seq < this.nextSeq) return { delta: '', applied: false };
      if (!this.pending.has(event.seq)) this.pending.set(event.seq, event);
      let delta = '';
      let terminal: 'done' | 'error' | undefined;
      while (!this.closed && this.pending.has(this.nextSeq)) {
        const next = this.pending.get(this.nextSeq)!;
        this.pending.delete(this.nextSeq);
        this.nextSeq += 1;
        const applied = this.apply(next);
        delta += applied.delta;
        if (applied.terminal) terminal = applied.terminal;
      }
      return { delta, ...(terminal ? { terminal } : {}), applied: true };
    }
    const applied = this.apply(event);
    return {
      delta: applied.delta,
      ...(applied.terminal ? { terminal: applied.terminal } : {}),
      applied: applied.applied,
    };
  }

  private apply(event: ChatStreamEvent): { delta: string; terminal?: 'done' | 'error'; applied: boolean } {
    if (this.closed) return { delta: '', applied: false };
    if (event.type === 'delta') {
      if (!event.text) return { delta: '', applied: true };
      this.text += event.text;
      return { delta: event.text, applied: true };
    }
    if (event.type === 'done') {
      this.completed = true;
      this.closed = true;
      if (event.model) this.model = event.model;
      this.finishReason = event.finishReason;
      this.pending.clear();
      return { delta: '', terminal: 'done', applied: true };
    }
    this.error = event.code || 'stream_error';
    this.closed = true;
    this.pending.clear();
    return { delta: '', terminal: 'error', applied: true };
  }

  abort(): void {
    this.closed = true;
    this.pending.clear();
  }

  finish(): { completed: boolean; error?: string } {
    if (this.completed) return { completed: true };
    return { completed: false, error: this.error ?? 'stream_incomplete' };
  }
}

export interface ConsumeChatStreamOptions {
  onDelta?: (textSoFar: string) => void;
  signal?: AbortSignal;
}

// 读取任意本地隔离流 reader：分片解码、乱序重排、中断保留已核部分、取消后迟到不再应用
export async function consumeChatStream(
  reader: StreamReaderLike,
  options: ConsumeChatStreamOptions = {},
): Promise<ChatStreamOutcome> {
  const acc = new ChatStreamAccumulator();
  const parser = new SseFrameParser((event) => {
    acc.push(event);
  });
  const decoder = new TextDecoder();
  const signal = options.signal;
  let aborted = Boolean(signal?.aborted);
  let abortHandler: (() => void) | null = null;
  const abortPromise = signal
    ? new Promise<'aborted'>((resolve) => {
        if (signal.aborted) {
          resolve('aborted');
          return;
        }
        abortHandler = () => {
          aborted = true;
          resolve('aborted');
        };
        signal.addEventListener('abort', abortHandler, { once: true });
      })
    : null;
  const cleanupAbort = () => {
    if (signal && abortHandler) {
      signal.removeEventListener('abort', abortHandler);
      abortHandler = null;
    }
  };
  const cancelReader = () => {
    try {
      const result = reader.cancel?.('aborted');
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // 取消失败不影响已保留的已核部分
    }
  };
  const modelPart = () => (acc.model ? { model: acc.model } : {});
  const abortedOutcome = (): ChatStreamOutcome => {
    acc.abort();
    return { status: 'aborted', text: acc.text, ...modelPart(), code: 'aborted' };
  };
  let lastNotified = '';
  const emitProgress = () => {
    if (signal?.aborted || acc.text === lastNotified) return;
    lastNotified = acc.text;
    try {
      options.onDelta?.(acc.text);
    } catch {
      // 进度回调异常不打断流读取
    }
  };
  const readWithAbort = async (): Promise<
    | { kind: 'read'; result: { done: boolean; value?: Uint8Array | string } }
    | { kind: 'aborted' }
    | { kind: 'error'; error: unknown }
  > => {
    if (signal?.aborted) return { kind: 'aborted' };
    const readPromise = Promise.resolve()
      .then(() => reader.read())
      .then(
        (result) => ({ kind: 'read' as const, result }),
        (error) => ({ kind: 'error' as const, error }),
      );
    if (!abortPromise) return await readPromise;
    return await Promise.race([
      readPromise,
      abortPromise.then(() => ({ kind: 'aborted' as const })),
    ]);
  };

  try {
    if (aborted) {
      cancelReader();
      return abortedOutcome();
    }
    let endedNaturally = false;
    for (;;) {
      const step = await readWithAbort();
      if (step.kind === 'aborted' || signal?.aborted) {
        cancelReader();
        return abortedOutcome();
      }
      if (step.kind === 'error') {
        if (signal?.aborted) {
          cancelReader();
          return abortedOutcome();
        }
        return {
          status: 'interrupted',
          text: acc.text,
          ...modelPart(),
          code: 'stream_disconnected',
        };
      }
      if (step.result.done) {
        endedNaturally = true;
        break;
      }
      const value = step.result.value;
      if (typeof value === 'string') {
        parser.push(value);
      } else if (value && value.length > 0) {
        parser.push(decoder.decode(value, { stream: true }));
      }
      emitProgress();
      if (acc.closed) {
        cancelReader();
        break;
      }
    }
    if (endedNaturally) {
      const tail = decoder.decode();
      if (tail) parser.push(tail);
      parser.end();
      emitProgress();
    }
  } finally {
    cleanupAbort();
  }

  if (signal?.aborted) {
    cancelReader();
    return abortedOutcome();
  }
  const fin = acc.finish();
  if (fin.completed) {
    return { status: 'completed', text: acc.text, ...modelPart(),
      ...(acc.finishReason ? { finishReason: acc.finishReason } : {}) };
  }
  return {
    status: 'interrupted',
    text: acc.text,
    ...modelPart(),
    code: fin.error ?? 'stream_incomplete',
  };
}
