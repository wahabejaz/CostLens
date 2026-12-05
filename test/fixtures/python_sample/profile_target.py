import sys
from algorithms import linear_search, nested_matrix_sum


def allocate_and_sum(size: int) -> int:
    data = [i * 2 for i in range(size)]
    return sum(data)


def fast_helper() -> int:
    return linear_search([1, 2, 3, 4, 5], 4)


def run_workload(matrix_dim: int = 80) -> int:
    matrix = [[(i + j) % 17 for j in range(matrix_dim)] for i in range(matrix_dim)]
    total = 0
    for _ in range(5):
        total += nested_matrix_sum(matrix)
    total += allocate_and_sum(5000)
    total += fast_helper()
    return total


if __name__ == "__main__":
    dim = 80
    if len(sys.argv) >= 3 and sys.argv[1] == "--size":
        dim = int(sys.argv[2])
    print(f"RESULT={run_workload(dim)}")
