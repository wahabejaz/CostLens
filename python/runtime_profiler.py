"""CostLens Python Runtime Profiler (Stdlib Fallback & Hybrid Engine).

Executes a target Python script in an isolated subprocess without modifying any
user source files, collecting:
- Wall-clock and CPU timing via time.perf_counter_ns / time.process_time_ns
- Function-level call counts, self time, and cumulative time via cProfile / pstats
- Python heap allocation and peak memory via tracemalloc
- Optional repeated callable timing via timeit when targetFunction is specified

Structured JSON is written to the requested outputFile (or stdout if omitted).
"""

from __future__ import annotations

import ast
import cProfile
import contextlib
import importlib.util
import io
import json
import os
import platform
import pstats
import runpy
import sys
import time
import timeit
import tracemalloc
from typing import Any


MAX_CAPTURED_OUTPUT_CHARS = 8192


def _norm_path(p: str) -> str:
    real = os.path.realpath(p)
    return os.path.normcase(real) if os.name == "nt" else real


def _is_inside_root(root_real: str, candidate: str) -> bool:
    try:
        cand_real = _norm_path(candidate)
        root_norm = _norm_path(root_real)
        common = os.path.commonpath([root_norm, cand_real])
        return common == root_norm
    except ValueError:
        return False


def _index_file_functions(file_path: str) -> dict[tuple[str, int], dict[str, Any]]:
    """Parses AST read-only to map (func_name, start_line) -> qualified metadata."""
    mapping: dict[tuple[str, int], dict[str, Any]] = {}
    try:
        with open(file_path, "r", encoding="utf-8", errors="replace") as fh:
            tree = ast.parse(fh.read(), filename=file_path)
    except (OSError, SyntaxError):
        return mapping

    def visit(node: ast.AST, scope: list[str]) -> None:
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.ClassDef):
                visit(child, [*scope, child.name])
            elif isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                qname = ".".join([*scope, child.name])
                start_line = getattr(child, "lineno", 1)
                start_col = getattr(child, "col_offset", 0) + 1
                end_line = getattr(child, "end_lineno", start_line) or start_line
                end_col = (getattr(child, "end_col_offset", 0) or 0) + 1
                mapping[(child.name, start_line)] = {
                    "qualifiedName": qname,
                    "range": {
                        "start": {"line": start_line, "column": start_col},
                        "end": {"line": end_line, "column": end_col},
                    },
                }
                visit(child, [*scope, child.name])
            else:
                visit(child, scope)

    visit(tree, [])
    return mapping


def _collect_tracemalloc_by_location(
    snapshot: tracemalloc.Snapshot,
    root_real: str,
) -> tuple[dict[tuple[str, int], int], dict[str, list[tuple[int, int]]]]:
    """Returns (per-(norm_file, lineno)_bytes, per-norm_file_line_allocs)."""
    by_file_line: dict[tuple[str, int], int] = {}
    file_lines: dict[str, list[tuple[int, int]]] = {}

    for stat in snapshot.statistics("lineno"):
        frame = stat.traceback[0]
        if (
            not frame.filename
            or frame.filename == "~"
            or frame.filename.startswith("<")
            or not os.path.isfile(frame.filename)
            or not _is_inside_root(root_real, frame.filename)
        ):
            continue
        norm_file = _norm_path(frame.filename)
        key = (norm_file, frame.lineno)
        by_file_line[key] = by_file_line.get(key, 0) + int(stat.size)
        file_lines.setdefault(norm_file, []).append((frame.lineno, int(stat.size)))

    return by_file_line, file_lines


