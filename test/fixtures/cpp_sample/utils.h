#pragma once
#include <string>
#include <vector>

namespace costlens_sample {
inline int sum_ref(const std::vector<int>& values) {
    int s = 0;
    for (int v : values) {
        s += v;
    }
    return s;
}
}
