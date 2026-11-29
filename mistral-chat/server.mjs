import express from "express";
import { pathToFileURL } from "node:url";
import { Mistral } from "@mistralai/mistralai";

const PORT = Number(process.env.PORT) || 3002;
const MODEL = process.env.MISTRAL_CHAT_MODEL || "mistral-small-latest";
const MAX_TURNS = 40;
const MAX_CHARS = 20000;

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

function localHost(host) {
  const name = String(host || "").toLowerCase().split(":")[0];
  return LOCAL_HOSTNAMES.has(name);
}

function apiKey() {
  return process.env.MISTRAL_API_KEY || "";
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

  app.use(express.static(new URL("public", import.meta.url).pathname));

  app.get("/api/health", (req, res) => {
    res.json({ ok: true, model: MODEL, keyConfigured: Boolean(apiKey()) });
  });

  app.post("/api/chat", async (req, res) => {
    const problem = validateHistory(req.body && req.body.messages);
    if (problem) return fail(res, 400, "BAD_REQUEST", problem);
    if (!apiKey()) {
      return fail(res, 503, "NO_API_KEY", "Set MISTRAL_API_KEY on the server, then restart.");
    }

    const client = new Mistral({ apiKey: apiKey() });
    const controller = new AbortController();
    res.on("close", () => controller.abort());

    try {
      const stream = await client.chat.stream({
        model: MODEL,
        messages: req.body.messages,
      }, { signal: controller.signal });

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
      send("meta", { model: MODEL });

      let text = "";
      for await (const event of stream) {
        const delta = event.data?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta && text.length + delta.length <= 100000) {
          text += delta;
          send("delta", { text: delta });
        }
      }
      if (!text.trim()) throw new Error("The response ended without a text result.");
      send("done", { message: { role: "assistant", content: text } });
      res.end();
    } catch (error) {
      if (res.headersSent) {
        const message = error.name === "AbortError" ? "Stopped." : "The stream failed partway through.";
        res.write(`event: error\ndata: ${JSON.stringify({ message })}\n\n`);
        res.end();
        return;
      }
      const status = error.status === 401 || error.status === 403 ? error.status : 502;
      fail(res, status, "PROVIDER_ERROR", "Mistral could not complete the request (HTTP " + (error.status || "unknown") + ").");
    }
  });

  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApp().listen(PORT, "127.0.0.1", () => {
    console.log(`mistral-chat on http://127.0.0.1:${PORT} (model ${MODEL}, key ${apiKey() ? "configured" : "missing"})`);
  });
}
