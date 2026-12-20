import { describe, expect, it } from "vitest";
import { VSBuffer } from "@zcode/rpc";
import {
  WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS,
  encodeWebRemoteControlRpcTransportMessage,
  measureWebRemoteControlRpcRelayEnvelopeBytes,
  type WebRemoteControlRpcTransportFramePayload,
  type WebRemoteControlRpcTransportPayload,
} from "@zcode/shared";
import { createAcknowledgedWebRemoteControlRelayProtocol } from "./webRemoteControlAcknowledgedRelayProtocol.js";

const identity = { bridgeSessionId: "bridge-1", bridgeGeneration: 1 };

function bytes(length: number, fill = 7): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

function createAdapter() {
  const sent: WebRemoteControlRpcTransportPayload[] = [];
  const adapter = createAcknowledgedWebRemoteControlRelayProtocol({
    ...identity,
    sendFrame: (payload) => {
      sent.push(payload);
      return true;
    },
  });
  return { adapter, sent };
}

describe("自部署 acknowledged relay 协议适配", () => {
  it("出站按 1 MiB 物理帧上限分片，且未 ACK 前不推进下一条消息", () => {
    const { adapter, sent } = createAdapter();
    const payload = bytes(2.5 * 1024 * 1024);
    adapter.protocol.send(VSBuffer.wrap(payload));
    expect(sent.length).toBeGreaterThan(1);
    const frames = sent as WebRemoteControlRpcTransportFramePayload[];
    expect(new Set(frames.map((frame) => frame.messageSeq))).toEqual(new Set([1]));
    expect(frames.map((frame) => frame.seq)).toEqual(frames.map((_, index) => index + 1));
    for (const frame of frames) {
      expect(measureWebRemoteControlRpcRelayEnvelopeBytes(frame)).toBeLessThanOrEqual(
        WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes,
      );
    }
    expect(adapter.unacknowledgedBytes).toBeGreaterThan(0);

    // 物理 seq 不能当 ACK；只有完整消息交付后的累计 messageSeq 才能释放重放缓冲。
    adapter.acceptPayload({ zcode_type: "rpc-frame-ack", ...identity, ackMessageSeq: 1 });
    expect(adapter.isDegraded()).toBe(false);
    expect(adapter.unacknowledgedBytes).toBe(0);
    adapter.dispose();
  });

  it("完整消息未 ACK 前重放原批次，且不刷新 queuedAt", () => {
    const { adapter, sent } = createAdapter();
    adapter.protocol.send(VSBuffer.wrap(bytes(1024)));
    expect(sent).toHaveLength(1);
    expect(adapter.replayUnacknowledged()).toBe(true);
    expect(sent).toHaveLength(2);
    const frames = sent as WebRemoteControlRpcTransportFramePayload[];
    expect(frames[1]).toMatchObject({ seq: frames[0]!.seq, messageSeq: frames[0]!.messageSeq });
    adapter.dispose();
  });

  it("入站多片消息完整组装后才投递，并按累计 messageSeq 回 ACK", () => {
    const { adapter, sent } = createAdapter();
    const inbound: Uint8Array[] = [];
    adapter.protocol.onMessage((buffer) => inbound.push(new Uint8Array(buffer.buffer)));
    const payloadBytes = bytes(Math.floor(2.2 * 1024 * 1024));
    const frames = encodeWebRemoteControlRpcTransportMessage(payloadBytes, {
      ...identity,
      firstPhysicalSeq: 1,
      messageSeq: 1,
    });
    for (const frame of frames) adapter.acceptPayload(frame);
    expect(inbound).toHaveLength(1);
    expect(inbound[0]!.byteLength).toBe(payloadBytes.byteLength);
    const ack = sent.find((frame) => frame.zcode_type === "rpc-frame-ack");
    expect(ack).toMatchObject({ zcode_type: "rpc-frame-ack", ackMessageSeq: 1 });
    adapter.dispose();
  });

  it("超过已完整发送 messageSeq 的 future ACK 进入 degraded", () => {
    const { adapter } = createAdapter();
    const faults: string[] = [];
    adapter.onDegraded((fault) => faults.push(fault.reasonCode));
    adapter.protocol.send(VSBuffer.wrap(bytes(1024)));
    adapter.acceptPayload({ zcode_type: "rpc-frame-ack", ...identity, ackMessageSeq: 2 });
    expect(adapter.isDegraded()).toBe(true);
    expect(faults).toEqual(["remote.rpcFrame.futureAck"]);
    adapter.dispose();
  });

  it("畸形 rpc-frame payload 进入 degraded", () => {
    const { adapter } = createAdapter();
    const faults: string[] = [];
    adapter.onDegraded((fault) => faults.push(fault.reasonCode));
    expect(
      adapter.acceptPayload({
        zcode_type: "rpc-frame",
        ...identity,
        seq: 1,
        messageSeq: 1,
        fragmentIndex: 0,
        fragmentCount: 1,
        messageBytes: 3,
        checksum: { algorithm: "crc32", value: "00000000" },
        dataBase64: "AAAA",
      }),
    ).toBe(true);
    expect(adapter.isDegraded()).toBe(true);
    expect(faults[0]).toBe("remote.rpcFrame.checksumMismatch");
    adapter.dispose();
  });

  it("identity 不匹配的入站帧被忽略且不降级", () => {
    const { adapter } = createAdapter();
    expect(
      adapter.acceptPayload({
        zcode_type: "rpc-frame-ack",
        bridgeSessionId: "other",
        bridgeGeneration: 1,
        ackMessageSeq: 1,
      }),
    ).toBe(false);
    expect(adapter.isDegraded()).toBe(false);
    adapter.dispose();
  });
});
