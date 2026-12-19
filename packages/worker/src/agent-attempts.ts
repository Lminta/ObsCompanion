import fs from "node:fs/promises";
import { AGENT_ATTEMPTS_DIR, joinVaultPath, sha256Text } from "@obs-companion/core";
import type { NodeVaultFS } from "./node-adapters.ts";

// A null receipt reserves an attempt before the agent starts. An interrupted run
// therefore stays paused across worker restarts, just like a recorded failure.
export class AgentAttempts {
  private readonly vault: NodeVaultFS;

  constructor(vault: NodeVaultFS) {
    this.vault = vault;
  }

  private path(key: string): string {
    return joinVaultPath(AGENT_ATTEMPTS_DIR, `${sha256Text(key)}.json`);
  }

  async read<T>(key: string): Promise<T | null | undefined> {
    const path = await this.vault.resolveSafePath(this.path(key));
    try {
      const content = await fs.readFile(path, "utf8");
      return content ? JSON.parse(content) as T | null : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  async begin(key: string, retry: boolean): Promise<boolean> {
    const relative = this.path(key);
    const path = await this.vault.resolveSafePath(relative);
    await this.vault.ensureDir(AGENT_ATTEMPTS_DIR);
    if (retry) {
      await this.finish(key, null);
      return true;
    }
    try {
      await fs.writeFile(path, "null", { flag: "wx", mode: 0o600 });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  }

  async finish<T>(key: string, outcome: T): Promise<void> {
    const relative = this.path(key);
    const path = await this.vault.resolveSafePath(relative);
    const temporary = await this.vault.resolveSafePath(`${relative}.tmp`);
    await this.vault.ensureDir(AGENT_ATTEMPTS_DIR);
    await fs.writeFile(temporary, JSON.stringify(outcome), { mode: 0o600 });
    await fs.rename(temporary, path);
  }
}
