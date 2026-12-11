"""CostLens Phase 5 Python Benchmarking & Correctness Verification Runner.

Executes controlled before/after benchmarks and correctness checks in an
isolated Python subprocess without mutating any user source files on disk.

Candidate code is injected purely in-memory via a temporary MetaPathFinder
(and sys.dont_write_bytecode = True) or in-memory compilation when the target
file itself is executed as __main__.
"""

from __future__ import annotations

import contextlib
import gc
import importlib.abc
import importlib.machinery
import importlib.util
import io
import json
import os
import platform
import runpy
import statistics
import subprocess
import sys
import time
import tracemalloc
from typing import Any


MAX_OUTPUT_PREVIEW = 1000


def _norm_path(p: str) -> str:
    real = os.path.realpath(p)
    return os.path.normcase(real) if os.name == "nt" else real


def _is_inside_root(root_real: str, candidate: str) -> bool:
    try:
        cand_real = _norm_path(candidate)
        root_norm = _norm_path(root_real)
        return os.path.commonpath([root_norm, cand_real]) == root_norm
    except ValueError:
        return False


class _CandidateSourceLoader(importlib.machinery.SourceFileLoader):
    """Serves in-memory candidate source for target file without writing bytecode."""

    def __init__(self, fullname: str, path: str, candidate_source: str) -> None:
        super().__init__(fullname, path)
        self._candidate_source = candidate_source

    def get_data(self, path: str) -> bytes:
        if _norm_path(path) == _norm_path(self.path):
            return self._candidate_source.encode("utf-8")
        return super().get_data(path)

    def set_data(self, path: str, data: bytes, *, _mode: int = 0o666) -> None:
        return None


class _CandidateMetaPathFinder(importlib.abc.MetaPathFinder):
    """Redirects imports of target_real to in-memory candidate source."""

    def __init__(self, target_real: str, candidate_source: str) -> None:
        self._target_norm = _norm_path(target_real)
        self._candidate_source = candidate_source
        self._in_find = False

    def find_spec(self, fullname: str, path: Any = None, target: Any = None) -> Any:
        if self._in_find:
            return None
        self._in_find = True
        try:
            spec = importlib.machinery.PathFinder.find_spec(fullname, path, target)
            if spec and spec.origin and _norm_path(spec.origin) == self._target_norm:
                spec.loader = _CandidateSourceLoader(
                    fullname, spec.origin, self._candidate_source
                )
            return spec
        finally:
            self._in_find = False


@contextlib.contextmanager
def _candidate_import_context(
    target_real: str, candidate_source: str | None
) -> Any:
    if candidate_source is None:
        yield
        return
    finder = _CandidateMetaPathFinder(target_real, candidate_source)
    sys.meta_path.insert(0, finder)
    try:
        yield
    finally:
        try:
            sys.meta_path.remove(finder)
        except ValueError:
            pass


def _purge_project_modules(root_real: str, baseline_modules: set[str]) -> None:
    """Removes project-local modules from sys.modules so each run starts fresh."""
    to_delete: list[str] = []
    for name, mod in list(sys.modules.items()):
        if name == "__main__":
            continue
        if name in baseline_modules:
            continue
        mod_file = getattr(mod, "__file__", None)
        if isinstance(mod_file, str) and _is_inside_root(root_real, mod_file):
            to_delete.append(name)
        elif name.startswith("_costlens_bench_"):
            to_delete.append(name)
    for name in to_delete:
        sys.modules.pop(name, None)
    importlib.invalidate_caches()


def _resolve_qualified_attr(obj: Any, qualified_name: str) -> Any:
    current = obj
    for part in qualified_name.split("."):
        current = getattr(current, part)
    return current


def _discover_test_files(root_real: str) -> list[str]:
    matches: list[str] = []
    skip_dirs = {
        ".git",
        ".venv",
        "venv",
        "env",
        "__pycache__",
        "node_modules",
        ".pytest_cache",
        ".mypy_cache",
        ".tox",
        "dist",
        "build",
    }
    for dirpath, dirnames, filenames in os.walk(root_real):
        dirnames[:] = [d for d in dirnames if d not in skip_dirs]
        for fname in filenames:
            if (
                fname.startswith("test_") and fname.endswith(".py")
            ) or fname.endswith("_test.py"):
                matches.append(os.path.join(dirpath, fname))
    return matches


