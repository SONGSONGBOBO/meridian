## Env
{
  "hardware": {
    "cpuModel": "AMD Ryzen 5 5600G with Radeon Graphics",
    "physicalCores": 6,
    "logicalProcessors": 12,
    "maxClockMHz": 3901,
    "ramTotalBytes": 29948784640,
    "ramTotalGiB": 27.9,
    "osCaption": "Microsoft Windows 11 专业版",
    "osVersion": "10.0.26300",
    "osBuild": "26300",
    "osArch": "64 位",
    "osRelease": "10.0.26300",
    "workspaceDriveFree": {
      "totalGB": 682.9,
      "availableGB": 45.3
    }
  },
  "software": {
    "node": "v24.20.0",
    "v8": "13.6.233.17-node.53",
    "sqliteNodeBuiltin": "3.53.4",
    "powershell": "5.1.26100.10248",
    "rustc": "rustc 1.98.1 (48a229cea 2026-09-01)",
    "cargo": "cargo 1.98.1 (797e8a9bc 2026-08-05)",
    "pnpm": "12.6.0",
    "gitHead": "637921632f2bbbe87521487a706753ba2e972f59",
    "gitBranch": "main",
    "workspacePackage": {
      "name": "meridian",
      "version": "0.1.0",
      "packageManager": "pnpm@12.6.0"
    },
    "serverCargoVersion": "0.1.0"
  },
  "binaries": {
    "server": {
      "path": "target/release/meridian-server.exe",
      "bytes": 7428608,
      "mtime": "2026-12-18T12:41:05.771Z",
      "sha256": "e66037aa2659a0b9986f8f9dcff4092b64233806aa18c0025982aef8538b670a"
    },
    "fakeYtdlp": {
      "path": "target/debug/meridian-fake-ytdlp.exe",
      "bytes": 296960,
      "mtime": "2026-12-18T12:33:54.359Z",
      "sha256": "8ee98a9def5383a7ca9320fcecb7b9676745f9ed245c39323aee4bc1a156a855"
    }
  }
}

## Cold summary
{
  "freshDB": {
    "wallReadyMs": {
      "count": 7,
      "min": 138.46,
      "mean": 153.75,
      "median": 140.43,
      "max": 237.4
    },
    "readyMs": {
      "count": 7,
      "min": 135.37,
      "mean": 149.51,
      "median": 137.12,
      "max": 226.19
    },
    "workingSetMB": {
      "count": 7,
      "min": 10,
      "mean": 10.2,
      "median": 10.1,
      "max": 10.6
    },
    "privateMB": {
      "count": 7,
      "min": 3.3,
      "mean": 3.33,
      "median": 3.3,
      "max": 3.4
    },
    "cpuAtReadySeconds": {
      "count": 7,
      "min": 0.02,
      "mean": 0.03,
      "median": 0.03,
      "max": 0.05
    }
  },
  "warmRestart": {
    "wallReadyMs": {
      "count": 4,
      "min": 124.04,
      "mean": 124.98,
      "median": 125.74,
      "max": 125.82
    },
    "readyMs": {
      "count": 4,
      "min": 121.35,
      "mean": 122.21,
      "median": 122.95,
      "max": 123.14
    },
    "workingSetMB": {
      "count": 4,
      "min": 9.9,
      "mean": 10.02,
      "median": 10.1,
      "max": 10.2
    },
    "privateMB": {
      "count": 4,
      "min": 3.2,
      "mean": 3.35,
      "median": 3.4,
      "max": 3.6
    },
    "cpuAtReadySeconds": {
      "count": 4,
      "min": 0.03,
      "mean": 0.05,
      "median": 0.05,
      "max": 0.06
    }
  }
}

| kind | # | port | wallReadyMs | readyMs | WS MB | Private MB | CPU s | threads |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fresh | 1 |  | 237.4 | 226.19 | 10.1 | 3.4 | 0.046875 | 27 |
| fresh | 2 |  | 139.2 | 136 | 10.2 | 3.4 | 0.046875 | 27 |
| fresh | 3 |  | 141.48 | 138.39 | 10.5 | 3.3 | 0.03125 | 27 |
| fresh | 4 |  | 140.43 | 137.72 | 10.6 | 3.3 | 0.015625 | 27 |
| fresh | 5 |  | 138.46 | 135.37 | 10 | 3.3 | 0.015625 | 27 |
| fresh | 6 |  | 140.5 | 137.12 | 10 | 3.3 | 0.046875 | 27 |
| fresh | 7 |  | 138.78 | 135.8 | 10 | 3.3 | 0.03125 | 27 |
| warm | 1 |  | 124.32 | 121.35 | 9.9 | 3.2 | 0.046875 | 27 |
| warm | 2 |  | 125.82 | 122.95 | 9.9 | 3.2 | 0.03125 | 27 |
| warm | 3 |  | 124.04 | 121.41 | 10.1 | 3.4 | 0.0625 | 27 |
| warm | 4 |  | 125.74 | 123.14 | 10.2 | 3.6 | 0.046875 | 28 |

