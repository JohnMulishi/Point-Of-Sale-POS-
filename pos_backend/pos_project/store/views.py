# ============================================================
# views.py — This is where the actual logic lives.
# Each ViewSet handles one type of data (Products, Sales, etc.)
# and responds to API requests from the frontend.
# ============================================================

from django.shortcuts import render
from django.db import transaction
from django.db.models import Sum, Count
from django.utils import timezone
from datetime import timedelta
from decimal import Decimal
import logging
import requests
import re


from rest_framework import viewsets, status
from rest_framework.decorators import action
from rest_framework.response import Response
from rest_framework.permissions import IsAuthenticated
from django.conf import settings

from .models import User, Customer, Product, Sale, SaleItem, InventoryLog
from .serializers import (
    UserSerializer, CustomerSerializer, ProductSerializer,
    SaleSerializer, CheckoutSerializer, InventoryLogSerializer,
)
from .permissions import IsAdmin, IsManagerOrAdmin, IsAnyStaff

logger = logging.getLogger(__name__)


def _paystack_post(endpoint, secret_key, payload):
    """
    Send Paystack API requests with required headers and JSON body.
    Explicitly disable proxy inheritance to avoid Cloudflare proxy bans.
    """
    url = f"https://api.paystack.co/{endpoint.lstrip('/')}"
    headers = {
        'Authorization': f'Bearer {secret_key}',
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
        'Accept': 'application/json',
    }

    try:
        with requests.Session() as session:
            # Prevent proxy settings from environment variables.
            session.trust_env = False
            response = session.post(
                url,
                json=payload,
                headers=headers,
                timeout=20,
                proxies={"http": None, "https": None},
            )
    except requests.RequestException as exc:
        logger.exception("Paystack request failed for %s: %s", endpoint, exc)
        return None, {
            'ok': False,
            'status_code': 502,
            'error': 'Could not reach Paystack',
        }

    # Always log full response details for troubleshooting.
    logger.warning(
        "Paystack response endpoint=%s status_code=%s response_text=%s",
        endpoint,
        response.status_code,
        response.text,
    )

    try:
        payload_json = response.json()
    except ValueError:
        payload_json = None

    if response.status_code >= 400:
        message = None
        if isinstance(payload_json, dict):
            message = payload_json.get('message')
        return response, {
            'ok': False,
            'status_code': 502,
            'error': message or f'Paystack HTTP error: {response.status_code}',
        }

    if not isinstance(payload_json, dict):
        return response, {
            'ok': False,
            'status_code': 502,
            'error': 'Invalid response from Paystack',
        }

    if payload_json.get('status') is False:
        return response, {
            'ok': False,
            'status_code': 400,
            'error': payload_json.get('message') or 'Paystack request was rejected',
        }

    return response, {'ok': True, 'payload': payload_json}


def _paystack_get(endpoint, secret_key):
    """
    Send Paystack GET requests with required headers.
    """
    url = f"https://api.paystack.co/{endpoint.lstrip('/')}"
    headers = {
        'Authorization': f'Bearer {secret_key}',
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
        'Accept': 'application/json',
    }

    try:
        with requests.Session() as session:
            session.trust_env = False
            response = session.get(
                url,
                headers=headers,
                timeout=20,
                proxies={"http": None, "https": None},
            )
    except requests.RequestException as exc:
        logger.exception("Paystack GET failed for %s: %s", endpoint, exc)
        return None, {
            'ok': False,
            'status_code': 502,
            'error': 'Could not reach Paystack',
        }

    logger.warning(
        "Paystack response endpoint=%s status_code=%s response_text=%s",
        endpoint,
        response.status_code,
        response.text,
    )

    try:
        payload_json = response.json()
    except ValueError:
        payload_json = None

    if response.status_code >= 400:
        message = None
        if isinstance(payload_json, dict):
            message = payload_json.get('message')
        return response, {
            'ok': False,
            'status_code': 502,
            'error': message or f'Paystack HTTP error: {response.status_code}',
        }

    if not isinstance(payload_json, dict):
        return response, {
            'ok': False,
            'status_code': 502,
            'error': 'Invalid response from Paystack',
        }

    if payload_json.get('status') is False:
        return response, {
            'ok': False,
            'status_code': 400,
            'error': payload_json.get('message') or 'Paystack request was rejected',
        }

    return response, {'ok': True, 'payload': payload_json}