def _run_test_suite_subprocess(
    root_real: str,
    target_real: str,
    candidate_source: str | None,
    framework: str,
    timeout_sec: float,
) -> dict[str, Any]:
    """Runs pytest or unittest in a clean child process using in-memory candidate hook."""
    bootstrap = r"""
import importlib.abc, importlib.machinery, io, json, os, sys, contextlib

sys.dont_write_bytecode = True
cfg = json.loads(sys.stdin.read())
root_real = cfg["rootReal"]
target_real = cfg["targetReal"]
candidate_source = cfg.get("candidateSource")
framework = cfg["framework"]

def _norm(p):
    r = os.path.realpath(p)
    return os.path.normcase(r) if os.name == "nt" else r

class _Loader(importlib.machinery.SourceFileLoader):
    def __init__(self, fullname, path, src):
        super().__init__(fullname, path)
        self._src = src
    def get_data(self, path):
        if _norm(path) == _norm(self.path):
            return self._src.encode("utf-8")
        return super().get_data(path)
    def set_data(self, path, data, *, _mode=0o666):
        return None

class _Finder(importlib.abc.MetaPathFinder):
    def __init__(self, target, src):
        self._target = _norm(target)
        self._src = src
        self._busy = False
    def find_spec(self, fullname, path=None, target=None):
        if self._busy:
            return None
        self._busy = True
        try:
            spec = importlib.machinery.PathFinder.find_spec(fullname, path, target)
            if spec and spec.origin and _norm(spec.origin) == self._target:
                spec.loader = _Loader(fullname, spec.origin, self._src)
            return spec
        finally:
            self._busy = False

if root_real not in sys.path:
    sys.path.insert(0, root_real)

if candidate_source is not None:
    sys.meta_path.insert(0, _Finder(target_real, candidate_source))

buf = io.StringIO()
if framework == "pytest":
    import pytest
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
        code = int(pytest.main(["-q", "--no-header", "-p", "no:cacheprovider", root_real]))
    print(json.dumps({"framework": "pytest", "exitCode": code, "output": buf.getvalue()[-1000:]}))
else:
    import unittest
    loader = unittest.TestLoader()
    suite = loader.discover(start_dir=root_real)
    total = suite.countTestCases()
    runner = unittest.TextTestRunner(stream=buf, verbosity=1)
    result = runner.run(suite)
    code = 0 if (total > 0 and result.wasSuccessful()) else (5 if total == 0 else 1)
    print(json.dumps({
        "framework": "unittest",
        "exitCode": code,
        "testsRun": result.testsRun,
        "failures": len(result.failures),
        "errors": len(result.errors),
        "output": buf.getvalue()[-1000:],
    }))
"""
    payload = json.dumps(
        {
            "rootReal": root_real,
            "targetReal": target_real,
            "candidateSource": candidate_source,
            "framework": framework,
        }
    )
    try:
        proc = subprocess.run(
            [sys.executable, "-c", bootstrap],
            input=payload,
            text=True,
            capture_output=True,
            cwd=root_real,
            timeout=max(5.0, timeout_sec),
        )
    except subprocess.TimeoutExpired:
        return {
            "framework": framework,
            "exitCode": -1,
            "error": f"{framework} timed out after {timeout_sec:.1f}s",
        }

    stdout_lines = [line for line in proc.stdout.splitlines() if line.strip()]
    if not stdout_lines:
        return {
            "framework": framework,
            "exitCode": proc.returncode,
            "error": proc.stderr.strip()[-500:] or f"{framework} produced no output",
        }
    try:
        return json.loads(stdout_lines[-1])
    except json.JSONDecodeError:
        return {
            "framework": framework,
            "exitCode": proc.returncode,
            "error": proc.stderr.strip()[-500:] or stdout_lines[-1][-500:],
        }


