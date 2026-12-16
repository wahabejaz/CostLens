"""Numerical helper fixture for CostLens JAX static analysis and verification."""

import math


def scale_and_shift(values: list[float], scale: float, shift: float) -> list[float]:
    return [v * scale + shift for v in values]


def sum_squares(values: list[float]) -> float:
    total = 0.0
    for v in values:
        total += v * v
    return total


def sin_amplitude(values: list[float], amplitude: float = 1.0) -> list[float]:
    out = []
    for v in values:
        out.append(math.sin(v) * amplitude)
    return out


def product_of_weights(values: list[int]) -> int:
    total = 1
    for v in values:
        total *= v
    return total


def total_via_sum(values: list[float]) -> float:
    return sum(v * 2.0 for v in values)


def scalar_multiply(a: float, b: float) -> float:
    return a * b


def passthrough(fn):
    return fn


@passthrough
def decorated_transform(values: list[float]) -> list[float]:
    return [v + 1.0 for v in values]


def unannotated_transform(values):
    return [v * 2.0 for v in values]


def conditional_scale(values: list[float], threshold: float) -> list[float]:
    out = []
    for v in values:
        if v > threshold:
            out.append(v)
        else:
            out.append(0.0)
    return out


def nested_transform(values: list[float]) -> list[float]:
    out = []
    for v in values:
        for _ in range(2):
            out.append(v)
    return out


def indexed_transform(values: list[float]) -> list[float]:
    out = []
    for i in range(len(values)):
        out.append(values[i] * 2.0)
    return out


def pair_transform(xs: list[float], ys: list[float]) -> list[float]:
    return [x + y for x, y in zip(xs, ys)]


def call_helper(values: list[float]) -> list[float]:
    return [math.factorial(int(v)) for v in values]


def format_labels(values: list[float]) -> list[str]:
    return [f"{v:.2f}" for v in values]
