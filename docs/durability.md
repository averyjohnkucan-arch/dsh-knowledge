# Index durability

This document records what preserves the vector index across restarts and
crashes, and the tests that demonstrate it. Numbers are from the development
host on 2026-12-08; the active base is the Wikipedia Level 5 import.

## Write path

Chunks, the recovery journal and the document row commit in one SQLite
transaction (`publishDocumentGeneration`). A document cannot be marked ready
before its passages exist, and a published chunk cannot exist without its
document row. Chunk vectors are written after commit; a crash between them is
replayed idempotently by the generation journal at startup.

## Startup recovery

Three routines touch the index at boot, and each fails closed:

1. `recoverDocumentGenerations` replays the journal. It deletes chunks only for
   a missing target, a missing base, or a stale `createdAt`.
2. `recoverInterruptedImports` deletes documents only when their base is
   absent, and caps one pass at `max(50, 10% of documents)`. It refuses to
   remove anything when the base table is empty while documents exist.
3. `reconcileOrphanChunks` refuses to delete chunk sets when document metadata
   is empty, or when a pass would remove more than `max(50, 10%)` of them.

Both destructive paths log `dsh-knowledge: refusing ...` and return zero rather
than wiping a live index.

## Observed checklist

| Scenario | Result |
|---|---|
| Graceful SIGTERM, 2026-12-08 07:56 | 303,873 chunks before, 303,873 after. |
| Restart after atomic-commit build, 11:06 | 3,633 → 3,633 chunks. |
| Restart after recovery-guard build, 11:14 | 3,919 → 3,919 chunks. |
| SIGKILL (no shutdown), 12:41 | 30,951 → 30,951 chunks. |
| WAL checkpoint after the incident | `{busy:0, log:0, checkpointed:0}`, integrity `ok`. |

The 30,951-row SIGKILL result is the strongest evidence: the process was killed
without a shutdown hook, and no committed chunk was lost.

## Incident still unexplained

On 2026-12-08 a reboot left 5,686 documents with zero chunks and about 1.6 GB of
freed pages. No logs from that boot survived. A committed mass `DELETE` is the
likely mechanism, but no reproduction exists. The guards above make a repeat of
the two plausible paths noisy instead of silent; they do not prove the original
cause.

## Checking a live index

`node scripts/verify-index.mjs [database] [baseId]` reads the SQLite file directly
and reports documents, chunks, chunks without vectors and documents without
chunks. It exits non-zero while any gap remains, so it can gate a release.
During the 2026-12-08 rebuild it reported 5,695 documents, 35,432 chunks, zero
chunks without vectors, and 5,120 documents still awaiting rebuild.


```
curl -s -b <cookies> http://127.0.0.1:3095/knowledge/bases/<id>/stats
```

`chunkCount` is the stored passages. `chunklessDocumentCount` counts non-directory
documents with no passages; the Knowledge panel shows `Index incomplete` with a
`Rebuild missing chunks` button when it is above zero. `POST
/knowledge/bases/<id>/reindex {"damagedOnly":true}` rebuilds only those
documents, so a partial rebuild resumes after a restart instead of starting
over.

## Backup

`VACUUM INTO` on the live database produces a consistent copy while the service
is running. Verified on 2026-12-08 during active import: a 2.0 GB copy contained
the same 257,601 chunks and 4,585 documents as the live base at that moment.
