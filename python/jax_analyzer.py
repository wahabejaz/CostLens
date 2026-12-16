"""Conservative static JAX suitability analyzer.

Reads a JSON payload {"files": [...]} from stdin, parses each file with the
standard library `ast` module (never imports or executes user code), and emits
deterministic candidate rewrites using `jax.numpy`, `jax.jit`, and `jax.vmap`
for a small set of numeric patterns. Unsupported numeric functions receive
explicit reasons instead of speculative rewrites.
"""

import ast
import json
import sys


MAX_SOURCE_BYTES = 2 * 1024 * 1024
REQUIRED_IMPORT = "import jax, jax.numpy as jnp"
PINNED_DTYPE = {"float": "jnp.float32", "int": "jnp.int32"}

MATH_FUNC_MAP = {
    "sin": "sin",
    "cos": "cos",
    "tan": "tan",
    "asin": "asin",
    "acos": "acos",
    "atan": "atan",
    "atan2": "arctan2",
    "sinh": "sinh",
    "cosh": "cosh",
    "tanh": "tanh",
    "exp": "exp",
    "expm1": "expm1",
    "log": "log",
    "log1p": "log1p",
    "log2": "log2",
    "log10": "log10",
    "sqrt": "sqrt",
    "fabs": "abs",
    "floor": "floor",
    "ceil": "ceil",
    "trunc": "trunc",
    "degrees": "degrees",
    "radians": "radians",
    "pow": "power",
    "isnan": "isnan",
    "isinf": "isinf",
    "isfinite": "isfinite",
}

MATH_CONST_MAP = {"pi": "pi", "e": "e"}

MATH_FUNC_ARITY = {
    "atan2": 2,
    "pow": 2,
    "log": 1,
}

BIN_OPS = {
    ast.Add: "+",
    ast.Sub: "-",
    ast.Mult: "*",
    ast.Div: "/",
    ast.FloorDiv: "//",
    ast.Mod: "%",
    ast.Pow: "**",
}

UNSUPPORTED_EXPR_LABELS = {
    ast.Compare: "comparison expressions",
    ast.BoolOp: "boolean/conditional expressions",
    ast.IfExp: "conditional expressions",
    ast.Subscript: "subscript/index expressions",
    ast.Lambda: "lambda expressions",
    ast.ListComp: "nested list comprehensions",
    ast.GeneratorExp: "generator expressions",
    ast.DictComp: "comprehension expressions",
    ast.SetComp: "comprehension expressions",
    ast.JoinedStr: "string f-strings",
    ast.Await: "await expressions",
    ast.NamedExpr: "assignment expressions (walrus operator)",
}

LIMITATIONS = [
    "JAX suitability analysis is conservative and inspects only top-level Python functions using a single flat loop "
    "or list comprehension over one annotated numeric sequence.",
    "Class methods, nested functions, multi-loop kernels, conditional logic, and unsupported library calls are left unchanged.",
    "Candidate rewrites target float32/int32 by default (matching JAX's default x64-disabled mode) and must be verified "
    "with CostLens's JAX equivalence check and benchmark before applying.",
]


def _range_for_lines(lines, start_line, end_line):
    end_col = len(lines[end_line - 1]) + 1 if 0 < end_line <= len(lines) else 1
    return {
        "start": {"line": start_line, "column": 1},
        "end": {"line": end_line, "column": end_col},
    }


def _collect_math_bindings(tree):
    """Collect `import math` aliases and `from math import ...` bindings."""
    module_aliases = set()
    func_bindings = {}
    const_bindings = {}
    for node in tree.body:
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "math":
                    module_aliases.add(alias.asname or "math")
        elif isinstance(node, ast.ImportFrom) and node.module == "math":
            for alias in node.names:
                local = alias.asname or alias.name
                if alias.name in MATH_FUNC_MAP:
                    func_bindings[local] = alias.name
                elif alias.name in MATH_CONST_MAP:
                    const_bindings[local] = alias.name
    return module_aliases, func_bindings, const_bindings


def _collect_used_names(tree):
    names = set()
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                for sub in ast.walk(target):
                    if isinstance(sub, ast.Name):
                        names.add(sub.id)
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            names.add(node.target.id)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                names.add(alias.asname or alias.name.split(".")[0])
    return names