# ── USERS ────────────────────────────────────────────────────
# Only admins can create or manage user accounts.

class UserViewSet(viewsets.ModelViewSet):
    queryset   = User.objects.all()
    serializer_class = UserSerializer
    permission_classes = [IsAdmin]

    @action(detail=False, methods=['get'], permission_classes=[IsAuthenticated])
    def me(self, request):
        """GET /users/me/ — Returns the currently logged-in user's info."""
        serializer = UserSerializer(request.user)
        return Response(serializer.data)


# ── CUSTOMERS ────────────────────────────────────────────────
# Any staff can look up or add customers.

class CustomerViewSet(viewsets.ModelViewSet):
    queryset   = Customer.objects.all().order_by('name')
    serializer_class = CustomerSerializer
    permission_classes = [IsAnyStaff]

    def get_queryset(self):
        """Allow searching by name or phone: GET /customers/?search=john"""
        qs     = super().get_queryset()
        search = self.request.query_params.get('search')
        if search:
            qs = qs.filter(name__icontains=search) | qs.filter(phone__icontains=search)
        return qs


# ── PRODUCTS ─────────────────────────────────────────────────
# Any staff can view products. Only admins/managers can edit them.

class ProductViewSet(viewsets.ModelViewSet):
    queryset   = Product.objects.all().order_by('name')
    serializer_class = ProductSerializer

    def get_permissions(self):
        # Read (list/retrieve/search) = any staff
        # Write (create/update/delete) = manager or admin
        if self.action in ['list', 'retrieve', 'search', 'low_stock']:
            return [IsAnyStaff()]
        return [IsManagerOrAdmin()]

    @action(detail=False, methods=['get'])
    def search(self, request):
        """
        GET /products/search/?q=apple
        GET /products/search/?barcode=123456
        Search products by name or barcode — used when cashier scans an item.
        """
        q       = request.query_params.get('q')
        barcode = request.query_params.get('barcode')
        qs      = Product.objects.all()

        if barcode:
            qs = qs.filter(barcode=barcode)
        elif q:
            qs = qs.filter(name__icontains=q)
        else:
            return Response({'error': 'Provide ?q= or ?barcode='}, status=400)

        serializer = ProductSerializer(qs, many=True)
        return Response(serializer.data)

    @action(detail=False, methods=['get'])
    def low_stock(self, request):
        """
        GET /products/low_stock/
        Returns all products where stock is at or below the alert level.
        """
        low = [p for p in Product.objects.all() if p.is_low_stock]
        serializer = ProductSerializer(low, many=True)
        return Response(serializer.data)


# ── SALES ────────────────────────────────────────────────────
# The most important part: processing a sale at the checkout.

class SaleViewSet(viewsets.ReadOnlyModelViewSet):
    """
    Sales are read-only here. To CREATE a sale, use the
    /checkout/ endpoint below (CheckoutViewSet).
    """
    queryset   = Sale.objects.all().order_by('-created_at')
    serializer_class = SaleSerializer
    permission_classes = [IsAnyStaff]

    def get_queryset(self):
        qs = super().get_queryset()
        # Cashiers can only see their own sales
        if self.request.user.role == 'cashier':
            qs = qs.filter(cashier=self.request.user)
        return qs


