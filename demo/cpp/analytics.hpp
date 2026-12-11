#pragma once

#include <algorithm>
#include <iostream>
#include <string>
#include <vector>

inline int count_common_values(std::vector<int> lhs, const std::vector<int>& rhs) {
    int matches = 0;
    for (int value : lhs) {
        if (std::find(rhs.begin(), rhs.end(), value) != rhs.end()) {
            ++matches;
        }
    }
    return matches;
}

inline std::vector<int> generate_squares(int n) {
    std::vector<int> values;
    for (int i = 0; i < n; ++i) {
        values.push_back(i * i);
    }
    return values;
}

inline void log_labels(const std::vector<std::string>& labels) {
    for (auto label : labels) {
        std::cout << label << std::endl;
    }
}