## Core JSON
| endpoint | c | n | warm | avg ms | p50 | p95 | p99 | RPS | errors | err rate | avg body B | reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| health | 1 | 300 | 20 | 0.183 | 0.173 | 0.239 | 0.314 | 4564.7 | 0/300 | 0.00% | 51 | 1 |
| health | 8 | 300 | 20 | 1.268 | 1.230 | 1.855 | 2.155 | 6132.24 | 0/300 | 0.00% | 51 | 1 |
| health | 32 | 300 | 32 | 4.487 | 4.610 | 6.286 | 6.737 | 6941.21 | 0/300 | 0.00% | 51 | 1 |
| health | 50 | 300 | 50 | 5.875 | 5.977 | 7.702 | 8.039 | 8132.9 | 0/300 | 0.00% | 51 | 1 |
| system | 1 | 150 | 15 | 0.342 | 0.305 | 0.445 | 0.616 | 2673.04 | 0/150 | 0.00% | 997 | 1 |
| system | 8 | 150 | 15 | 0.856 | 0.795 | 1.151 | 1.520 | 8926.39 | 0/150 | 0.00% | 997 | 1 |
| system | 10 | 150 | 15 | 1.051 | 1.022 | 1.561 | 1.650 | 9174.82 | 0/150 | 0.00% | 997 | 1 |
| overview | 1 | 120 | 12 | 5.506 | 5.451 | 6.751 | 7.586 | 179.06 | 0/120 | 0.00% | 702 | 1 |
| overview | 8 | 120 | 12 | 9.090 | 9.122 | 10.559 | 10.934 | 872.95 | 0/120 | 0.00% | 702 | 1 |
| overview | 10 | 120 | 12 | 12.014 | 11.405 | 18.465 | 19.431 | 825.42 | 0/120 | 0.00% | 702 | 1 |
| overview | 32 | 150 | 20 | 39.054 | 36.277 | 48.617 | 70.894 | 795.05 | 0/150 | 0.00% | 702 | 0.92 |
| files-root | 1 | 120 | 12 | 252.742 | 248.612 | 284.943 | 309.029 | 3.9 | 0/120 | 0.00% | 785634 | 1 |
| files-root | 8 | 120 | 12 | 440.722 | 434.378 | 511.757 | 547.081 | 17.78 | 0/120 | 0.00% | 785634 | 1 |
| files-root | 10 | 120 | 12 | 548.645 | 536.112 | 734.054 | 823.913 | 17.61 | 0/120 | 0.00% | 785634 | 1 |
| files-root | 32 | 120 | 20 | 1463.228 | 1418.510 | 2333.786 | 2479.249 | 20.53 | 0/120 | 0.00% | 785634 | 0.9 |
| files-root | 50 | 120 | 20 | 1980.861 | 2037.403 | 2787.257 | 2911.776 | 23.47 | 0/120 | 0.00% | 785634 | 0.75 |
| files-sub | 1 | 100 | 10 | 254.127 | 249.608 | 295.106 | 305.420 | 3.89 | 0/100 | 0.00% | 795186 | 1 |
| files-sub | 8 | 100 | 10 | 415.915 | 407.620 | 482.780 | 499.059 | 18.34 | 0/100 | 0.00% | 795186 | 1 |
| files-sub | 10 | 100 | 10 | 478.651 | 475.964 | 533.848 | 551.871 | 20.25 | 0/100 | 0.00% | 795186 | 1 |
| search-hit-250 | 1 | 100 | 10 | 277.919 | 274.404 | 321.491 | 343.463 | 3.59 | 0/100 | 0.00% | 43570 | 1 |
| search-hit-250 | 8 | 100 | 10 | 1089.627 | 810.058 | 2862.664 | 3095.469 | 7.16 | 0/100 | 0.00% | 43570 | 1 |
| search-hit-250 | 10 | 100 | 10 | 910.579 | 763.861 | 1350.281 | 3598.203 | 10.57 | 0/100 | 0.00% | 43570 | 1 |
| search-hit-250 | 32 | 100 | 20 | 1778.592 | 1258.057 | 4373.009 | 4594.099 | 16.32 | 0/100 | 0.00% | 43570 | 0.88 |
| search-hit-250 | 50 | 100 | 20 | 2254.183 | 2140.425 | 3253.276 | 3299.478 | 17.92 | 0/100 | 0.00% | 43570 | 0.7 |
| search-needle-1 | 1 | 100 | 10 | 529.634 | 394.141 | 1121.701 | 1949.523 | 1.89 | 0/100 | 0.00% | 248 | 1 |
| search-needle-1 | 8 | 100 | 10 | 565.304 | 538.207 | 722.447 | 1017.579 | 13.9 | 0/100 | 0.00% | 248 | 1 |
| search-needle-1 | 10 | 100 | 10 | 591.769 | 551.676 | 846.312 | 883.858 | 16.66 | 0/100 | 0.00% | 248 | 1 |
| search-needle-1 | 32 | 100 | 20 | 1525.088 | 1548.330 | 1723.081 | 1777.432 | 19.38 | 0/100 | 0.00% | 248 | 0.88 |
| search-hit-default-limit | 1 | 100 | 10 | 65.958 | 60.307 | 100.970 | 111.993 | 15.11 | 0/100 | 0.00% | 17469 | 1 |
| search-hit-default-limit | 10 | 100 | 10 | 84.979 | 83.292 | 95.372 | 100.130 | 116.93 | 0/100 | 0.00% | 17469 | 1 |
| facets-empty | 1 | 150 | 15 | 0.262 | 0.256 | 0.314 | 0.395 | 3487.9 | 0/150 | 0.00% | 24 | 1 |
| facets-empty | 8 | 150 | 15 | 1.135 | 1.127 | 1.444 | 1.640 | 6794.4 | 0/150 | 0.00% | 24 | 1 |
| facets-empty | 10 | 150 | 15 | 1.580 | 1.514 | 2.624 | 3.348 | 6164.85 | 0/150 | 0.00% | 24 | 1 |
| facets-empty | 32 | 150 | 20 | 5.700 | 4.961 | 13.838 | 14.194 | 5403.81 | 0/150 | 0.00% | 24 | 0.92 |
| facets-empty | 50 | 150 | 20 | 11.056 | 7.697 | 25.082 | 25.552 | 4261.19 | 0/150 | 0.00% | 24 | 0.8 |
| parse-items | 1 | 150 | 15 | 0.219 | 0.212 | 0.244 | 0.288 | 4117.66 | 0/150 | 0.00% | 66 | 1 |
| parse-items | 8 | 150 | 15 | 1.056 | 1.052 | 1.320 | 1.446 | 7307.84 | 0/150 | 0.00% | 66 | 1 |
| parse-items | 10 | 150 | 15 | 1.278 | 1.241 | 1.604 | 1.737 | 7555.72 | 0/150 | 0.00% | 66 | 1 |
| downloads | 1 | 150 | 15 | 0.216 | 0.212 | 0.243 | 0.263 | 4172.45 | 0/150 | 0.00% | 12 | 1 |
| downloads | 8 | 150 | 15 | 0.948 | 0.946 | 1.155 | 1.217 | 8142.22 | 0/150 | 0.00% | 12 | 1 |
| downloads | 10 | 150 | 15 | 1.355 | 1.396 | 1.689 | 1.712 | 7161.75 | 0/150 | 0.00% | 12 | 1 |
| history-downloads-200 | 1 | 150 | 15 | 0.255 | 0.245 | 0.338 | 0.378 | 3587.82 | 0/150 | 0.00% | 22 | 1 |
| history-downloads-200 | 8 | 150 | 15 | 1.006 | 1.020 | 1.177 | 1.198 | 7687.3 | 0/150 | 0.00% | 22 | 1 |
| history-downloads-200 | 10 | 150 | 15 | 1.406 | 1.429 | 1.709 | 1.762 | 6910.98 | 0/150 | 0.00% | 22 | 1 |
| library-24 | 1 | 150 | 15 | 0.349 | 0.335 | 0.435 | 0.563 | 2675.14 | 0/150 | 0.00% | 75 | 1 |
| library-24 | 8 | 150 | 15 | 1.179 | 1.140 | 1.366 | 2.513 | 6044.61 | 0/150 | 0.00% | 75 | 1 |
| library-24 | 10 | 150 | 15 | 1.441 | 1.397 | 2.179 | 2.421 | 6727.63 | 0/150 | 0.00% | 75 | 1 |

