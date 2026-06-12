# ============================================================
# serializers.py — Converts database objects to/from JSON.
# Think of serializers as a translator between your database
# and the API responses that the frontend will receive.
# ============================================================

from rest_framework import serializers
from .models import User, Customer, Product, Sale, SaleItem, InventoryLog


# ── USER ─────────────────────────────────────────────────────

class UserSerializer(serializers.ModelSerializer):
    class Meta:
        model  = User
        # Only expose safe fields — never expose the password hash
        fields = ['id', 'username', 'email', 'first_name', 'last_name', 'role']


# ── CUSTOMER ─────────────────────────────────────────────────

class CustomerSerializer(serializers.ModelSerializer):
    class Meta:
        model  = Customer
        fields = '__all__'  # Include every field


# ── PRODUCT ──────────────────────────────────────────────────

class ProductSerializer(serializers.ModelSerializer):
    # is_low_stock is a computed property — we add it as read-only here
    is_low_stock = serializers.BooleanField(read_only=True)

    class Meta:
        model  = Product
        fields = '__all__'


# ── SALE ITEM (used inside a sale) ───────────────────────────

class SaleItemSerializer(serializers.ModelSerializer):
    # Show the product name alongside the product ID
    product_name = serializers.CharField(source='product.name', read_only=True)
    subtotal     = serializers.DecimalField(max_digits=10, decimal_places=2, read_only=True)

    class Meta:
        model  = SaleItem
        fields = ['id', 'product', 'product_name', 'quantity', 'unit_price', 'subtotal']


# ── SALE ─────────────────────────────────────────────────────
# Includes a nested list of sale items inside each sale.

class SaleSerializer(serializers.ModelSerializer):
    items       = SaleItemSerializer(many=True, read_only=True)  # Nested items
    grand_total = serializers.DecimalField(max_digits=10, decimal_places=2, read_only=True)
    cashier_name = serializers.CharField(source='cashier.username', read_only=True)

    class Meta:
        model  = Sale
        fields = '__all__'


# ── CHECKOUT (used when creating a new sale) ─────────────────
# This is a special serializer just for the "checkout" action.
# It accepts items as input, creates the sale, and updates stock.

class CheckoutItemSerializer(serializers.Serializer):
    product_id = serializers.IntegerField()
    quantity   = serializers.IntegerField(min_value=1)


class CheckoutSerializer(serializers.Serializer):
    items          = CheckoutItemSerializer(many=True)  # List of products being bought
    payment_method = serializers.ChoiceField(choices=['cash', 'mobile', 'card'])
    amount_paid    = serializers.DecimalField(max_digits=10, decimal_places=2)
    discount       = serializers.DecimalField(max_digits=10, decimal_places=2, default=0)
    tax            = serializers.DecimalField(max_digits=10, decimal_places=2, default=0)
    customer_id    = serializers.IntegerField(required=False, allow_null=True)


# ── INVENTORY LOG ─────────────────────────────────────────────

class InventoryLogSerializer(serializers.ModelSerializer):
    product_name = serializers.CharField(source='product.name', read_only=True)
    done_by_name = serializers.CharField(source='done_by.username', read_only=True)

    class Meta:
        model  = InventoryLog
        fields = '__all__'
