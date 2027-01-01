from __future__ import annotations

import sys
from pathlib import Path

sys.dont_write_bytecode = True

_WORKER_DIR = Path(__file__).resolve().parent
if str(_WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(_WORKER_DIR))

from cli import main


if __name__ == "__main__":
    raise SystemExit(main())