FAILURES core-json: []

Process core-json: {"before":{"timestamp":"2026-12-18T13:46:28.7372042Z","workingSetBytes":10563584,"privateBytes":3506176,"peakWorkingSetBytes":10563584,"peakPrivateBytes":3518464,"cpuSeconds":0.0625,"threads":27,"handles":121,"workingSetMB":10.1,"privateMB":3.3,"peakWorkingSetMB":10.1,"peakPrivateMB":3.4},"after":{"timestamp":"2026-12-18T13:50:50.4065152Z","workingSetBytes":21221376,"privateBytes":15749120,"peakWorkingSetBytes":96243712,"peakPrivateBytes":120279040,"cpuSeconds":776.375,"threads":55,"handles":177,"workingSetMB":20.2,"privateMB":15,"peakWorkingSetMB":91.8,"peakPrivateMB":114.7},"cpuSecondsDelta":776.313,"wallSeconds":261.689,"avgCpuPercentOfOneCore":296.7}

## Core raw
| endpoint | c | n | avg ms | p50 | p95 | p99 | RPS | err | avg B | bytesTotal | MiB/s | MB/s dec | reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| raw-small-1KiB | 1 | 120 | 12 | 0.645 | 0.610 | 0.913 | 1.176 | 1415.16 | 1024 | 122880 | 1.4 | 1.4 | 1 |
| raw-small-1KiB | 8 | 120 | 12 | 1.979 | 1.868 | 2.648 | 3.004 | 3875.64 | 1024 | 122880 | 3.8 | 4 | 1 |
| raw-small-1KiB | 10 | 120 | 12 | 2.562 | 2.366 | 4.011 | 4.323 | 3765.38 | 1024 | 122880 | 3.7 | 3.9 | 1 |
| raw-small-1KiB | 32 | 100 | 20 | 9.824 | 8.785 | 21.665 | 22.449 | 2952.12 | 1024 | 102400 | 2.9 | 3 | 0.88 |
| raw-large-full-128MiB | 1 | 6 | 2 | 315.700 | 296.390 | 421.127 | 447.892 | 2.72 | 134217728 | 805306368 | 348.8 | 365.7 | 1 |
| raw-large-full-128MiB | 2 | 6 | 2 | 522.723 | 511.104 | 649.363 | 670.116 | 3.31 | 134217728 | 805306368 | 423.9 | 444.5 | 1 |
| raw-range-1MiB | 1 | 120 | 5 | 4.138 | 2.529 | 11.912 | 25.860 | 209.05 | 1048576 | 125829120 | 209.1 | 219.2 | 1 |
| raw-range-1MiB | 8 | 120 | 16 | 24.593 | 23.207 | 40.440 | 52.160 | 311.16 | 1048576 | 125829120 | 311.2 | 326.3 | 1 |
| raw-range-1MiB | 16 | 160 | 16 | 41.300 | 43.552 | 52.787 | 64.170 | 349.4 | 1048576 | 167772160 | 349.4 | 366.4 | 1 |

Sampler: {"file":".scratch/perf-mem-core-raw.csv","samples":62,"intervalMs":100,"peakWorkingSetMB":20.8,"peakPrivateMB":15.1,"lastWorkingSetMB":11.8,"lastPrivateMB":5.6,"lastCpuSeconds":4.703125,"lastThreads":42,"lastHandles":156}
Process: {"before":{"timestamp":"2026-12-18T13:53:04.4733483Z","workingSetBytes":10571776,"privateBytes":3559424,"peakWorkingSetBytes":10575872,"peakPrivateBytes":3559424,"cpuSeconds":0.03125,"threads":27,"handles":122,"workingSetMB":10.1,"privateMB":3.4,"peakWorkingSetMB":10.1,"peakPrivateMB":3.4},"after":{"timestamp":"2026-12-18T13:53:13.6578128Z","workingSetBytes":12414976,"privateBytes":5877760,"peakWorkingSetBytes":21897216,"peakPrivateBytes":15814656,"cpuSeconds":4.703125,"threads":42,"handles":156,"workingSetMB":11.8,"privateMB":5.6,"peakWorkingSetMB":20.9,"peakPrivateMB":15.1},"cpuSecondsDelta":4.672,"wallSeconds":7.227,"avgCpuPercentOfOneCore":64.6}

## Scale
### N=500
meta:{"root":".scratch/perf-share-500","data":".scratch/perf-data-500","seed":{"fileTags":1050,"videos":500,"history":100,"tags":50,"fileTagsActual":1050,"videosActual":500,"historyActual":100,"historyDone":80,"seedMs":18,"dbBytes":462848,"expectedFileTags":1050},"rootFileCount":500,"rootDirectories":4,"server":{"pid":7752,"port":8802,"verifiedOwner":true,"log":".scratch/perf-server-scale-500-p8802.log","readyMs":129.59,"wallReadyMs":136.08,"health":{"name":"Meridian","status":"ok","version":"0.1.0"},"attempts":[]}}
| endpoint | c | n | avg ms | p50 | p95 | p99 | RPS | errors | avg body B | reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| files-root | 1 | 100 | 10 | 35.806 | 34.276 | 43.720 | 65.830 | 27.25 | 0/100 | 0.00% | 119664 | 1 |
| files-sub | 1 | 100 | 10 | 35.796 | 34.409 | 43.816 | 45.730 | 27.51 | 0/100 | 0.00% | 81693 | 1 |
| search-hit | 1 | 100 | 10 | 34.928 | 34.007 | 42.496 | 43.798 | 28.48 | 0/100 | 0.00% | 6444 | 1 |
| search-needle | 1 | 100 | 10 | 34.238 | 32.782 | 44.000 | 49.028 | 29.08 | 0/100 | 0.00% | 248 | 1 |
| facets | 1 | 120 | 10 | 0.847 | 0.795 | 1.167 | 1.310 | 1089.99 | 0/120 | 0.00% | 3382 | 1 |
| library-24 | 1 | 120 | 10 | 0.796 | 0.741 | 1.011 | 1.286 | 1144.78 | 0/120 | 0.00% | 12181 | 1 |
| library-q | 1 | 100 | 10 | 1.028 | 0.956 | 1.391 | 2.010 | 896.56 | 0/100 | 0.00% | 12238 | 1 |
| history-downloads-200 | 1 | 120 | 10 | 2.851 | 2.742 | 3.850 | 5.443 | 286.67 | 0/120 | 0.00% | 95823 | 1 |
| overview | 1 | 120 | 10 | 2.105 | 2.019 | 2.773 | 2.916 | 450.04 | 0/120 | 0.00% | 5376 | 1 |
| files-root | 10 | 100 | 16 | 75.183 | 73.286 | 101.199 | 107.140 | 126.61 | 0/100 | 0.00% | 119664 | 1 |
| files-sub | 10 | 100 | 16 | 72.292 | 69.882 | 91.666 | 95.740 | 132.65 | 0/100 | 0.00% | 81693 | 1 |
| search-hit | 10 | 100 | 16 | 72.622 | 72.289 | 86.784 | 91.642 | 132.95 | 0/100 | 0.00% | 6444 | 1 |
| search-needle | 10 | 100 | 16 | 71.822 | 70.456 | 90.936 | 93.988 | 134.58 | 0/100 | 0.00% | 248 | 1 |
| facets | 10 | 120 | 16 | 3.360 | 3.283 | 5.018 | 5.715 | 2853.9 | 0/120 | 0.00% | 3382 | 1 |
| library-24 | 10 | 120 | 16 | 2.985 | 2.772 | 4.154 | 5.435 | 3171.88 | 0/120 | 0.00% | 12181 | 1 |
| library-q | 10 | 100 | 16 | 3.272 | 3.140 | 4.679 | 5.224 | 2910.94 | 0/100 | 0.00% | 12238 | 1 |
| history-downloads-200 | 10 | 120 | 16 | 15.736 | 15.591 | 21.319 | 24.085 | 592.06 | 0/120 | 0.00% | 95823 | 1 |
| overview | 10 | 120 | 16 | 4.240 | 4.051 | 5.765 | 6.361 | 2242.89 | 0/120 | 0.00% | 5376 | 1 |