def _annotation_kind(node):
    """Return ('scalar'|'sequence', 'int'|'float', container) or raises ValueError with reason."""
    if isinstance(node, ast.Name):
        if node.id in ("int", "float"):
            return ("scalar", node.id, None)
        if node.id in ("list", "tuple", "Sequence", "Iterable"):
            raise ValueError(
                f"annotation `{node.id}` must specify a numeric element type (e.g., `{node.id}[float]`)"
            )
        raise ValueError(f"unsupported annotation `{node.id}`")

    base_name = None
    if isinstance(node, ast.Subscript):
        base = node.value
        if isinstance(base, ast.Name):
            base_name = base.id
        elif isinstance(base, ast.Attribute) and isinstance(base.value, ast.Name):
            if base.value.id in ("typing", "collections.abc", "builtins"):
                base_name = base.attr
            else:
                raise ValueError(f"unsupported annotation container `{ast.unparse(node)}`")
        else:
            raise ValueError(f"unsupported annotation `{ast.unparse(node)}`")

        if base_name in ("list", "List", "Sequence", "Iterable"):
            elem_node = node.slice
            container = "list"
        elif base_name in ("tuple", "Tuple"):
            if isinstance(node.slice, ast.Tuple) and len(node.slice.elts) == 2 and isinstance(
                node.slice.elts[1], ast.Constant
            ) and node.slice.elts[1].value is Ellipsis:
                elem_node = node.slice.elts[0]
                container = "tuple"
            else:
                raise ValueError(
                    "tuple annotations must use a homogeneous numeric form like `tuple[float, ...]`"
                )
        else:
            raise ValueError(f"unsupported annotation container `{ast.unparse(node)}`")

        elem = _annotation_kind(elem_node)
        if elem[0] != "scalar":
            raise ValueError("nested sequence annotations are not supported")
        return ("sequence", elem[1], container)

    raise ValueError(f"unsupported annotation `{ast.unparse(node)}`")


def _is_numeric_constant(node):
    return isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(
        node.value, bool
    )


class ExpressionMapper:
    """Maps a restricted pure numeric Python expression to jnp.* code."""

    def __init__(self, loop_var, scalar_params, sequence_params, module_aliases, func_bindings, const_bindings):
        self.loop_var = loop_var
        self.scalar_params = scalar_params
        self.sequence_params = sequence_params
        self.module_aliases = module_aliases
        self.func_bindings = func_bindings
        self.const_bindings = const_bindings

    def map(self, node):
        method = getattr(self, f"_map_{type(node).__name__}", None)
        if method is None:
            label = UNSUPPORTED_EXPR_LABELS.get(type(node))
            if label:
                raise ValueError(f"uses {label}, which are not supported inside the numeric loop expression")
            raise ValueError(f"unsupported syntax `{type(node).__name__}` in numeric loop expression")
        return method(node)

    def _map_Constant(self, node):
        if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
            raise ValueError(
                f"non-numeric constant `{node.value!r}` in loop expression (only int/float constants are supported)"
            )
        return repr(node.value)

    def _map_Name(self, node):
        name = node.id
        if name == self.loop_var:
            return name
        if name in self.scalar_params:
            return name
        if name in self.sequence_params:
            raise ValueError(
                f"references sequence parameter `{name}` directly inside the loop expression; use the loop variable instead"
            )
        if name in self.const_bindings:
            return f"jnp.{MATH_CONST_MAP[self.const_bindings[name]]}"
        raise ValueError(f"references non-parameter name `{name}` inside the numeric loop expression")

    def _map_BinOp(self, node):
        op = BIN_OPS.get(type(node.op))
        if op is None:
            raise ValueError(f"unsupported binary operator `{type(node.op).__name__}` in loop expression")
        left = self.map(node.left)
        right = self.map(node.right)
        return f"({left} {op} {right})"

    def _map_UnaryOp(self, node):
        if isinstance(node.op, ast.USub):
            return f"(-{self.map(node.operand)})"
        if isinstance(node.op, ast.UAdd):
            return self.map(node.operand)
        raise ValueError(f"unsupported unary operator `{type(node.op).__name__}` in loop expression")

    def _map_Attribute(self, node):
        if isinstance(node.value, ast.Name) and node.value.id in self.module_aliases:
            if node.attr in MATH_CONST_MAP:
                return f"jnp.{MATH_CONST_MAP[node.attr]}"
            raise ValueError(
                f"references `{node.value.id}.{node.attr}`; only math.pi / math.e constants are supported as values"
            )
        raise ValueError(f"unsupported attribute access `{ast.unparse(node)}` in loop expression")

    def _map_Call(self, node):
        if node.keywords:
            raise ValueError("keyword arguments are not supported in numeric loop expressions")
        jnp_name = None
        arity = 1
        func = node.func
        if isinstance(func, ast.Name):
            if func.id in self.scalar_params or func.id == self.loop_var:
                raise ValueError(f"calling parameter `{func.id}` is not supported inside the numeric loop expression")
            if func.id in self.func_bindings:
                math_name = self.func_bindings[func.id]
                jnp_name = MATH_FUNC_MAP[math_name]
                arity = MATH_FUNC_ARITY.get(math_name, 1)
            elif func.id == "abs":
                jnp_name = "abs"
            elif func.id in ("min", "max"):
                jnp_name = "minimum" if func.id == "min" else "maximum"
                arity = 2
            else:
                raise ValueError(
                    f"unsupported call `{func.id}(...)` in numeric loop expression; only numeric arithmetic and math.* functions are supported"
                )
        elif isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id in self.module_aliases:
            if func.attr not in MATH_FUNC_MAP:
                raise ValueError(
                    f"unsupported math call `{func.value.id}.{func.attr}(...)` in numeric loop expression"
                )
            jnp_name = MATH_FUNC_MAP[func.attr]
            arity = MATH_FUNC_ARITY.get(func.attr, 1)
        else:
            raise ValueError(
                f"unsupported call `{ast.unparse(node.func)}(...)` in numeric loop expression"
            )

        if len(node.args) != arity:
            raise ValueError(
                f"call `{ast.unparse(node.func)}` must receive exactly {arity} positional argument(s) in the numeric loop expression"
            )
        mapped_args = ", ".join(self.map(arg) for arg in node.args)
        return f"jnp.{jnp_name}({mapped_args})"


