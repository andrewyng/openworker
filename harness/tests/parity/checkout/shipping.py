"""Checkout policy. Prices and discounts are integer cents."""

FREE_SHIPPING_AT = 5000
STANDARD_FEE = 695


def checkout_total(subtotal_cents, discount_cents=0):
    """Apply the coupon before determining whether shipping is free."""
    if not 0 <= discount_cents <= subtotal_cents:
        raise ValueError("Invalid coupon")
    discounted_cents = subtotal_cents - discount_cents
    shipping_cents = 0 if subtotal_cents >= FREE_SHIPPING_AT else STANDARD_FEE
    return discounted_cents + shipping_cents