def _verify_with_project_tests(
    root_real: str,
    target_real: str,
    candidate_source: str,
    test_mode: str,
    timeout_sec: float,
) -> dict[str, Any]:
    if test_mode == "none":
        return {"ran": False, "status": "skipped", "detail": "Test suite check disabled."}

    test_files = _discover_test_files(root_real)
    if not test_files:
        return {
            "ran": False,
            "status": "no-tests",
            "detail": "No test_*.py or *_test.py files detected in workspace.",
        }

    has_pytest = importlib.util.find_spec("pytest") is not None
    frameworks: list[str]
    if test_mode == "pytest":
        if not has_pytest:
            return {
                "ran": False,
                "status": "inconclusive",
                "detail": "pytest requested but not installed in selected Python environment.",
            }
        frameworks = ["pytest"]
    elif test_mode == "unittest":
        frameworks = ["unittest"]
    else:
        frameworks = ["pytest", "unittest"] if has_pytest else ["unittest"]

    selected_framework = frameworks[0]
    baseline = _run_test_suite_subprocess(
        root_real, target_real, None, selected_framework, timeout_sec
    )
    if (
        selected_framework == "pytest"
        and baseline.get("exitCode") == 5
        and "unittest" in frameworks
    ):
        selected_framework = "unittest"
        baseline = _run_test_suite_subprocess(
            root_real, target_real, None, "unittest", timeout_sec
        )

    base_code = baseline.get("exitCode")
    if base_code == 5:
        return {
            "ran": False,
            "status": "no-tests",
            "detail": f"{selected_framework} found 0 runnable tests.",
        }
    if base_code != 0:
        return {
            "ran": True,
            "status": "inconclusive",
            "framework": selected_framework,
            "detail": (
                f"Baseline {selected_framework} suite failed (exit code {base_code}) before applying "
                "candidate; cannot attribute test outcome solely to optimization."
            ),
            "baselineOutput": baseline.get("output") or baseline.get("error"),
        }

    cand = _run_test_suite_subprocess(
        root_real, target_real, candidate_source, selected_framework, timeout_sec
    )
    cand_code = cand.get("exitCode")
    if cand_code != 0:
        return {
            "ran": True,
            "status": "failed",
            "framework": selected_framework,
            "detail": (
                f"Candidate failed {selected_framework} tests that passed on baseline "
                f"(exit code {cand_code})."
            ),
            "candidateOutput": cand.get("output") or cand.get("error"),
        }

    tests_run = cand.get("testsRun")
    count_note = f" ({tests_run} tests)" if isinstance(tests_run, int) else ""
    return {
        "ran": True,
        "status": "passed",
        "framework": selected_framework,
        "detail": f"{selected_framework} suite passed on both baseline and candidate{count_note}.",
    }


def _load_target_module(
    root_real: str,
    target_real: str,
    candidate_source: str | None,
    baseline_modules: set[str],
) -> Any:
    """Purges project modules and loads a fresh target module outside the timer."""
    _purge_project_modules(root_real, baseline_modules)
    target_dir = os.path.dirname(target_real)
    if root_real not in sys.path:
        sys.path.insert(0, root_real)
    if target_dir not in sys.path:
        sys.path.insert(0, target_dir)

    with _candidate_import_context(target_real, candidate_source):
        if candidate_source is not None:
            loader = _CandidateSourceLoader(
                "_costlens_bench_target", target_real, candidate_source
            )
            spec = importlib.util.spec_from_loader("_costlens_bench_target", loader)
        else:
            spec = importlib.util.spec_from_file_location(
                "_costlens_bench_target", target_real
            )
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Unable to load target module: {target_real}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules["_costlens_bench_target"] = mod
        spec.loader.exec_module(mod)
        return mod


