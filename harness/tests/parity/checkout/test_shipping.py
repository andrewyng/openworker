import unittest

from shipping import checkout_total


class CheckoutTests(unittest.TestCase):
    def test_coupon_crosses_threshold(self):
        self.assertEqual(checkout_total(5400, 600), 5495)

    def test_exact_threshold_after_coupon(self):
        self.assertEqual(checkout_total(5400, 400), 5000)

    def test_no_coupon(self):
        self.assertEqual(checkout_total(4999), 5694)
        self.assertEqual(checkout_total(5000), 5000)

    def test_invalid_coupon(self):
        with self.assertRaises(ValueError):
            checkout_total(4200, 4300)
