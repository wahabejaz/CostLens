"""CostLens Python AST Static Analyzer.

Analyzes Python source files without executing any user code, extracting
structural inventory (classes, functions, loops, conditionals, calls),
symbolic complexity estimates, and performance-related findings as JSON.
"""

from __future__ import annotations

import ast
import json
import sys
from typing import Any


MEMO_DECORATORS = {"lru_cache", "cache", "memoize"}
PURE_AGGREGATES = {"sum", "any", "all", "min", "max"}
LIST_EXPENSIVE_METHODS = {"index", "count", "remove"}
LOOP_INVARIANT_CALLS = {"len", "sorted", "sum", "min", "max", "any", "all", "set", "frozenset"}


def _get_decorator_names(node: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    names: set[str] = set()
    for dec in node.decorator_list:
        target = dec.func if isinstance(dec, ast.Call) else dec
        if isinstance(target, ast.Name):
            names.add(target.id)
        elif isinstance(target, ast.Attribute):
            names.add(target.attr)
    return names


def _get_call_name(node: ast.Call) -> str:
    func = node.func
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        if isinstance(func.value, ast.Name):
            return f"{func.value.id}.{func.attr}"
        return func.attr
    return "<expr>"


def _extract_constant_range_count(iter_node: ast.AST) -> int | None:
    """Returns iteration count if iter_node is range(...) with integer literals."""
    if not isinstance(iter_node, ast.Call):
        return None
    if not (isinstance(iter_node.func, ast.Name) and iter_node.func.id == "range"):
        return None
    args = iter_node.args
    if not all(isinstance(a, ast.Constant) and isinstance(a.value, int) for a in args):
        return None
    vals = [int(a.value) for a in args]  # type: ignore[arg-type]
    if len(vals) == 1:
        return max(0, vals[0])
    if len(vals) == 2:
        return max(0, vals[1] - vals[0])
    if len(vals) == 3 and vals[2] != 0:
        start, stop, step = vals
        if (step > 0 and stop <= start) or (step < 0 and stop >= start):
            return 0
        return len(range(start, stop, step))
    return None


def _is_loop_node(node: ast.AST) -> bool:
    return isinstance(node, (ast.For, ast.AsyncFor, ast.While))


def _is_conditional_node(node: ast.AST) -> bool:
    if isinstance(node, ast.If):
        return True
    match_cls = getattr(ast, "Match", None)
    return match_cls is not None and isinstance(node, match_cls)


def _node_range(node: ast.AST) -> dict[str, dict[str, int]]:
    start_line = getattr(node, "lineno", 1)
    start_col = getattr(node, "col_offset", 0) + 1
    end_line = getattr(node, "end_lineno", start_line) or start_line
    end_col = (getattr(node, "end_col_offset", 0) or 0) + 1
    return {
        "start": {"line": start_line, "column": start_col},
        "end": {"line": end_line, "column": end_col},
    }


def _collect_assigned_names(node: ast.AST) -> set[str]:
    assigned: set[str] = set()
    for child in ast.walk(node):
        if isinstance(child, ast.Name) and isinstance(child.ctx, (ast.Store, ast.Del)):
            assigned.add(child.id)
        elif isinstance(child, ast.AugAssign) and isinstance(child.target, ast.Name):
            assigned.add(child.target.id)
        elif isinstance(child, ast.Call) and isinstance(child.func, ast.Attribute):
            if isinstance(child.func.value, ast.Name) and child.func.attr in {
                "append",
                "extend",
                "insert",
                "pop",
                "remove",
                "clear",
                "sort",
                "reverse",
                "update",
                "add",
                "discard",
            }:
                assigned.add(child.func.value.id)
    return assigned


def _infer_container_types(fn_node: ast.FunctionDef | ast.AsyncFunctionDef) -> dict[str, str]:
    """Best-effort static container type hints from annotations and local assignments."""
    types: dict[str, str] = {}

    for arg in list(fn_node.args.posonlyargs) + list(fn_node.args.args) + list(fn_node.args.kwonlyargs):
        if arg.annotation is not None:
            ann_src = ast.unparse(arg.annotation).lower()
            if "set" in ann_src:
                types[arg.arg] = "set"
            elif "dict" in ann_src or "mapping" in ann_src:
                types[arg.arg] = "dict"
            elif "list" in ann_src or "sequence" in ann_src:
                types[arg.arg] = "list"

    for node in ast.walk(fn_node):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            var_name = node.targets[0].id
            val = node.value
            if isinstance(val, (ast.List, ast.ListComp)):
                types[var_name] = "list"
            elif isinstance(val, (ast.Set, ast.SetComp)):
                types[var_name] = "set"
            elif isinstance(val, (ast.Dict, ast.DictComp)):
                types[var_name] = "dict"
            elif isinstance(val, ast.Constant) and isinstance(val.value, str):
                types[var_name] = "str"
            elif isinstance(val, ast.Call) and isinstance(val.func, ast.Name):
                if val.func.id in {"list", "set", "dict", "str"}:
                    types[var_name] = val.func.id
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.annotation is not None:
            ann_src = ast.unparse(node.annotation).lower()
            if "set" in ann_src:
                types[node.target.id] = "set"
            elif "dict" in ann_src:
                types[node.target.id] = "dict"
            elif "list" in ann_src:
                types[node.target.id] = "list"
            elif ann_src == "str":
                types[node.target.id] = "str"
    return types


def _has_halving_update(loop_node: ast.While) -> bool:
    """Detects binary-search / logarithmic loop updates like mid = (low + high) // 2."""
    for child in ast.walk(loop_node):
        if isinstance(child, ast.BinOp) and isinstance(child.op, ast.FloorDiv):
            if isinstance(child.right, ast.Constant) and child.right.value == 2:
                return True
        if isinstance(child, ast.AugAssign) and isinstance(child.op, (ast.FloorDiv, ast.RShift)):
            return True
    return False


def _has_adjacent_swap(loop_node: ast.AST) -> bool:
    """Detects classic bubble-sort / insertion adjacent swap a[j], a[j+1] = a[j+1], a[j]."""
    for child in ast.walk(loop_node):
        if isinstance(child, ast.Assign) and len(child.targets) == 1:
            target = child.targets[0]
            if isinstance(target, ast.Tuple) and len(target.elts) == 2 and isinstance(child.value, ast.Tuple):
                if all(isinstance(e, ast.Subscript) for e in target.elts):
                    return True
    return False


class _FunctionAnalyzer(ast.NodeVisitor):
    """Walks a single function body without descending into nested functions/classes."""

    def __init__(
        self,
        fn_node: ast.FunctionDef | ast.AsyncFunctionDef,
        qualified_name: str,
        file_path: str,
    ) -> None:
        self.fn_node = fn_node
        self.fn_name = fn_node.name
        self.qualified_name = qualified_name
        self.file_path = file_path
        self.inferred_types = _infer_container_types(fn_node)
        self.decorators = _get_decorator_names(fn_node)

        self.loop_depth = 0
        self.max_loop_depth = 0
        self.loop_stack: list[ast.AST] = []
        self.loop_assigned_stack: list[set[str]] = []

        self.loop_count = 0
        self.conditional_count = 0
        self.call_count = 0
        self.self_call_count = 0
        self.self_calls_in_loop = 0
        self.self_calls_with_slice = 0
        self.halving_loops = 0
        self.top_level_nested_loops: set[int] = set()

        self.findings: list[dict[str, Any]] = []
        self.call_occurrences: dict[str, list[ast.Call]] = {}

    def _add_finding(
        self,
        *,
        node: ast.AST,
        category: str,
        severity: str,
        title: str,
        explanation: str,
        rationale: str,
        suggested_improvement: str,
        time_complexity: str | None = None,
        space_complexity: str | None = None,
        estimated_operations: str | None = None,
        loop_depth: int | None = None,
        confidence: str = "medium",
        confidence_reason: str = "",
    ) -> None:
        self.findings.append(
            {
                "language": "python",
                "filePath": self.file_path,
                "functionName": self.qualified_name,
                "range": _node_range(node),
                "category": category,
                "severity": severity,
                "sourceTool": "python-ast",
                "title": title,
                "explanation": explanation,
                "rationale": rationale,
                "suggestedImprovement": suggested_improvement,
                "staticMetrics": {
                    "isEstimate": True,
                    "timeComplexity": time_complexity,
                    "spaceComplexity": space_complexity,
                    "estimatedOperations": estimated_operations,
                    "loopNestingDepth": loop_depth,
                    "confidence": confidence,
                    "confidenceReason": confidence_reason,
                },
            }
        )

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        if node is self.fn_node:
            self.generic_visit(node)
        # Skip nested functions so their bodies do not inflate outer function metrics

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        if node is self.fn_node:
            self.generic_visit(node)

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        # Do not descend into nested class bodies
        return

    def visit_If(self, node: ast.If) -> None:
        self.conditional_count += 1
        self.generic_visit(node)

    def visit_Match(self, node: ast.AST) -> None:
        self.conditional_count += 1
        self.generic_visit(node)

    def _enter_loop(self, node: ast.For | ast.AsyncFor | ast.While) -> None:
        self.loop_count += 1
        self.loop_depth += 1
        if self.loop_depth > self.max_loop_depth:
            self.max_loop_depth = self.loop_depth

        if isinstance(node, ast.While) and _has_halving_update(node):
            self.halving_loops += 1

        self.loop_stack.append(node)
        self.loop_assigned_stack.append(_collect_assigned_names(node))

        if self.loop_depth == 2:
            outer_loop = self.loop_stack[0]
            outer_id = id(outer_loop)
            if outer_id not in self.top_level_nested_loops:
                self.top_level_nested_loops.add(outer_id)

        self.generic_visit(node)

        self.loop_stack.pop()
        self.loop_assigned_stack.pop()
        self.loop_depth -= 1

    def visit_For(self, node: ast.For) -> None:
        self._enter_loop(node)

    def visit_AsyncFor(self, node: ast.AsyncFor) -> None:
        self._enter_loop(node)

    def visit_While(self, node: ast.While) -> None:
        self._enter_loop(node)

    def visit_Compare(self, node: ast.Compare) -> None:
        if self.loop_depth > 0:
            for op, comparator in zip(node.ops, node.comparators):
                if isinstance(op, (ast.In, ast.NotIn)):
                    target_name = comparator.id if isinstance(comparator, ast.Name) else None
                    inferred = self.inferred_types.get(target_name) if target_name else None
                    is_literal_list = isinstance(comparator, (ast.List, ast.ListComp))

                    if inferred in {"set", "dict"}:
                        continue

                    if is_literal_list or inferred == "list":
                        self._add_finding(
                            node=node,
                            category="inefficient-lookup",
                            severity="high",
                            title="Linear membership test (`in` list) inside loop",
                            explanation=(
                                f"Checking membership in a list inside a depth-{self.loop_depth} loop "
                                "performs a linear scan on each iteration."
                            ),
                            rationale=(
                                "Python `list` membership (`x in lst`) takes O(n) worst-case time per check. "
                                "Repeated inside a loop, total lookup cost scales as O(m * n)."
                            ),
                            suggested_improvement=(
                                "Convert the target list to a `set` before the loop if items are hashable "
                                "and order/duplicates do not matter, reducing lookup to O(1) average time."
                            ),
                            time_complexity=f"O(n^{self.loop_depth + 1})" if self.loop_depth >= 1 else "O(n^2)",
                            space_complexity="O(n) if converted to set",
                            loop_depth=self.loop_depth,
                            confidence="high",
                            confidence_reason="Target container is statically identifiable as a Python list.",
                        )
                    elif target_name is not None:
                        self._add_finding(
                            node=node,
                            category="inefficient-lookup",
                            severity="medium",
                            title=f"Potential linear membership check (`in {target_name}`) inside loop",
                            explanation=(
                                f"Membership check against `{target_name}` occurs inside a loop of depth "
                                f"{self.loop_depth}. If `{target_name}` is a list or tuple, each check is O(n)."
                            ),
                            rationale=(
                                "Container type could not be statically proven. Membership in `set`/`dict` "
                                "is O(1) average, whereas `list`/`tuple` is O(n) per iteration."
                            ),
                            suggested_improvement=(
                                f"Verify `{target_name}` is a `set` or `dict`, or convert it once before the loop."
                            ),
                            time_complexity="O(n * m) if list/tuple; O(n) if set/dict",
                            loop_depth=self.loop_depth,
                            confidence="low",
                            confidence_reason="Container runtime type is unknown statically (no list/set annotation or literal).",
                        )
        self.generic_visit(node)

    def visit_AugAssign(self, node: ast.AugAssign) -> None:
        if self.loop_depth > 0 and isinstance(node.op, ast.Add):
            is_str_target = (
                isinstance(node.target, ast.Name)
                and self.inferred_types.get(node.target.id) == "str"
            )
            is_str_rhs = isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)
            if is_str_target or is_str_rhs:
                self._add_finding(
                    node=node,
                    category="memory-allocation",
                    severity="medium",
                    title="Repeated string concatenation (`+=`) inside loop",
                    explanation="Strings in Python are immutable; `+=` inside a loop can allocate a new string per iteration.",
                    rationale="Repeated string reallocation copies accumulated characters, causing excess heap allocations and up to O(n^2) copying overhead.",
                    suggested_improvement="Append fragments to a list inside the loop and join once using `''.join(parts)`.",
                    time_complexity="O(n^2) worst-case copying",
                    space_complexity="O(n) transient allocations",
                    loop_depth=self.loop_depth,
                    confidence="high" if is_str_target else "medium",
                    confidence_reason="Target or operand is statically identified as `str` inside a loop.",
                )
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> None:
        self.call_count += 1
        call_name = _get_call_name(node)

        # Track direct recursion
        if isinstance(node.func, ast.Name) and node.func.id == self.fn_name:
            self.self_call_count += 1
            if self.loop_depth > 0:
                self.self_calls_in_loop += 1
            if any(isinstance(arg, ast.Subscript) and isinstance(arg.slice, ast.Slice) for arg in node.args):
                self.self_calls_with_slice += 1

        # Track repeated calls within the function for simple variable arguments
        if (
            isinstance(node.func, ast.Name)
            and node.func.id not in {"print", "len", "range", "int", "str", "float", "bool", "list", "set", "dict"}
            and len(node.args) == 1
            and isinstance(node.args[0], ast.Name)
            and not node.keywords
        ):
            sig = f"{node.func.id}({node.args[0].id})"
            self.call_occurrences.setdefault(sig, []).append(node)

        # Memory-intensive list comprehension inside aggregate calls: sum([x for x in ...])
        if (
            isinstance(node.func, ast.Name)
            and node.func.id in PURE_AGGREGATES
            and len(node.args) == 1
            and isinstance(node.args[0], ast.ListComp)
        ):
            self._add_finding(
                node=node,
                category="memory-allocation",
                severity="low",
                title=f"Unnecessary list allocation inside `{node.func.id}([...])`",
                explanation=f"`{node.func.id}` accepts an iterator directly; wrapping a list comprehension allocates the entire list in memory.",
                rationale="Allocating an intermediate `list` increases peak memory by O(n) before consumption.",
                suggested_improvement=f"Replace the brackets with a generator expression: `{node.func.id}(... for ... in ...)`.",
                space_complexity="O(n) avoidable -> O(1)",
                loop_depth=self.loop_depth,
                confidence="high",
                confidence_reason="Direct AST match for aggregate built-in taking a ListComp literal.",
            )

        if self.loop_depth > 0:
            # Regex compilation inside a loop
            if call_name in {"re.compile", "compile"} and isinstance(node.func, ast.Attribute):
                self._add_finding(
                    node=node,
                    category="repeated-computation",
                    severity="medium",
                    title="Regex compiled repeatedly inside loop",
                    explanation="Calling `re.compile(...)` inside a loop repeats pattern parsing on every iteration.",
                    rationale="Regex compilation is invariant if the pattern does not change across iterations.",
                    suggested_improvement="Hoist `re.compile(...)` outside the loop into a module constant or pre-loop variable.",
                    loop_depth=self.loop_depth,
                    confidence="high",
                    confidence_reason="`re.compile` detected directly inside loop body.",
                )

            # copy.deepcopy inside loop
            if call_name in {"copy.deepcopy", "deepcopy"}:
                self._add_finding(
                    node=node,
                    category="memory-allocation",
                    severity="high",
                    title="Deep copy (`deepcopy`) executed inside loop",
                    explanation="`copy.deepcopy` recursively traverses and allocates object graphs on every iteration.",
                    rationale="Deep-copying inside a loop multiplies allocation and traversal cost by loop count.",
                    suggested_improvement="Avoid copying immutable data, use shallow copies, or restructure mutations outside the loop.",
                    loop_depth=self.loop_depth,
                    confidence="high",
                    confidence_reason="`deepcopy` call detected inside loop body.",
                )

            # Expensive list methods inside loops
            if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
                method_name = node.func.attr
                target_var = node.func.value.id
                if method_name in LIST_EXPENSIVE_METHODS and self.inferred_types.get(target_var) != "dict":
                    self._add_finding(
                        node=node,
                        category="inefficient-lookup",
                        severity="medium",
                        title=f"Linear container method `.{method_name}()` inside loop",
                        explanation=f"Calling `{target_var}.{method_name}(...)` inside a loop performs a linear scan each iteration if `{target_var}` is a sequence.",
                        rationale="Sequence methods `.index()`, `.count()`, and `.remove()` are O(n) per invocation.",
                        suggested_improvement="Consider pre-indexing items into a `dict` or `collections.Counter` before the loop.",
                        time_complexity="O(n * m) if sequence",
                        loop_depth=self.loop_depth,
                        confidence="high" if self.inferred_types.get(target_var) == "list" else "medium",
                        confidence_reason=f"Call to `.{method_name}()` found inside loop body.",
                    )
                elif (
                    method_name in {"insert", "pop"}
                    and len(node.args) >= 1
                    and isinstance(node.args[0], ast.Constant)
                    and node.args[0].value == 0
                ):
                    self._add_finding(
                        node=node,
                        category="inefficient-lookup",
                        severity="high",
                        title=f"Front-of-list `.{method_name}(0)` inside loop",
                        explanation=f"`{target_var}.{method_name}(0)` shifts all subsequent elements in a Python list (O(n)).",
                        rationale="Front insertions/removals on `list` scale linearly per operation, yielding O(n^2) in a loop.",
                        suggested_improvement="Use `collections.deque` with `.appendleft()` / `.popleft()` for O(1) queue operations.",
                        time_complexity="O(n^2)",
                        loop_depth=self.loop_depth,
                        confidence="high",
                        confidence_reason="Index 0 argument statically detected on `.insert`/`.pop` inside loop.",
                    )

            # Repeated sorting or invariant aggregation inside loop
            if isinstance(node.func, ast.Name) and node.func.id == "sorted":
                self._add_finding(
                    node=node,
                    category="inefficient-algorithm",
                    severity="high",
                    title="Repeated `sorted()` call inside loop",
                    explanation="Sorting inside a loop repeats O(m log m) work on each iteration.",
                    rationale="Repeated sorting dominates loop execution time as input sizes grow.",
                    suggested_improvement="Sort invariant collections once before the loop, or maintain order with `heapq` / `bisect`.",
                    time_complexity="O(k * m log m)",
                    loop_depth=self.loop_depth,
                    confidence="high",
                    confidence_reason="`sorted()` call detected inside loop body.",
                )
            elif (
                isinstance(node.func, ast.Name)
                and node.func.id in LOOP_INVARIANT_CALLS - {"sorted"}
                and len(node.args) == 1
                and isinstance(node.args[0], ast.Name)
            ):
                arg_name = node.args[0].id
                current_assigned = self.loop_assigned_stack[-1] if self.loop_assigned_stack else set()
                if arg_name not in current_assigned and node.func.id != "len":
                    self._add_finding(
                        node=node,
                        category="repeated-computation",
                        severity="medium",
                        title=f"Potentially loop-invariant `{node.func.id}({arg_name})` inside loop",
                        explanation=f"`{arg_name}` is not directly reassigned in this loop, so `{node.func.id}({arg_name})` may recompute an O(n) aggregate each iteration.",
                        rationale="Recomputing linear aggregates inside a loop turns an O(n) loop into O(n * m).",
                        suggested_improvement=f"If `{arg_name}` is unmodified during iteration, compute `{node.func.id}({arg_name})` once before the loop.",
                        time_complexity="O(n * m) if invariant",
                        loop_depth=self.loop_depth,
                        confidence="medium",
                        confidence_reason=f"No direct assignment or mutating method call on `{arg_name}` found inside the loop body (aliasing not checked).",
                    )

        self.generic_visit(node)

    def finalize(self) -> dict[str, Any]:
        # Report nested loops once per outermost nested loop chain
        nested_loop_nodes = [
            node for node in ast.walk(self.fn_node) if _is_loop_node(node) and id(node) in self.top_level_nested_loops
        ]
        for outer_loop in nested_loop_nodes:
            depth, const_ops, has_dynamic = self._measure_loop_subtree(outer_loop)
            if depth >= 2:
                if _has_adjacent_swap(outer_loop):
                    self._add_finding(
                        node=outer_loop,
                        category="inefficient-algorithm",
                        severity="high",
                        title=f"Quadratic swap-based sorting pattern (depth {depth})",
                        explanation="Nested loops performing adjacent element swaps indicate an O(n^2) bubble/insertion-like sort.",
                        rationale="Comparison sorts using adjacent swaps perform O(n^2) comparisons and swaps in typical/worst cases.",
                        suggested_improvement="Use Python's built-in `sorted()` / `.sort()` (Timsort, O(n log n) in C).",
                        time_complexity="O(n^2)",
                        space_complexity="O(1) auxiliary",
                        estimated_operations=const_ops,
                        loop_depth=depth,
                        confidence="high",
                        confidence_reason="Nested loop with tuple subscript swap detected.",
                    )
                else:
                    sym_complexity = f"O(n^{depth})" if has_dynamic else "O(1) [constant bounds]"
                    severity = "critical" if depth >= 3 and has_dynamic else ("high" if has_dynamic else "low")
                    confidence = "medium" if has_dynamic else "high"
                    reason = (
                        "Loop bounds depend on dynamic inputs/iterables; exact iteration count is unknown statically."
                        if has_dynamic
                        else f"All nested loop bounds are static integer range constants ({const_ops})."
                    )
                    self._add_finding(
                        node=outer_loop,
                        category="nested-loop",
                        severity=severity,
                        title=f"Nested loop (depth {depth})",
                        explanation=f"Loop nesting depth {depth} detected in `{self.qualified_name}`.",
                        rationale=f"Each outer iteration executes inner loops, scaling approximately as {sym_complexity} when bounds grow with input size.",
                        suggested_improvement="Check whether inner lookups can be replaced by a dict/set index, precomputation, or algorithmic reduction.",
                        time_complexity=sym_complexity,
                        estimated_operations=const_ops,
                        loop_depth=depth,
                        confidence=confidence,
                        confidence_reason=reason,
                    )

        # Repeated identical function calls within same function
        for sig, calls in self.call_occurrences.items():
            if len(calls) >= 2:
                self._add_finding(
                    node=calls[1],
                    category="repeated-computation",
                    severity="low",
                    title=f"Repeated call `{sig}` ({len(calls)} times)",
                    explanation=f"`{sig}` is invoked {len(calls)} times within `{self.qualified_name}`.",
                    rationale="If the callee is pure and the argument is unchanged, caching the result avoids redundant execution.",
                    suggested_improvement="Store the result in a local variable if the call has no required side effects and the argument is unchanged.",
                    confidence="low",
                    confidence_reason="Static call-site repetition detected without inter-procedural purity analysis.",
                )

        # Recursion findings
        is_memoized = bool(self.decorators & MEMO_DECORATORS)
        if self.self_call_count >= 2 and not is_memoized:
            if self.self_calls_with_slice >= 2:
                self._add_finding(
                    node=self.fn_node,
                    category="recursion",
                    severity="medium",
                    title=f"Divide-and-conquer recursion with list slicing in `{self.qualified_name}`",
                    explanation="Recursive calls slice the input sequence (`seq[:mid]`, `seq[mid:]`), allocating new sublists at each recursion level.",
                    rationale="While divide-and-conquer time is typically O(n log n), list slicing allocates O(n log n) total copy bytes across levels.",
                    suggested_improvement="Pass index bounds `(low, high)` instead of copying slices when memory overhead matters.",
                    time_complexity="O(n log n) [estimated divide-and-conquer]",
                    space_complexity="O(n) / O(n log n) slice allocations",
                    confidence="medium",
                    confidence_reason="Multiple recursive self-calls using slice arguments detected.",
                )
            else:
                self._add_finding(
                    node=self.fn_node,
                    category="recursion",
                    severity="high",
                    title=f"Unmemoized branching recursion in `{self.qualified_name}`",
                    explanation=f"`{self.qualified_name}` makes {self.self_call_count} recursive self-calls without memoization.",
                    rationale="Branching recursion without memoization typically causes exponential O(2^n) redundant subproblem evaluation.",
                    suggested_improvement="Add `@functools.lru_cache(maxsize=None)` (or `@functools.cache`) or rewrite iteratively with dynamic programming.",
                    time_complexity="O(2^n) [estimated branching recursion]",
                    space_complexity="O(n) call stack",
                    confidence="medium",
                    confidence_reason="Multiple recursive self-calls detected with no cache/memoize decorator.",
                )
        elif self.self_call_count == 1:
            self._add_finding(
                node=self.fn_node,
                category="recursion",
                severity="low",
                title=f"Linear recursion in `{self.qualified_name}`",
                explanation=f"`{self.qualified_name}` calls itself recursively.",
                rationale="Python does not optimize tail recursion; deep recursion incurs O(n) stack frames and hits `sys.getrecursionlimit()`.",
                suggested_improvement="Consider an iterative loop if input depth can exceed ~1000 frames.",
                time_complexity="O(n) [or O(log n) if halving]",
                space_complexity="O(n) call stack",
                confidence="medium",
                confidence_reason="Single recursive self-call detected.",
            )

        est_time, est_space, est_conf, est_reason = self._estimate_function_complexity(is_memoized)

        return {
            "name": self.fn_name,
            "qualifiedName": self.qualified_name,
            "range": _node_range(self.fn_node),
            "isAsync": isinstance(self.fn_node, ast.AsyncFunctionDef),
            "paramCount": len(self.fn_node.args.args) + len(self.fn_node.args.posonlyargs) + len(self.fn_node.args.kwonlyargs),
            "loopCount": self.loop_count,
            "maxLoopDepth": self.max_loop_depth,
            "conditionalCount": self.conditional_count,
            "callCount": self.call_count,
            "isRecursive": self.self_call_count > 0,
            "estimatedTimeComplexity": est_time,
            "estimatedSpaceComplexity": est_space,
            "confidence": est_conf,
            "confidenceReason": est_reason,
        }

    def _measure_loop_subtree(self, outer_loop: ast.AST) -> tuple[int, str, bool]:
        """Returns (max_depth_from_outer, symbolic_ops_str, has_dynamic_bounds)."""
        max_d = 1
        const_product = 1
        has_dynamic = False

        def walk_loop(node: ast.AST, depth: int) -> None:
            nonlocal max_d, const_product, has_dynamic
            if depth > max_d:
                max_d = depth
            if isinstance(node, (ast.For, ast.AsyncFor)):
                cnt = _extract_constant_range_count(node.iter)
                if cnt is not None:
                    const_product *= cnt
                else:
                    has_dynamic = True
            elif isinstance(node, ast.While):
                has_dynamic = True

            for child in ast.iter_child_nodes(node):
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    continue
                if _is_loop_node(child):
                    walk_loop(child, depth + 1)
                else:
                    walk_loop_nonloop(child, depth)

        def walk_loop_nonloop(node: ast.AST, depth: int) -> None:
            for child in ast.iter_child_nodes(node):
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    continue
                if _is_loop_node(child):
                    walk_loop(child, depth + 1)
                else:
                    walk_loop_nonloop(child, depth)

        walk_loop(outer_loop, 1)
        if not has_dynamic:
            ops_str = f"~{const_product} iterations (constant bounds)"
        else:
            ops_str = f"~n^{max_d} iterations (symbolic; dynamic loop bounds)"
        return max_d, ops_str, has_dynamic

    def _estimate_function_complexity(self, is_memoized: bool) -> tuple[str, str, str, str]:
        if self.self_call_count >= 2 and not is_memoized:
            if self.self_calls_with_slice >= 2:
                return (
                    "O(n log n)",
                    "O(n)",
                    "medium",
                    "Estimated from divide-and-conquer recursive structure with slice arguments.",
                )
            return (
                "O(2^n)",
                "O(n)",
                "medium",
                "Estimated from unmemoized branching recursion.",
            )
        if self.max_loop_depth >= 2:
            return (
                f"O(n^{self.max_loop_depth})",
                "O(1) - O(n)",
                "medium",
                f"Estimated from static loop nesting depth {self.max_loop_depth} (actual bounds depend on runtime inputs).",
            )
        if self.halving_loops > 0 and self.max_loop_depth == 1:
            return (
                "O(log n)",
                "O(1)",
                "medium",
                "While-loop contains floor-division/shift by 2 suggesting logarithmic convergence.",
            )
        if self.max_loop_depth == 1:
            return (
                "O(n)",
                "O(1) - O(n)",
                "medium",
                "Estimated from single-level loop; inner function calls may add hidden cost.",
            )
        if self.self_call_count == 1:
            return (
                "O(n)",
                "O(n)",
                "medium",
                "Estimated from single linear recursive self-call.",
            )
        return (
            "O(1)",
            "O(1)",
            "medium",
            "No loops or recursion detected directly in function body (callee costs excluded).",
        )


