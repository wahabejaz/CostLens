import copy
import re


def find_common_items(items_a: list[int], items_b: list[int]) -> list[int]:
    matches: list[int] = []
    for item in items_a:
        if item in items_b:
            matches.append(item)
    return matches


def build_csv_row(values: list[str]) -> str:
    row = ""
    for val in values:
        row += val + ","
    return row


def repeated_regex(lines: list[str]) -> int:
    count = 0
    for line in lines:
        if re.compile(r"\d+").search(line):
            count += 1
    return count


def memory_waste_sum(limit: int) -> int:
    return sum([i * i for i in range(limit)])


def invariant_sum_in_loop(items: list[int], weights: list[int]) -> int:
    total = 0
    for item in items:
        total += item * sum(weights)
    return total


def deepcopy_in_loop(template: dict[str, list[int]], count: int) -> list[dict[str, list[int]]]:
    out = []
    for _ in range(count):
        out.append(copy.deepcopy(template))
    return out
