#include <cassert>
#include "analytics.hpp"

int main() {
    assert(count_common_values({1, 2, 3}, {2, 3, 4}) == 2);
    auto sq = generate_squares(4);
    assert(sq.size() == 4 && sq[3] == 9);
    return 0;
}
