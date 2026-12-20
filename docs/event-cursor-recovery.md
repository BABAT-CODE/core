# Event Cursor Recovery

This guide explains how to persist event stream cursors across process restarts, replay events correctly after a disconnect, and prevent duplicate processing using `PersistentEventDeduplicationStore`.

**Related recipe:** [Real-Time Balance Alerts and Streaming](./recipes/13-balance-alerts-streaming.md)

---

## Why cursors matter

Horizon and Soroban RPC return events as an ordered sequence. Each event carries an opaque cursor string — a position marker that you pass back on the next request to resume from where you left off. Without a saved cursor, a reconnecting consumer must either:

- re-request from `"now"`, missing any events that arrived during the outage, or
- re-request from the beginning, reprocessing every historical event.

Saving the cursor after each successfully processed event lets a reconnecting consumer pick up exactly where it stopped.

---

## Cursor semantics

- **Cursors are opaque.** Do not parse or construct them. Treat them as arbitrary strings returned by the network.
- **Advance only after success.** Save the new cursor *after* your processing logic succeeds. If processing fails and you save the cursor anyway, you skip the failed event permanently.
- **One cursor per logical stream.** Use a stable key (e.g. `"events:ACCOUNT_ID"`) so that the cursor survives restarts without collision.

---

## The `CursorStore` interface

```ts
// src/streaming/cursorStore.ts (public export)
export interface CursorStore {
  save(key: string, cursor: string): Promise<void>;
  load(key: string): Promise<string | undefined>;
  clear(key?: string): Promise<void>;
}
```

`sorokit-core` ships two built-in implementations and a factory:

| Export | Storage | Use when |
|---|---|---|
| `MemoryCursorStore` | In-process `Map` | Tests, SSR, ephemeral workers |
| `LocalStorageCursorStore` | Browser `localStorage` | Client-side browser apps |
| `createCursorStore(storage?)` | Auto-detects | Most apps — picks `LocalStorageCursorStore` when `localStorage` is available, falls back to `MemoryCursorStore` |

---

## Persisting a cursor across restarts

### Browser (localStorage)

```ts
// No network or credentials required — this is pure storage.
import { createCursorStore } from "sorokit-core";

const store = createCursorStore(); // picks LocalStorageCursorStore automatically

const STREAM_KEY = "events:GABC…ACCOUNT";

async function processEventBatch(events: Array<{ id: string; cursor: string; payload: unknown }>) {
  for (const event of events) {
    await handleEvent(event.payload); // your business logic
    // Advance cursor only after successful processing.
    await store.save(STREAM_KEY, event.cursor);
  }
}

async function getResumePoint(): Promise<string | undefined> {
  return store.load(STREAM_KEY); // undefined means start from "now" or the beginning
}
```

### Node.js / server-side

`localStorage` is absent in Node. Pass an explicit `Storage`-compatible object (e.g. backed by Redis or a file), or omit the argument to get a `MemoryCursorStore`:

```ts
// No network or credentials required for MemoryCursorStore.
import { MemoryCursorStore } from "sorokit-core";

const store = new MemoryCursorStore();
// Use store.save / store.load / store.clear as above.
```

For durable server-side persistence, implement the `CursorStore` interface against your preferred backend (database, Redis, file) and pass it where the snippets below use `store`.

---

## Recovery scenario: disconnect and reconnect

The sequence below shows what happens when a consumer disconnects mid-stream and later reconnects.

```
Stream:  E1 ──── E2 ──── E3 ──── [disconnect] ──── E4 ──── E5
                  ↑
         cursor saved here ("cursor:E2")
```

On reconnect, the consumer loads `"cursor:E2"` and requests events after that point. Horizon/Soroban returns `E3`, `E4`, `E5`. The consumer has not missed any events and does not reprocess `E1` or `E2`.

### Code

> **Network requirement:** The snippet below contacts Soroban testnet. Replace `"testnet"` with `"mainnet"` or a custom RPC URL for production.

```ts
import { createSorokitClient, createCursorStore } from "sorokit-core";

const clientResult = createSorokitClient({ network: "testnet" }); // ← requires network
if (clientResult.status === "error") throw new Error(clientResult.error.message);
const client = clientResult.data;

const store = createCursorStore(); // localStorage in browsers, memory in Node
const STREAM_KEY = "contract-events:GABC…ACCOUNT";

async function runStream() {
  const savedCursor = await store.load(STREAM_KEY);

  const ac = new AbortController();

  // Pass savedCursor as the resume point. If undefined, the stream starts
  // from the current ledger (no historical replay).
  const stream = client.contract.streamEvents(
    { cursor: savedCursor },
    ac.signal,
  );

  for await (const result of stream) {
    if (result.status === "error") {
      console.error("Stream error:", result.error.message);
      continue;
    }

    for (const event of result.data.events) {
      await processEvent(event); // your domain logic — must not throw on success
      await store.save(STREAM_KEY, event.cursor); // advance cursor after success
    }
  }
}

async function processEvent(event: unknown) {
  // Handle the event. If this throws, the cursor is NOT advanced.
  console.log("Processing:", event);
}

runStream();
```

### What happens after a crash

