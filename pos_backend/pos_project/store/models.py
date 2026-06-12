# ============================================================
# models.py — This file defines the database tables.
# Each class = one table in the database.
# Django will automatically create these tables for you.
# ============================================================

from django.db import models
from django.contrib.auth.models import AbstractUser


# ── USER (replaces Django's default user table) ──────────────
# We extend the default user so we can add a "role" field.
# Roles: admin, manager, cashier — each sees different things.

class User(AbstractUser):
    ROLE_CHOICES = [
        ('admin',    'Admin'),      # Full access
        ('manager',  'Manager'),    # Can view reports
        ('cashier',  'Cashier'),    # Can process sales only
    ]
    role = models.CharField(max_length=20, choices=ROLE_CHOICES, default='cashier')

    def __str__(self):
        return f"{self.username} ({self.role})"


# ── CUSTOMER ──────────────────────────────────────────────────
# Stores information about customers who shop at the store.

class Customer(models.Model):
    name        = models.CharField(max_length=100)
    phone       = models.CharField(max_length=20, blank=True)
    email       = models.EmailField(blank=True)
    address     = models.TextField(blank=True)
    loyalty_pts = models.PositiveIntegerField(default=0)   # Reward points
    created_at  = models.DateTimeField(auto_now_add=True)  # Set once on creation

    def __str__(self):
        return self.name


# ── PRODUCT ───────────────────────────────────────────────────
# Everything the store sells lives here.
# Stock quantity is tracked here for inventory control.

class Product(models.Model):
    name          = models.CharField(max_length=200)
    category      = models.CharField(max_length=100, blank=True)
    price         = models.DecimalField(max_digits=10, decimal_places=2)  # e.g. 9.99
    stock_qty     = models.PositiveIntegerField(default=0)   # How many are in stock
    barcode       = models.CharField(max_length=100, unique=True, blank=True, null=True)
    low_stock_lvl = models.PositiveIntegerField(default=5)   # Alert when below this
    supplier      = models.CharField(max_length=200, blank=True)
    created_at    = models.DateTimeField(auto_now_add=True)
    updated_at    = models.DateTimeField(auto_now=True)      # Updates every time you save

    @property
    def is_low_stock(self):
        # Returns True if stock is running low — used for alerts
        return self.stock_qty <= self.low_stock_lvl

    def __str__(self):
        return f"{self.name} (${self.price})"


# ── SALE ──────────────────────────────────────────────────────
# One sale = one visit to the checkout.
# Linked to the cashier who processed it and the customer (optional).

class Sale(models.Model):
    PAYMENT_CHOICES = [
        ('cash',   'Cash'),
        ('mobile', 'Mobile Money'),
        ('card',   'Card'),
    ]

    cashier        = models.ForeignKey(User, on_delete=models.SET_NULL, null=True,
                                       related_name='sales')   # Who processed the sale
    customer       = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True,
                                       blank=True, related_name='purchases')  # Optional
    total_amount   = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    discount       = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    tax            = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    payment_method = models.CharField(max_length=20, choices=PAYMENT_CHOICES)
    amount_paid    = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    change_given   = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    created_at     = models.DateTimeField(auto_now_add=True)

    @property
    def grand_total(self):
        # Final amount = subtotal - discount + tax
        return self.total_amount - self.discount + self.tax

    def __str__(self):
        return f"Sale #{self.id} — ${self.grand_total} on {self.created_at.date()}"


# ── SALE ITEM ─────────────────────────────────────────────────
# Each product inside a sale is stored here as a separate row.
# Example: 1 sale can have 5 sale items (5 different products).

class SaleItem(models.Model):
    sale       = models.ForeignKey(Sale, on_delete=models.CASCADE, related_name='items')
    product    = models.ForeignKey(Product, on_delete=models.SET_NULL, null=True)
    quantity   = models.PositiveIntegerField()
    unit_price = models.DecimalField(max_digits=10, decimal_places=2)  # Price at time of sale

    @property
    def subtotal(self):
        # Price x quantity for this line item
        return self.unit_price * self.quantity

    def __str__(self):
        name = self.product.name if self.product else 'Deleted Product'
        return f"{self.quantity}x {name}"


# ── INVENTORY LOG ─────────────────────────────────────────────
# Every time stock changes (sale, restock, manual fix), we record it here.
# This gives you a full history of stock movements.

class InventoryLog(models.Model):
    REASON_CHOICES = [
        ('sale',       'Sold'),
        ('restock',    'Restocked'),
        ('adjustment', 'Manual Fix'),
        ('return',     'Customer Return'),
    ]

    product   = models.ForeignKey(Product, on_delete=models.CASCADE, related_name='logs')
    change    = models.IntegerField()         # Positive = added, Negative = removed
    reason    = models.CharField(max_length=20, choices=REASON_CHOICES)
    note      = models.TextField(blank=True)  # Optional extra info
    done_by   = models.ForeignKey(User, on_delete=models.SET_NULL, null=True)
    timestamp = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        direction = "+" if self.change > 0 else ""
        return f"{self.product.name}: {direction}{self.change} ({self.reason})"
