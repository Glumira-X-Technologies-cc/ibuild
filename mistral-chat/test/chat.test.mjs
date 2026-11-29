import net from "node:net";
import http from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server.mjs";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function startMockUpstream(handler) {
  return new Promise(resolve => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => {
      resolve({ srv, base: `http://127.0.0.1:${srv.address().port}/v1` });
    });
  });
}

function streamChunks() {
  return (req, res) => {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const pieces = ["Hel", "lo", " there"];
      for (const piece of pieces) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  };
}

async function readSse(res) {
  const text = await res.text();
  const events = [];
  for (const frame of text.split("\n\n").filter(f => f.trim())) {
    const event = (frame.match(/^event: (.+)$/m) || [])[1];
    const data = JSON.parse((frame.match(/^data: (.+)$/m) || [])[1] || "{}");
    events.push({ event, data });
  }
  return events;
}

test("chat server endpoints", async t => {
  delete process.env.OMNIROUTE_API_KEY;
  delete process.env.MISTRAL_API_KEY;

  await t.test("health reports model, base and key state without leaking the key", async () => {
    const app = createApp();
    const port = await freePort();
    const server = app.listen(port, "127.0.0.1");
    t.after(() => server.close());
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.model, "mistral-small-latest");
    assert.equal(body.keyConfigured, false);
    assert.match(body.base, /^http:\/\/127\.0\.0\.1:20128\/v1$/);
  });

  await t.test("chat rejects a body that is not a message array", async () => {
    const app = createApp();
    const port = await freePort();
    const server = app.listen(port, "127.0.0.1");
    t.after(() => server.close());
    const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: "hello" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, "BAD_REQUEST");
  });

  await t.test("chat rejects a foreign role and an oversized history", async () => {
    const app = createApp();
    const port = await freePort();
    const server = app.listen(port, "127.0.0.1");
    t.after(() => server.close());
    const base = `http://127.0.0.1:${port}/api/chat`;
    const bad = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "system", content: "hello" }] }),
    });
    assert.equal(bad.status, 400);
    const long = Array.from({ length: 41 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: "m" + i,
    }));
    const capped = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: long }),
    });
    assert.equal(capped.status, 400);
  });

  await t.test("streams the upstream reply through as SSE deltas", async () => {
    const mock = await startMockUpstream(streamChunks());
    process.env.OMNIROUTE_BASE = mock.base;
    t.after(() => { delete process.env.OMNIROUTE_BASE; mock.srv.close(); });
    const app = createApp();
    const port = await freePort();
    const server = app.listen(port, "127.0.0.1");
    t.after(() => server.close());
    const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(res.status, 200);
    const events = await readSse(res);
    assert.equal(events[0].event, "meta");
    const deltas = events.filter(e => e.event === "delta").map(e => e.data.text).join("");
    assert.equal(deltas, "Hello there");
    const done = events[events.length - 1];
    assert.equal(done.event, "done");
    assert.equal(done.data.message.content, "Hello there");
  });

  await t.test("upstream rejection maps to a clean provider error", async () => {
    const mock = await startMockUpstream((req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad key" } }));
    });
    const originalKey = process.env.OMNIROUTE_API_KEY;
    process.env.OMNIROUTE_API_KEY = "test-key";
    process.env.OMNIROUTE_BASE = mock.base;
    t.after(() => {
      delete process.env.OMNIROUTE_BASE;
      if (originalKey === undefined) delete process.env.OMNIROUTE_API_KEY; else process.env.OMNIROUTE_API_KEY = originalKey;
      mock.srv.close();
    });
    const app = createApp();
    const port = await freePort();
    const server = app.listen(port, "127.0.0.1");
    t.after(() => server.close());
    const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error.code, "PROVIDER_ERROR");
    assert.match(body.error.message, /bad key/);
  });

  await t.test("unreachable OmniRoute answers 502 with a clean message", async () => {
    const port = await freePort();
    process.env.OMNIROUTE_BASE = `http://127.0.0.1:${port}/v1`;
    t.after(() => delete process.env.OMNIROUTE_BASE);
    const app = createApp();
    const listenPort = await freePort();
    const server = app.listen(listenPort, "127.0.0.1");
    t.after(() => server.close());
    const res = await fetch(`http://127.0.0.1:${listenPort}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, "PROVIDER_UNREACHABLE");
  });

  await t.test("foreign host is refused", async () => {
    const app = createApp();
    const port = await freePort();
    const server = app.listen(port, "127.0.0.1");
    t.after(() => server.close());
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/api/health", headers: { host: "evil.example.com" } }, res => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
  });
});
