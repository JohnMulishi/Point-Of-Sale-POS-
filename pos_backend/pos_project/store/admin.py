# ============================================================
# admin.py — Registers models so they appear in Django Admin.
# Visit /admin/ in your browser to manage data visually.
# ============================================================

from django.contrib import admin
from django.contrib.auth.admin import UserAdmin as BaseUserAdmin
from .models import User, Customer, Product, Sale, SaleItem, InventoryLog


# Custom User admin — shows the role column
@admin.register(User)
class UserAdmin(BaseUserAdmin):
    list_display  = ['username', 'email', 'role', 'is_active']
    list_filter   = ['role']
    fieldsets     = BaseUserAdmin.fieldsets + (
        ('Role', {'fields': ('role',)}),
    )


@admin.register(Customer)
class CustomerAdmin(admin.ModelAdmin):
    list_display  = ['name', 'phone', 'email', 'loyalty_pts']
    search_fields = ['name', 'phone', 'email']


@admin.register(Product)
class ProductAdmin(admin.ModelAdmin):
    list_display  = ['name', 'category', 'price', 'stock_qty', 'barcode', 'is_low_stock']
    list_filter   = ['category']
    search_fields = ['name', 'barcode']


class SaleItemInline(admin.TabularInline):
    """Shows sale items inside the Sale detail page."""
    model  = SaleItem
    extra  = 0    # Don't show empty extra rows


@admin.register(Sale)
class SaleAdmin(admin.ModelAdmin):
    list_display = ['id', 'cashier', 'customer', 'grand_total', 'payment_method', 'created_at']
    list_filter  = ['payment_method', 'created_at']
    inlines      = [SaleItemInline]   # Shows items inside each sale


@admin.register(InventoryLog)
class InventoryLogAdmin(admin.ModelAdmin):
    list_display = ['product', 'change', 'reason', 'done_by', 'timestamp']
    list_filter  = ['reason']
