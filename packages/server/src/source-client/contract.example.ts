import type { ReplayableSourceOptions } from "./contract.js";
import type { Duplex } from "node:stream";
export function replayableAttachment(
  expectedSourceServerId: string,
  ingressToken: string,
  channel: () => Promise<Duplex>,
): ReplayableSourceOptions {
  return { expectedSourceServerId, ingressToken, createConnection: channel };
}
