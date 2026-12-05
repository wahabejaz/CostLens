from functools import lru_cache


def linear_search(items: list[int], target: int) -> int:
    for idx, val in enumerate(items):
        if val == target:
            return idx
    return -1


def binary_search(items: list[int], target: int) -> int:
    low = 0
    high = len(items) - 1
    while low <= high:
        mid = (low + high) // 2
        if items[mid] == target:
            return mid
        if items[mid] < target:
            low = mid + 1
        else:
            high = mid - 1
    return -1


def bubble_sort(arr: list[int]) -> list[int]:
    n = len(arr)
    for i in range(n):
        for j in range(0, n - i - 1):
            if arr[j] > arr[j + 1]:
                arr[j], arr[j + 1] = arr[j + 1], arr[j]
    return arr


def merge_sort(arr: list[int]) -> list[int]:
    if len(arr) <= 1:
        return arr
    mid = len(arr) // 2
    left = merge_sort(arr[:mid])
    right = merge_sort(arr[mid:])
    return _merge(left, right)


def _merge(left: list[int], right: list[int]) -> list[int]:
    result: list[int] = []
    i = j = 0
    while i < len(left) and j < len(right):
        if left[i] <= right[j]:
            result.append(left[i])
            i += 1
        else:
            result.append(right[j])
            j += 1
    result.extend(left[i:])
    result.extend(right[j:])
    return result


def nested_matrix_sum(matrix: list[list[int]]) -> int:
    total = 0
    for row in matrix:
        for val in row:
            total += val
    return total


def naive_fib(n: int) -> int:
    if n <= 1:
        return n
    return naive_fib(n - 1) + naive_fib(n - 2)


@lru_cache(maxsize=None)
def memoized_fib(n: int) -> int:
    if n <= 1:
        return n
    return memoized_fib(n - 1) + memoized_fib(n - 2)
