import express from "express";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const PORT = Number(process.env.PORT) || 3002;
const UPSTREAM_TIMEOUT_MS = Number(process.env.CHAT_TIMEOUT_MS) || 120000;
const MAX_TURNS = 40;
const MAX_CHARS = 20000;

function model() {
  return process.env.CHAT_MODEL || "mistral-small-latest";
}

function base() {
  return (process.env.OMNIROUTE_BASE || "http://127.0.0.1:20128/v1").replace(/\/+$/, "");
}

function bearerToken() {
  return process.env.OMNIROUTE_API_KEY || process.env.MISTRAL_API_KEY || "";
}

function publicDir() {
  return path.join(fileURLToPath(new URL(".", import.meta.url)), "public");
}

function localHost(host) {
  const name = String(host || "").toLowerCase().split(":")[0];
  return new Set(["127.0.0.1", "localhost", "[::1]"]).has(name);
}

function fail(res, status, code, message) {
  res.status(status).json({ error: { message, type: "chat_error", code } });
}

function validateHistory(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return "Send messages as a non-empty array.";
  }
  if (messages.length > MAX_TURNS) {
    return `History is up to ${MAX_TURNS} messages.`;
  }
  for (const m of messages) {
    if (!m || !["user", "assistant"].includes(m.role) || typeof m.content !== "string") {
      return "Each message needs a role of user or assistant and text content.";
    }
    if (m.content.length > MAX_CHARS) {
      return `Each message is up to ${MAX_CHARS} characters.`;
    }
  }
  if (messages[messages.length - 1].role !== "user") {
    return "The last message must be from the user.";
  }
  return null;
}

function sseFrames(body, signal) {
  const decoder = new TextDecoder();
  let buffer = "";
  async function* frames() {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          yield buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (signal && signal.aborted) return;
    if (buffer.trim()) yield buffer;
  }
  return frames();
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));

  app.use((req, res, next) => {
    if (!localHost(req.headers.host)) {
      return fail(res, 403, "bad_host", "This server only answers on 127.0.0.1.");
    }
    const origin = req.headers.origin;
    if (origin && !localHost(origin.replace(/^http:\/\//, ""))) {
      return fail(res, 403, "bad_origin", "Cross-origin requests are refused.");
    }
    next();
  });

  app.use(express.static(publicDir()));

  app.get("/", (req, res) => {
    res.sendFile(path.join(publicDir(), "index.html"), error => {
      if (error) fail(res, 500, "PAGE_MISSING", "The chat page is missing from the install.");
    });
  });

  app.get("/api/health", (req, res) => {
    res.json({ ok: true, model: model(), base: base(), keyConfigured: Boolean(bearerToken()) });
  });

  app.post("/api/chat", async (req, res) => {
    const problem = validateHistory(req.body && req.body.messages);
    if (problem) return fail(res, 400, "BAD_REQUEST", problem);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    res.on("close", () => controller.abort());

    try {
      const up = await fetch(`${base()}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(bearerToken() ? { authorization: `Bearer ${bearerToken()}` } : {}),
        },
        body: JSON.stringify({ model: model(), messages: req.body.messages, stream: true }),
        signal: controller.signal,
      });
      if (!up.ok) {
        clearTimeout(timer);
        const detail = await up.text().catch(() => "");
        let reason = "";
        try { reason = JSON.parse(detail).error?.message || detail; } catch { reason = detail; }
        reason = String(reason || "").replace(/\s+/g, " ").trim().slice(0, 300);
        const status = up.status === 401 || up.status === 403 ? up.status : 502;
        return fail(res, status, "PROVIDER_ERROR", "OmniRoute could not complete the request (HTTP " + up.status + ")." + (reason ? " OmniRoute says: " + reason : ""));
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      });
      const send = (event, data) => {
        if (!res.destroyed && !res.writableEnded) {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        }
      };
      send("meta", { model: model(), base: base() });

      let text = "";
      for await (const frame of sseFrames(up.body, controller.signal)) {
        const line = frame.split("\n").find(l => l.startsWith("data: "));
        if (!line) continue;
        const data = line.slice(6).trim();
        if (data === "[DONE]") break;
        let parsed;
        try { parsed = JSON.parse(data); } catch { continue; }
        const delta = parsed.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta && text.length + delta.length <= 100000) {
          text += delta;
          send("delta", { text: delta });
        }
      }
      clearTimeout(timer);
      if (!text.trim()) {
        send("error", { message: "The response ended without a text result." });
        res.end();
        return;
      }
      send("done", { message: { role: "assistant", content: text } });
      res.end();
    } catch (error) {
      clearTimeout(timer);
      if (res.headersSent) {
        const message = error.name === "AbortError" ? "Stopped." : "The stream failed partway through.";
        res.write(`event: error\ndata: ${JSON.stringify({ message })}\n\n`);
        res.end();
        return;
      }
      if (error.name === "AbortError") {
        return fail(res, 504, "PROVIDER_TIMEOUT", "OmniRoute did not answer in time.");
      }
      fail(res, 502, "PROVIDER_UNREACHABLE", "OmniRoute is not reachable at " + base() + ".");
    }
  });

  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApp().listen(PORT, "127.0.0.1", () => {
    console.log(`mistral-chat on http://127.0.0.1:${PORT} (model ${model()}, via ${base()})`);
    console.log(`page served from ${publicDir()}`);
  });
}