Process: {"before":{"timestamp":"2026-12-18T14:00:07.8194487Z","workingSetBytes":10502144,"privateBytes":3502080,"peakWorkingSetBytes":10502144,"peakPrivateBytes":3502080,"cpuSeconds":0.046875,"threads":27,"handles":120,"workingSetMB":10,"privateMB":3.3,"peakWorkingSetMB":10,"peakPrivateMB":3.3},"after":{"timestamp":"2026-12-18T14:00:30.0865494Z","workingSetBytes":25657344,"privateBytes":19718144,"peakWorkingSetBytes":26161152,"peakPrivateBytes":19742720,"cpuSeconds":47.859375,"threads":49,"handles":165,"workingSetMB":24.5,"privateMB":18.8,"peakWorkingSetMB":24.9,"peakPrivateMB":18.8},"cpuSecondsDelta":47.813,"wallSeconds":22.218,"avgCpuPercentOfOneCore":215.2} failures=[] stop={"stopped":true,"wasRunning":true,"exitCode":1,"portReleased":true,"pid":7752}

### N=2000
meta:{"root":".scratch/perf-share-2000","data":".scratch/perf-data-2000","seed":{"fileTags":4200,"videos":2000,"history":400,"tags":50,"fileTagsActual":4200,"videosActual":2000,"historyActual":400,"historyDone":320,"seedMs":51,"dbBytes":1466368,"expectedFileTags":4200},"rootFileCount":2000,"rootDirectories":4,"server":{"pid":33232,"port":8809,"verifiedOwner":true,"log":".scratch/perf-server-scale-2000-p8809.log","readyMs":112.72,"wallReadyMs":117.49,"health":{"name":"Meridian","status":"ok","version":"0.1.0"},"attempts":[]}}
| endpoint | c | n | avg ms | p50 | p95 | p99 | RPS | errors | avg body B | reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| files-root | 1 | 100 | 10 | 147.375 | 145.911 | 175.044 | 190.439 | 6.65 | 0/100 | 0.00% | 476517 | 1 |
| files-sub | 1 | 100 | 10 | 144.120 | 142.908 | 168.771 | 172.536 | 6.85 | 0/100 | 0.00% | 326196 | 1 |
| search-hit | 1 | 100 | 10 | 133.154 | 131.289 | 154.537 | 160.617 | 7.49 | 0/100 | 0.00% | 25570 | 1 |
| search-needle | 1 | 100 | 10 | 127.204 | 124.725 | 146.150 | 157.464 | 7.85 | 0/100 | 0.00% | 248 | 1 |
| facets | 1 | 120 | 10 | 1.953 | 1.820 | 2.715 | 3.227 | 489.09 | 0/120 | 0.00% | 3407 | 1 |
| library-24 | 1 | 120 | 10 | 1.359 | 1.328 | 1.683 | 2.155 | 684.59 | 0/120 | 0.00% | 12227 | 1 |
| library-q | 1 | 100 | 10 | 1.993 | 1.890 | 2.742 | 3.065 | 477.19 | 0/100 | 0.00% | 12283 | 1 |
| history-downloads-200 | 1 | 120 | 10 | 4.494 | 4.403 | 5.717 | 6.014 | 186.76 | 0/120 | 0.00% | 191623 | 1 |
| overview | 1 | 120 | 10 | 4.541 | 4.368 | 5.500 | 6.112 | 214.06 | 0/120 | 0.00% | 5389 | 1 |
| files-root | 10 | 100 | 16 | 300.761 | 301.597 | 367.548 | 396.383 | 31.58 | 0/100 | 0.00% | 476517 | 1 |
| files-sub | 10 | 100 | 16 | 283.277 | 283.332 | 357.151 | 372.140 | 33.92 | 0/100 | 0.00% | 326196 | 1 |
| search-hit | 10 | 100 | 16 | 296.747 | 299.910 | 365.178 | 370.692 | 32.41 | 0/100 | 0.00% | 25570 | 1 |
| search-needle | 10 | 100 | 16 | 277.471 | 272.421 | 347.516 | 355.016 | 34.78 | 0/100 | 0.00% | 248 | 1 |
| facets | 10 | 120 | 16 | 14.610 | 12.988 | 22.818 | 24.432 | 675.08 | 0/120 | 0.00% | 3407 | 1 |
| library-24 | 10 | 120 | 16 | 2.980 | 2.719 | 5.447 | 6.460 | 3176.5 | 0/120 | 0.00% | 12227 | 1 |
| library-q | 10 | 100 | 16 | 4.625 | 4.415 | 7.168 | 7.859 | 2007.13 | 0/100 | 0.00% | 12283 | 1 |
| history-downloads-200 | 10 | 120 | 16 | 35.482 | 35.539 | 44.365 | 47.848 | 260.04 | 0/120 | 0.00% | 191623 | 1 |
| overview | 10 | 120 | 16 | 8.840 | 8.118 | 14.355 | 17.180 | 1093.64 | 0/120 | 0.00% | 5389 | 1 |

