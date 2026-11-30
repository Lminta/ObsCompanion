import type { DataAdapter } from "obsidian";
import type { VaultFS, VaultFileStat } from "@obs-companion/core";
import { dirnameVaultPath, normalizeVaultPath } from "@obs-companion/core";

/**
 * VaultFS implementation backed by Obsidian's low-level DataAdapter.
 * Works identically on Linux Desktop and Android Mobile, including dotfiles
 * such as `.obs-companion/inbox/` and `.obs-companion/sync-state.json`.
 */
export class ObsidianVaultFS implements VaultFS {
  private readonly adapter: DataAdapter;

  constructor(adapter: DataAdapter) {
    this.adapter = adapter;
  }

  async listFiles(vaultDir = ""): Promise<VaultFileStat[]> {
    const out: VaultFileStat[] = [];

    const walk = async (dir: string): Promise<void> => {
      let listed;
      try {
        listed = await this.adapter.list(dir);
      } catch {
        return;
      }

      for (const filePath of listed.files) {
        const norm = normalizeVaultPath(filePath);
        const stat = await this.adapter.stat(norm).catch(() => null);
        out.push({
          path: norm,
          size: stat?.size ?? 0,
          mtime: stat?.mtime ?? 0,
        });
      }

      for (const folderPath of listed.folders) {
        const norm = normalizeVaultPath(folderPath);
        if (norm === ".git" || norm.startsWith(".git/")) continue;
        await walk(norm);
      }
    };

    await walk(normalizeVaultPath(vaultDir));
    return out;
  }

  async exists(vaultPath: string): Promise<boolean> {
    return this.adapter.exists(normalizeVaultPath(vaultPath));
  }

  async readBinary(vaultPath: string): Promise<Uint8Array> {
    const ab = await this.adapter.readBinary(normalizeVaultPath(vaultPath));
    return new Uint8Array(ab);
  }

  async readText(vaultPath: string): Promise<string> {
    return this.adapter.read(normalizeVaultPath(vaultPath));
  }

  async writeBinary(vaultPath: string, data: Uint8Array): Promise<void> {
    const norm = normalizeVaultPath(vaultPath);
    const parent = dirnameVaultPath(norm);
    if (parent) {
      await this.ensureDir(parent);
    }
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    await this.adapter.writeBinary(norm, copy.buffer);
  }

  async writeText(vaultPath: string, content: string): Promise<void> {
    const norm = normalizeVaultPath(vaultPath);
    const parent = dirnameVaultPath(norm);
    if (parent) {
      await this.ensureDir(parent);
    }
    await this.adapter.write(norm, content);
  }

  async deleteFile(vaultPath: string): Promise<void> {
    const norm = normalizeVaultPath(vaultPath);
    if (await this.adapter.exists(norm)) {
      await this.adapter.remove(norm);
    }
  }

  async ensureDir(vaultDir: string): Promise<void> {
    const norm = normalizeVaultPath(vaultDir);
    if (!norm) return;
    const segments = norm.split("/");
    let current = "";
    for (const seg of segments) {
      current = current ? `${current}/${seg}` : seg;
      if (!(await this.adapter.exists(current))) {
        await this.adapter.mkdir(current);
      }
    }
  }
}