def _find_call_attr(expr):
    """Collect dotted callable names used inside an expression for unsupported-call reporting."""
    names = []
    for sub in ast.walk(expr):
        if isinstance(sub, ast.Call):
            if isinstance(sub.func, ast.Name):
                names.append(sub.func.id)
            elif isinstance(sub.func, ast.Attribute):
                names.append(sub.func.attr)
    return names


def _extract_loop_pattern(stmts, seq_params, scalar_params):
    """Match supported function body shapes.

    Returns (pattern_name, loop_var, seq_name, expr_node, extra) or raises ValueError with a reason.
    """
    # Detect obvious unsupported structure first for clearer messages.
    for stmt in stmts:
        for sub in ast.walk(stmt):
            if isinstance(sub, (ast.If, ast.IfExp, ast.Try, ast.While, ast.With, ast.AsyncWith, ast.AsyncFor)):
                raise ValueError("contains conditional or control-flow statements; only a single flat numeric loop is supported")

    loop_nodes = []
    for stmt in stmts:
        for sub in ast.walk(stmt):
            if isinstance(sub, (ast.For, ast.AsyncFor)):
                loop_nodes.append(sub)
            if isinstance(sub, (ast.ListComp, ast.GeneratorExp, ast.SetComp, ast.DictComp)):
                for gen in sub.generators:
                    if gen.ifs:
                        raise ValueError("contains conditional filtering in a comprehension; only unconditional elementwise loops are supported")
                    if gen.is_async:
                        raise ValueError("contains an async comprehension; only synchronous numeric loops are supported")

    if any(isinstance(s, ast.AsyncFor) for s in loop_nodes):
        raise ValueError("contains an async for-loop; only synchronous numeric loops are supported")

    for loop in loop_nodes:
        nested = [sub for sub in ast.iter_child_nodes(loop) if isinstance(sub, (ast.For, ast.While, ast.AsyncFor))]
        if nested:
            raise ValueError("contains nested loops; automatic JAX rewrite supports a single flat loop over one numeric sequence")

    if len(loop_nodes) > 1:
        raise ValueError("contains multiple loops; automatic JAX rewrite supports exactly one loop over one numeric sequence")

    if len(stmts) == 1 and isinstance(stmts[0], ast.Return) and stmts[0].value is not None:
        ret = stmts[0].value
        # Pattern A: return [expr for v in values]
        if isinstance(ret, ast.ListComp) and len(ret.generators) == 1:
            gen = ret.generators[0]
            return ("elementwise-vmap", gen, ret.elt, None)
        # Pattern D: return sum(expr for v in values) / return sum([expr for v in values])
        if isinstance(ret, ast.Call) and isinstance(ret.func, ast.Name) and ret.func.id == "sum" and len(ret.args) == 1 and not ret.keywords:
            arg = ret.args[0]
            if isinstance(arg, (ast.ListComp, ast.GeneratorExp)) and len(arg.generators) == 1:
                gen = arg.generators[0]
                return ("reduction-vmap", gen, arg.elt, {"reduction_op": "sum", "initial": None})
        raise ValueError(
            "function body does not match a supported single-loop elementwise map or numeric reduction pattern"
        )

    # Pattern B: out = []; for v in values: out.append(expr); return out
    if len(stmts) == 3:
        init_assign, loop, ret = stmts
        if (
            isinstance(init_assign, ast.Assign)
            and len(init_assign.targets) == 1
            and isinstance(init_assign.targets[0], ast.Name)
            and isinstance(init_assign.value, ast.List)
            and len(init_assign.value.elts) == 0
            and isinstance(loop, ast.For)
            and isinstance(ret, ast.Return)
            and isinstance(ret.value, ast.Name)
            and ret.value.id == init_assign.targets[0].id
        ):
            out_name = init_assign.targets[0].id
            if out_name in scalar_params or out_name in seq_params:
                raise ValueError(f"output variable `{out_name}` shadows a function parameter")
            if len(loop.body) != 1 or loop.orelse:
                raise ValueError("loop body must contain exactly one append statement")
            stmt = loop.body[0]
            if (
                isinstance(stmt, ast.Expr)
                and isinstance(stmt.value, ast.Call)
                and isinstance(stmt.value.func, ast.Attribute)
                and isinstance(stmt.value.func.value, ast.Name)
                and stmt.value.func.value.id == out_name
                and stmt.value.func.attr == "append"
                and len(stmt.value.args) == 1
                and not stmt.value.keywords
            ):
                if loop.target is None:
                    raise ValueError("unsupported loop target")
                return ("elementwise-vmap", loop, stmt.value.args[0], {"list_comp_style": False})
            raise ValueError(
                "loop body must contain exactly one `<output>.append(<numeric expression>)` statement"
            )

    # Pattern C: total = 0.0; for v in values: total += expr; return total
    if len(stmts) == 3:
        init_assign, loop, ret = stmts
        if (
            isinstance(init_assign, ast.Assign)
            and len(init_assign.targets) == 1
            and isinstance(init_assign.targets[0], ast.Name)
            and isinstance(loop, ast.For)
            and isinstance(ret, ast.Return)
            and isinstance(ret.value, ast.Name)
            and ret.value.id == init_assign.targets[0].id
        ):
            acc_name = init_assign.targets[0].id
            if acc_name in scalar_params or acc_name in seq_params:
                raise ValueError(f"accumulator variable `{acc_name}` shadows a function parameter")
            if not _is_numeric_constant(init_assign.value):
                raise ValueError("reduction accumulator must be initialized with a numeric constant")
            if len(loop.body) != 1 or loop.orelse:
                raise ValueError("reduction loop body must contain exactly one `+=` or `*=` statement")
            stmt = loop.body[0]
            if (
                isinstance(stmt, ast.AugAssign)
                and isinstance(stmt.target, ast.Name)
                and stmt.target.id == acc_name
                and isinstance(stmt.op, (ast.Add, ast.Mult))
            ):
                op = "sum" if isinstance(stmt.op, ast.Add) else "prod"
                return (
                    "reduction-vmap",
                    loop,
                    stmt.value,
                    {"reduction_op": op, "initial": ast.unparse(init_assign.value)},
                )
            raise ValueError(
                "reduction loop body must accumulate with `+=` or `*=` into the initialized accumulator"
            )

    if loop_nodes:
        raise ValueError(
            "loop uses an unsupported structure; supported shapes are a single elementwise list append/comprehension or a numeric `+=`/`*=`/sum reduction"
        )
    raise ValueError(
        "function body does not match a supported single-loop elementwise map or numeric reduction pattern"
    )