Process: {"before":{"timestamp":"2026-12-18T14:00:50.3735508Z","workingSetBytes":10481664,"privateBytes":3481600,"peakWorkingSetBytes":10481664,"peakPrivateBytes":3481600,"cpuSeconds":0.03125,"threads":27,"handles":120,"workingSetMB":10,"privateMB":3.3,"peakWorkingSetMB":10,"peakPrivateMB":3.3},"after":{"timestamp":"2026-12-18T14:02:10.6343480Z","workingSetBytes":35188736,"privateBytes":31379456,"peakWorkingSetBytes":61554688,"peakPrivateBytes":57217024,"cpuSeconds":193.203125,"threads":44,"handles":163,"workingSetMB":33.6,"privateMB":29.9,"peakWorkingSetMB":58.7,"peakPrivateMB":54.6},"cpuSecondsDelta":193.172,"wallSeconds":80.225,"avgCpuPercentOfOneCore":240.8} failures=[] stop={"stopped":true,"wasRunning":true,"exitCode":1,"portReleased":true,"pid":33232}

### N=5000
meta:{"root":".scratch/perf-share","data":".scratch/perf-data","seed":{"fileTags":10500,"videos":5000,"history":1000,"tags":50,"fileTagsActual":10500,"videosActual":5000,"historyActual":1000,"historyDone":800,"seedMs":94,"dbBytes":3452928,"expectedFileTags":10500},"rootFileCount":5000,"rootDirectories":9,"server":{"pid":27460,"port":8806,"verifiedOwner":true,"log":".scratch/perf-server-scale-5000-p8806.log","readyMs":116.49,"wallReadyMs":122.05,"health":{"name":"Meridian","status":"ok","version":"0.1.0"},"attempts":[]}}
| endpoint | c | n | avg ms | p50 | p95 | p99 | RPS | errors | avg body B | reuse |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| files-root | 1 | 100 | 10 | 401.115 | 348.957 | 600.098 | 1008.066 | 2.45 | 0/100 | 0.00% | 1190928 | 1 |
| files-sub | 1 | 100 | 10 | 337.305 | 329.064 | 400.967 | 489.099 | 2.93 | 0/100 | 0.00% | 815186 | 1 |
| search-hit | 1 | 100 | 10 | 335.719 | 330.244 | 388.740 | 400.188 | 2.97 | 0/100 | 0.00% | 63820 | 1 |
| search-needle | 1 | 100 | 10 | 392.859 | 377.758 | 532.882 | 604.391 | 2.54 | 0/100 | 0.00% | 248 | 1 |
| facets | 1 | 120 | 10 | 5.793 | 5.421 | 9.108 | 11.029 | 168.36 | 0/120 | 0.00% | 3452 | 1 |
| library-24 | 1 | 120 | 10 | 2.497 | 2.198 | 4.369 | 6.213 | 377.29 | 0/120 | 0.00% | 12227 | 1 |
| library-q | 1 | 100 | 10 | 5.371 | 5.265 | 7.955 | 8.952 | 179.41 | 0/100 | 0.00% | 12283 | 1 |
| history-downloads-200 | 1 | 120 | 10 | 6.514 | 5.842 | 9.823 | 14.843 | 131.57 | 0/120 | 0.00% | 191624 | 1 |
| overview | 1 | 120 | 10 | 10.981 | 10.422 | 14.389 | 17.077 | 89.61 | 0/120 | 0.00% | 5402 | 1 |
| files-root | 10 | 100 | 16 | 770.255 | 749.001 | 1030.606 | 1084.020 | 12.47 | 0/100 | 0.00% | 1190928 | 1 |
| files-sub | 10 | 100 | 16 | 712.937 | 691.469 | 937.363 | 969.377 | 13.37 | 0/100 | 0.00% | 815186 | 1 |
| search-hit | 10 | 100 | 16 | 761.056 | 741.309 | 920.941 | 979.525 | 12.82 | 0/100 | 0.00% | 63820 | 1 |
| search-needle | 10 | 100 | 16 | 715.298 | 690.887 | 935.925 | 984.051 | 13.52 | 0/100 | 0.00% | 248 | 1 |
| facets | 10 | 120 | 16 | 37.522 | 33.979 | 56.916 | 62.392 | 261.84 | 0/120 | 0.00% | 3452 | 1 |
| library-24 | 10 | 120 | 16 | 4.818 | 4.333 | 7.491 | 8.952 | 1940.93 | 0/120 | 0.00% | 12227 | 1 |
| library-q | 10 | 100 | 16 | 9.729 | 9.483 | 13.861 | 15.149 | 979.82 | 0/100 | 0.00% | 12283 | 1 |
| history-downloads-200 | 10 | 120 | 16 | 36.123 | 34.847 | 50.049 | 60.649 | 262.94 | 0/120 | 0.00% | 191624 | 1 |
| overview | 10 | 120 | 16 | 23.483 | 22.499 | 31.186 | 32.859 | 416.97 | 0/120 | 0.00% | 5402 | 1 |

Process: {"before":{"timestamp":"2026-12-18T14:02:29.2787256Z","workingSetBytes":10489856,"privateBytes":3481600,"peakWorkingSetBytes":10489856,"peakPrivateBytes":3481600,"cpuSeconds":0.03125,"threads":27,"handles":120,"workingSetMB":10,"privateMB":3.3,"peakWorkingSetMB":10,"peakPrivateMB":3.3},"after":{"timestamp":"2026-12-18T14:05:55.7476781Z","workingSetBytes":86138880,"privateBytes":81244160,"peakWorkingSetBytes":122433536,"peakPrivateBytes":130207744,"cpuSeconds":479.421875,"threads":59,"handles":178,"workingSetMB":82.1,"privateMB":77.5,"peakWorkingSetMB":116.8,"peakPrivateMB":124.2},"cpuSecondsDelta":479.391,"wallSeconds":206.46,"avgCpuPercentOfOneCore":232.2} failures=[] stop={"stopped":true,"wasRunning":true,"exitCode":1,"portReleased":true,"pid":27460}

