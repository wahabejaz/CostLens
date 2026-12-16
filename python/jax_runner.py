"""Isolated JAX equivalence verification and fair benchmarking runner.

Reads a JSON payload from stdin, loads the original module from disk and the
candidate module strictly from the in-memory candidate code (no workspace files
are written), verifies numeric output equivalence on deterministic positive
inputs derived from type annotations, and then benchmarks both implementations.

Fairness accounting:
- The first optimized call (JIT trace/compile + dispatch + first execution) is
  measured separately and excluded from steady-state samples.
- Both implementations receive identical warmup runs and interleaved measured
  runs (alternating order to reduce drift).
- Asynchronous JAX dispatch is synchronized inside every timed call.
"""

import contextlib
import gc
import io
import json
import os
import platform
import random
import sys
import time
import types


DEFAULT_SEED = 20261215
DEFAULT_VERIFY_SIZES = (1, 16, 64)
DEFAULT_BENCHMARK_SIZE = 100000
DEFAULT_RTOL = 1e-4
DEFAULT_ATOL = 1e-5
LIMITATIONS = [
    "JAX executions are asynchronous; every measured optimized call is synchronized inside the timer "
    "(jax.block_until_ready / Array.block_until_ready / array conversion).",
    "The first optimized call (which triggers JIT tracing/compilation) is measured separately and excluded "
    "from steady-state samples; estimated JIT compile overhead is first-call time minus steady-state median.",
    "Verification uses auto-generated deterministic positive numeric inputs derived from type annotations; "
    "domain-specific edge cases (negative values, zero, NaN/inf, empty sequences) require the project's own tests.",
    "JAX JIT recompiles per input shape; measured speedups apply to the benchmarked shape/device.",
    "Peak memory is not reported for JAX benchmarks because Python tracemalloc does not capture JAX device buffers.",
    "Module-level source code executes once for the original module and once for the candidate module in this process.",
]


def _emit(payload):
    sys.stdout.write(json.dumps(payload))
    sys.stdout.flush()


class _CaptureSink(io.TextIOBase):
    def write(self, s):
        return len(s)

    def flush(self):
        pass


def _validate_inside_root(root_path, target_file):
    root_real = os.path.realpath(root_path)
    target_real = os.path.realpath(target_file)
    try:
        common = os.path.commonpath([root_real, target_real])
    except ValueError:
        return root_real, target_real, False
    return root_real, target_real, common == root_real


def _classify_annotation(tp):
    import collections.abc
    from typing import get_args, get_origin

    if tp is int:
        return ("scalar", "int", None)
    if tp is float:
        return ("scalar", "float", None)

    origin = get_origin(tp)
    if origin in (list, tuple, collections.abc.Sequence, collections.abc.Iterable):
        args = get_args(tp)
        if not args:
            return None
        if origin is tuple:
            if len(args) != 2 or args[1] is not Ellipsis:
                return None
            elem = args[0]
            container = "tuple"
        else:
            elem = args[0]
            container = "list"
        if elem is int:
            return ("sequence", "int", container)
        if elem is float:
            return ("sequence", "float", container)
        return None
    return None


def _describe_specs(specs):
    parts = []
    for name, kind, elem, container in specs:
        if kind == "scalar":
            parts.append(f"{name}: {elem}")
        elif container == "tuple":
            parts.append(f"{name}: tuple[{elem}, ...]")
        else:
            parts.append(f"{name}: list[{elem}]")
    return ", ".join(parts)


def _make_inputs(specs, seed, size):
    rng = random.Random(seed)
    args = []
    for _name, kind, elem, container in specs:
        if kind == "scalar":
            if elem == "int":
                args.append(rng.randint(1, 5))
            else:
                args.append(round(rng.uniform(0.5, 2.5), 4))
        else:
            if elem == "int":
                seq = [rng.randint(1, 9) for _ in range(size)]
            else:
                seq = [round(rng.uniform(0.25, 2.5), 4) for _ in range(size)]
            args.append(tuple(seq) if container == "tuple" else seq)
    return args


def _to_numeric_array(np, value):
    if isinstance(value, (str, bytes)) or value is None:
        raise ValueError(f"non-numeric return value of type {type(value).__name__}")
    if hasattr(value, "block_until_ready"):
        try:
            value.block_until_ready()
        except Exception:
            pass
    arr = np.asarray(value, dtype=np.float64)
    if arr.dtype == object:
        raise ValueError("return value cannot be converted to a numeric array")
    return arr