def _normalize_loop_shape(loop_or_gen, seq_params, scalar_params):
    if isinstance(loop_or_gen, ast.comprehension):
        target = loop_or_gen.target
        iter_node = loop_or_gen.iter
    else:
        loop = loop_or_gen
        target = loop.target
        iter_node = loop.iter
        if loop.orelse:
            raise ValueError("for-else loops are not supported by the automatic JAX rewrite")

    if not isinstance(target, ast.Name):
        raise ValueError(
            "loop target must be a simple variable (tuple unpacking/enumerate/zip loops are not supported)"
        )
    if not isinstance(iter_node, ast.Name):
        raise ValueError(
            "loop must iterate directly over one annotated sequence parameter (range/index/enumerate/zip loops are not supported)"
        )
    seq_name = iter_node.id
    if seq_name not in seq_params:
        raise ValueError(
            f"loop iterates over `{seq_name}`, which is not a supported numeric sequence parameter; use a direct iteration over an annotated sequence parameter"
        )
    loop_var = target.id
    if loop_var in scalar_params:
        raise ValueError(f"loop variable `{loop_var}` shadows a function parameter")
    return loop_var, seq_name


def _format_params(args, arg_defaults):
    parts = []
    for arg in args:
        ann = ast.unparse(arg.annotation)
        default = arg_defaults.get(arg.arg)
        if default is not None:
            parts.append(f"{arg.arg}: {ann} = {ast.unparse(default)}")
        else:
            parts.append(f"{arg.arg}: {ann}")
    return ", ".join(parts)