def analyze_file(file_path: str) -> dict[str, Any]:
    try:
        with open(file_path, "r", encoding="utf-8", errors="replace") as fh:
            source = fh.read()
    except OSError as exc:
        return {
            "filePath": file_path,
            "error": f"Unable to read file: {exc}",
            "classes": [],
            "functions": [],
            "findings": [],
        }

    try:
        tree = ast.parse(source, filename=file_path)
    except SyntaxError as exc:
        return {
            "filePath": file_path,
            "error": f"SyntaxError at line {exc.lineno}: {exc.msg}",
            "classes": [],
            "functions": [],
            "findings": [],
        }
    except RecursionError:
        return {
            "filePath": file_path,
            "error": "AST recursion limit exceeded while parsing file.",
            "classes": [],
            "functions": [],
            "findings": [],
        }

    classes: list[dict[str, Any]] = []
    functions: list[dict[str, Any]] = []
    findings: list[dict[str, Any]] = []

    def visit_scope(body: list[ast.stmt], class_prefix: str = "") -> None:
        for stmt in body:
            if isinstance(stmt, ast.ClassDef):
                classes.append(
                    {
                        "name": stmt.name,
                        "range": _node_range(stmt),
                    }
                )
                prefix = f"{class_prefix}.{stmt.name}" if class_prefix else stmt.name
                visit_scope(stmt.body, prefix)
            elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                qname = f"{class_prefix}.{stmt.name}" if class_prefix else stmt.name
                analyzer = _FunctionAnalyzer(stmt, qname, file_path)
                analyzer.visit(stmt)
                fn_info = analyzer.finalize()
                functions.append(fn_info)
                findings.extend(analyzer.findings)

    visit_scope(tree.body)

    # Also summarize module-level loops outside any function
    top_loops = sum(1 for stmt in tree.body if _is_loop_node(stmt))

    return {
        "filePath": file_path,
        "error": None,
        "classes": classes,
        "functions": functions,
        "topLevelLoopCount": top_loops,
        "findings": findings,
    }


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError as exc:
        json.dump({"error": f"Invalid JSON input: {exc}", "results": []}, sys.stdout)
        return 1

    files = payload.get("files", [])
    if not isinstance(files, list):
        json.dump({"error": "`files` must be a list of file paths", "results": []}, sys.stdout)
        return 1

    results = [analyze_file(str(fp)) for fp in files]
    json.dump({"error": None, "results": results}, sys.stdout)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
