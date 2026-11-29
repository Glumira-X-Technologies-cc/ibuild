# Mistral chat

Minimal chat web app driven by the Mistral API through the official TypeScript SDK
(`@mistralai/mistralai`). The key stays on the server: the browser never sees
`MISTRAL_API_KEY`.

- Model: `mistral-small-latest` by default, override with `MISTRAL_CHAT_MODEL`.
- Server: Express, bound to `127.0.0.1` only, streaming replies over SSE.
- Interface: one page, no frameworks, light and dark via `prefers-color-scheme`.

## Install and run locally

```sh
cd mistral-chat
npm install
MISTRAL_API_KEY=your-key npm start
```

Windows (cmd):

```bat
cd mistral-chat
npm install
set MISTRAL_API_KEY=your-key
npm start
```

Then open http://127.0.0.1:3002. Change the port with `PORT`.

## Checks

```sh
npm test
```

The tests run offline: they cover health, the no-key 503 path, request
validation and the loopback host guard. A live call to Mistral needs a real
key and is not exercised by the tests.

## Endpoints

- `GET /api/health` returns `{ ok, model, keyConfigured }`. Never the key.
- `POST /api/chat` takes `{ messages }`, up to 40 messages of `user` or
  `assistant` text, each up to 20 000 characters, last one from the user.
  Replies stream as SSE events: `meta`, `delta`, `done`, `error`.
