#include <algorithm>
#include <vector>

int binary_search_cpp(const std::vector<int>& items, int target) {
    int low = 0;
    int high = static_cast<int>(items.size()) - 1;
    while (low <= high) {
        int mid = (low + high) / 2;
        if (items[mid] == target) {
            return mid;
        }
        if (items[mid] < target) {
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }
    return -1;
}

void bubble_sort_cpp(std::vector<int>& arr) {
    int n = static_cast<int>(arr.size());
    for (int i = 0; i < n; ++i) {
        for (int j = 0; j < n - i - 1; ++j) {
            if (arr[j] > arr[j + 1]) {
                std::swap(arr[j], arr[j + 1]);
            }
        }
    }
}

int nested_matrix_sum_cpp(const std::vector<std::vector<int>>& matrix) {
    int total = 0;
    for (size_t i = 0; i < matrix.size(); ++i) {
        for (size_t j = 0; j < matrix[i].size(); ++j) {
            total += matrix[i][j];
        }
    }
    return total;
}

int naive_fib_cpp(int n) {
    if (n <= 1) {
        return n;
    }
    return naive_fib_cpp(n - 1) + naive_fib_cpp(n - 2);
}
