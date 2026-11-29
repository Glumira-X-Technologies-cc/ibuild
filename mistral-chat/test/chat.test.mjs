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

test("chat server endpoints", async t => {
  delete process.env.MISTRAL_API_KEY;
  const app = createApp();
  const port = await freePort();
  const server = app.listen(port, "127.0.0.1");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${port}`;

  await t.test("health reports model and key state without leaking the key", async () => {
    const res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, model: "mistral-small-latest", keyConfigured: false });
  });

  await t.test("chat without a key answers 503", async () => {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error.code, "NO_API_KEY");
  });

  await t.test("chat rejects a body that is not a message array", async () => {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: "hello" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, "BAD_REQUEST");
  });

  await t.test("chat rejects a foreign role", async () => {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "system", content: "hello" }] }),
    });
    assert.equal(res.status, 400);
  });

  await t.test("chat rejects more than 40 messages", async () => {
    const messages = Array.from({ length: 41 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: "m" + i,
    }));
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages }),
    });
    assert.equal(res.status, 400);
  });

  await t.test("foreign host is refused", async () => {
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