def _execute_workload_once(
    root_real: str,
    target_real: str,
    candidate_source: str | None,
    entry_real: str | None,
    entry_args: list[str],
    function_name: str | None,
    call_expression: str | None,
    baseline_modules: set[str],
    *,
    measure_memory: bool = True,
    compiled_expr: Any = None,
) -> dict[str, Any]:
    """Executes one isolated run of the workload.

    For call_expression and function_name targets, module loading/compilation
    and tracemalloc instrumentation are kept outside the perf_counter_ns timing
    window so import/tracing overhead does not distort fast callable measurements.
    """
    _purge_project_modules(root_real, baseline_modules)
    gc.collect()

    stdout_buf = io.StringIO()
    stderr_buf = io.StringIO()
    saved_argv = sys.argv[:]
    return_value: Any = None
    has_return = False
    peak_bytes = 0

    target_dir = os.path.dirname(target_real)
    if root_real not in sys.path:
        sys.path.insert(0, root_real)
    if target_dir not in sys.path:
        sys.path.insert(0, target_dir)

    if call_expression or (function_name and not entry_real):
        mod = _load_target_module(
            root_real, target_real, candidate_source, baseline_modules
        )
        callable_target: Any = None
        expr_code = compiled_expr
        if call_expression:
            if expr_code is None:
                expr_code = compile(call_expression, "<costlens_expr>", "eval")
        else:
            callable_target = _resolve_qualified_attr(mod, function_name or "")
            if not callable(callable_target):
                raise TypeError(f"'{function_name}' is not callable")

        gc_was_enabled = gc.isenabled()
        if measure_memory:
            tracemalloc.start()
        else:
            gc.disable()
        t0 = time.perf_counter_ns()
        try:
            with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                try:
                    if expr_code is not None:
                        return_value = eval(expr_code, mod.__dict__, mod.__dict__)
                    else:
                        return_value = callable_target()
                    has_return = True
                except SystemExit as exc:
                    code = exc.code
                    if code not in (None, 0):
                        raise RuntimeError(f"Workload exited with status {code}") from exc
        finally:
            elapsed_ns = time.perf_counter_ns() - t0
            if measure_memory:
                _, peak_bytes = tracemalloc.get_traced_memory()
                tracemalloc.stop()
            elif gc_was_enabled:
                gc.enable()
            sys.argv = saved_argv
            _purge_project_modules(root_real, baseline_modules)
    elif entry_real:
        # Compile both candidate and original entry scripts outside the timing window
        # so disk I/O and AST parsing do not skew baseline vs candidate measurements.
        if candidate_source is not None and _norm_path(entry_real) == _norm_path(target_real):
            script_source = candidate_source
        else:
            with open(entry_real, "r", encoding="utf-8", errors="replace") as fh:
                script_source = fh.read()
        compiled_script = compile(script_source, entry_real, "exec")

        with _candidate_import_context(target_real, candidate_source):
            if measure_memory:
                tracemalloc.start()
            t0 = time.perf_counter_ns()
            try:
                with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                    sys.argv = [entry_real, *entry_args]
                    ns: dict[str, Any] = {
                        "__name__": "__main__",
                        "__file__": entry_real,
                        "__package__": None,
                        "__cached__": None,
                    }
                    try:
                        exec(compiled_script, ns, ns)
                    except SystemExit as exc:
                        code = exc.code
                        if code not in (None, 0):
                            raise RuntimeError(f"Script exited with status {code}") from exc
            finally:
                elapsed_ns = time.perf_counter_ns() - t0
                if measure_memory:
                    _, peak_bytes = tracemalloc.get_traced_memory()
                    tracemalloc.stop()
                sys.argv = saved_argv
                _purge_project_modules(root_real, baseline_modules)
    else:
        raise ValueError("No runnable entrypoint, callExpression, or function provided.")

    return {
        "elapsedMs": elapsed_ns / 1_000_000.0,
        "peakMemoryBytes": int(peak_bytes),
        "stdout": stdout_buf.getvalue()[:MAX_OUTPUT_PREVIEW],
        "stderr": stderr_buf.getvalue()[:MAX_OUTPUT_PREVIEW],
        "hasReturn": has_return,
        "returnRepr": repr(return_value)[:MAX_OUTPUT_PREVIEW] if has_return else None,
        "returnValue": return_value if has_return else None,
    }


def _values_equal(a: Any, b: Any) -> bool:
    try:
        return bool(a == b)
    except Exception:
        return repr(a) == repr(b)


