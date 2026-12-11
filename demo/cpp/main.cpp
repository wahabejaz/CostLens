#include "analytics.hpp"

int main() {
    std::vector<int> a{1, 2, 3, 4, 5};
    std::vector<int> b{3, 4, 5, 6};
    auto sq = generate_squares(6);
    log_labels({"costlens", "cpp-demo"});
    return count_common_values(a, b) + sq[2] == 7 ? 0 : 1;
}
