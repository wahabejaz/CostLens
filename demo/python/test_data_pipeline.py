import unittest

from data_pipeline import count_digit_lines, fib_slow, find_overlapping_ids, join_csv_tokens


class DemoPipelineTests(unittest.TestCase):
    def test_overlap(self) -> None:
        self.assertEqual(find_overlapping_ids([1, 2, 3, 4], [2, 4, 6]), [2, 4])

    def test_join_csv(self) -> None:
        self.assertEqual(join_csv_tokens(["a", "b", "c"]), "a,b,c,")

    def test_count_digit_lines(self) -> None:
        self.assertEqual(count_digit_lines(["abc", "x1", "y22"]), 2)

    def test_fib_slow(self) -> None:
        self.assertEqual(fib_slow(10), 55)


if __name__ == "__main__":
    unittest.main()