def main() -> int:
    sys.dont_write_bytecode = True

    raw = sys.stdin.read()
    if not raw.strip():
        print(json.dumps({"error": "No benchmark configuration received on stdin."}))
        return 1

    try:
        cfg = json.loads(raw)
    except json.JSONDecodeError as exc:
        print(json.dumps({"error": f"Invalid JSON input: {exc}"}))
        return 1

    root_path = cfg.get("rootPath")
    target_file = cfg.get("targetFile")
    candidate_code = cfg.get("candidateCode")
    function_name = cfg.get("functionName")
    entry_file = cfg.get("entryFile")
    entry_args = [str(a) for a in (cfg.get("entryArgs") or [])]
    call_expression = cfg.get("callExpression") or None
    runs = max(1, int(cfg.get("runs", 7)))
    warmup_runs = max(0, int(cfg.get("warmupRuns", 2)))
    test_mode = str(cfg.get("testMode", "auto"))
    test_timeout_sec = float(cfg.get("testTimeoutSec", 20.0))

    if not root_path or not target_file or candidate_code is None:
        print(
            json.dumps(
                {"error": "rootPath, targetFile, and candidateCode are required."}
            )
        )
        return 1

    root_real = os.path.realpath(root_path)
    target_real = os.path.realpath(target_file)
    if not _is_inside_root(root_real, target_real) or not os.path.isfile(target_real):
        print(
            json.dumps(
                {
                    "error": f"Target file '{target_file}' is outside workspace root or missing."
                }
            )
        )
        return 1

    entry_real: str | None = None
    if entry_file:
        entry_real = os.path.realpath(entry_file)
        if not _is_inside_root(root_real, entry_real) or not os.path.isfile(entry_real):
            print(
                json.dumps(
                    {
                        "error": f"Entrypoint '{entry_file}' is outside workspace root or missing."
                    }
                )
            )
            return 1

    limitations: list[str] = [
        "tracemalloc measures Python heap allocations only; native C-extension allocations outside Python's allocator are not captured.",
        "Benchmark timing reflects the configured workload/inputs and host machine load during measurement.",
    ]

    # 1. Syntax check on candidate code in memory
    try:
        compile(candidate_code, target_real, "exec")
    except SyntaxError as exc:
        print(
            json.dumps(
                {
                    "error": None,
                    "correctnessStatus": "failed",
                    "correctnessDetails": f"Candidate code has a SyntaxError at line {exc.lineno}: {exc.msg}",
                    "benchmark": None,
                    "environment": {
                        "os": f"{platform.system()} {platform.release()}",
                        "pythonVersion": platform.python_version(),
                        "runnerTool": "costlens-benchmark-runner",
                        "toolVersion": "1.0",
                        "limitations": limitations,
                    },
                }
            )
        )
        return 0

    # 2. Optional project test suite verification
    test_result = _verify_with_project_tests(
        root_real, target_real, candidate_code, test_mode, test_timeout_sec
    )

    # 3. Determine runnable benchmark workload
    can_run_workload = bool(call_expression or entry_real)
    workload_error: str | None = None
    baseline_modules = set(sys.modules.keys())

    # If neither call_expression nor entry_real was provided, try zero-arg callable only if applicable
    if not can_run_workload and function_name:
        can_run_workload = True

    orig_check: dict[str, Any] | None = None
    cand_check: dict[str, Any] | None = None
    workload_equiv_status = "not-run"
    workload_equiv_detail = ""

    if can_run_workload:
        try:
            orig_check = _execute_workload_once(
                root_real,
                target_real,
                None,
                entry_real,
                entry_args,
                function_name,
                call_expression,
                baseline_modules,
            )
        except Exception as exc:
            workload_error = f"Baseline workload raised {type(exc).__name__}: {exc}"
            workload_equiv_status = "inconclusive"
            workload_equiv_detail = workload_error

        if orig_check is not None:
            try:
                cand_check = _execute_workload_once(
                    root_real,
                    target_real,
                    candidate_code,
                    entry_real,
                    entry_args,
                    function_name,
                    call_expression,
                    baseline_modules,
                )
            except Exception as exc:
                workload_equiv_status = "failed"
                workload_equiv_detail = (
                    f"Candidate workload raised {type(exc).__name__}: {exc}"
                )

        if orig_check is not None and cand_check is not None:
            if orig_check["stdout"] != cand_check["stdout"]:
                workload_equiv_status = "failed"
                workload_equiv_detail = (
                    "Candidate stdout differed from original output."
                )
            elif orig_check["hasReturn"] and not _values_equal(
                orig_check["returnValue"], cand_check["returnValue"]
            ):
                workload_equiv_status = "failed"
                workload_equiv_detail = (
                    f"Candidate return value ({cand_check['returnRepr']}) differed from "
                    f"original ({orig_check['returnRepr']})."
                )
            else:
                workload_equiv_status = "passed"
                workload_equiv_detail = (
                    "Workload execution succeeded with identical return value and stdout."
                )

    # Combine test suite + workload equivalence into honest CorrectnessStatus
    test_status = test_result.get("status")
    detail_parts = [test_result.get("detail", "")]
    if workload_equiv_detail:
        detail_parts.append(workload_equiv_detail)
    combined_details = " ".join(p for p in detail_parts if p).strip()

    if test_status == "failed" or workload_equiv_status == "failed":
        correctness_status = "failed"
    elif test_status == "passed" and workload_equiv_status in ("passed", "not-run"):
        correctness_status = "passed"
    elif workload_equiv_status == "passed" and test_status in ("no-tests", "skipped"):
        correctness_status = "passed"
    else:
        correctness_status = "inconclusive"

    # 4. Controlled interleaved warmup + measured benchmark runs (timing isolated from tracemalloc)
    compiled_expr = (
        compile(call_expression, "<costlens_expr>", "eval")
        if call_expression
        else None
    )
    benchmark_payload: dict[str, Any] | None = None
    if orig_check is not None and cand_check is not None and correctness_status != "failed":
        orig_times_ms: list[float] = []
        cand_times_ms: list[float] = []
        orig_peaks: list[int] = [int(orig_check["peakMemoryBytes"])]
        cand_peaks: list[int] = [int(cand_check["peakMemoryBytes"])]

        try:
            for _ in range(warmup_runs):
                _execute_workload_once(
                    root_real,
                    target_real,
                    None,
                    entry_real,
                    entry_args,
                    function_name,
                    call_expression,
                    baseline_modules,
                    measure_memory=False,
                    compiled_expr=compiled_expr,
                )
                _execute_workload_once(
                    root_real,
                    target_real,
                    candidate_code,
                    entry_real,
                    entry_args,
                    function_name,
                    call_expression,
                    baseline_modules,
                    measure_memory=False,
                    compiled_expr=compiled_expr,
                )

            for run_idx in range(runs):
                if run_idx % 2 == 0:
                    o_res = _execute_workload_once(
                        root_real,
                        target_real,
                        None,
                        entry_real,
                        entry_args,
                        function_name,
                        call_expression,
                        baseline_modules,
                        measure_memory=False,
                        compiled_expr=compiled_expr,
                    )
                    c_res = _execute_workload_once(
                        root_real,
                        target_real,
                        candidate_code,
                        entry_real,
                        entry_args,
                        function_name,
                        call_expression,
                        baseline_modules,
                        measure_memory=False,
                        compiled_expr=compiled_expr,
                    )
                else:
                    c_res = _execute_workload_once(
                        root_real,
                        target_real,
                        candidate_code,
                        entry_real,
                        entry_args,
                        function_name,
                        call_expression,
                        baseline_modules,
                        measure_memory=False,
                        compiled_expr=compiled_expr,
                    )
                    o_res = _execute_workload_once(
                        root_real,
                        target_real,
                        None,
                        entry_real,
                        entry_args,
                        function_name,
                        call_expression,
                        baseline_modules,
                        measure_memory=False,
                        compiled_expr=compiled_expr,
                    )

                orig_times_ms.append(float(o_res["elapsedMs"]))
                cand_times_ms.append(float(c_res["elapsedMs"]))

            orig_median = statistics.median(orig_times_ms)
            cand_median = statistics.median(cand_times_ms)
            orig_std = statistics.stdev(orig_times_ms) if len(orig_times_ms) >= 2 else 0.0
            cand_std = statistics.stdev(cand_times_ms) if len(cand_times_ms) >= 2 else 0.0
            orig_mem = int(statistics.median(orig_peaks))
            cand_mem = int(statistics.median(cand_peaks))
            speedup: float | None = (
                round(orig_median / cand_median, 4)
                if correctness_status == "passed" and cand_median > 0
                else None
            )

            benchmark_payload = {
                "runs": runs,
                "warmupRuns": warmup_runs,
                "originalMedianMs": round(orig_median, 4),
                "optimizedMedianMs": round(cand_median, 4),
                "originalStdDevMs": round(orig_std, 4),
                "optimizedStdDevMs": round(cand_std, 4),
                "originalPeakMemoryBytes": orig_mem,
                "optimizedPeakMemoryBytes": cand_mem,
                "speedupFactor": speedup,
                "memoryDeltaBytes": cand_mem - orig_mem,
                "originalSamplesMs": [round(x, 4) for x in orig_times_ms],
                "optimizedSamplesMs": [round(x, 4) for x in cand_times_ms],
            }
        except Exception as exc:
            limitations.append(
                f"Benchmark measurement aborted during repeated execution: {type(exc).__name__}: {exc}"
            )
    elif correctness_status == "failed":
        limitations.append(
            "Benchmark timing and speedup omitted because correctness verification failed."
        )
    elif workload_error:
        limitations.append(f"Workload benchmark could not run: {workload_error}")

    input_desc = (
        call_expression
        if call_expression
        else (
            f"{os.path.relpath(entry_real, root_real)} {' '.join(entry_args)}".strip()
            if entry_real
            else (f"{function_name}()" if function_name else "None")
        )
    )

    print(
        json.dumps(
            {
                "error": None,
                "correctnessStatus": correctness_status,
                "correctnessDetails": combined_details,
                "testResult": test_result,
                "workloadEquivalence": workload_equiv_status,
                "benchmark": benchmark_payload,
                "environment": {
                    "os": f"{platform.system()} {platform.release()}",
                    "pythonVersion": platform.python_version(),
                    "inputDescription": input_desc,
                    "runnerTool": "costlens-benchmark-runner",
                    "toolVersion": "1.0",
                    "limitations": limitations,
                },
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