## Writes
| endpoint | c | n | ok | errors | avg ms | p50 | p95 | p99 | RPS | err rate | statuses |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| settings-get | 1 | 150 | 150 | 0 | 0.354 | 0.331 | 0.463 | 0.802 | 2505.1 | 0.00% | {"200":150} |
| settings-get | 8 | 150 | 150 | 0 | 1.847 | 1.76 | 2.581 | 5.555 | 4193.24 | 0.00% | {"200":150} |
| settings-get | 10 | 150 | 150 | 0 | 2.612 | 2.514 | 3.944 | 4.036 | 3684.59 | 0.00% | {"200":150} |
| tags-add | 1 | 120 | 120 | 0 | 0.962 | 0.881 | 1.401 | 1.824 | 971.2 | 0.00% | {"200":120} |
| tags-add | 8 | 120 | 65 | 55 | 2.498 | 2.415 | 3.407 | 4.45 | 3479.27 | 45.83% | {"200":65,"500":55} |
| tags-add | 10 | 120 | 66 | 54 | 2.433 | 2.439 | 2.958 | 3.362 | 4216.44 | 45.00% | {"200":66,"500":54} |
| tags-remove | 1 | 120 | 120 | 0 | 0.806 | 0.776 | 1.149 | 1.456 | 1170.33 | 0.00% | {"200":120} |
| tags-remove | 8 | 120 | 72 | 48 | 2.092 | 1.663 | 4.731 | 7.163 | 4058.44 | 40.00% | {"200":72,"500":48} |
| tags-remove | 10 | 120 | 67 | 53 | 2.195 | 1.98 | 3.014 | 5.164 | 4675.26 | 44.17% | {"200":67,"500":53} |
| downloads-check-dupe-scan-500 | 1 | 100 | 100 | 0 | 77.515 | 76.209 | 85.352 | 89.268 | 12.88 | 0.00% | {"200":100} |
| downloads-check-dupe-scan-500 | 8 | 100 | 100 | 0 | 101.459 | 100.418 | 111.227 | 113.228 | 75.69 | 0.00% | {"200":100} |
| downloads-check-dupe-scan-500 | 10 | 100 | 100 | 0 | 131.42 | 127.327 | 187.503 | 191.068 | 75.63 | 0.00% | {"200":100} |

Error samples tags add/remove:
- tags-add c=8: status={"200":65,"500":55} errorKinds={"HTTP 500":55} sample=[{"status":500,"error":"HTTP 500: {\"code\":\"internal_error\",\"details\":null,\"message\":\"database error: error returned from database: (code: 5) database is locked\"}"},{"status":500,"error":"HTTP 500: {\"code\":\"internal_error\",\"details\":null,\"message\":\"database error: error returned from database: (code: 517) database is locked\"}"}]
- tags-add c=10: status={"200":66,"500":54} errorKinds={"HTTP 500":54} sample=[{"status":500,"error":"HTTP 500: {\"code\":\"internal_error\",\"details\":null,\"message\":\"database error: error returned from database: (code: 5) database is locked\"}"},{"status":500,"error":"HTTP 500: {\"code\":\"internal_error\",\"details\":null,\"message\":\"database error: error returned from database: (code: 517) database is locked\"}"}]
- tags-remove c=8: status={"200":72,"500":48} errorKinds={"HTTP 500":48} sample=[{"status":500,"error":"HTTP 500: {\"code\":\"internal_error\",\"details\":null,\"message\":\"database error: error returned from database: (code: 5) database is locked\"}"},{"status":500,"error":"HTTP 500: {\"code\":\"internal_error\",\"details\":null,\"message\":\"database error: error returned from database: (code: 517) database is locked\"}"}]
- tags-remove c=10: status={"200":67,"500":53} errorKinds={"HTTP 500":53} sample=[{"status":500,"error":"HTTP 500: {\"code\":\"internal_error\",\"details\":null,\"message\":\"database error: error returned from database: (code: 5) database is locked\"}"},{"status":500,"error":"HTTP 500: {\"code\":\"internal_error\",\"details\":null,\"message\":\"database error: error returned from database: (code: 517) database is locked\"}"}]

Limit experiments:
- {"name":"lima","rel":"special/small.txt","baseCount":15,"waveCount":20,"concurrency":20,"statusCounts":{"200":5,"500":15},"baseAddStatuses":{"200":15},"waveOk":5,"waveFailed":15,"errorMessages":["500:database error: error returned from database: (code: 5) database is locked","500:database error: error returned from database: (code: 517) database is locked"],"tagsBeforeWave":15,"tagsAfterWave":20,"over20":false,"waveMs":11.3}
- {"name":"limb","rel":"nested/l1/l2/medium-b.md","baseCount":18,"waveCount":8,"concurrency":8,"statusCounts":{"200":1,"500":7},"baseAddStatuses":{"200":18},"waveOk":1,"waveFailed":7,"errorMessages":["500:database error: error returned from database: (code: 5) database is locked"],"tagsBeforeWave":18,"tagsAfterWave":19,"over20":false,"waveMs":4.7}
- {"name":"limc-sequential-control","rel":"nested/top-c.json","baseCount":20,"waveCount":1,"concurrency":1,"baseAddStatuses":{"200":20},"waveOk":0,"waveFailed":1,"tagsAfterWave":20,"over20":false,"overStatus":400,"overBody":{"code":"bad_request","details":null,"message":"每个文件最多添加 20 个标签"}}
Tag audit: {"tags":449,"fileTags":449,"maxTagsOnOneFile":20,"filesOver20":[],"distribution":[{"tagsOnFile":1,"files":376},{"tagsOnFile":2,"files":7},{"tagsOnFile":19,"files":1},{"tagsOnFile":20,"files":2}]}

