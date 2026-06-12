# ============================================================
# permissions.py — Controls who can access what.
# These classes are used in views to restrict access by role.
# ============================================================

from rest_framework.permissions import BasePermission


class IsAdmin(BasePermission):
    """Only users with the 'admin' role can access this."""
    def has_permission(self, request, view):
        return request.user.is_authenticated and request.user.role == 'admin'


class IsManagerOrAdmin(BasePermission):
    """Admins and managers can access this (e.g. reports)."""
    def has_permission(self, request, view):
        return (
            request.user.is_authenticated and
            request.user.role in ['admin', 'manager']
        )


class IsAnyStaff(BasePermission):
    """Any logged-in staff member can access this (e.g. make a sale)."""
    def has_permission(self, request, view):
        return (
            request.user.is_authenticated and
            request.user.role in ['admin', 'manager', 'cashier']
        )
