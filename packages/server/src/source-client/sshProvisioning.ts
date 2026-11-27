import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import type { IProviderProvisioningTargetService } from "@zcode/services";
import type { ProviderProvisioningSource } from "@zcode/services/node";
import {
  providerProvisioningErrorCodeSchema,
  type ProviderProvisioningSourceTrigger,
} from "@zcode/shared";
import {
  ProviderProvisioningEnvironmentCoordinator,
  ProviderProvisioningExecutionError,
} from "./providerProvisioningEnvironmentCoordinator.js";

export interface SshDeviceBinding {
  host: string;
  port: number;
  username: string;
  fingerprint: string;
  sourceServerId: string;
  membershipId: string;
}

function bindingKey(b: SshDeviceBinding): string {
  return createHash("sha256")
    .update(
      JSON.stringify([b.host, b.port, b.username, b.fingerprint, b.sourceServerId, b.membershipId]),
    )
    .digest("hex");
}

/** A private grant is a marker, not a credential; never persist the envelope or SSH password. */
export class DeviceGrants {
  constructor(private readonly directory: string) {}

  async has(binding: SshDeviceBinding): Promise<boolean> {
    try {
      const marker = await open(
        join(this.directory, bindingKey(binding)),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await marker.stat();
        return stat.isFile() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
      } finally {
        await marker.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async grant(binding: SshDeviceBinding): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      const marker = await open(join(this.directory, bindingKey(binding)), "wx", 0o600);
      await marker.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await this.has(binding)))
        throw error;
    }
  }
}

interface DeviceOwner {
  binding: SshDeviceBinding;
  isCurrent(): Promise<boolean>;
  source: ProviderProvisioningSource;
  target: IProviderProvisioningTargetService;
}

/** Only Host code can supply an owner. A challenge is consumed even when confirmation fails. */
export class SshProvisioningGate {
  readonly #challenges = new Map<string, { owner: DeviceOwner; key: string; until: number }>();
  readonly #lanes = new ProviderProvisioningEnvironmentCoordinator();
  constructor(
    private readonly grants: DeviceGrants,
    private readonly now = Date.now,
  ) {}

  challenge(owner: DeviceOwner): string {
    for (const [id, c] of this.#challenges)
      if (c.until <= this.now() || c.owner === owner) this.#challenges.delete(id);
    if (this.#challenges.size >= 128) throw new Error("ssh.confirmation-busy");
    const id = randomUUID();
    this.#challenges.set(id, {
      owner,
      key: bindingKey(owner.binding),
      until: this.now() + 120_000,
    });
    return id;
  }

  cancel(owner: DeviceOwner): void {
    for (const [id, c] of this.#challenges) if (c.owner === owner) this.#challenges.delete(id);
  }

  async confirm(token: string, owner: DeviceOwner): Promise<void> {
    const c = this.#challenges.get(token);
    this.#challenges.delete(token);
    if (
      !c ||
      c.owner !== owner ||
      c.key !== bindingKey(owner.binding) ||
      c.until <= this.now() ||
      !(await owner.isCurrent())
    )
      throw new Error("ssh.confirmation-expired");
    await this.grants.grant(owner.binding);
  }

  async activate(owner: DeviceOwner): Promise<{ dispose(): void }> {
    const current = async () => {
      if (!(await this.grants.has(owner.binding)) || !(await owner.isCurrent()))
        throw new Error("ssh.device-not-authorized");
    };
    await current();
    let live = true;
    const check = async () => {
      await current();
      if (!live) throw new Error("ssh.connection-closed");
    };
    const registration = this.#lanes.register(
      bindingKey(owner.binding),
      randomUUID(),
      async () => {
        await check();
        const syncId = randomUUID();
        const envelope = await owner.source.read(syncId).catch(() => {
          throw new ProviderProvisioningExecutionError(
            "ssh.provisioning-source-failed",
            "source-read-failed",
          );
        });
        // 读快照会等待本地 IO；其间断连或成员换代时绝不能开始向旧 Target 写入。
        await check();
        const result = await owner.target.apply(envelope).catch(() => {
          throw new ProviderProvisioningExecutionError(
            "ssh.provisioning-target-failed",
            "target-call-failed",
          );
        });
        if (
          result.syncId !== syncId ||
          (result.status !== "applied" && result.status !== "already-applied")
        ) {
          const code = providerProvisioningErrorCodeSchema.safeParse(result.errorCode);
          throw new ProviderProvisioningExecutionError(
            "ssh.provisioning-not-applied",
            code.success ? code.data : "target-apply-failed",
          );
        }
      },
      owner.binding.sourceServerId,
    );
    const dispose = () => {
      live = false;
      registration.dispose();
    };
    try {
      await registration.initialSync;
      await check();
      return { dispose };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  changed(trigger: ProviderProvisioningSourceTrigger): Promise<void> {
    return this.#lanes.requestAll(trigger);
  }
}
