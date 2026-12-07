# ACL strategy benchmark

Two access-control strategies are implemented for permissioned retrieval:

- **prefilter** — collect the candidate pool, ask the access checker about every
  document in it, then fuse/rank only visible candidates. Predictable, and the
  reranker always sees the full visible pool.
- **postfilter** — fuse and rank the unfiltered candidates first, then walk the
  ranked list in batches, asking the access checker only until enough visible
  hits are collected. Cheaper when most documents are visible; degrades toward
  prefilter cost when visible documents are rare.

Both are available per search (`aclMode`) and configured globally
(`aclMode: prefilter | postfilter`). The shipped default is `postfilter`
(fewer permission probes for the common mostly-visible library); switch to
`prefilter` when most of the corpus is restricted.

## Method

`node scripts/benchmark-acl.mjs`

- Synthetic folder corpus: 8 bases × 30 documents × 3 chunks = 720 chunks,
  60% of documents visible to the test principal.
- 12 lexical queries × 12 measured iterations after a warm-up run.
- The access callback simulates batched permission probes at 0.15 ms per
  document. Real deployments batch 64 probes per SMB request and cache
  decisions for 60 s, so absolute milliseconds depend on the file server.
- Result parity is asserted per query.

## Results (this machine, 2026-12-06)

```
corpus: 8 bases × 30 docs × 3 chunks = 720 chunks; visible docs: 144/240

| mode       | p50 ms | p95 ms | mean ms | docs checked / query |
|------------|-------:|-------:|--------:|---------------------:|
| prefilter  |   6.02 |  10.77 |    6.75 |                25.33 |
| postfilter |   3.33 |   4.17 |    3.47 |                13.00 |

result parity across 12 queries: identical hit sets and order
```

## Interpretation

- At 60% visibility, postfilter checks about half as many documents and cuts
  p50 latency by ~45% (`3.33 ms` vs `6.02 ms`), with identical results. The
  chunk→document lookup cache added in this pass accounts for the improvement
  over the first run (`7.20/4.19 ms`).
- The advantage shrinks as the visible fraction drops: when almost nothing is
  visible, postfilter walks nearly the whole pool and pays the same probes plus
  a final winner re-check.
- Choose **prefilter** when the corpus is mostly restricted or when a reranked
  order must consider every visible candidate; choose **postfilter** for the
  common case where most of a shared library is readable.
