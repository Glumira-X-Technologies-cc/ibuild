# Mistral chat

Minimal chat web app driven by the local OmniRoute server (OpenAI-compatible).
Default model is `mistral-small-latest`. Any key stays on the server: the
browser never sees it.

- OmniRoute API base: `http://127.0.0.1:20128/v1` by default, override with
  `OMNIROUTE_BASE`.
- Bearer token sent to OmniRoute: `OMNIROUTE_API_KEY`, falling back to
  `MISTRAL_API_KEY`. Omit both if your OmniRoute needs no auth.
- Model: `mistral-small-latest` by default, override with `CHAT_MODEL`.
- Server: Express, bound to `127.0.0.1` only, streaming replies over SSE.

## Install and run locally

Start OmniRoute first (it must be running on port 20128), then:

```sh
cd mistral-chat
npm install
npm start
```

With a key and a different model or port:

```sh
OMNIROUTE_API_KEY=your-key CHAT_MODEL=mistral-small-latest PORT=3002 npm start
```

Windows (cmd):

```bat
cd mistral-chat
npm install
npm start
```

Then open http://127.0.0.1:3002.

## Checks

```sh
npm test
```

The tests run offline against a mock OpenAI-compatible upstream: they cover
health, SSE streaming end to end, upstream rejection mapping, the unreachable
route, request validation and the loopback host guard.

## Endpoints

- `GET /api/health` returns `{ ok, model, base, keyConfigured }`. Never the key.
- `POST /api/chat` takes `{ messages }`, up to 40 messages of `user` or
  `assistant` text, each up to 20 000 characters, last one from the user.
  Replies stream as SSE events: `meta`, `delta`, `done`, `error`.