1. The consumer crashes after processing `E3` (cursor saved as `"cursor:E3"`).
2. On restart, `store.load(STREAM_KEY)` returns `"cursor:E3"`.
3. The stream request includes `cursor: "cursor:E3"`, so Horizon/Soroban returns `E4`, `E5`, … — no gap, no replay of already-processed events.

---

## Idempotent consumer with `PersistentEventDeduplicationStore`

Cursors prevent missing events, but they cannot prevent duplicates when the stream overlap-delivers events near the cursor boundary (this can happen with certain SSE reconnect semantics). `PersistentEventDeduplicationStore` guards against double-processing by tracking event IDs:

```ts
// No network required — in-memory deduplication store.
import {
  createCursorStore,
  PersistentEventDeduplicationStore,
} from "sorokit-core";

const store = createCursorStore();
const dedup = new PersistentEventDeduplicationStore(
  10_000,       // max tracked IDs (evicts oldest when exceeded)
  3_600_000,    // TTL in ms — IDs expire after 1 hour
);

const STREAM_KEY = "contract-events:GABC…ACCOUNT";

async function processWithDedup(
  events: Array<{ id: string; cursor: string; payload: unknown }>,
) {
  for (const event of events) {
    if (await dedup.has(event.id)) {
      // Already processed during a previous run or after a reconnect.
      continue;
    }

    await processEvent(event.payload);

    // Record the ID before advancing the cursor so that a crash between
    // these two awaits causes a retry of the event rather than a skip.
    await dedup.add(event.id);
    await store.save(STREAM_KEY, event.cursor);
  }
}
```

**Ordering of `dedup.add` and `store.save`:** record the event ID *before* advancing the cursor. If the process crashes between the two writes, the event will be replayed on restart — but `dedup.has()` will return `true`, so it is skipped cleanly.

---

## Recovery test scenario with duplicate events

The section below shows how `PersistentEventDeduplicationStore` behaves when a consumer reconnects and receives an overlapping batch that includes already-processed IDs.

```ts
// All mocked — no network or credentials required.
import {
  MemoryCursorStore,
  PersistentEventDeduplicationStore,
} from "sorokit-core";

// --- setup ---
const store = new MemoryCursorStore();
const dedup = new PersistentEventDeduplicationStore();

// Simulate first run: events E1, E2, E3 processed successfully.
const firstBatch = [
  { id: "E1", cursor: "cursor:E1", payload: "data1" },
  { id: "E2", cursor: "cursor:E2", payload: "data2" },
  { id: "E3", cursor: "cursor:E3", payload: "data3" },
];

const processed: string[] = [];

async function processWithDedup(
  events: typeof firstBatch,
) {
  for (const event of events) {
    if (await dedup.has(event.id)) continue;
    processed.push(event.id); // record processing
    await dedup.add(event.id);
    await store.save("stream", event.cursor);
  }
}

await processWithDedup(firstBatch);
// processed === ["E1", "E2", "E3"]
// store.load("stream") === "cursor:E3"

// --- disconnect and reconnect ---
// The stream resumes from "cursor:E2" (cursor of the last confirmed ledger).
// Horizon returns E2, E3, E4 (E2 and E3 overlap with the previous run).
const reconnectBatch = [
  { id: "E2", cursor: "cursor:E2", payload: "data2" }, // already seen
  { id: "E3", cursor: "cursor:E3", payload: "data3" }, // already seen
  { id: "E4", cursor: "cursor:E4", payload: "data4" }, // new
];

await processWithDedup(reconnectBatch);
// processed === ["E1", "E2", "E3", "E4"]  — E2 and E3 are NOT duplicated
// store.load("stream") === "cursor:E4"
```

The final `processed` array contains each event ID exactly once, even though `E2` and `E3` appeared in both batches.

---

## TTL and eviction behavior

`PersistentEventDeduplicationStore` evicts entries in two ways:

- **TTL:** entries older than `ttlMs` (default 1 hour) are removed on the next `has()` or `add()` call.
- **Max size:** when the store exceeds `maxSize` (default 10 000) entries, the oldest entry is evicted first.

For long-running services with high event volumes, increase `maxSize` or reduce `ttlMs` to match your expected event rate and your maximum tolerable replay window.

---

## Quick reference

| Task | API |
|---|---|
| Auto-create a store | `createCursorStore()` |
| In-memory store (tests / SSR) | `new MemoryCursorStore()` |
| Browser persistent store | `new LocalStorageCursorStore()` |
| Deduplicate events | `new PersistentEventDeduplicationStore()` |
| Save cursor after processing | `store.save(key, cursor)` |
| Load saved cursor on startup | `store.load(key)` |
| Check if event already processed | `dedup.has(eventId)` |
| Record processed event | `dedup.add(eventId)` |

---

## See also

- [Real-Time Balance Alerts and Streaming](./recipes/13-balance-alerts-streaming.md) — streaming recipes using `AbortController` and async generators
- [`src/streaming/cursorStore.ts`](../src/streaming/cursorStore.ts) — full source for `CursorStore`, `MemoryCursorStore`, `LocalStorageCursorStore`, `createCursorStore`, and `PersistentEventDeduplicationStore`