def _run_timeit_target(
    entry_real: str,
    root_real: str,
    target_function: str,
    iterations: int,
) -> dict[str, Any]:
    """Optionally benchmarks a zero-argument callable via timeit."""
    entry_dir = os.path.dirname(entry_real)
    orig_sys_path = list(sys.path)
    if root_real not in sys.path:
        sys.path.insert(0, root_real)
    if entry_dir not in sys.path:
        sys.path.insert(0, entry_dir)
    try:
        spec = importlib.util.spec_from_file_location("_costlens_timeit_target", entry_real)
        if spec is None or spec.loader is None:
            return {
                "targetFunction": target_function,
                "iterations": max(1, iterations),
                "minPerIterMs": 0.0,
                "medianPerIterMs": 0.0,
                "samplesMs": [],
                "error": f"Could not load module from {entry_real}",
            }
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        fn = getattr(module, target_function, None)
        if not callable(fn):
            return {
                "targetFunction": target_function,
                "iterations": max(1, iterations),
                "minPerIterMs": 0.0,
                "medianPerIterMs": 0.0,
                "samplesMs": [],
                "error": f"Target '{target_function}' is not callable in {entry_real}",
            }

        iters = max(1, iterations)
        timer = timeit.Timer(fn)
        samples = timer.repeat(repeat=3, number=iters)
        per_iter_ms = [round((s / iters) * 1000.0, 4) for s in samples]
        sorted_ms = sorted(per_iter_ms)
        return {
            "targetFunction": target_function,
            "iterations": iters,
            "minPerIterMs": sorted_ms[0],
            "medianPerIterMs": sorted_ms[len(sorted_ms) // 2],
            "samplesMs": per_iter_ms,
        }
    finally:
        sys.path = orig_sys_path


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError as exc:
        json.dump({"error": f"Invalid profiler JSON input: {exc}"}, sys.stdout)
        return 1

    entry_file = str(payload.get("entryFile", ""))
    root_path = str(payload.get("rootPath", ""))
    user_args = [str(a) for a in payload.get("args", [])]
    output_file = payload.get("outputFile")
    enable_tracemalloc = bool(payload.get("enableTracemalloc", True))
    enable_cprofile = bool(payload.get("enableCProfile", True))
    target_function = payload.get("targetFunction")
    timeit_iterations = int(payload.get("timeitIterations", 5))

    def emit(data: dict[str, Any]) -> None:
        if output_file:
            with open(str(output_file), "w", encoding="utf-8") as out_fh:
                json.dump(data, out_fh)
        else:
            json.dump(data, sys.stdout)

    if not entry_file or not root_path:
        emit({"error": "Both entryFile and rootPath are required."})
        return 1

    root_real = os.path.realpath(root_path)
    entry_real = os.path.realpath(entry_file)
    if not _is_inside_root(root_real, entry_real) or not os.path.isfile(entry_real):
        emit({"error": f"Entry file is invalid or outside project root: {entry_file}"})
        return 1

    entry_dir = os.path.dirname(entry_real)
    self_real = _norm_path(__file__)
    orig_argv = list(sys.argv)
    orig_sys_path = list(sys.path)
    if root_real not in sys.path:
        sys.path.insert(0, root_real)
    if entry_dir not in sys.path:
        sys.path.insert(0, entry_dir)
    sys.argv = [entry_real, *user_args]

    captured_stdout = io.StringIO()
    captured_stderr = io.StringIO()
    profiler = cProfile.Profile() if enable_cprofile else None
    script_error: str | None = None
    exit_code = 0

    tracemalloc_active = False
    if enable_tracemalloc:
        tracemalloc.start(10)
        tracemalloc_active = True

    wall_start_ns = time.perf_counter_ns()
    cpu_start_ns = time.process_time_ns()

    try:
        with contextlib.redirect_stdout(captured_stdout), contextlib.redirect_stderr(captured_stderr):
            if profiler is not None:
                profiler.enable()
            try:
                runpy.run_path(entry_real, run_name="__main__")
            except SystemExit as exc:
                code = exc.code
                if isinstance(code, int) and code != 0:
                    exit_code = code
                    script_error = f"Script exited with status {code}"
                elif code not in (None, 0):
                    exit_code = 1
                    script_error = f"Script exited: {code}"
            except Exception as exc:
                exit_code = 1
                script_error = f"{type(exc).__name__}: {exc}"
            finally:
                if profiler is not None:
                    profiler.disable()
    finally:
        wall_end_ns = time.perf_counter_ns()
        cpu_end_ns = time.process_time_ns()
        sys.argv = orig_argv
        sys.path = orig_sys_path

    total_wall_ms = max(0.0, (wall_end_ns - wall_start_ns) / 1_000_000.0)
    total_cpu_ms = max(0.0, (cpu_end_ns - cpu_start_ns) / 1_000_000.0)

    peak_memory_bytes: int | None = None
    current_memory_bytes: int | None = None
    file_line_allocs: dict[str, list[tuple[int, int]]] = {}
    if tracemalloc_active:
        curr, peak = tracemalloc.get_traced_memory()
        current_memory_bytes = int(curr)
        peak_memory_bytes = int(peak)
        snapshot = tracemalloc.take_snapshot()
        _, file_line_allocs = _collect_tracemalloc_by_location(snapshot, root_real)
        tracemalloc.stop()

    ast_cache: dict[str, dict[tuple[str, int], dict[str, Any]]] = {}
    functions: list[dict[str, Any]] = []

    if profiler is not None:
        stats = pstats.Stats(profiler)
        raw_stats = getattr(stats, "stats", {})
        denom_ms = total_wall_ms if total_wall_ms > 0 else 1e-6

        for (filename, lineno, funcname), (prim_calls, total_calls, self_sec, cum_sec, _callers) in raw_stats.items():
            if (
                not filename
                or filename == "~"
                or filename.startswith("<")
                or not os.path.isfile(filename)
            ):
                continue
            if _norm_path(filename) == self_real:
                continue
            if not _is_inside_root(root_real, filename):
                continue

            real_file = os.path.realpath(filename)
            norm_file = _norm_path(real_file)
            if norm_file not in ast_cache:
                ast_cache[norm_file] = _index_file_functions(real_file)

            fn_meta = ast_cache[norm_file].get((funcname, int(lineno)))
            if fn_meta:
                qname = fn_meta["qualifiedName"]
                fn_range = fn_meta["range"]
            else:
                qname = funcname
                safe_line = max(1, int(lineno))
                fn_range = {
                    "start": {"line": safe_line, "column": 1},
                    "end": {"line": safe_line, "column": 1},
                }

            start_l = fn_range["start"]["line"]
            end_l = fn_range["end"]["line"]
            alloc_bytes = 0
            for alloc_line, size in file_line_allocs.get(norm_file, []):
                if start_l <= alloc_line <= end_l:
                    alloc_bytes += size

            self_ms = round(float(self_sec) * 1000.0, 4)
            total_ms = round(float(cum_sec) * 1000.0, 4)
            self_cpu_pct = round(min(100.0, max(0.0, (self_ms / denom_ms) * 100.0)), 2)
            cum_cpu_pct = round(min(100.0, max(0.0, (total_ms / denom_ms) * 100.0)), 2)

            functions.append(
                {
                    "filePath": real_file,
                    "name": funcname,
                    "qualifiedName": qname,
                    "range": fn_range,
                    "selfTimeMs": self_ms,
                    "totalTimeMs": total_ms,
                    "cpuPercent": self_cpu_pct,
                    "selfCpuPercent": self_cpu_pct,
                    "cumulativeCpuPercent": cum_cpu_pct,
                    "allocatedBytes": alloc_bytes if tracemalloc_active else None,
                    # Global process peak memory must not be attributed to individual functions
                    "peakMemoryBytes": None,
                    "callCount": int(total_calls),
                    "primitiveCallCount": int(prim_calls),
                }
            )

    functions.sort(key=lambda f: (f["selfTimeMs"], f["totalTimeMs"]), reverse=True)

    timeit_result: dict[str, Any] | None = None
    if target_function:
        try:
            timeit_result = _run_timeit_target(entry_real, root_real, str(target_function), timeit_iterations)
        except Exception as exc:
            timeit_result = {
                "targetFunction": str(target_function),
                "iterations": max(1, timeit_iterations),
                "minPerIterMs": 0.0,
                "medianPerIterMs": 0.0,
                "samplesMs": [],
                "error": f"{type(exc).__name__}: {exc}",
            }

    limitations: list[str] = [
        "cProfile measures Python/C-call execution overhead via deterministic hooks; cpuPercent reflects own self-time share (excluding callee time).",
    ]
    if tracemalloc_active:
        limitations.append(
            "tracemalloc tracks allocations made through the Python memory allocator only (direct C-extension mallocs are excluded); per-function allocatedBytes reflects live traced bytes at snapshot end while peakMemoryBytes is process-wide."
        )

    result = {
        "error": None,
        "scriptError": script_error,
        "exitCode": exit_code,
        "entryFile": entry_real,
        "totalRunTimeMs": round(total_wall_ms, 4),
        "totalCpuTimeMs": round(total_cpu_ms, 4),
        "peakMemoryBytes": peak_memory_bytes,
        "currentMemoryBytes": current_memory_bytes,
        "functions": functions,
        "timeit": timeit_result,
        "stdoutPreview": captured_stdout.getvalue()[:MAX_CAPTURED_OUTPUT_CHARS],
        "stderrPreview": captured_stderr.getvalue()[:MAX_CAPTURED_OUTPUT_CHARS],
        "environment": {
            "os": f"{platform.system()} {platform.release()} ({platform.machine()})",
            "pythonVersion": sys.version.split()[0],
            "profilerTool": "cProfile+tracemalloc" + ("+timeit" if timeit_result and "error" not in timeit_result else ""),
            "toolVersion": f"Python {sys.version.split()[0]} stdlib",
            "limitations": limitations,
        },
    }

    emit(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
