---
"@apiscope/adapter-node": patch
---

Keep span batches recorded while the collector connection is not open (app start before the WebSocket handshake, collector restarts) in a bounded queue and send them in order right after the handshake, instead of discarding them. The queue holds at most `maxQueuedSpans` request and child spans (default 1000, matching the span buffer); over the bound the oldest batches are dropped and counted into `droppedCount`.
