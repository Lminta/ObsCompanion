import { requestUrl } from "obsidian";
import type { HttpClient, HttpRequest, HttpResponse } from "@obs-companion/core";

export class ObsidianHttpTimeoutError extends Error {}

/**
 * HttpClient implementation using Obsidian's built-in CORS-free `requestUrl`.
 * Works on both Linux Desktop and Android Mobile WebView.
 */
export class ObsidianHttpClient implements HttpClient {
  async request(req: HttpRequest): Promise<HttpResponse> {
    let body: string | ArrayBuffer | undefined;
    if (typeof req.body === "string") {
      body = req.body;
    } else if (req.body instanceof Uint8Array) {
      const copy = new Uint8Array(req.body.byteLength);
      copy.set(req.body);
      body = copy.buffer;
    }

    const execute = requestUrl({
      url: req.url,
      method: req.method ?? "GET",
      headers: req.headers,
      body,
      throw: false,
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = await (req.timeoutMs === undefined
      ? execute
      : Promise.race([
          execute,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new ObsidianHttpTimeoutError(`HTTP timeout after ${req.timeoutMs}ms`)),
              req.timeoutMs,
            );
          }),
        ])).finally(() => clearTimeout(timer));

    const bytes = new Uint8Array(response.arrayBuffer);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(response.headers)) {
      headers[k.toLowerCase()] = v;
    }

    const decoder = new TextDecoder();
    return {
      status: response.status,
      headers,
      body: bytes,
      text: () => decoder.decode(bytes),
      json: <T = unknown>() => JSON.parse(decoder.decode(bytes)) as T,
    };
  }
}