class CheckoutViewSet(viewsets.ViewSet):
    """
    POST /checkout/
    This is the main checkout action. It:
      1. Validates stock availability
      2. Creates the Sale and SaleItem records
      3. Deducts stock from each product
      4. Logs the inventory change
      5. Returns a receipt-style response
    """
    permission_classes = [IsAnyStaff]

    def create(self, request):
        serializer = CheckoutSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

        data = serializer.validated_data

        # --- Step 1: Load products and check stock ---
        product_map = {}  # Stores {product_id: product_object}
        for item in data['items']:
            try:
                product = Product.objects.get(pk=item['product_id'])
            except Product.DoesNotExist:
                return Response(
                    {'error': f"Product ID {item['product_id']} not found"},
                    status=status.HTTP_400_BAD_REQUEST
                )
            if product.stock_qty < item['quantity']:
                return Response(
                    {'error': f"Not enough stock for '{product.name}'. "
                              f"Available: {product.stock_qty}"},
                    status=status.HTTP_400_BAD_REQUEST
                )
            product_map[item['product_id']] = product

        # --- Step 2: Calculate the total ---
        subtotal = sum(
            product_map[item['product_id']].price * item['quantity']
            for item in data['items']
        )
        grand_total = subtotal - data['discount'] + data['tax']

        # Validate that the customer paid enough
        if data['amount_paid'] < grand_total:
            return Response(
                {'error': 'Amount paid is less than the total.'},
                status=status.HTTP_400_BAD_REQUEST
            )

        # --- Step 3: Save everything inside a transaction ---
        # A "transaction" means: if anything fails halfway, nothing is saved.
        # This prevents corrupted data (e.g. sale saved but stock not reduced).
        with transaction.atomic():

            # Create the main Sale record
            sale = Sale.objects.create(
                cashier        = request.user,
                customer_id    = data.get('customer_id'),
                total_amount   = subtotal,
                discount       = data['discount'],
                tax            = data['tax'],
                payment_method = data['payment_method'],
                amount_paid    = data['amount_paid'],
                change_given   = data['amount_paid'] - grand_total,
            )

            # Create one SaleItem per product, and reduce stock
            for item in data['items']:
                product = product_map[item['product_id']]

                # Save the line item
                SaleItem.objects.create(
                    sale       = sale,
                    product    = product,
                    quantity   = item['quantity'],
                    unit_price = product.price,
                )

                # Reduce stock
                product.stock_qty -= item['quantity']
                product.save()

                # Write an inventory log entry
                InventoryLog.objects.create(
                    product = product,
                    change  = -item['quantity'],   # Negative = stock went down
                    reason  = 'sale',
                    note    = f"Sale #{sale.id}",
                    done_by = request.user,
                )

            # Add loyalty points to customer if one was provided
            if sale.customer:
                pts = int(grand_total)  # 1 point per dollar/unit spent
                sale.customer.loyalty_pts += pts
                sale.customer.save()

        # --- Step 4: Return the receipt data ---
        return Response(SaleSerializer(sale).data, status=status.HTTP_201_CREATED)


# ── INVENTORY ────────────────────────────────────────────────
# Managers/admins can view logs and manually adjust stock.

class InventoryViewSet(viewsets.ReadOnlyModelViewSet):
    queryset   = InventoryLog.objects.all().order_by('-timestamp')
    serializer_class = InventoryLogSerializer
    permission_classes = [IsManagerOrAdmin]

    @action(detail=False, methods=['post'])
    def adjust(self, request):
        """
        POST /inventory/adjust/
        Body: { "product_id": 5, "change": 20, "reason": "restock", "note": "..." }
        Manually update stock — e.g. after a delivery or to fix an error.
        """
        product_id = request.data.get('product_id')
        change     = request.data.get('change')
        reason     = request.data.get('reason', 'adjustment')
        note       = request.data.get('note', '')

        if not product_id or change is None:
            return Response({'error': 'product_id and change are required'}, status=400)

        try:
            product = Product.objects.get(pk=product_id)
        except Product.DoesNotExist:
            return Response({'error': 'Product not found'}, status=404)

        # Update the stock level
        product.stock_qty += int(change)
        if product.stock_qty < 0:
            return Response({'error': 'Stock cannot go below zero'}, status=400)
        product.save()

        # Record the adjustment
        log = InventoryLog.objects.create(
            product = product,
            change  = int(change),
            reason  = reason,
            note    = note,
            done_by = request.user,
        )

        return Response(InventoryLogSerializer(log).data, status=status.HTTP_201_CREATED)


# ── REPORTS ──────────────────────────────────────────────────
# Provides sales summaries for managers and admins.

