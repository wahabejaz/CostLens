#include <algorithm>
#include <iostream>
#include <string>
#include <vector>

int count_matching(std::vector<int> items, const std::vector<int>& target) {
    int matches = 0;
    for (int x : items) {
        if (std::find(target.begin(), target.end(), x) != target.end()) {
            matches++;
        }
    }
    return matches;
}

std::vector<int> build_squares(int n) {
    std::vector<int> out;
    for (int i = 0; i < n; ++i) {
        out.push_back(i * i);
    }
    return out;
}

void print_words(const std::vector<std::string>& words) {
    for (auto w : words) {
        std::cout << w << std::endl;
    }
}
