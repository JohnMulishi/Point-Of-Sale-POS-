# ============================================================
# urls.py (store app) — Defines the URL routes for this app.
# A "router" automatically creates all standard CRUD endpoints.
# ============================================================

from django.urls import path, include
from rest_framework.routers import DefaultRouter
from . import views

# The router auto-generates these URLs for each ViewSet:
#   GET    /products/          → list all products
#   POST   /products/          → create a product
#   GET    /products/<id>/     → get one product
#   PUT    /products/<id>/     → update a product
#   DELETE /products/<id>/     → delete a product

router = DefaultRouter()
router.register('users',     views.UserViewSet)
router.register('customers', views.CustomerViewSet)
router.register('products',  views.ProductViewSet)
router.register('sales',     views.SaleViewSet)
router.register('checkout',  views.CheckoutViewSet, basename='checkout')
router.register('initialize-payment', views.InitializePaymentViewSet, basename='initialize-payment')
router.register('submit-payment-otp', views.SubmitPaymentOtpViewSet, basename='submit-payment-otp')
router.register('submit-payment-auth', views.SubmitPaymentAuthViewSet, basename='submit-payment-auth')
router.register('verify-payment', views.VerifyPaymentViewSet, basename='verify-payment')
router.register('inventory', views.InventoryViewSet)
router.register('reports',   views.ReportViewSet,   basename='reports')

urlpatterns = [
    path('', include(router.urls)),
]
