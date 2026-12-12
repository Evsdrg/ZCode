import {
  Emitter,
  VSBuffer,
  SocketProtocol,
  ChannelClient,
  type IMessagePassingProtocol,
  type ISocket,
} from "@zcode/rpc";
import type { IServiceAccessor } from "@zcode/services";
import { RemoteServiceAccess } from "./remoteServiceAccess.js";

export interface WebSocketConnectionCloseEvent {
  code: number;
  reason: string;
  wasClean: boolean;
}

interface WebSocketConnectionOptions {
  onClose?: (event: WebSocketConnectionCloseEvent) => void;
  onOpenSocket?: (socket: WebSocket) => void;
  signal?: AbortSignal;
  /** 仅自部署 server 主连接开启：暴露 webRemoteControlRelayService 代理。 */
  webRemoteControlRelay?: boolean;
  /** 自部署 server 注册了 host-native 服务时开启对应代理。 */
  hostNative?: boolean;
  /**
   * 自部署 server 声明了 `managedWorktrees` 能力时开启 worktree 代理。
   * 代理对象不能证明远端注册了频道，因此只在 server-info 显式声明时创建。
   */
  managedWorktrees?: boolean;
}

function wrapBrowserWebSocket(ws: WebSocket): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();

  ws.binaryType = "arraybuffer";
  ws.addEventListener("message", (e) => {
    onData.fire(VSBuffer.wrap(new Uint8Array(e.data as ArrayBuffer)));
  });
  ws.addEventListener("close", () => {
    onClose.fire();
    onEnd.fire();
  });
  ws.addEventListener("error", () => {
    onClose.fire();
    onEnd.fire();
  });

  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(buffer.buffer as Uint8Array<ArrayBuffer>);
      }
    },
    end() {
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      ws.close();
    },
  };
}

export function connectViaWebSocket(
  wsUrl: string,
  options?: WebSocketConnectionOptions,
): Promise<IServiceAccessor> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const stop = () => ws.close();
    if (options?.signal?.aborted) stop();
    else options?.signal?.addEventListener("abort", stop, { once: true });
    const connection = new AbortController();

    ws.addEventListener("error", () => {
      if (!settled) {
        reject(new Error(`WebSocket connection failed: ${wsUrl}`));
      }
    });
    ws.addEventListener("close", (event) => {
      options?.signal?.removeEventListener("abort", stop);
      connection.abort();
      options?.onClose?.({
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      });

      if (!settled) {
        reject(
          new Error(
            event.reason
              ? `WebSocket closed before ready: ${event.reason}`
              : `WebSocket closed before ready (${event.code})`,
          ),
        );
      }
    });

    ws.addEventListener("open", () => {
      settled = true;
      options?.onOpenSocket?.(ws);
      const socket = wrapBrowserWebSocket(ws);
      resolve(
        connectViaProtocol(new SocketProtocol(socket), {
          signal: connection.signal,
          webRemoteControlRelay: options?.webRemoteControlRelay,
          hostNative: options?.hostNative,
          managedWorktrees: options?.managedWorktrees,
        }),
      );
    });
  });
}

export function connectViaProtocol(
  protocol: IMessagePassingProtocol,
  options: {
    windowProjectDirectory?: boolean;
    webRemoteControlRelay?: boolean;
    hostNative?: boolean;
    managedWorktrees?: boolean;
    signal?: AbortSignal;
  } = {},
): IServiceAccessor {
  const client = new ChannelClient(protocol);
  // bridge 只释放传输时，旧 RPC 会永久等待，发送前已 claim 的草稿也无法进入失败恢复。
  // 生命周期由调用方持有；终结时复用 ChannelClient 的统一拒绝，包括等待 Initialize 的请求。
  const dispose = () => client.dispose();
  if (options.signal?.aborted) dispose();
  else options.signal?.addEventListener("abort", dispose, { once: true });
  const { managedWorktrees, ...remoteOptions } = options;
  return new RemoteServiceAccess(client, {
    ...remoteOptions,
    // server-info 的单一能力位在浏览器侧展开成两个代理开关：设置页读 inventory，
    // composer/fork 入口读 worktrees。两者由同一份服务装配提供，不可拆开。
    ...(managedWorktrees
      ? { managedWorktreeService: true, managedWorktreeInventoryService: true }
      : {}),
  });
}
