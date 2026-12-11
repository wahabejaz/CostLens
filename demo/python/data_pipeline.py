import re


def find_overlapping_ids(primary_ids: list[int], active_ids: list[int]) -> list[int]:
    """Intentional list membership inside a loop (O(n * m))."""
    matches: list[int] = []
    for item in primary_ids:
        if item in active_ids:
            matches.append(item)
    return matches


def join_csv_tokens(tokens: list[str]) -> str:
    """Intentional quadratic string concatenation inside a loop."""
    row = ""
    for token in tokens:
        row += token + ","
    return row


def count_digit_lines(lines: list[str]) -> int:
    """Intentional repeated regex compilation inside a loop."""
    count = 0
    for line in lines:
        if re.compile(r"\d+").search(line):
            count += 1
    return count


def fib_slow(n: int) -> int:
    """Intentional unmemoized branching recursion."""
    if n <= 1:
        return n
    return fib_slow(n - 1) + fib_slow(n - 2)


def run_demo() -> int:
    ids_a = list(range(0, 2500))
    ids_b = list(range(1200, 3500))
    overlap = len(find_overlapping_ids(ids_a, ids_b))
    csv = join_csv_tokens([str(i) for i in range(400)])
    digits = count_digit_lines(["alpha", "item42", "beta99"] * 150)
    fib_val = fib_slow(22)
    return overlap + len(csv) + digits + fib_val


if __name__ == "__main__":
    print(f"DEMO_RESULT={run_demo()}")