def _max_abs_diff(np, a, b):
    if a.size == 0 and b.size == 0:
        return 0.0
    if a.size == 0 or b.size == 0:
        return math_inf()
    diff = np.abs(a - b)
    if np.all(np.isnan(diff)):
        return 0.0
    if np.any(np.isnan(diff)):
        return math_inf()
    return float(np.max(diff))


def math_inf():
    return float("inf")


def _exec_module(module_name, file_path, source_code):
    module = types.ModuleType(module_name)
    module.__file__ = file_path
    module.__package__ = ""
    sys.modules[module_name] = module
    code = compile(source_code, file_path, "exec")
    exec(code, module.__dict__)  # noqa: S102 - isolated subprocess, trusted workspace gate enforced by extension
    return module


def _json_safe_float(value):
    try:
        f = float(value)
    except Exception:
        return None
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return round(f, 6)


def _run(payload):
    started_at = time.perf_counter()
    root_path = payload.get("rootPath") or ""
    target_file = payload.get("targetFile") or ""
    candidate_code = payload.get("candidateCode") or ""
    function_name = payload.get("functionName") or ""
    runs = max(1, int(payload.get("runs", 7)))
    warmup_runs = max(0, int(payload.get("warmupRuns", 2)))
    seed = int(payload.get("seed", DEFAULT_SEED))
    verify_sizes = payload.get("verifySizes") or list(DEFAULT_VERIFY_SIZES)
    verify_sizes = [max(1, int(s)) for s in verify_sizes]
    benchmark_size = max(1, int(payload.get("benchmarkSize", DEFAULT_BENCHMARK_SIZE)))
    tolerance = payload.get("tolerance") or {}
    rtol = float(tolerance.get("rtol", DEFAULT_RTOL))
    atol = float(tolerance.get("atol", DEFAULT_ATOL))

    base_limitations = list(LIMITATIONS)
    python_version = platform.python_version()
    fallback_env = {
        "os": platform.platform(),
        "pythonVersion": python_version,
        "inputDescription": "JAX verification/benchmark pending",
        "runnerTool": "costlens-jax-runner",
        "toolVersion": "1.0",
        "limitations": base_limitations,
    }

    if not root_path or not target_file or not candidate_code or not function_name:
        return {
            "error": "JAX runner payload is missing required fields (rootPath, targetFile, candidateCode, functionName).",
            "environment": fallback_env,
            "correctnessStatus": "inconclusive",
            "limitations": base_limitations,
        }

    root_real, target_real, inside = _validate_inside_root(root_path, target_file)
    if not inside:
        return {
            "error": "Target file is outside the workspace root; JAX runner refused to execute.",
            "environment": fallback_env,
            "correctnessStatus": "inconclusive",
            "limitations": ["Path containment check prevented execution outside workspace root."],
        }

    try:
        import jax
        import jax.numpy as jnp  # noqa: F401 - imported for candidate module runtime availability
        import numpy as np
    except Exception as exc:  # noqa: BLE001 - report missing optional dependency clearly
        detail = (
            "JAX is not installed or failed to import in the Python interpreter used by CostLens "
            f"({exc}). Install it with `python -m pip install jax` and re-run verification."
        )
        missing_limitations = [
            "JAX package is required for JAX equivalence verification and benchmarking (`pip install jax`).",
            "Static JAX previews remain available without JAX; no benchmark was performed.",
        ]
        return {
            "missingDependency": "jax",
            "error": detail,
            "correctnessStatus": "inconclusive",
            "correctnessDetails": detail,
            "environment": dict(fallback_env, limitations=missing_limitations),
            "limitations": missing_limitations,
        }

    try:
        jax_version = getattr(jax, "__version__", None)
        if not jax_version:
            import importlib.metadata

            try:
                jax_version = importlib.metadata.version("jax")
            except Exception:
                jax_version = "unknown"
        jaxlib_version = None
        try:
            jaxlib_version = getattr(getattr(jax, "lib", None), "__version__", None)
        except Exception:
            pass
        if not jaxlib_version:
            import importlib.metadata

            try:
                jaxlib_version = importlib.metadata.version("jaxlib")
            except Exception:
                jaxlib_version = None
        try:
            x64_enabled = bool(jax.config.jax_enable_x64)
        except Exception:
            try:
                x64_enabled = bool(jax.config.values.get("jax_enable_x64", False))
            except Exception:
                x64_enabled = False
        devices = []
        try:
            devices = sorted({str(d.device_kind) for d in jax.devices()})
        except Exception:
            pass
    except Exception:  # noqa: BLE001
        jax_version = "unknown"
        jaxlib_version = None
        x64_enabled = False
        devices = []

    if os.path.dirname(target_real) not in sys.path:
        sys.path.insert(0, os.path.dirname(target_real))
    if root_real not in sys.path:
        sys.path.insert(0, root_real)

    try:
        with open(target_real, "r", encoding="utf-8") as handle:
            original_code = handle.read()
    except Exception as exc:  # noqa: BLE001
        return {
            "error": f"Unable to read target file for JAX verification: {exc}",
            "environment": fallback_env,
            "correctnessStatus": "inconclusive",
            "limitations": ["Target source file could not be read."],
        }

    stdout_sink = _CaptureSink()
    try:
        with contextlib.redirect_stdout(stdout_sink), contextlib.redirect_stderr(stdout_sink):
            original_module = _exec_module("_costlens_jax_original_module", target_real, original_code)
            candidate_module = _exec_module("_costlens_jax_candidate_module", target_real, candidate_code)

            original_fn = getattr(original_module, function_name, None)
            candidate_fn = getattr(candidate_module, function_name, None)
            if not callable(original_fn):
                return {
                    "error": f"Original function `{function_name}` was not found in `{os.path.basename(target_real)}`.",
                    "environment": fallback_env,
                    "correctnessStatus": "inconclusive",
                    "limitations": ["Original target function could not be loaded."],
                }
            if not callable(candidate_fn):
                return {
                    "error": f"Candidate function `{function_name}` was not found in candidate module.",
                    "environment": fallback_env,
                    "correctnessStatus": "inconclusive",
                    "limitations": ["Candidate target function could not be loaded."],
                }

            try:
                import inspect
                import typing

                try:
                    hints = typing.get_type_hints(original_fn)
                except Exception:
                    hints = getattr(original_fn, "__annotations__", {}) or {}
                sig = inspect.signature(original_fn)
                specs = []
                signature_problems = []
                for param_name, param in sig.parameters.items():
                    if param.kind in (param.VAR_POSITIONAL, param.VAR_KEYWORD):
                        signature_problems.append(f"`{param_name}` uses *args/**kwargs")
                        continue
                    tp = hints.get(param_name)
                    if tp is None:
                        signature_problems.append(f"`{param_name}` is missing a numeric type annotation")
                        continue
                    classified = _classify_annotation(tp)
                    if classified is None:
                        signature_problems.append(
                            f"`{param_name}` has unsupported annotation `{param}` for automatic JAX verification"
                        )
                        continue
                    kind, elem, container = classified
                    specs.append((param_name, kind, elem, container))
            except Exception as exc:  # noqa: BLE001
                return {
                    "error": f"Failed to inspect original function signature: {exc}",
                    "environment": fallback_env,
                    "correctnessStatus": "inconclusive",
                    "limitations": base_limitations,
                }

            sequence_specs = [s for s in specs if s[1] == "sequence"]
            if signature_problems:
                details = (
                    "Automatic JAX verification requires explicit numeric annotations for all parameters "
                    "(int, float, list[float], Sequence[int], tuple[float, ...]): " + "; ".join(signature_problems)
                )
                return {
                    "correctnessStatus": "inconclusive",
                    "correctnessDetails": details,
                    "environment": {
                        "os": platform.platform(),
                        "pythonVersion": python_version,
                        "inputDescription": "Signature not supported for automatic JAX input generation",
                        "runnerTool": "costlens-jax-runner",
                        "toolVersion": "1.0",
                        "limitations": base_limitations,
                        "jaxVersion": jax_version,
                        "jaxlibVersion": jaxlib_version,
                        "x64Enabled": x64_enabled,
                        "devices": devices,
                    },
                    "limitations": base_limitations,
                }
            if not sequence_specs:
                details = (
                    "Function has no annotated numeric sequence parameter; automatic JAX verification only "
                    "supports functions operating on a numeric sequence."
                )
                return {
                    "correctnessStatus": "inconclusive",
                    "correctnessDetails": details,
                    "environment": {
                        "os": platform.platform(),
                        "pythonVersion": python_version,
                        "inputDescription": "No sequence parameter available for automatic JAX verification",
                        "runnerTool": "costlens-jax-runner",
                        "toolVersion": "1.0",
                        "limitations": base_limitations,
                        "jaxVersion": jax_version,
                        "jaxlibVersion": jaxlib_version,
                        "x64Enabled": x64_enabled,
                        "devices": devices,
                    },
                    "limitations": base_limitations,
                }

            # ---------------- Equivalence verification ----------------
            verification_cases = []
            verification_failures = []
            for case_idx, size in enumerate(verify_sizes):
                case_seed = seed + case_idx * 7
                case_label = f"size={size}, seed={case_seed}"
                args = _make_inputs(specs, case_seed, size)
                case_result = {"case": case_label, "passed": False}
                try:
                    original_out = original_fn(*args)
                    original_arr = _to_numeric_array(np, original_out)
                except Exception as exc:  # noqa: BLE001
                    case_result["detail"] = f"Original function raised {type(exc).__name__}: {exc}"
                    verification_failures.append(f"{case_label}: original raised {type(exc).__name__}: {exc}")
                    verification_cases.append(case_result)
                    continue
                try:
                    candidate_out = candidate_fn(*args)
                    candidate_arr = _to_numeric_array(np, candidate_out)
                except Exception as exc:  # noqa: BLE001
                    case_result["detail"] = f"Candidate function raised {type(exc).__name__}: {exc}"
                    verification_failures.append(f"{case_label}: candidate raised {type(exc).__name__}: {exc}")
                    verification_cases.append(case_result)
                    continue

                if original_arr.shape != candidate_arr.shape:
                    detail = (
                        f"shape mismatch (original {list(original_arr.shape)} vs candidate {list(candidate_arr.shape)})"
                    )
                    case_result["detail"] = detail
                    case_result["originalShape"] = list(original_arr.shape)
                    case_result["candidateShape"] = list(candidate_arr.shape)
                    verification_failures.append(f"{case_label}: {detail}")
                    verification_cases.append(case_result)
                    continue

                max_diff = _max_abs_diff(np, original_arr, candidate_arr)
                allclose = bool(np.allclose(original_arr, candidate_arr, rtol=rtol, atol=atol, equal_nan=True))
                case_result["maxAbsDiff"] = _json_safe_float(max_diff)
                case_result["passed"] = allclose
                if not allclose:
                    detail = f"max abs diff {max_diff:.6g} exceeds tolerance (rtol={rtol}, atol={atol})"
                    case_result["detail"] = detail
                    verification_failures.append(f"{case_label}: {detail}")
                verification_cases.append(case_result)

            limitations = list(base_limitations)
            if not x64_enabled:
                limitations.append(
                    "JAX x64 mode is disabled in this process (default float32/int32); verification tolerance "
                    f"rtol={rtol}, atol={atol} accounts for reduced precision."
                )
            input_description = (
                f"Auto-generated inputs ({_describe_specs(specs)}); verification cases: {len(verify_sizes)} "
                f"(sizes {verify_sizes}); benchmark sequence length={benchmark_size}; "
                f"tolerance rtol={rtol}, atol={atol}"
            )

            environment = {
                "os": platform.platform(),
                "pythonVersion": python_version,
                "inputDescription": input_description,
                "runnerTool": "costlens-jax-runner",
                "toolVersion": "1.0",
                "limitations": limitations,
                "jaxVersion": jax_version,
                "jaxlibVersion": jaxlib_version,
                "x64Enabled": x64_enabled,
                "devices": devices,
            }

            verification_summary = {
                "cases": verification_cases,
                "tolerance": {"rtol": rtol, "atol": atol},
                "x64Enabled": x64_enabled,
            }

            if verification_failures:
                passed_cases = sum(1 for c in verification_cases if c.get("passed"))
                details = (
                    f"JAX equivalence verification FAILED on {len(verification_failures)}/{len(verification_cases)} "
                    f"case(s) (passed {passed_cases}/{len(verification_cases)}): {verification_failures[0]}"
                )
                return {
                    "correctnessStatus": "failed",
                    "correctnessDetails": details,
                    "verification": verification_summary,
                    "benchmark": None,
                    "environment": environment,
                    "limitations": limitations,
                    "durationMs": round((time.perf_counter() - started_at) * 1000, 3),
                }

            # ---------------- Fair benchmarking ----------------
            bench_args = _make_inputs(specs, seed + 100, benchmark_size)

            sync_strategy = "array-conversion"
            if hasattr(jax, "block_until_ready"):
                sync_fn = jax.block_until_ready
                sync_strategy = "jax.block_until_ready"
            else:
                def sync_fn(out):
                    if hasattr(out, "block_until_ready"):
                        out.block_until_ready()
                    return out

                sync_strategy = "output.block_until_ready_or_array_conversion"

            def call_original():
                return original_fn(*bench_args)

            def call_candidate():
                out = candidate_fn(*bench_args)
                sync_fn(out)
                return out

            # First optimized call: includes JIT tracing/compilation + dispatch + first execution.
            gc.collect()
            first_t0 = time.perf_counter_ns()
            call_candidate()
            first_t1 = time.perf_counter_ns()
            first_optimized_call_ms = (first_t1 - first_t0) / 1_000_000.0

            # Warmup both implementations identically.
            for _ in range(warmup_runs):
                call_original()
                call_candidate()

            original_samples_ms = []
            optimized_samples_ms = []
            gc_was_enabled = gc.isenabled()
            gc.disable()
            try:
                for run_idx in range(runs):
                    if run_idx % 2 == 0:
                        t0 = time.perf_counter_ns()
                        call_original()
                        t1 = time.perf_counter_ns()
                        original_samples_ms.append((t1 - t0) / 1_000_000.0)

                        t0 = time.perf_counter_ns()
                        call_candidate()
                        t1 = time.perf_counter_ns()
                        optimized_samples_ms.append((t1 - t0) / 1_000_000.0)
                    else:
                        t0 = time.perf_counter_ns()
                        call_candidate()
                        t1 = time.perf_counter_ns()
                        optimized_samples_ms.append((t1 - t0) / 1_000_000.0)

                        t0 = time.perf_counter_ns()
                        call_original()
                        t1 = time.perf_counter_ns()
                        original_samples_ms.append((t1 - t0) / 1_000_000.0)
            finally:
                if gc_was_enabled:
                    gc.enable()

            # One final synchronized candidate call to ensure any queued work completed before exit.
            try:
                sync_fn(call_candidate())
            except Exception:
                pass

            sorted_opt = sorted(optimized_samples_ms)
            mid = len(sorted_opt) // 2
            median_opt = (
                sorted_opt[mid]
                if len(sorted_opt) % 2 == 1
                else (sorted_opt[mid - 1] + sorted_opt[mid]) / 2
            )
            estimated_jit_compile_ms = max(0.0, first_optimized_call_ms - median_opt)

            passed_cases = len(verification_cases)
            details = (
                f"Equivalence verified across {passed_cases}/{passed_cases} auto-generated numeric input case(s) "
                f"(rtol={rtol}, atol={atol}); benchmarked on {', '.join(devices) if devices else 'default JAX device'} "
                f"with {sync_strategy} synchronization."
            )

            return {
                "correctnessStatus": "passed",
                "correctnessDetails": details,
                "verification": verification_summary,
                "benchmark": {
                    "runs": runs,
                    "warmupRuns": warmup_runs,
                    "originalSamplesMs": [round(v, 6) for v in original_samples_ms],
                    "optimizedSamplesMs": [round(v, 6) for v in optimized_samples_ms],
                    "firstOptimizedCallMs": round(first_optimized_call_ms, 6),
                    "estimatedJitCompileMs": round(estimated_jit_compile_ms, 6),
                    "syncStrategy": sync_strategy,
                    "benchmarkSize": benchmark_size,
                    "tolerance": {"rtol": rtol, "atol": atol},
                    "verificationCases": verification_cases,
                },
                "environment": environment,
                "limitations": limitations,
                "durationMs": round((time.perf_counter() - started_at) * 1000, 3),
            }
    except Exception as exc:  # noqa: BLE001 - report unexpected execution failures as inconclusive
        message = f"JAX verification/benchmark runner failed: {type(exc).__name__}: {exc}"
        return {
            "error": message,
            "correctnessStatus": "inconclusive",
            "correctnessDetails": message,
            "environment": fallback_env,
            "limitations": [message],
        }
    finally:
        for name in ("_costlens_jax_original_module", "_costlens_jax_candidate_module"):
            sys.modules.pop(name, None)


def main():
    sys.dont_write_bytecode = True
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
    except Exception as exc:  # noqa: BLE001
        _emit({"error": f"Invalid JAX runner payload: {exc}"})
        return
    result = _run(payload)
    _emit(result)


if __name__ == "__main__":
    main()
