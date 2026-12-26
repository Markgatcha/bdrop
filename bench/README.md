# bdrop benchmarks (seam S7)

This directory holds the benchmark harness and its recorded results. The
v0.1.0 skeleton ships the layout and the results schema; S7 fills in the
harness.

Planned harness (`bench/bench.blood`, its own namespace so it is not compiled
into the daemon):

- loopback `bdrop serve` + `bdrop send` of 10 MB, 100 MB and 1 GB random
  files, reporting wall time and MB/s;
- resume run (interrupt at 50%, re-send) and dedup run (re-send complete);
- chunk-size sweep (1 MiB, 4 MiB, 16 MiB) and parallel-stream sweep (1, 2, 4,
  8 streams, S2);
- optional zstd / JPEG XL round-trip ratio and time (S3).

`results.json` records one entry per run:

```json
{
  "version": 1,
  "runs": [
    { "date": "YYYY-MM-DD", "platform": "windows-x86_64", "size_bytes": 10485760,
      "chunks": 3, "mode": "loopback", "ms": 0, "mb_per_s": 0, "verified": true }
  ]
}
```

The skeleton's loopback smoke run (10 MiB random file, 3 chunks, `bdrop send`
→ `bdrop serve` on 127.0.0.1:7717) completed in ~330 ms including process
startup and BLAKE3 hashing on both ends; S7 records the full table.
