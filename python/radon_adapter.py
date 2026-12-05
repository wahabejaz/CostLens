"""CostLens Radon Adapter.

Collects Cyclomatic Complexity and Halstead metrics via Radon without executing
analyzed code. Returns structured capability status when Radon is unavailable.
"""

from __future__ import annotations

import json
import sys
from typing import Any


def _safe_float(val: Any) -> float:
    try:
        return round(float(val), 2)
    except (TypeError, ValueError):
        return 0.0


def main() -> int:
    try:
        from radon.complexity import cc_rank, cc_visit
        from radon.metrics import h_visit
        import radon
    except ImportError:
        json.dump(
            {
                "available": False,
                "version": None,
                "error": "Radon is not installed in this Python environment. Install with: pip install radon",
                "results": [],
            },
            sys.stdout,
        )
        return 0

    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError as exc:
        json.dump(
            {
                "available": True,
                "version": getattr(radon, "__version__", "unknown"),
                "error": f"Invalid JSON input: {exc}",
                "results": [],
            },
            sys.stdout,
        )
        return 1

    files = payload.get("files", [])
    results: list[dict[str, Any]] = []

    for file_path in files:
        file_str = str(file_path)
        try:
            with open(file_str, "r", encoding="utf-8", errors="replace") as fh:
                source = fh.read()
        except OSError as exc:
            results.append({"filePath": file_str, "error": str(exc), "functions": [], "halstead": None})
            continue

        try:
            blocks = cc_visit(source)
            fn_metrics = []
            for block in blocks:
                # Radon returns Function and Class blocks; focus on functions/methods
                classname = getattr(block, "classname", None)
                qname = f"{classname}.{block.name}" if classname else block.name
                fn_metrics.append(
                    {
                        "name": block.name,
                        "qualifiedName": qname,
                        "lineno": block.lineno,
                        "endline": getattr(block, "endline", block.lineno),
                        "complexity": block.complexity,
                        "rank": cc_rank(block.complexity),
                    }
                )

            halstead_total = None
            try:
                h_res = h_visit(source)
                total = getattr(h_res, "total", None)
                if total is not None:
                    halstead_total = {
                        "vocabulary": int(getattr(total, "vocabulary", 0)),
                        "length": int(getattr(total, "length", 0)),
                        "volume": _safe_float(getattr(total, "volume", 0.0)),
                        "difficulty": _safe_float(getattr(total, "difficulty", 0.0)),
                        "effort": _safe_float(getattr(total, "effort", 0.0)),
                    }
            except Exception:
                halstead_total = None

            results.append(
                {
                    "filePath": file_str,
                    "error": None,
                    "functions": fn_metrics,
                    "halstead": halstead_total,
                }
            )
        except Exception as exc:
            results.append({"filePath": file_str, "error": str(exc), "functions": [], "halstead": None})

    json.dump(
        {
            "available": True,
            "version": getattr(radon, "__version__", "unknown"),
            "error": None,
            "results": results,
        },
        sys.stdout,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