Queue rounds:
- {"limitRequested":2,"count":5,"settingsPatchStatus":200,"settingsPatchMs":4.829,"settingsAfter":{"maxConcurrentDownloads":2,"defaultDownloadDir":"Downloads"},"downloadDir":"perf-dl-c2","historyTotalBefore":0,"enqueueStatus":200,"parseReadyMs":104,"readyCount":5,"startCalls":[{"url":"http://example.test/perf-dl-c2-01","status":200,"ms":16.9,"jobId":"dl_78ef314d4d4f46dd81366135852811f4","error":null},{"url":"http://example.test/perf-dl-c2-02","status":200,"ms":15.84,"jobId":"dl_152f9cecee994ad79a4ef30942f02bcd","error":null},{"url":"http://example.test/perf-dl-c2-03","status":200,"ms":14.71,"jobId":"dl_42f463f6c3fa46e2924438ef414c2242","error":null},{"url":"http://example.test/perf-dl-c2-04","status":200,"ms":14.94,"jobId":"dl_c29cd9958d0c49c386a4487621c88544","error":null},{"url":"http://example.test/perf-dl-c2-05","status":200,"ms":15.58,"jobId":"dl_93a7b534b70048ee97be3a894761edad","error":null}],"startedOk":5,"pollIntervalMs":25,"queueDrainMs":2309,"maxActive":2,"maxQueued":3,"maxTotal":5,"peakStatuses":{"queued":3,"downloading":2,"processing":0,"verifying":0,"other":0},"observedOverLimit":false,"reachedLimit":true,"pollsCount":52,"historyTotalAfterWait":5,"historyItemsFound":5,"finalHistoryStatuses":{"done":5},"historyStatusesSample":[{"status":"done","error":null,"fileName":"Meridian Demo - Demo clip perf-dl-c2-05 [perf-dl-c2-05].mp4","fileSize":74,"durationMs":756},{"status":"done","error":null,"fileName":"Meridian Demo - Demo clip perf-dl-c2-04 [perf-dl-c2-04].mp4","fileSize":74,"durationMs":751}],"jobDurationsMs":{"min":751,"max":761,"avg":757},"finishedWithinDrain":5,"notes":"fake yt-dlp download delay 700ms; 5 unique URLs; poll /api/downloads every ~25ms; active=downloading+processing+verifying"}
  timeline: [{"tMs":15,"total":5,"queued":3,"downloading":2,"processing":0,"verifying":0,"other":0,"active":2,"repeat":15},{"tMs":696,"total":5,"queued":3,"downloading":0,"processing":0,"verifying":2,"other":0,"active":2,"repeat":1},{"tMs":742,"total":3,"queued":1,"downloading":2,"processing":0,"verifying":0,"other":0,"active":2,"repeat":16},{"tMs":1442,"total":3,"queued":1,"downloading":0,"processing":0,"verifying":2,"other":0,"active":2,"repeat":1},{"tMs":1487,"total":1,"queued":0,"downloading":1,"processing":0,"verifying":0,"other":0,"active":1,"repeat":15},{"tMs":2183,"total":1,"queued":0,"downloading":0,"processing":0,"verifying":1,"other":0,"active":1,"repeat":2},{"tMs":2261,"total":0,"queued":0,"downloading":0,"processing":0,"verifying":0,"other":0,"active":0,"repeat":2}]
- {"limitRequested":4,"count":8,"settingsPatchStatus":200,"settingsPatchMs":13.277,"settingsAfter":{"maxConcurrentDownloads":4,"defaultDownloadDir":"Downloads"},"downloadDir":"perf-dl-c4","historyTotalBefore":5,"enqueueStatus":200,"parseReadyMs":108,"readyCount":8,"startCalls":[{"url":"http://example.test/perf-dl-c4-01","status":200,"ms":15.47,"jobId":"dl_9163b8499f004446ac351e742b31a5e6","error":null},{"url":"http://example.test/perf-dl-c4-02","status":200,"ms":15.1,"jobId":"dl_f6395c66b66b4511b58a50faf07410a0","error":null},{"url":"http://example.test/perf-dl-c4-03","status":200,"ms":15.82,"jobId":"dl_d66df1b9fb9948c5aa5238e3e40690e5","error":null},{"url":"http://example.test/perf-dl-c4-04","status":200,"ms":15.37,"jobId":"dl_b74678fd02664b82badbcb64e6c67f97","error":null},{"url":"http://example.test/perf-dl-c4-05","status":200,"ms":15.89,"jobId":"dl_a8071a41cee84be487008ffa8090ed58","error":null},{"url":"http://example.test/perf-dl-c4-06","status":200,"ms":2.51,"jobId":"dl_e414dc7c28de447c8bba865290ed7324","error":null},{"url":"http://example.test/perf-dl-c4-07","status":200,"ms":12.48,"jobId":"dl_b26008a3a9f44e8f9b3c9411768c8028","error":null},{"url":"http://example.test/perf-dl-c4-08","status":200,"ms":15.4,"jobId":"dl_ee35bb4740884dbbb91bbf9a3011d265","error":null}],"startedOk":8,"pollIntervalMs":25,"queueDrainMs":1552,"maxActive":4,"maxQueued":4,"maxTotal":8,"peakStatuses":{"queued":4,"downloading":4,"processing":0,"verifying":0,"other":0},"observedOverLimit":false,"reachedLimit":true,"pollsCount":34,"historyTotalAfterWait":13,"historyItemsFound":8,"finalHistoryStatuses":{"done":8},"historyStatusesSample":[{"status":"done","error":null,"fileName":"Meridian Demo - Demo clip perf-dl-c4-08 [perf-dl-c4-08].mp4","fileSize":74,"durationMs":752},{"status":"done","error":null,"fileName":"Meridian Demo - Demo clip perf-dl-c4-07 [perf-dl-c4-07].mp4","fileSize":74,"durationMs":749}],"jobDurationsMs":{"min":749,"max":758,"avg":752.6},"finishedWithinDrain":8,"notes":"fake yt-dlp download delay 700ms; 8 unique URLs; poll /api/downloads every ~25ms; active=downloading+processing+verifying"}
  timeline: [{"tMs":14,"total":8,"queued":4,"downloading":4,"processing":0,"verifying":0,"other":0,"active":4,"repeat":14},{"tMs":666,"total":7,"queued":3,"downloading":2,"processing":0,"verifying":2,"other":0,"active":4,"repeat":1},{"tMs":712,"total":5,"queued":1,"downloading":3,"processing":0,"verifying":1,"other":0,"active":4,"repeat":1},{"tMs":757,"total":4,"queued":0,"downloading":4,"processing":0,"verifying":0,"other":0,"active":4,"repeat":14},{"tMs":1412,"total":3,"queued":0,"downloading":1,"processing":0,"verifying":2,"other":0,"active":3,"repeat":1},{"tMs":1459,"total":1,"queued":0,"downloading":0,"processing":0,"verifying":1,"other":0,"active":1,"repeat":1},{"tMs":1505,"total":0,"queued":0,"downloading":0,"processing":0,"verifying":0,"other":0,"active":0,"repeat":2}]
