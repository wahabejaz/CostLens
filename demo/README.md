# CostLens End-to-End Demo Project

This standalone mixed Python + C++ demo showcases CostLens across all phases:

1. **Project Scan (`CostLens: Scan Entire Project`)**:
   - Detects both Python (`python/data_pipeline.py`, `python/test_data_pipeline.py`, `python/requirements.txt`) and C++ (`cpp/CMakeLists.txt`, `cpp/analytics.hpp`, `cpp/main.cpp`, `cpp/test_analytics.cpp`).
2. **Static Analysis & Report A (`CostLens: Analyze Code` -> `CostLens: Generate Pre-Execution Report`)**:
   - Highlights Python `O(n^2)` `find_overlapping_ids` (`in list`), `join_csv_tokens` (`+=` string build), `count_digit_lines` (`re.compile` inside loop), and `fib_slow` (unmemoized branching recursion).
   - Highlights C++ pass-by-value container copies, linear `std::find` inside loops, range-for value copies, `std::vector::push_back` without `.reserve()`, and `std::endl` flushing inside loops.
3. **Runtime Profiling & Report B (`CostLens: Profile Runtime Cost` -> `CostLens: Generate Post-Execution Report`)**:
   - Execute `python/data_pipeline.py` (or `cpp/main.cpp`) in an isolated subprocess to confirm runtime hotspots and correlate measured CPU/memory with static findings.
4. **Optimization Diff Review & Verification (`CostLens: Optimize This Function` / `CostLens: Verify & Benchmark Optimization`)**:
   - Review side-by-side diffs, customize via `CostLens: Edit Optimization Candidate`, verify equivalence against `python/test_data_pipeline.py` or `cpp/test_analytics.cpp`, and open **Report C**.
5. **HTML & PDF Export (`Export HTML Report` / `Export PDF` / `CostLens: Export Report as PDF`)**:
   - Export Report A, Report B, or Report C as standalone HTML or print-ready PDF.

## Running Standalone Tests

From the repository root:

```bash
python -m unittest discover -s demo/python -p "test_*.py"
```

Or from inside the `demo/` directory:

```bash
python -m unittest discover -s python -p "test_*.py"
```