class ReportViewSet(viewsets.ViewSet):
    permission_classes = [IsManagerOrAdmin]

    @action(detail=False, methods=['get'])
    def daily(self, request):
        """
        GET /reports/daily/?date=2024-01-15
        Returns a sales summary for a specific day.
        Defaults to today if no date is provided.
        """
        date_str = request.query_params.get('date')
        if date_str:
            from datetime import datetime
            date = datetime.strptime(date_str, '%Y-%m-%d').date()
        else:
            date = timezone.now().date()

        sales = Sale.objects.filter(created_at__date=date)

        summary = sales.aggregate(
            total_revenue = Sum('total_amount'),
            total_tax     = Sum('tax'),
            total_discount= Sum('discount'),
            sale_count    = Count('id'),
        )

        return Response({
            'date'          : str(date),
            'sale_count'    : summary['sale_count'] or 0,
            'total_revenue' : summary['total_revenue'] or 0,
            'total_tax'     : summary['total_tax'] or 0,
            'total_discount': summary['total_discount'] or 0,
        })

    @action(detail=False, methods=['get'])
    def top_products(self, request):
        """
        GET /reports/top_products/
        Shows the top 10 best-selling products by quantity.
        """
        top = (
            SaleItem.objects
            .values('product__id', 'product__name')
            .annotate(total_sold=Sum('quantity'))
            .order_by('-total_sold')[:10]
        )
        return Response(list(top))

    @action(detail=False, methods=['get'])
    def cashier_performance(self, request):
        """
        GET /reports/cashier_performance/
        Shows total sales per cashier for the last 30 days.
        """
        since = timezone.now() - timedelta(days=30)
        data = (
            Sale.objects
            .filter(created_at__gte=since)
            .values('cashier__username')
            .annotate(
                total_sales   = Count('id'),
                total_revenue = Sum('total_amount'),
            )
            .order_by('-total_revenue')
        )
        return Response(list(data))


class VerifyPaymentViewSet(viewsets.ViewSet):
    """
    POST /verify-payment/
    Body: { "reference": "...", "expected_amount": "123.45" }
    Verifies a Paystack transaction with the backend secret key.
    """
    permission_classes = [IsAnyStaff]
    _pending_statuses = {'ongoing', 'pending', 'processing', 'queued'}

    def _verify_reference(self, reference, expected_amount):
        if not reference:
            return {'verified': False, 'error': 'reference is required'}, 400

        try:
            expected_pesewas = int((Decimal(str(expected_amount or "0")) * 100).quantize(Decimal('1')))
        except Exception:
            return {'verified': False, 'error': 'expected_amount is invalid'}, 400

        secret_key = (settings.PAYSTACK_SECRET_KEY or '').strip()
        if not secret_key:
            return {'verified': False, 'error': 'Paystack secret key is not configured'}, 500
        _, result = _paystack_get(f'transaction/verify/{reference}', secret_key)
        if not result.get('ok'):
            return {'verified': False, 'error': result.get('error')}, result.get('status_code', 502)

        payload = result['payload']

        data = payload.get('data') or {}
        tx_status = str(data.get('status') or '').lower()
        currency_ok = data.get('currency') == 'GHS'
        amount_ok = int(data.get('amount') or 0) >= expected_pesewas
        verified = payload.get('status') is True and tx_status == 'success' and currency_ok and amount_ok

        if verified:
            return {
                'verified': True,
                'reference': data.get('reference'),
                'amount': data.get('amount'),
                'currency': data.get('currency'),
            }, 200

        # Mobile money verifications can remain "ongoing" for a while.
        # Return 202 so polling can continue without noisy 400 logs.
        if tx_status in self._pending_statuses:
            return {
                'verified': False,
                'pending': True,
                'status': tx_status,
                'reference': data.get('reference'),
                'message': data.get('gateway_response') or data.get('message') or 'Payment authorization in progress',
            }, 202

        if not currency_ok:
            return {'verified': False, 'error': 'Payment currency mismatch'}, 400
        if not amount_ok:
            return {'verified': False, 'error': 'Payment amount is less than expected'}, 400
        return {'verified': False, 'error': 'Payment not confirmed'}, 400

    def list(self, request):
        """
        GET /verify-payment/?reference=...&expected_amount=123.45
        """
        reference = request.query_params.get('reference')
        expected_amount = request.query_params.get('expected_amount')
        payload, status_code = self._verify_reference(reference, expected_amount)
        return Response(payload, status=status_code)

    def create(self, request):
        reference = request.data.get('reference')
        expected_amount = request.data.get('expected_amount')
        payload, status_code = self._verify_reference(reference, expected_amount)
        return Response(payload, status=status_code)