def _call_args(args):
    return ", ".join(a.arg for a in args)


def _analyze_function(node, source_lines, seq_params, scalar_params, param_meta, module_aliases, func_bindings, const_bindings, helper_name):
    """Returns candidate dict or raises ValueError with an unsuitability reason."""
    if isinstance(node, ast.AsyncFunctionDef):
        raise ValueError("is an async function; automatic JAX rewriting supports synchronous numeric functions only")
    if node.decorator_list:
        decorator_names = [ast.unparse(d) for d in node.decorator_list]
        if any("jax" in name.lower() for name in decorator_names):
            raise ValueError(
                f"already uses a JAX decorator ({', '.join(decorator_names)}); no automatic rewrite is needed"
            )
        raise ValueError(
            f"is decorated ({', '.join(decorator_names)}); decorated functions are left unchanged because decorator behavior cannot be verified automatically"
        )
    if node.args.vararg or node.args.kwarg or node.args.kwonlyargs or getattr(node.args, "posonlyargs", []):
        raise ValueError("uses *args/**kwargs, keyword-only, or positional-only parameters, which are not supported by the automatic JAX rewrite")

    all_params = node.args.args
    if not all_params:
        raise ValueError("has no parameters to vectorize or verify")
    defaults = node.args.defaults or []
    defaults_offset = len(all_params) - len(defaults)
    arg_defaults = {all_params[defaults_offset + i].arg: d for i, d in enumerate(defaults)}
    for arg in all_params:
        default = arg_defaults.get(arg.arg)
        if default is not None and not _is_numeric_constant(default):
            raise ValueError(
                f"parameter `{arg.arg}` has a non-numeric default value; defaults must be numeric constants for automatic JAX rewrites"
            )

    body = list(node.body)
    # Drop a leading docstring if present.
    if (
        body
        and isinstance(body[0], ast.Expr)
        and isinstance(body[0].value, ast.Constant)
        and isinstance(body[0].value.value, str)
    ):
        body = body[1:]

    if any(
        isinstance(sub, ast.Name) and (sub.id == "jnp" or sub.id == "jax") for stmt in body for sub in ast.walk(stmt)
    ):
        raise ValueError("already references jax/jnp in its body; no automatic rewrite is needed")

    # Local names assigned in the function body (excluding the pattern's own accumulator/output).
    loop_vars = set()
    for stmt in body:
        for sub in ast.walk(stmt):
            if isinstance(sub, (ast.For, ast.comprehension)):
                tgt = sub.target
                if isinstance(tgt, ast.Name):
                    loop_vars.add(tgt.id)

    pattern, loop_obj, expr_node, extra = _extract_loop_pattern(body, seq_params, scalar_params)
    loop_var, seq_name = _normalize_loop_shape(loop_obj, seq_params, scalar_params)

    if loop_var in [a.arg for a in all_params]:
        raise ValueError(f"loop variable `{loop_var}` collides with a function parameter")

    # If the chosen loop variable is not the same name used in the expression we mapped? Ensure
    # loop_obj matched by checking expression for loop variables; mapper validates names strictly.
    mapper = ExpressionMapper(
        loop_var, scalar_params, seq_params, module_aliases, func_bindings, const_bindings
    )
    mapped_expr = mapper.map(expr_node)

    seq_container = param_meta[seq_name][1]
    seq_elem = param_meta[seq_name][2]
    if pattern == "reduction-vmap" and seq_elem == "int" and extra.get("reduction_op") == "prod":
        raise ValueError(
            "uses an integer product reduction; JAX default int32 arrays overflow on typical Python integer products, so exact Python integer semantics cannot be preserved automatically"
        )
    dtype = PINNED_DTYPE[seq_elem]
    wrapper_params = _format_params(node.args.args, arg_defaults)
    extra_scalar_names = [name for name in scalar_params if name != seq_name]

    if pattern == "elementwise-vmap":
        if extra_scalar_names:
            lambda_params = ", ".join([loop_var] + extra_scalar_names)
            in_axes = ", ".join(["0"] + ["None"] * len(extra_scalar_names))
            helper_body = (
                f"    return jax.vmap(lambda {lambda_params}: {mapped_expr}, in_axes=({in_axes}))"
                f"(values, {', '.join(extra_scalar_names)})"
            )
        else:
            helper_body = f"    return jax.vmap(lambda {loop_var}: {mapped_expr})(values)"
        helper_args = ["values"] + extra_scalar_names
        transformation_kind = "elementwise-vmap"
        title = f"JAX acceleration candidate: vectorize `{node.name}` with jax.jit + jax.vmap"
        explanation = (
            f"Function `{node.name}` applies a pure numeric expression to each element of `{seq_name}`. "
            f"CostLens can preview an equivalent jax.numpy implementation compiled once with jax.jit and "
            f"vectorized with jax.vmap."
        )
        expected_delta = "Python loop O(n) -> JAX vectorized O(n) kernel (JIT compile cost paid once per input shape)"
        suggested = (
            "Preview and verify the JAX elementwise version with `jax.jit` and `jax.vmap` before applying."
        )
    else:
        reduction_op = extra.get("reduction_op", "sum")
        initial = extra.get("initial")
        if extra_scalar_names:
            lambda_params = ", ".join([loop_var] + extra_scalar_names)
            in_axes = ", ".join(["0"] + ["None"] * len(extra_scalar_names))
            vmap_expr = (
                f"jax.vmap(lambda {lambda_params}: {mapped_expr}, in_axes=({in_axes}))"
                f"(values, {', '.join(extra_scalar_names)})"
            )
        else:
            vmap_expr = f"jax.vmap(lambda {loop_var}: {mapped_expr})(values)"

        if reduction_op == "sum":
            jnp_reduce = f"jnp.sum({vmap_expr})"
        else:
            jnp_reduce = f"jnp.prod({vmap_expr})"

        if initial is not None:
            op_symbol = "+" if reduction_op == "sum" else "*"
            helper_body = f"    return {jnp_reduce} {op_symbol} {initial}"
        else:
            helper_body = f"    return {jnp_reduce}"
        helper_args = ["values"] + extra_scalar_names
        transformation_kind = "reduction-vmap"
        title = f"JAX acceleration candidate: vectorized reduction in `{node.name}` with jax.jit + jax.vmap"
        explanation = (
            f"Function `{node.name}` reduces `{seq_name}` with a pure numeric accumulation. "
            f"CostLens can preview an equivalent jax.numpy reduction compiled once with jax.jit and "
            f"vectorized with jax.vmap."
        )
        expected_delta = "Python loop O(n) -> JAX vectorized reduction O(n) kernel (JIT compile latency per input shape)"
        suggested = (
            "Preview and verify the JAX reduction version with `jax.jit`, `jax.vmap`, and `jnp.sum`/`jnp.prod` before applying."
        )

    helper_code = (
        "@jax.jit\n"
        f"def {helper_name}({', '.join(helper_args)}):\n"
        f"{helper_body}"
    )
    wrapper_call_args = [f"jnp.asarray({seq_name}, dtype={dtype})"] + extra_scalar_names
    wrapper_code = (
        f"def {node.name}({wrapper_params}) -> jax.Array:\n"
        f"    return {helper_name}({', '.join(wrapper_call_args)})"
    )
    suggested_snippet = f"{helper_code}\n\n\n{wrapper_code}"

    start_line = node.lineno
    end_line = getattr(node, "end_lineno", None) or node.lineno
    original_snippet = "\n".join(source_lines[start_line - 1 : end_line])
    target_range = _range_for_lines(source_lines, start_line, end_line)

    signature_desc = ", ".join(
        f"{a.arg}: {ast.unparse(a.annotation)}" for a in node.args.args
    )
    input_description = (
        f"Auto-generated positive deterministic inputs from annotations: {signature_desc}; "
        f"sequence parameter `{seq_name}` ({seq_container}[{seq_elem}]) uses dtype {dtype}."
    )

    behavior_notes = [
        "Preserves the original function name and parameter signature/annotations; the return type annotation becomes `jax.Array`.",
        "Numeric results follow JAX default float32/int32 dtype semantics unless jax_enable_x64 is enabled; CostLens compares outputs against the original with a documented tolerance before trusting benchmark results.",
    ]
    if transformation_kind == "elementwise-vmap":
        behavior_notes.append(
            "Returns a jax.Array of mapped values instead of a Python list (same order and numeric values); call `.tolist()` if a Python list is required."
        )
    else:
        behavior_notes.append(
            "Returns a 0-d jax.Array scalar instead of a Python scalar (same numeric value); call `.item()` if a Python float/int is required."
        )

    edge_case_warnings = [
        "Requires the optional `jax` package at runtime (`pip install jax`); without JAX the function cannot execute, though the preview can still be reviewed.",
        "Empty or large inputs and extreme integer values may behave differently from Python (float32 precision / integer overflow); verify with project tests before applying.",
        "The jitted helper is compiled per input shape and device; first-call latency includes JIT compilation, which is reported separately from steady-state timings.",
        "Automatic equivalence verification only uses deterministic positive numeric inputs; domain-specific constraints (e.g., negative numbers, NaN/inf, empty lists) should be tested by the project's own tests.",
    ]

    assumptions = [
        f"Loop over `{seq_name}` has no side effects and can be evaluated elementwise with `jax.vmap`.",
        "Numeric expression contains only supported arithmetic, constants, scalar parameters, and mapped math functions.",
        "Callers pass finite numeric sequences compatible with the annotated element type.",
    ]

    return {
        "functionName": node.name,
        "range": target_range,
        "targetRange": target_range,
        "transformationKind": transformation_kind,
        "helperName": helper_name,
        "title": title,
        "explanation": explanation,
        "rationale": (
            "JAX compiles numeric operations with XLA and vectorizes elementwise/reduction loops across array buffers, "
            "removing Python-level per-element loop overhead for suitable pure numeric functions."
        ),
        "suggestedImprovement": suggested,
        "expectedComplexityDelta": expected_delta,
        "timeComplexity": f"O(n) Python loop -> JAX vectorized kernel ({transformation_kind})",
        "spaceComplexity": "O(n) numeric sequence (Python list -> JAX device array)",
        "confidence": "medium",
        "confidenceReason": (
            "Deterministic numeric loop pattern matched, but real speedup depends on input size, device, and "
            "JIT compilation overhead; run CostLens JAX verification and benchmark before trusting performance."
        ),
        "requiredImport": REQUIRED_IMPORT,
        "inputDescription": input_description,
        "assumptions": assumptions,
        "behaviorPreservationNotes": behavior_notes,
        "edgeCaseWarnings": edge_case_warnings,
        "originalSnippet": original_snippet,
        "suggestedSnippet": suggested_snippet,
        "scalarParams": extra_scalar_names,
        "sequenceParam": seq_name,
        "sequenceContainer": seq_container,
        "sequenceElementType": seq_elem,
        "dtype": dtype,
    }


