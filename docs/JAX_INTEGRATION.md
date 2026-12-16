# JAX Numerical Acceleration Integration

CostLens optionally detects numerical Python functions that may benefit from JAX and offers **reviewable, syntax-checked previews** using `jax.numpy`, `jax.jit`, and `jax.vmap`. JAX is **optional**: scanning, static analysis, profiling, optimization suggestions, benchmarking, C++ workflows, and reports all continue to work when JAX is not installed.

## 1. What JAX Integration Does

- Detects the optional JAX runtime (`jax` and `jaxlib`) without importing it during environment checks.
- Performs a read-only static analysis of annotated Python functions.
- Generates an in-memory candidate using `jax.numpy` (`jnp`), a module-level `jax.jit` helper, and `jax.vmap` for supported elementwise or reduction loops.
- Verifies functional equivalence against the original function with auto-generated numeric input cases.
- Benchmarks original vs. optimized implementations in an isolated subprocess while accounting for JIT compilation and asynchronous execution.
- Surfaces JAX suitability, badges, verification results, backend details, tolerances, and JIT overhead in Reports A, B, and C.

JAX integration does **not** support arbitrary Python code. The static rewrite is intentionally restricted to recognizable numerical patterns; unsupported functions receive an explanation of why they were skipped.

## 2. Supported Patterns

A function is considered a JAX candidate when it has:

- Explicit numeric annotations for all parameters (for example `float`, `int`, `list[float]`, `Sequence[int]`).
- At least one annotated sequence parameter (`list[T]`, `Sequence[T]`, `Iterable[T]`, or `tuple[T, ...]`) and exactly one sequence parameter.
- A single flat loop iterating directly over that sequence parameter, with no nested loops, conditionals, or control flow.
- A numerical expression using safe arithmetic/comparison operators and supported math functions (`math.sin`, `math.cos`, `math.tan`, `math.exp`, `math.log`, `math.sqrt`, `math.fabs`, `math.floor`, `math.ceil`, `math.pow`, and similar numeric calls).
- No decorators and no unsupported constructs such as f-strings or `*args`/`**kwargs`.

Two transformations are generated:

1. **Elementwise transform (`elementwise-vmap`):** appends a constant factor or scalar in a loop body without a reduction. The loop is rewritten into `jax.vmap(lambda ...)(values, scalars...)` with scalar parameters passed via `in_axes=(0, None, ...)`.
2. **Reduction transform (`reduction-vmap`):** accumulates a floating-point sum or product in a flat loop. The optimized implementation uses `jnp.sum(...)` or `jnp.prod(...)` over a vmapped expression. Integer product reductions are reported as unsuitable because JAX's default `int32` arrays overflow on typical Python integer products and cannot preserve exact Python integer semantics automatically.

Generated previews preserve the original signature, parameter names, defaults, and return annotation (updated to `jax.Array`), insert the required imports (`import jax` and `import jax.numpy as jnp`), and add a module-level `@jax.jit` helper named `_costlens_jax_<function>`. Inputs are converted with `jnp.asarray(values, dtype=jnp.float32)` for floats or `jnp.int32` for integers, since JAX x64 mode is disabled by default.

### Unsuitable Functions

The static analyzer reports a specific reason when a function is skipped. Examples:

- Operates only on scalar arguments (JIT dispatch overhead outweighs the benefit).
- Has decorators, which are left unchanged.
- Missing explicit numeric annotations on one or more parameters.
- Contains conditionals or other control-flow statements.
- Contains nested loops.
- Uses `range`, index, `enumerate`, or `zip` loops instead of iterating directly over one annotated sequence.
- Has multiple sequence parameters.
- Contains an unsupported call in the numeric loop expression (for example `math.factorial(...)`).
- Uses an integer product reduction, which would overflow JAX `int32` arrays.
- Uses f-strings inside the loop expression.

## 3. Preview and Apply Safety

- The static analyzer never writes to source files. Previews are held in memory as optimization candidates.
- Optimize/Edit Candidate shows a side-by-side diff before anything is applied.
- Python candidate syntax is validated before diff review.
- Verification and benchmarking stage the candidate in an isolated temporary module and never modify the workspace source.
- Applying a candidate remains an explicit user action through VS Code `WorkspaceEdit` after confirmation (**Accept & Apply**).

## 4. Environment Detection and Dependency Health

`CostLens: Check Environment & Dependencies` probes Python interpreters without importing JAX (`importlib.util.find_spec` plus `importlib.metadata` for versions). JAX is reported as an **optional** dependency:

- `available` when `jax`/`jaxlib` are found (including resolution from a fallback Python interpreter).
- `missing` when not installed, with the install command `python -m pip install jax`.
- `restricted` in untrusted workspaces.

Install JAX separately in your project environment or the Python interpreter selected by `costlens.pythonPath`:

```powershell
python -m pip install jax
```

On Windows, this installs the CPU `jaxlib` wheel if available for your Python version. GPU backends are not required or assumed.

## 5. Equivalence Verification

When JAX is available, `CostLens: Verify & Benchmark Optimization` runs `python/jax_runner.py` in an isolated subprocess:

- Executes the original and candidate modules in memory under unique module names without writing files.
- Inspects annotations and generates deterministic positive numeric inputs from a fixed seed across verification sizes (default `1`, `16`, `64`).
- Compares outputs with `numpy.allclose(rtol=1e-4, atol=1e-5, equal_nan=True)` after converting JAX arrays and synchronizing execution.
- Reports `passed` only when every generated case matches; incompatible annotations or missing sequence parameters return `inconclusive`; mismatches or runtime errors return `failed` and block benchmarking and applying.

Verification note: equivalence is checked on CostLens-generated numeric inputs for supported signatures. It is not a replacement for your own unit tests on domain-specific edge cases.

## 6. Fair Benchmarking (JIT and Async Execution)

JAX benchmarks are performed only after equivalence passes. `python/jax_runner.py` and `src/benchmarking/jaxBenchmarkRunner.ts` account for JAX-specific costs:

- **Explicit JIT accounting:** The first optimized call is measured separately (`firstOptimizedCallMs`) to capture compilation, dispatch, and first execution. An estimated JIT compile overhead (`estimatedJitCompileMs = max(0, firstOptimizedCallMs - median optimized steady-state)`) is reported and excluded from steady-state comparisons. Report C shows the first-call time and the estimated JIT overhead alongside steady-state metrics.
- **Warmup and interleaving:** Both original and optimized implementations are warmed up; measured runs alternate between original and optimized.
- **Asynchronous execution synchronization:** Every timed optimized call is synchronized inside the timer using `jax.block_until_ready` when available (or a method fallback), so timings reflect completed device work rather than asynchronous dispatch.
- **Stable conditions:** GC is disabled during measured runs and re-enabled afterward; runs and warmup counts are configurable.
- **Default workload:** Deterministic positive inputs sized by `benchmarkSize` (default `100000`) are built from the annotations.
- **Environmental metadata:** JAX version, `jaxlib` version, x64 mode, execution devices, synchronization strategy, tolerance, verification case count, and benchmark size are recorded in the report.

Memory cells in Report C show `N/A` for JAX findings when `tracemalloc` does not capture JAX device buffers, rather than implying zero memory use.

## 7. Reports

- **Report A (Pre-Execution):** Shows JAX availability/install hint and a **JAX Numerical Acceleration Analysis (Optional)** card listing candidate functions and a table of functions with the reasons they are unsuitable.
- **Report B (Post-Execution):** Shows JAX badges and transformation details on recommendations.
- **Report C (Optimization Comparison):** Shows JAX badges, transformation kind, input description, helper name, JIT compile estimate (excluded from steady-state), first optimized call time, synchronization strategy, benchmark size, verification cases, tolerance, JAX/`jaxlib` versions, x64 mode, devices, and `JAX Benchmarked` summary metadata. Missing JAX produces an `INCONCLUSIVE` entry with the install hint and no fabricated speedup.

## 8. Security and Workspace Trust

- JAX environment probing does not import `jax` or execute project code.
- Static JAX analysis uses the existing read-only Python AST script pipeline with path containment and output caps.
- Runtime verification/benchmarking executes only in a trusted workspace through the existing command trust guards and isolated subprocess runner (`shell: false`, timeout, output cap, cancellation), with an added containment check in the runner that rejects paths outside the workspace root.
- JAX candidates follow the existing preview-then-confirm workflow; original source files are never overwritten automatically.
- C++ analysis and optimization are fully independent of JAX: the JAX optimization rule applies only to Python findings.

## 9. Limitations

- Only single flat numeric loops over one annotated sequence parameter are automatically rewritten; nested loops, conditionals, indexed loops, multi-sequence functions, decorators, and unannotated or scalar-only functions are reported as unsuitable.
- Generated wrappers target JAX's default 32-bit numeric types (`float32`/`int32`) unless x64 is enabled externally; equivalence tolerances account for reduced precision.
- Equivalence tests use auto-generated inputs, not all domain edge cases.
- JIT compilation is paid on first call and per new input shape; the report separates and estimates this overhead instead of hiding it in steady-state timings.
- `tracemalloc` does not measure JAX device buffer memory.
- Module-level code in analyzed files executes once per original/candidate module load in the isolated runner.
- GPU/TPU backends are detected and reported via JAX devices, but benchmarking is only as representative as the host's installed JAX backend.
- On CPU hosts with Python `list` inputs, the generated wrapper converts each input with `jnp.asarray(...)` on every call; for modest list sizes this conversion and dispatch overhead can outweigh vectorization, so the measured speedup may be below 1. CostLens reports the measured ratio honestly (and hides verified speedups on failed/inconclusive runs) rather than assuming JAX is always faster.

## 10. Tests

- `test/unit/jaxIntegration.test.ts` covers static candidate detection, unsuitable-function messages, syntax validation of generated previews, workspace containment, C++ independence, environment probing and fallback resolution, dependency health classification, missing-dependency messaging and reports, mocked runtime result handling, and (when JAX is installed) live equivalence verification, JIT benchmark accounting, Report C integration, and tampered-candidate failure.
- `test/fixtures/jax_sample/jax_numerics.py` is the fixture exercising both candidate and unsuitable patterns.
- Runtime tests skip cleanly when JAX is unavailable, while all non-JAX functionality continues to be tested.