class InitializePaymentViewSet(viewsets.ViewSet):
    """
    POST /initialize-payment/
    Body: { "phone": "233XXXXXXXXX", "amount": "123.45", "provider": "mtn|vod|airtel" }
    """
    permission_classes = [IsAnyStaff]

    @staticmethod
    def _normalize_phone(raw_phone):
        digits = ''.join(ch for ch in str(raw_phone or '') if ch.isdigit())
        if digits.startswith('233') and len(digits) == 12:
            return digits
        if digits.startswith('0') and len(digits) == 10:
            return f"233{digits[1:]}"
        return digits

    @staticmethod
    def _detect_provider(phone233):
        local_prefix = phone233[3:5] if len(phone233) >= 5 else ''
        if local_prefix in {'24', '54', '55', '59'}:
            return 'mtn'
        if local_prefix in {'20', '50'}:
            return 'vod'
        if local_prefix in {'27', '57', '26'}:
            return 'airtel'
        return None

    @staticmethod
    def _resolve_email(raw_email, phone233):
        email = str(raw_email or '').strip().lower()
        # Fallback to a valid RFC-like format Paystack accepts.
        fallback_email = f"{phone233}@lumenpos.com"
        if not email:
            return fallback_email
        if re.fullmatch(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
            return email
        return fallback_email

    def create(self, request):
        try:
            incoming = request.data if isinstance(request.data, dict) else {}
            logger.info("Initialize payment request: %s", {
                'phone': incoming.get('phone'),
                'amount': incoming.get('amount'),
                'provider': incoming.get('provider'),
            })

            required_fields = ['phone', 'amount', 'provider']
            missing = [field for field in required_fields if not str(incoming.get(field) or '').strip()]
            if missing:
                return Response({'error': f"Missing required field(s): {', '.join(missing)}"}, status=400)

            phone = self._normalize_phone(incoming.get('phone'))
            amount = incoming.get('amount')
            provider_raw = str(incoming.get('provider') or '').strip().lower()
            email = self._resolve_email(incoming.get('email'), phone)

            if len(phone) != 12 or not phone.startswith('233') or not phone.isdigit():
                return Response({'error': 'phone must be in 233XXXXXXXXX format'}, status=400)

            detected_provider = self._detect_provider(phone)
            provider_map = {
                'mtn': 'mtn',
                'vod': 'vod',
                'vodafone': 'vod',
                'airtel': 'airtel',
                'airteltigo': 'airtel',
                'tgo': 'airtel',
                'atl': 'airtel',
            }
            provider = provider_map.get(provider_raw)
            if not provider:
                return Response({'error': 'provider must be one of: mtn, vod, airtel'}, status=400)
            if detected_provider and provider != detected_provider:
                return Response({'error': 'Selected provider does not match phone number prefix.'}, status=400)

            try:
                amount_pesewas = int((Decimal(str(amount or "0")) * 100).quantize(Decimal('1')))
            except Exception:
                return Response({'error': 'amount is invalid'}, status=400)
            if amount_pesewas <= 0:
                return Response({'error': 'amount must be greater than zero'}, status=400)

            secret_key = (settings.PAYSTACK_SECRET_KEY or '').strip()
            if not secret_key:
                return Response({'error': 'Paystack secret key is not configured'}, status=500)
            payload = {
                'amount': amount_pesewas,
                'currency': 'GHS',
                'email': email,
                'mobile_money': {
                    'phone': phone,
                    'provider': provider,
                },
                'channels': ['mobile_money'],
            }
            # Mobile money phone prompts are initiated via /charge.
            _, result = _paystack_post('charge', secret_key, payload)
            if not result.get('ok'):
                return Response({'error': result.get('error')}, status=result.get('status_code', 502))
            paystack_payload = result['payload']

            if not isinstance(paystack_payload, dict):
                return Response({'error': 'Invalid response from Paystack'}, status=502)
            if paystack_payload.get('status') is not True:
                logger.warning("Paystack initialize rejected payload: %s", paystack_payload)
                return Response({'error': paystack_payload.get('message') or 'Paystack initialization failed'}, status=400)

            data = paystack_payload.get('data')
            if not isinstance(data, dict):
                logger.warning("Paystack initialize missing data object: %s", paystack_payload)
                return Response({'error': 'Paystack returned an incomplete response'}, status=502)

            reference = data.get('reference')
            if not reference:
                logger.warning("Paystack charge missing reference: %s", paystack_payload)
                return Response({'error': 'Paystack did not return a payment reference'}, status=502)

            return Response({
                'status': True,
                'message': paystack_payload.get('message') or 'Payment initialized',
                'reference': reference,
                'authorization_url': data.get('authorization_url'),
                'access_code': data.get('access_code'),
                'paystack_status': data.get('status'),
                'requires_otp': data.get('status') == 'send_otp',
                'display_text': data.get('display_text'),
                'provider': provider,
                'phone': phone,
            })
        except Exception:
            logger.exception("Unhandled initialize payment error")
            return Response({'error': 'Unable to initialize payment at this time'}, status=500)


class SubmitPaymentOtpViewSet(viewsets.ViewSet):
    """
    POST /submit-payment-otp/
    Body: { "reference": "...", "otp": "123456" }
    """
    permission_classes = [IsAnyStaff]

    def create(self, request):
        reference = str(request.data.get('reference') or '').strip()
        otp = str(request.data.get('otp') or '').strip()
        if not reference:
            return Response({'error': 'reference is required'}, status=400)
        if not otp:
            return Response({'error': 'otp is required'}, status=400)

        secret_key = (settings.PAYSTACK_SECRET_KEY or '').strip()
        if not secret_key:
            return Response({'error': 'Paystack secret key is not configured'}, status=500)

        payload = {'reference': reference, 'otp': otp}
        _, result = _paystack_post('charge/submit_otp', secret_key, payload)
        if not result.get('ok'):
            return Response({'error': result.get('error')}, status=result.get('status_code', 502))

        paystack_payload = result.get('payload')
        if not isinstance(paystack_payload, dict):
            return Response({'error': 'Invalid response from Paystack'}, status=502)

        if paystack_payload.get('status') is not True:
            return Response({'error': paystack_payload.get('message') or 'OTP submission failed'}, status=400)

        data = paystack_payload.get('data') or {}
        return Response({
            'status': True,
            'message': paystack_payload.get('message') or 'OTP accepted',
            'reference': data.get('reference') or reference,
            'paystack_status': data.get('status'),
            'requires_otp': data.get('status') == 'send_otp',
            'requires_phone': data.get('status') == 'send_phone',
            'requires_pin': data.get('status') == 'send_pin',
            'display_text': data.get('display_text'),
        })


class SubmitPaymentAuthViewSet(viewsets.ViewSet):
    """
    POST /submit-payment-auth/
    Body: { "reference": "...", "auth_type": "otp|phone|pin", "value": "..." }
    """
    permission_classes = [IsAnyStaff]

    _auth_endpoint_map = {
        'otp': ('charge/submit_otp', 'otp'),
        'phone': ('charge/submit_phone', 'phone'),
        'pin': ('charge/submit_pin', 'pin'),
    }

    def create(self, request):
        reference = str(request.data.get('reference') or '').strip()
        auth_type = str(request.data.get('auth_type') or '').strip().lower()
        value = str(request.data.get('value') or '').strip()
        if not reference:
            return Response({'error': 'reference is required'}, status=400)
        if auth_type not in self._auth_endpoint_map:
            return Response({'error': 'auth_type must be one of: otp, phone, pin'}, status=400)
        if not value:
            return Response({'error': 'value is required'}, status=400)

        endpoint, value_key = self._auth_endpoint_map[auth_type]
        secret_key = (settings.PAYSTACK_SECRET_KEY or '').strip()
        if not secret_key:
            return Response({'error': 'Paystack secret key is not configured'}, status=500)

        payload = {'reference': reference, value_key: value}
        _, result = _paystack_post(endpoint, secret_key, payload)
        if not result.get('ok'):
            return Response({'error': result.get('error')}, status=result.get('status_code', 502))

        paystack_payload = result.get('payload')
        if not isinstance(paystack_payload, dict):
            return Response({'error': 'Invalid response from Paystack'}, status=502)

        if paystack_payload.get('status') is not True:
            return Response({'error': paystack_payload.get('message') or 'Authorization step failed'}, status=400)

        data = paystack_payload.get('data') or {}
        return Response({
            'status': True,
            'message': paystack_payload.get('message') or 'Authorization step submitted',
            'reference': data.get('reference') or reference,
            'paystack_status': data.get('status'),
            'requires_otp': data.get('status') == 'send_otp',
            'requires_phone': data.get('status') == 'send_phone',
            'requires_pin': data.get('status') == 'send_pin',
            'display_text': data.get('display_text'),
        })