def _is_relevant_function(node, param_meta, any_numeric_annotation):
    """Decide whether an unsupported function deserves a JAX unsuitability diagnostic."""
    if any_numeric_annotation:
        return True
    if isinstance(node, ast.AsyncFunctionDef):
        return False
    body = node.body
    has_loop = any(isinstance(sub, (ast.For, ast.ListComp, ast.GeneratorExp)) for stmt in body for sub in ast.walk(stmt))
    has_arith = any(isinstance(sub, ast.BinOp) for stmt in body for sub in ast.walk(stmt))
    return has_loop and has_arith


def _analyze_file(file_path):
    result = {"filePath": file_path, "error": None, "candidates": [], "unsuitable": []}
    try:
        with open(file_path, "rb") as handle:
            raw = handle.read(MAX_SOURCE_BYTES + 1)
        if len(raw) > MAX_SOURCE_BYTES:
            result["error"] = f"File exceeds {MAX_SOURCE_BYTES} bytes; skipped by JAX suitability analyzer."
            return result
        source = raw.decode("utf-8")
    except Exception as exc:  # noqa: BLE001 - report read errors cleanly
        result["error"] = f"Unable to read file: {exc}"
        return result

    try:
        tree = ast.parse(source, filename=file_path)
    except SyntaxError as exc:
        result["error"] = f"SyntaxError: {exc.msg} (line {exc.lineno})"
        return result

    source_lines = source.splitlines()
    module_aliases, func_bindings, const_bindings = _collect_math_bindings(tree)
    used_names = _collect_used_names(tree)

    for node in tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue

        param_meta = {}
        seq_params = {}
        scalar_params = {}
        annotation_problems = []
        any_numeric_annotation = False

        if isinstance(node, ast.AsyncFunctionDef):
            # Async functions with numeric annotations should get an explicit unsuitability reason.
            pass

        args = node.args.args
        for arg in args:
            if arg.annotation is None:
                annotation_problems.append(
                    f"parameter `{arg.arg}` is missing a numeric type annotation (use int, float, list[float], or Sequence[int])"
                )
                continue
            try:
                kind, elem, container = _annotation_kind(arg.annotation)
            except ValueError as exc:
                annotation_problems.append(f"parameter `{arg.arg}`: {exc}")
                continue
            param_meta[arg.arg] = (kind, container, elem)
            any_numeric_annotation = True
            if kind == "sequence":
                seq_params[arg.arg] = (container, elem)
            else:
                scalar_params[arg.arg] = elem

        # Support only functions whose numeric intent is evident.
        if not _is_relevant_function(node, param_meta, any_numeric_annotation):
            continue

        reasons = []
        if isinstance(node, ast.AsyncFunctionDef):
            reasons.append("is an async function; automatic JAX rewriting supports synchronous numeric functions only")

        if annotation_problems:
            reasons.append(
                "requires explicit numeric annotations for all parameters before automatic rewrites/verification: "
                + "; ".join(annotation_problems)
            )

        if node.decorator_list:
            decorator_names = [ast.unparse(d) for d in node.decorator_list]
            if any("jax" in name.lower() for name in decorator_names):
                reasons.append(
                    f"already uses a JAX decorator ({', '.join(decorator_names)}); no automatic rewrite is needed"
                )
            else:
                reasons.append(
                    f"is decorated ({', '.join(decorator_names)}); decorated functions are left unchanged"
                )

        if not args:
            reasons.append("has no parameters to vectorize or verify")
        else:
            if len(seq_params) == 0 and any_numeric_annotation and not annotation_problems:
                reasons.append(
                    "operates only on scalar arguments; JAX JIT/dispatch overhead typically outweighs benefits for single scalar inputs (apply JAX to a numeric sequence/batch instead)"
                )
            elif len(seq_params) > 1:
                reasons.append(
                    f"has multiple sequence parameters ({', '.join(sorted(seq_params))}); automatic JAX rewrite supports exactly one numeric sequence parameter"
                )
            elif len(seq_params) == 1:
                seq_name = next(iter(seq_params))
                if seq_name not in [a.arg for a in args if a.annotation is not None]:
                    reasons.append("sequence parameter annotation could not be resolved")

        if reasons:
            result["unsuitable"].append(
                {"functionName": node.name, "line": node.lineno, "reasons": reasons}
            )
            continue

        helper_base = f"_costlens_jax_{node.name}"
        helper_name = helper_base
        suffix = 2
        while helper_name in used_names:
            helper_name = f"{helper_base}_{suffix}"
            suffix += 1
        used_names.add(helper_name)

        try:
            candidate = _analyze_function(
                node,
                source_lines,
                seq_params,
                scalar_params,
                param_meta,
                module_aliases,
                func_bindings,
                const_bindings,
                helper_name,
            )
            result["candidates"].append(candidate)
        except ValueError as exc:
            result["unsuitable"].append(
                {"functionName": node.name, "line": node.lineno, "reasons": [str(exc)]}
            )
        except Exception as exc:  # noqa: BLE001 - never fail the whole analyzer for one function
            result["unsuitable"].append(
                {
                    "functionName": node.name,
                    "line": node.lineno,
                    "reasons": [f"could not be analyzed automatically: {exc}"],
                }
            )

    return result


def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        files = payload.get("files", [])
        results = []
        for file_path in files:
            results.append(_analyze_file(file_path))
        output = {"error": None, "results": results, "limitations": LIMITATIONS}
    except Exception as exc:  # noqa: BLE001 - emit structured error to caller
        output = {"error": str(exc), "results": [], "limitations": LIMITATIONS}
    sys.stdout.write(json.dumps(output))


if __name__ == "__main__":
    main()
