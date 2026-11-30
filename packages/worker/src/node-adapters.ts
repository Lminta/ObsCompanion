import fs from "node:fs/promises";
import path from "node:path";
import type {
  HttpClient,
  HttpRequest,
  HttpResponse,
  VaultFS,
  VaultFileStat,
} from "@obs-companion/core";
import { normalizeVaultPath } from "@obs-companion/core";

export class NodeVaultFS implements VaultFS {
  readonly vaultRoot: string;

  constructor(vaultRoot: string) {
    this.vaultRoot = path.resolve(vaultRoot);
  }

  resolvePath(vaultPath: string): string {
    const norm = normalizeVaultPath(vaultPath);
    const full = path.resolve(this.vaultRoot, norm);
    if (full !== this.vaultRoot && !full.startsWith(`${this.vaultRoot}${path.sep}`)) {
      throw new Error(`Vault path escapes root: ${vaultPath}`);
    }
    return full;
  }

  async resolveSafePath(vaultPath: string): Promise<string> {
    const full = this.resolvePath(vaultPath);
    const root = await fs.realpath(this.vaultRoot);
    let ancestor = full;
    while (true) {
      try {
        const resolved = await fs.realpath(ancestor);
        if (resolved !== path.resolve(root, path.relative(this.vaultRoot, ancestor))) {
          throw new Error(`Vault path uses a symbolic link: ${vaultPath}`);
        }
        return full;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT" || ancestor === this.vaultRoot) throw err;
        // A broken symlink also reports ENOENT on realpath.
        if (await fs.lstat(ancestor).then(() => true, () => false)) throw err;
        ancestor = path.dirname(ancestor);
      }
    }
  }

  async listFiles(vaultDir = ""): Promise<VaultFileStat[]> {
    const out: VaultFileStat[] = [];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }

      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          await walk(abs, rel);
        } else if (entry.isFile()) {
          try {
            const st = await fs.stat(abs);
            out.push({ path: rel, size: st.size, mtime: st.mtimeMs });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
        }
      }
    };

    const prefix = normalizeVaultPath(vaultDir);
    await walk(this.resolvePath(prefix), prefix);
    return out;
  }

  async exists(vaultPath: string): Promise<boolean> {
    try {
      await fs.access(this.resolvePath(vaultPath));
      return true;
    } catch {
      return false;
    }
  }

  async readBinary(vaultPath: string): Promise<Uint8Array> {
    const buf = await fs.readFile(this.resolvePath(vaultPath));
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async readText(vaultPath: string): Promise<string> {
    return fs.readFile(this.resolvePath(vaultPath), "utf8");
  }

  async writeBinary(vaultPath: string, data: Uint8Array): Promise<void> {
    const abs = this.resolvePath(vaultPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, data);
  }

  async writeText(vaultPath: string, content: string): Promise<void> {
    const abs = this.resolvePath(vaultPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }

  async deleteFile(vaultPath: string): Promise<void> {
    try {
      await fs.unlink(this.resolvePath(vaultPath));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  async ensureDir(vaultDir: string): Promise<void> {
    const norm = normalizeVaultPath(vaultDir);
    if (!norm) return;
    await fs.mkdir(this.resolvePath(norm), { recursive: true });
  }
}

export class NodeHttpClient implements HttpClient {
  async request(req: HttpRequest): Promise<HttpResponse> {
    const controller = new AbortController();
    const timer =
      req.timeoutMs !== undefined
        ? setTimeout(() => controller.abort(), req.timeoutMs)
        : undefined;

    try {
      const init: RequestInit = {
        method: req.method ?? "GET",
        headers: req.headers,
        signal: controller.signal,
      };
      if (req.body !== undefined) {
        init.body =
          typeof req.body === "string"
            ? req.body
            : new Uint8Array(req.body);
      }

      const res = await fetch(req.url, init);
      const ab = await res.arrayBuffer();
      const body = new Uint8Array(ab);
      const headers: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });

      const decoder = new TextDecoder();
      return {
        status: res.status,
        headers,
        body,
        text: () => decoder.decode(body),
        json: <T = unknown>() => JSON.parse(decoder.decode(body)) as T,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