queueFinalActive=0 settings={"maxConcurrentDownloads":4,"defaultDownloadDir":"Downloads"}
duplicateCheckSetup={"enqueueStatus":200,"parseIdFound":true,"waitMs":16}
SSE: {"requestedConnections":40,"connected200":40,"failedConnections":[],"contentType":"text/event-stream","cacheControl":"no-cache","triggerPatches":[{"i":0,"value":1,"status":200,"ms":13.48},{"i":1,"value":4,"status":200,"ms":2.697},{"i":2,"value":1,"status":200,"ms":2.277},{"i":3,"value":4,"status":200,"ms":1.822},{"i":4,"value":1,"status":200,"ms":2.093},{"i":5,"value":4,"status":200,"ms":2.345},{"i":6,"value":1,"status":200,"ms":7.171},{"i":7,"value":4,"status":200,"ms":2.6}],"triggersSent":8,"expectedEventsPerConnection":8,"observationWindowMs":3078,"eventsTotal":320,"eventsPerConnection":{"min":8,"max":8,"avg":8,"distribution":{"8":40}},"kinds":{"settings":320},"keepaliveCommentsObserved":0,"memory":{"workingSetMBBefore":16,"workingSetMBAfterOpen":18.7,"privateMBBefore":9.4,"privateMBAfterOpen":12.4,"workingSetMBAfterEvents":19,"privateMBAfterEvents":12.8,"peakWorkingSetMBAfterEvents":19,"threadsAfterEvents":45,"handlesAfterEvents":209},"notes":"40 raw HTTP SSE streams; 8 PATCH /api/settings triggers (alternating 1 and 4, ending at 4). Each successful PATCH publishes one settings event.","memoryAfterClose":{"workingSetMB":16.3,"privateMB":9.9,"peakWorkingSetMB":19.1,"threads":45,"handles":168}}
Sampler writes: {"file":".scratch/perf-mem-writes.csv","samples":256,"intervalMs":100,"peakWorkingSetMB":19,"peakPrivateMB":12.8,"lastWorkingSetMB":16.3,"lastPrivateMB":9.9,"lastCpuSeconds":31.125,"lastThreads":45,"lastHandles":168}
Process writes: {"before":{"timestamp":"2026-12-18T13:57:34.4675499Z","workingSetBytes":10416128,"privateBytes":3321856,"peakWorkingSetBytes":10416128,"peakPrivateBytes":3321856,"cpuSeconds":0.03125,"threads":26,"handles":118,"workingSetMB":9.9,"privateMB":3.2,"peakWorkingSetMB":9.9,"peakPrivateMB":3.2},"after":{"timestamp":"2026-12-18T13:58:06.5035918Z","workingSetBytes":17080320,"privateBytes":10399744,"peakWorkingSetBytes":20000768,"peakPrivateBytes":13443072,"cpuSeconds":31.125,"threads":45,"handles":168,"workingSetMB":16.3,"privateMB":9.9,"peakWorkingSetMB":19.1,"peakPrivateMB":12.8},"cpuSecondsDelta":31.094,"wallSeconds":30.365,"avgCpuPercentOfOneCore":102.4}
failures writes: []

## Frontend
{
  "total": {
    "files": 21,
    "rawBytes": 1183426,
    "gzip6Bytes": 562460,
    "gzip9Bytes": 561761,
    "brotli5Bytes": 544864,
    "brotli11Bytes": 520298
  },
  "byExt": {
    "js": {
      "count": 6,
      "rawBytes": 775253,
      "gzip6Bytes": 245228,
      "gzip9Bytes": 244705,
      "brotli5Bytes": 229538,
      "brotli11Bytes": 207679
    },
    "css": {
      "count": 1,
      "rawBytes": 115146,
      "gzip6Bytes": 25099,
      "gzip9Bytes": 24923,
      "brotli5Bytes": 23670,
      "brotli11Bytes": 21064
    },
    "woff2": {
      "count": 12,
      "rawBytes": 290540,
      "gzip6Bytes": 290805,
      "gzip9Bytes": 290805,
      "brotli5Bytes": 290544,
      "brotli11Bytes": 290545
    },
    "html": {
      "count": 1,
      "rawBytes": 1807,
      "gzip6Bytes": 981,
      "gzip9Bytes": 981,
      "brotli5Bytes": 789,
      "brotli11Bytes": 701
    },
    "svg": {
      "count": 1,
      "rawBytes": 680,
      "gzip6Bytes": 347,
      "gzip9Bytes": 347,
      "brotli5Bytes": 323,
      "brotli11Bytes": 309
    }
  },
  "largestJs": {
    "path": "assets/index-BDtIqMvh.js",
    "name": "index-BDtIqMvh.js",
    "ext": ".js",
    "rawBytes": 720095,
    "gzip6Bytes": 226645,
    "gzip9Bytes": 226196,
    "brotli5Bytes": 211401,
    "brotli11Bytes": 190828,
    "gzip6Ratio": 0.3147,
    "brotli5Ratio": 0.2936,
    "brotli11Ratio": 0.265
  },
  "largestCss": {
    "path": "assets/index-DqyuZ5Br.css",
    "name": "index-DqyuZ5Br.css",
    "ext": ".css",
    "rawBytes": 115146,
    "gzip6Bytes": 25099,
    "gzip9Bytes": 24923,
    "brotli5Bytes": 23670,
    "brotli11Bytes": 21064,
    "gzip6Ratio": 0.218,
    "brotli5Ratio": 0.2056,
    "brotli11Ratio": 0.1829
  },
  "indexHtml": {
    "path": "index.html",
    "name": "index.html",
    "ext": ".html",
    "rawBytes": 1807,
    "gzip6Bytes": 981,
    "gzip9Bytes": 981,
    "brotli5Bytes": 789,
    "brotli11Bytes": 701,
    "gzip6Ratio": 0.5429,
    "brotli5Ratio": 0.4366,
    "brotli11Ratio": 0.3879,
    "referenced": {
      "moduleScripts": [
        "/assets/index-BDtIqMvh.js"
      ],
      "modulePreloads": [
        "/assets/rolldown-runtime-Dl_DZoUm.js"
      ],
      "stylesheets": [
        "/assets/index-DqyuZ5Br.css"
      ],
      "inlineStyleBytes": 728,
      "htmlBytes": 1807
    }
  }
}

Frontend all JS/CSS:
- core-CwxXejkd.js: raw=95 gzip6=108 gzip9=108 br5=83 br11=97
- drag-measure-BVoww9GH.js: raw=14813 gzip6=5220 gzip9=5204 br5=5094 br11=4736
- index-BDtIqMvh.js: raw=720095 gzip6=226645 gzip9=226196 br5=211401 br11=190828
- index-DqyuZ5Br.css: raw=115146 gzip6=25099 gzip9=24923 br5=23670 br11=21064
- layout-fetched-BYLQk0UZ.js: raw=36827 gzip6=11626 gzip9=11568 br5=11451 br11=10572
- measure-Dco772aO.js: raw=2833 gzip6=1273 gzip9=1273 br5=1178 br11=1128
- rolldown-runtime-Dl_DZoUm.js: raw=590 gzip6=356 gzip9=356 br5=331 br11=318
- index.html: raw=1807 gzip6=981 gzip9=981 br5=789 br11=701