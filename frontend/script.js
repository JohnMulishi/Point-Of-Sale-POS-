/**
 * Lumen POS — connects to Django REST backend.
 *
 * Backend routes (prefix /api/):
 * - POST   /auth/login/           → { token }
 * - GET    /users/me/             → current user (any authenticated)
 * - CRUD   /users/                → admin only
 * - CRUD   /customers/           → staff; ?search= name/phone
 * - CRUD   /products/            → read staff; write manager/admin
 * - GET    /products/search/     → ?q= or ?barcode=
 * - GET    /products/low_stock/
 * - GET    /sales/                → read-only; cashier sees own
 * - POST   /checkout/            → create sale (CheckoutSerializer body)
 * - GET    /inventory/           → manager/admin
 * - POST   /inventory/adjust/    → stock adjustment
 * - GET    /reports/daily/       → ?date=YYYY-MM-DD
 * - GET    /reports/top_products/
 * - GET    /reports/cashier_performance/
 * - POST   /initialize-payment/  → initialize Paystack MoMo request
 * - GET    /verify-payment/      → verify Paystack reference
 *
 * Auth header: Authorization: Token <token>
 *
 * Cross-origin: enable CORS on Django or serve this UI from the same origin.
 */

// --- Config: backend API host
const API_BASE_URL = "http://127.0.0.1:8000";
const API_PREFIX = "/api";

const STORAGE_TOKEN = "pos_auth_token";
const STORAGE_ROLE = "pos_user_role";

/** @type {{ token: string|null, user: object|null, cart: Array<{productId:number,name:string,price:string,qty:number,stock:number}>, productsView: 'all'|'low' }} */
const state = {
  token: null,
  user: null,
  cart: [],
  productsView: "all",
  allowedSections: [],
  latestReport: null,
  currentProductCheckout: null,
  latestReceipt: null,
};

const ROLE_SECTION_ACCESS = {
  cashier: ["dashboard", "checkout", "products", "customers", "sales"],
  manager: ["dashboard", "checkout", "products", "customers", "sales", "reports", "inventory"],
  admin: ["dashboard", "checkout", "products", "customers", "sales", "reports", "inventory", "team"],
};

// --- DOM refs (set after DOM ready)
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function apiUrl(path) {
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${API_BASE_URL}${API_PREFIX}${p}`;
}

function getToken() {
  return state.token || localStorage.getItem(STORAGE_TOKEN);
}

function setToken(token) {
  state.token = token;
  if (token) localStorage.setItem(STORAGE_TOKEN, token);
  else localStorage.removeItem(STORAGE_TOKEN);
}

function setStoredRole(role) {
  if (role) localStorage.setItem(STORAGE_ROLE, role);
  else localStorage.removeItem(STORAGE_ROLE);
}

/**
 * @param {string} path
 * @param {RequestInit & { json?: object }} [options]
 */
async function apiFetch(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (!headers.has("Accept")) headers.set("Accept", "application/json");

  const token = getToken();
  if (token) headers.set("Authorization", `Token ${token}`);

  let body = options.body;
  if (options.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.json);
  }

  let res;
  try {
    res = await fetch(apiUrl(path), { ...options, headers, body });
  } catch (networkErr) {
    console.error("Network error while calling API:", apiUrl(path), networkErr);
    throw networkErr;
  }

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { _raw: text };
    }
  }

  if (!res.ok) {
    const err = new Error(res.statusText || "Request failed");
    err.status = res.status;
    err.data = data;
    throw err;
  }

  return data;
}

function formatMoney(n) {
  const x = typeof n === "string" ? parseFloat(n) : Number(n);
  if (Number.isNaN(x)) return "0.00";
  return x.toFixed(2);
}

function formatCurrency(n) {
  return `GHC ${formatMoney(n)}`;
}

function normalizeGhanaPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("233") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return `233${digits.slice(1)}`;
  return digits;
}

function isValidGhanaPhone(raw) {
  return /^233\d{9}$/.test(normalizeGhanaPhone(raw));
}

function detectMomoProvider(phoneRaw) {
  const phone = normalizeGhanaPhone(phoneRaw);
  if (!/^233\d{9}$/.test(phone)) return null;
  const prefix = phone.slice(3, 5);
  if (["24", "54", "55", "59"].includes(prefix)) return "mtn";
  if (["20", "50"].includes(prefix)) return "vod";
  if (["27", "57", "26"].includes(prefix)) return "airtel";
  return null;
}

function toast(message, type = "success") {
  const region = $("#toast-region");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.3s ease";
    setTimeout(() => el.remove(), 320);
  }, 4200);
}

function errMessage(err) {
  if (err && err.name === "TypeError" && /failed to fetch/i.test(String(err.message || ""))) {
    return "Cannot reach backend API. Confirm Django is running and API_BASE_URL points to the correct host/port.";
  }
  const d = err.data;
  if (!d) return err.message || "Something went wrong.";
  if (typeof d === "string") return d;
  if (d.detail) return String(d.detail);
  if (d.error) return String(d.error);
  if (d.non_field_errors) return Array.isArray(d.non_field_errors) ? d.non_field_errors.join(" ") : String(d.non_field_errors);
  try {
    const parts = [];
    for (const [k, v] of Object.entries(d)) {
      if (k.startsWith("_")) continue;
      parts.push(`${k}: ${Array.isArray(v) ? v.join(", ") : JSON.stringify(v)}`);
    }
    return parts.length ? parts.join(" · ") : err.message;
  } catch {
    return err.message;
  }
}

function setLoading(button, loading) {
  if (!button) return;
  const label = button.querySelector(".btn-label");
  const spin = button.querySelector(".btn-spinner");
  button.disabled = loading;
  if (label) label.hidden = loading;
  if (spin) spin.hidden = !loading;
}

function initials(username) {
  if (!username) return "?";
  return username.slice(0, 2).toUpperCase();
}

function roleFlags(role) {
  const isAdmin = role === "admin";
  const isManager = role === "manager" || isAdmin;
  const isCashier = role === "cashier";
  return { isAdmin, isManager, isCashier };
}

// --- Navigation
function showPanel(name) {
  $$(".panel").forEach((p) => {
    const match = p.dataset.panel === name;
    p.classList.toggle("hidden", !match);
    p.hidden = !match;
  });
  $$(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.nav === name);
  });

  const titles = {
    dashboard: ["Dashboard", "Overview of today and quick alerts."],
    checkout: ["Checkout", "Search items, build a cart, and complete a sale."],
    products: ["Products", "Catalog, stock levels, and product management."],
    customers: ["Customers", "Loyalty and contact details."],
    sales: ["Sales", "Recent transactions (read-only)."],
    reports: ["Reports", "Summaries for managers and admins."],
    inventory: ["Inventory", "Logs and manual stock adjustments."],
    team: ["Team", "Staff accounts (admin)."],
  };
  const [title, desc] = titles[name] || [name, ""];
  $("#page-title").textContent = title;
  $("#page-desc").textContent = desc;
}

function showAccessDenied(name) {
  showPanel("dashboard");
  toast(`Access denied: ${name}`, "error");
}

function navigate(name) {
  if (!state.allowedSections.includes(name)) {
    showAccessDenied(name);
    return;
  }
  showPanel(name);
  if (name === "dashboard") loadDashboard();
  if (name === "checkout") loadCheckoutCustomers();
  if (name === "products") loadProducts();
  if (name === "customers") loadCustomers();
  if (name === "sales") loadSales();
  if (name === "reports") loadReports();
  if (name === "inventory") loadInventory();
  if (name === "team") loadTeam();
}

// --- Auth
async function login(username, password) {
  const loginUrl = `${API_BASE_URL}/api/login/`;
  let res;
  try {
    res = await fetch(loginUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ username, password }),
    });
  } catch (networkErr) {
    console.error("Login request failed:", loginUrl, networkErr);
    throw networkErr;
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const err = new Error(res.statusText || "Login failed");
    err.status = res.status;
    err.data = data;
    throw err;
  }
  if (!data || !data.token) throw new Error("No token in response");
  setToken(data.token);
}

async function loadMe() {
  const me = await apiFetch("/users/me/");
  state.user = me;
  return me;
}

function applyRoleUI() {
  const u = state.user;
  if (!u) return;
  const { role } = u;

  $("#sidebar-role").textContent = role || "—";
  $("#user-display-name").textContent = u.username || "User";
  $("#user-avatar").textContent = initials(u.username);
  renderUIByRole(role);
}

/**
 * Central role-based UI rendering.
 * Shows only permitted menu entries and sections.
 */
function renderUIByRole(role) {
  const access = ROLE_SECTION_ACCESS[role] || ROLE_SECTION_ACCESS.cashier;
  const { isAdmin, isManager } = roleFlags(role);
  state.allowedSections = access;
  setStoredRole(role);

  $$(".sidebar-nav .nav-item").forEach((btn) => {
    const section = btn.dataset.nav;
    const allowed = access.includes(section);
    btn.classList.toggle("hidden", !allowed);
    btn.disabled = !allowed;
    btn.setAttribute("aria-hidden", String(!allowed));
  });

  // Fine-grained action controls inside allowed pages.
  $$(".nav-manager").forEach((el) => el.classList.toggle("hidden", !isManager));
  $$(".nav-team").forEach((el) => el.classList.toggle("hidden", !isAdmin));

  // Ensure all non-authorized panels are hidden.
  $$(".panel").forEach((panel) => {
    const section = panel.dataset.panel;
    if (!section) return;
    const allowed = access.includes(section);
    if (!allowed) {
      panel.classList.add("hidden");
      panel.hidden = true;
    }
  });
}

function logout() {
  setToken(null);
  setStoredRole(null);
  state.user = null;
  state.allowedSections = [];
  $("#view-app").classList.add("hidden");
  $("#view-app").hidden = true;
  $("#view-login").classList.remove("hidden");
  $("#view-login").hidden = false;
}

async function bootAuthenticated() {
  $("#view-login").classList.add("hidden");
  $("#view-login").hidden = true;
  $("#view-app").classList.remove("hidden");
  $("#view-app").hidden = false;
  await loadMe();
  applyRoleUI();
  // Prefer checkout as the first actionable screen for cashier/manager/admin.
  const preferred = state.allowedSections.includes("checkout") ? "checkout" : "dashboard";
  navigate(preferred);
}

// --- Dashboard
async function loadDashboard() {
  const msg = $("#dash-health-msg");
  msg.textContent = "Loading metrics…";

  const today = new Date().toISOString().slice(0, 10);
  $("#dash-date-label").textContent = today;

  try {
    const [daily, low] = await Promise.all([
      apiFetch(`/reports/daily/?date=${encodeURIComponent(today)}`).catch(() => null),
      apiFetch("/products/low_stock/").catch(() => []),
    ]);

    if (daily) {
      $("#dash-sale-count").textContent = String(daily.sale_count ?? "0");
      $("#dash-revenue").textContent = formatCurrency(daily.total_revenue);
    } else {
      $("#dash-sale-count").textContent = "—";
      $("#dash-revenue").textContent = "—";
      msg.textContent =
        "Daily summary needs manager/admin access. Other sections still work for your role.";
    }

    const lowArr = Array.isArray(low) ? low : [];
    $("#dash-low-stock").textContent = String(lowArr.length);
    msg.textContent = daily
      ? "Metrics refreshed. Low stock uses GET /api/products/low_stock/."
      : "Could not load daily report (role or network).";
  } catch (e) {
    msg.textContent = errMessage(e);
    toast(errMessage(e), "error");
  }
}

// --- Checkout
async function loadCheckoutCustomers() {
  try {
    const list = await apiFetch("/customers/");
    const sel = $("#checkout-customer");
    const walk = sel.querySelector('option[value=""]');
    sel.innerHTML = "";
    if (walk) sel.appendChild(walk);
    else {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = "Walk-in";
      sel.appendChild(o);
    }
    (Array.isArray(list) ? list : list.results || []).forEach((c) => {
      const o = document.createElement("option");
      o.value = String(c.id);
      o.textContent = `${c.name} (#${c.id})`;
      sel.appendChild(o);
    });
  } catch (e) {
    toast(errMessage(e), "error");
  }
}

function cartLineTotal(line) {
  return parseFloat(line.price) * line.qty;
}

function renderCart() {
  const list = $("#cart-list");
  const empty = $("#cart-empty");
  const form = $("#form-checkout");
  if (!state.cart.length) {
    list.classList.add("hidden");
    list.hidden = true;
    form.classList.add("hidden");
    form.hidden = true;
    empty.classList.remove("hidden");
    return;
  }
  empty.classList.add("hidden");
  list.classList.remove("hidden");
  list.hidden = false;
  form.classList.remove("hidden");
  form.hidden = false;

  list.innerHTML = "";
  let subtotal = 0;
  state.cart.forEach((line, idx) => {
    subtotal += cartLineTotal(line);
    const li = document.createElement("li");
    li.className = "cart-line";
    li.innerHTML = `
      <div>
        <strong>${escapeHtml(line.name)}</strong>
        <div class="meta">${formatCurrency(line.price)} · in stock ${line.stock}</div>
      </div>
      <input type="number" min="1" max="${line.stock}" step="1" value="${line.qty}" data-idx="${idx}" aria-label="Quantity for ${escapeHtml(line.name)}" />
      <button type="button" class="btn btn-ghost btn-xs" data-remove="${idx}">Remove</button>
    `;
    list.appendChild(li);
  });

  list.querySelectorAll('input[type="number"]').forEach((inp) => {
    inp.addEventListener("change", () => {
      const idx = +inp.dataset.idx;
      let q = parseInt(inp.value, 10);
      const line = state.cart[idx];
      if (!line) return;
      if (Number.isNaN(q) || q < 1) q = 1;
      if (q > line.stock) {
        q = line.stock;
        inp.value = String(q);
        toast(`Only ${line.stock} available for ${line.name}.`, "error");
      }
      line.qty = q;
      updateTotals();
    });
  });

  list.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = +btn.getAttribute("data-remove");
      state.cart.splice(idx, 1);
      renderCart();
      updateTotals();
    });
  });

  updateTotals(subtotal);
}

function updateTotals(presetSub) {
  let sub = presetSub;
  if (sub === undefined) {
    sub = state.cart.reduce((s, l) => s + cartLineTotal(l), 0);
  }
  const discount = parseFloat($("#checkout-discount").value || "0") || 0;
  const tax = parseFloat($("#checkout-tax").value || "0") || 0;
  const grand = sub - discount + tax;
  $("#cart-subtotal").textContent = formatCurrency(sub);
  $("#cart-grand").textContent = formatCurrency(grand);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function addToCart(product) {
  const stock = Number(product.stock_qty);
  const existing = state.cart.find((l) => l.productId === product.id);
  if (existing) {
    if (existing.qty >= stock) {
      toast(`No more stock for ${product.name}.`, "error");
      return;
    }
    existing.qty += 1;
  } else {
    state.cart.push({
      productId: product.id,
      name: product.name,
      price: String(product.price),
      qty: 1,
      stock,
    });
  }
  renderCart();
}

async function searchProducts(mode) {
  const q = $("#search-q").value.trim();
  const barcode = $("#search-barcode").value.trim();
  const box = $("#search-results");
  box.innerHTML = '<div class="muted">Searching…</div>';

  let path;
  if (mode === "barcode" || barcode) {
    if (!barcode) {
      box.innerHTML = '<div class="muted">Enter a barcode.</div>';
      return;
    }
    path = `/products/search/?barcode=${encodeURIComponent(barcode)}`;
  } else {
    if (!q) {
      box.innerHTML = '<div class="muted">Enter a search term.</div>';
      return;
    }
    path = `/products/search/?q=${encodeURIComponent(q)}`;
  }

  try {
    const rows = await apiFetch(path);
    if (!Array.isArray(rows) || rows.length === 0) {
      box.innerHTML = '<div class="muted">No matches.</div>';
      return;
    }
    box.innerHTML = "";
    rows.forEach((p) => {
      const hit = document.createElement("div");
      hit.className = "search-hit";
      hit.setAttribute("role", "listitem");
      hit.innerHTML = `
        <div>
          <strong>${escapeHtml(p.name)}</strong>
          <div class="meta">${formatCurrency(p.price)} · stock ${p.stock_qty}${p.is_low_stock ? " · low" : ""}</div>
        </div>
        <button type="button" class="btn btn-secondary btn-xs">Add</button>
      `;
      hit.querySelector("button").addEventListener("click", () => {
        addToCart(p);
        toast(`Added ${p.name}`, "success");
      });
      box.appendChild(hit);
    });
  } catch (e) {
    box.innerHTML = `<div class="muted">${escapeHtml(errMessage(e))}</div>`;
    toast(errMessage(e), "error");
  }
}

function getCheckoutContext() {
  if (!state.cart.length) {
    toast("Cart is empty.", "error");
    return null;
  }

  const discount = $("#checkout-discount").value || "0";
  const tax = $("#checkout-tax").value || "0";
  const amountPaid = $("#checkout-paid").value;
  const payment = $("#checkout-payment").value;
  const cust = $("#checkout-customer").value;
  const phone = normalizeGhanaPhone($("#checkout-phone").value.trim());

  const subtotal = state.cart.reduce((s, l) => s + cartLineTotal(l), 0);
  const grand = subtotal - parseFloat(discount) + parseFloat(tax);

  if ((!amountPaid || parseFloat(amountPaid) < grand - 1e-9) && payment !== "mobile") {
    toast("Amount paid must cover the grand total.", "error");
    return null;
  }
  if (payment === "mobile" && !isValidGhanaPhone(phone)) {
    toast("Valid Ghana phone is required for mobile money.", "error");
    return null;
  }

  const checkoutPayload = {
    items: state.cart.map((l) => ({ product_id: l.productId, quantity: l.qty })),
    payment_method: payment,
    amount_paid: formatMoney(payment === "mobile" ? grand : amountPaid),
    discount: formatMoney(discount),
    tax: formatMoney(tax),
  };
  if (cust) checkoutPayload.customer_id = parseInt(cust, 10);
  if (payment === "mobile") checkoutPayload.customer_phone = phone;

  return { checkoutPayload, grand };
}

function resetCheckoutForm() {
  state.cart = [];
  renderCart();
  $("#checkout-paid").value = "";
  $("#checkout-discount").value = "0";
  $("#checkout-tax").value = "0";
  $("#checkout-phone").value = "";
  $("#search-q").value = "";
  $("#search-barcode").value = "";
  $("#search-results").innerHTML = "";
}

async function createSale(payload, button) {
  setLoading(button, true);
  try {
    const sale = await apiFetch("/checkout/", { method: "POST", json: payload });
    toast(`Sale #${sale.id} completed.`, "success");
    resetCheckoutForm();
  } catch (e) {
    toast(errMessage(e), "error");
  } finally {
    setLoading(button, false);
  }
}

function buildReceiptHtml(receipt) {
  const products = receipt.items
    .map(
      (item) => `
        <tr>
          <td>${escapeHtml(item.name)}</td>
          <td>${item.qty}</td>
          <td>${formatCurrency(item.unitPrice)}</td>
          <td>${formatCurrency(item.lineTotal)}</td>
        </tr>
      `
    )
    .join("");

  return `
    <html>
      <head>
        <title>Receipt ${escapeHtml(receipt.reference)}</title>
        <style>
          body { font-family: Arial, sans-serif; padding: 20px; color: #111; }
          .wrap { max-width: 760px; margin: 0 auto; }
          h1 { margin: 0 0 8px; font-size: 22px; }
          p { margin: 4px 0; }
          table { width: 100%; border-collapse: collapse; margin-top: 12px; }
          th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
          th { background: #f8f8f8; }
          .total { margin-top: 14px; font-size: 18px; font-weight: 700; }
        </style>
      </head>
      <body>
        <div class="wrap">
          <h1>Lumen POS</h1>
          <p><strong>Business:</strong> Lumen POS</p>
          <p><strong>Date:</strong> ${escapeHtml(receipt.dateTime)}</p>
          <p><strong>Payment reference:</strong> ${escapeHtml(receipt.reference)}</p>
          <p><strong>Customer phone:</strong> ${escapeHtml(receipt.phone)}</p>
          <table>
            <thead>
              <tr><th>Product</th><th>Qty</th><th>Unit price</th><th>Line total</th></tr>
            </thead>
            <tbody>${products}</tbody>
          </table>
          <p class="total">Total amount: ${formatCurrency(receipt.total)}</p>
        </div>
      </body>
    </html>
  `;
}

function downloadReceipt() {
  if (!state.latestReceipt) {
    toast("No receipt available yet.", "error");
    return;
  }
  const win = window.open("", "_blank");
  if (!win) {
    toast("Enable popups to download receipt.", "error");
    return;
  }
  win.document.write(buildReceiptHtml(state.latestReceipt));
  win.document.close();
  win.focus();
  win.print();
}

async function submitCheckout() {
  const btn = $("#btn-checkout-submit");
  const checkout = getCheckoutContext();
  if (!checkout) return;
  if (checkout.checkoutPayload.payment_method === "mobile") {
    toast("Use 'Pay now (Mobile Money)' to complete mobile payments.", "error");
    return;
  }
  await createSale(checkout.checkoutPayload, btn);
}

async function initializeMomoPayment(phone, amount, provider = null) {
  return apiFetch("/initialize-payment/", {
    method: "POST",
    json: {
      phone: normalizeGhanaPhone(phone),
      amount: formatMoney(amount),
      provider,
    },
  });
}

async function submitMomoOtp(reference, otp) {
  return apiFetch("/submit-payment-otp/", {
    method: "POST",
    json: { reference, otp },
  });
}

async function submitMomoAuth(reference, authType, value) {
  return apiFetch("/submit-payment-auth/", {
    method: "POST",
    json: { reference, auth_type: authType, value },
  });
}

function getAuthPromptText(status, displayText) {
  if (status === "send_phone") return "Confirm your phone number to continue payment:";
  if (status === "send_pin") return "Enter your mobile money PIN to approve payment:";
  if (status === "send_otp") return "Enter the authorization code from your phone:";
  return displayText || "Complete payment authorization on your phone.";
}

async function completePaystackAuthorization(init, customerPhone) {
  let current = init;
  for (let step = 0; step < 5; step += 1) {
    const status = current?.paystack_status;
    if (!status || status === "success" || status === "pending") return current;

    if (status === "send_phone") {
      const promptText = getAuthPromptText(status, current?.display_text);
      const phoneInput = window.prompt(promptText, customerPhone || "");
      const normalized = normalizeGhanaPhone((phoneInput || "").trim());
      if (!isValidGhanaPhone(normalized)) throw new Error("A valid phone number is required to continue.");
      current = await submitMomoAuth(current.reference, "phone", normalized);
      continue;
    }

    if (status === "send_otp") {
      const promptText = getAuthPromptText(status, current?.display_text);
      const otpInput = window.prompt(promptText);
      if (!otpInput || !otpInput.trim()) throw new Error("OTP is required to continue.");
      current = await submitMomoAuth(current.reference, "otp", otpInput.trim());
      continue;
    }

    if (status === "send_pin") {
      const promptText = getAuthPromptText(status, current?.display_text);
      const pinInput = window.prompt(promptText);
      if (!pinInput || !pinInput.trim()) throw new Error("PIN is required to continue.");
      current = await submitMomoAuth(current.reference, "pin", pinInput.trim());
      continue;
    }

    return current;
  }
  throw new Error("Payment authorization took too many steps. Please retry.");
}

async function pollPaymentVerification(reference, expectedAmount, maxAttempts = 12) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await apiFetch(
        `/verify-payment/?reference=${encodeURIComponent(reference)}&expected_amount=${encodeURIComponent(formatMoney(expectedAmount))}`
      );
      if (res?.verified === true) return true;
    } catch (e) {
      if (e?.status !== 400) throw e;
    }
    if (attempt < maxAttempts) {
      if (attempt === 4 || attempt === 8) {
        toast("Still waiting for payment confirmation. Keep phone active; retry in a few seconds.", "error");
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  return false;
}

async function payWithPaystack() {
  const btn = $("#btn-paystack-pay");
  const checkout = getCheckoutContext();
  if (!checkout) return;
  if (checkout.checkoutPayload.payment_method !== "mobile") {
    toast("Select Mobile money to use Paystack.", "error");
    return;
  }

  const customerPhone = normalizeGhanaPhone($("#checkout-phone").value.trim());
  if (!isValidGhanaPhone(customerPhone)) {
    toast("Use a valid Ghana phone format (233XXXXXXXXX).", "error");
    return;
  }

  const provider = detectMomoProvider(customerPhone);
  if (!provider) {
    toast("Unsupported phone prefix. Use MTN, Vodafone, or AirtelTigo number.", "error");
    return;
  }

  setLoading(btn, true);
  try {
    toast("Sending payment request...", "success");
    const init = await initializeMomoPayment(customerPhone, checkout.grand, provider);
    if (!init?.reference) {
      throw new Error("Payment could not be initialized.");
    }
    toast("Payment request sent to your phone", "success");
    const authResult = await completePaystackAuthorization(init, customerPhone);
    if (authResult?.paystack_status === "success") toast("Payment authorized. Verifying...", "success");
    else toast("Processing payment. Complete prompts on phone and wait for verification.", "success");
    const verified = await pollPaymentVerification(init.reference, checkout.grand);
    if (!verified) {
      toast("Payment not confirmed yet. Please check phone and try verify again.", "error");
      return;
    }
    await createSale(checkout.checkoutPayload, btn);
  } catch (e) {
    toast(errMessage(e) || "Unable to initialize mobile money payment.", "error");
  } finally {
    setLoading(btn, false);
  }
}

function updateProductCheckoutTotal() {
  const checkout = state.currentProductCheckout;
  if (!checkout) return;
  let qty = parseInt($("#product-checkout-quantity").value, 10);
  if (Number.isNaN(qty) || qty < 1) qty = 1;
  if (qty > checkout.stockQty) qty = checkout.stockQty;
  $("#product-checkout-quantity").value = String(qty);
  const total = qty * checkout.price;
  $("#product-checkout-total").textContent = formatCurrency(total);
}

function openProductCheckoutModal(product) {
  state.currentProductCheckout = {
    id: product.id,
    name: product.name,
    price: Number(product.price),
    stockQty: Number(product.stock_qty),
  };
  $("#product-checkout-id").value = String(product.id);
  $("#product-checkout-name").textContent = product.name;
  $("#product-checkout-price").textContent = formatCurrency(product.price);
  $("#product-checkout-quantity").value = "1";
  $("#product-checkout-phone").value = "";
  $("#btn-product-receipt-download").classList.add("hidden");
  $("#btn-product-receipt-download").hidden = true;
  updateProductCheckoutTotal();
  $("#modal-product-checkout").hidden = false;
}

async function submitProductCheckout(ev) {
  ev.preventDefault();
  const btn = $("#btn-product-checkout-pay");
  const checkout = state.currentProductCheckout;
  if (!checkout) return;

  const quantity = parseInt($("#product-checkout-quantity").value, 10);
  if (Number.isNaN(quantity) || quantity < 1) {
    toast("Quantity must be greater than 0.", "error");
    return;
  }
  if (quantity > checkout.stockQty) {
    toast(`Only ${checkout.stockQty} items available for ${checkout.name}.`, "error");
    return;
  }

  const customerPhone = normalizeGhanaPhone($("#product-checkout-phone").value.trim());
  const provider = detectMomoProvider(customerPhone);
  if (!isValidGhanaPhone(customerPhone)) {
    toast("Enter a valid Ghana phone number (233XXXXXXXXX).", "error");
    return;
  }
  if (!provider) {
    toast("Unsupported phone prefix. Use MTN, Vodafone, or AirtelTigo number.", "error");
    return;
  }

  const total = quantity * checkout.price;
  setLoading(btn, true);
  try {
    toast("Sending payment request...", "success");
    const init = await initializeMomoPayment(customerPhone, total, provider);
    if (!init?.reference) {
      throw new Error("Payment could not be initialized.");
    }
    toast("Payment request sent to your phone", "success");
    const authResult = await completePaystackAuthorization(init, customerPhone);
    if (authResult?.paystack_status === "success") toast("Payment authorized. Verifying...", "success");
    else toast("Processing payment. Complete prompts on phone and wait for verification.", "success");
    const verified = await pollPaymentVerification(init.reference, total);
    if (!verified) {
      toast("Verification failed. Sale not marked as paid.", "error");
      return;
    }
    state.latestReceipt = {
      businessName: "Creative POS",
      items: [{ name: checkout.name, qty: quantity, unitPrice: checkout.price, lineTotal: total }],
      total,
      reference: init.reference,
      dateTime: new Date().toLocaleString(),
      phone: customerPhone,
    };
    $("#btn-product-receipt-download").classList.remove("hidden");
    $("#btn-product-receipt-download").hidden = false;
    toast("Payment successful. Receipt is ready.", "success");
    loadProducts();
  } catch (e) {
    toast(errMessage(e) || "Unable to initialize mobile money payment.", "error");
  } finally {
    setLoading(btn, false);
  }
}

// --- Products
async function loadProducts() {
  const sk = $("#products-skeleton");
  const tb = $("#products-table");
  const body = $("#products-tbody");
  sk.classList.remove("hidden");
  tb.classList.add("hidden");
  tb.hidden = true;

  try {
    const path = state.productsView === "low" ? "/products/low_stock/" : "/products/";
    const rows = await apiFetch(path);
    const list = Array.isArray(rows) ? rows : rows.results || [];
    body.innerHTML = "";
    const { isManager } = roleFlags(state.user.role);

    list.forEach((p) => {
      const tr = document.createElement("tr");
      const base = `
        <td>${escapeHtml(p.name)} ${p.is_low_stock ? '<span class="pill warn">Low</span>' : ""}</td>
        <td>${escapeHtml(p.category || "—")}</td>
        <td>${formatCurrency(p.price)}</td>
        <td>${p.stock_qty}</td>
        <td>${p.low_stock_lvl}</td>`;
      tr.innerHTML = `${base}
        <td class="row-actions row-actions-products">
          ${
            isManager
              ? `<button type="button" class="btn btn-ghost btn-xs" data-edit="${p.id}">Edit</button>`
              : ""
          }
          <button type="button" class="btn btn-secondary btn-xs btn-checkout-mini" data-checkout="${p.id}">Checkout</button>
          ${
            isManager
              ? `<button type="button" class="btn btn-ghost btn-xs" data-del="${p.id}">Delete</button>`
              : ""
          }
        </td>`;
      body.appendChild(tr);
    });

    if (isManager) {
      body.querySelectorAll("[data-edit]").forEach((b) =>
        b.addEventListener("click", () => openProductModal(+b.getAttribute("data-edit")))
      );
      body.querySelectorAll("[data-del]").forEach((b) =>
        b.addEventListener("click", () => deleteProduct(+b.getAttribute("data-del")))
      );
    }
    body.querySelectorAll("[data-checkout]").forEach((b) =>
      b.addEventListener("click", () => {
        const id = +b.getAttribute("data-checkout");
        const product = list.find((item) => item.id === id);
        if (!product) return;
        openProductCheckoutModal(product);
      })
    );

    sk.classList.add("hidden");
    tb.classList.remove("hidden");
    tb.hidden = false;
  } catch (e) {
    sk.classList.add("hidden");
    toast(errMessage(e), "error");
  }
}

async function openProductModal(id) {
  const modal = $("#modal-product");
  const form = $("#form-product");
  form.reset();
  $("#product-id").value = id ? String(id) : "";
  $("#modal-product-title").textContent = id ? "Edit product" : "New product";

  if (id) {
    try {
      const p = await apiFetch(`/products/${id}/`);
      $("#product-name").value = p.name || "";
      $("#product-price").value = p.price ?? "";
      $("#product-stock").value = p.stock_qty ?? "";
      $("#product-category").value = p.category || "";
      $("#product-barcode").value = p.barcode || "";
      $("#product-low").value = p.low_stock_lvl ?? 5;
      $("#product-supplier").value = p.supplier || "";
    } catch (e) {
      toast(errMessage(e), "error");
      return;
    }
  }

  modal.hidden = false;
}

function closeModals() {
  $$(".modal").forEach((m) => {
    m.hidden = true;
  });
  state.currentProductCheckout = null;
}

async function saveProduct(ev) {
  ev.preventDefault();
  const btn = $("#form-product").querySelector('button[type="submit"]');
  const id = $("#product-id").value;
  const payload = {
    name: $("#product-name").value.trim(),
    price: $("#product-price").value,
    stock_qty: $("#product-stock").value,
    category: $("#product-category").value.trim(),
    barcode: $("#product-barcode").value.trim() || null,
    low_stock_lvl: $("#product-low").value || "5",
    supplier: $("#product-supplier").value.trim(),
  };

  setLoading(btn, true);
  try {
    if (id) {
      await apiFetch(`/products/${id}/`, { method: "PATCH", json: payload });
      toast("Product updated.", "success");
    } else {
      await apiFetch("/products/", { method: "POST", json: payload });
      toast("Product created.", "success");
    }
    closeModals();
    loadProducts();
  } catch (e) {
    toast(errMessage(e), "error");
  } finally {
    setLoading(btn, false);
  }
}

async function deleteProduct(id) {
  if (!confirm("Delete this product?")) return;
  try {
    await apiFetch(`/products/${id}/`, { method: "DELETE" });
    toast("Product deleted.", "success");
    loadProducts();
  } catch (e) {
    toast(errMessage(e), "error");
  }
}

// --- Customers
async function loadCustomers(query) {
  const sk = $("#customers-skeleton");
  const tb = $("#customers-table");
  const body = $("#customers-tbody");
  sk.classList.remove("hidden");
  tb.classList.add("hidden");
  tb.hidden = true;

  try {
    const q = query ? `?search=${encodeURIComponent(query)}` : "";
    const rows = await apiFetch(`/customers/${q}`);
    const list = Array.isArray(rows) ? rows : rows.results || [];
    body.innerHTML = "";
    list.forEach((c) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${escapeHtml(c.name)}</td>
        <td>${escapeHtml(c.phone || "—")}</td>
        <td>${escapeHtml(c.email || "—")}</td>
        <td>${c.loyalty_pts ?? 0}</td>
        <td class="row-actions">
          <button type="button" class="btn btn-ghost btn-xs" data-edit-c="${c.id}">Edit</button>
          <button type="button" class="btn btn-ghost btn-xs" data-del-c="${c.id}">Delete</button>
        </td>
      `;
      body.appendChild(tr);
    });

    body.querySelectorAll("[data-edit-c]").forEach((b) =>
      b.addEventListener("click", () => openCustomerModal(+b.getAttribute("data-edit-c")))
    );
    body.querySelectorAll("[data-del-c]").forEach((b) =>
      b.addEventListener("click", () => deleteCustomer(+b.getAttribute("data-del-c")))
    );

    sk.classList.add("hidden");
    tb.classList.remove("hidden");
    tb.hidden = false;
  } catch (e) {
    sk.classList.add("hidden");
    toast(errMessage(e), "error");
  }
}

function openCustomerModal(id) {
  const modal = $("#modal-customer");
  const form = $("#form-customer");
  form.reset();
  $("#customer-id").value = id ? String(id) : "";
  $("#modal-customer-title").textContent = id ? "Edit customer" : "New customer";

  if (id) {
    apiFetch(`/customers/${id}/`)
      .then((c) => {
        $("#customer-name").value = c.name || "";
        $("#customer-phone").value = c.phone || "";
        $("#customer-email").value = c.email || "";
        $("#customer-address").value = c.address || "";
      })
      .catch((e) => toast(errMessage(e), "error"));
  }

  modal.hidden = false;
}

async function saveCustomer(ev) {
  ev.preventDefault();
  const btn = $("#form-customer").querySelector('button[type="submit"]');
  const id = $("#customer-id").value;
  const payload = {
    name: $("#customer-name").value.trim(),
    phone: $("#customer-phone").value.trim(),
    email: $("#customer-email").value.trim(),
    address: $("#customer-address").value.trim(),
  };
  if (!payload.name) {
    toast("Name is required.", "error");
    return;
  }

  setLoading(btn, true);
  try {
    if (id) {
      await apiFetch(`/customers/${id}/`, { method: "PATCH", json: payload });
      toast("Customer updated.", "success");
    } else {
      await apiFetch("/customers/", { method: "POST", json: payload });
      toast("Customer created.", "success");
    }
    closeModals();
    loadCustomers();
    loadCheckoutCustomers();
  } catch (e) {
    toast(errMessage(e), "error");
  } finally {
    setLoading(btn, false);
  }
}

async function deleteCustomer(id) {
  if (!confirm("Delete this customer?")) return;
  try {
    await apiFetch(`/customers/${id}/`, { method: "DELETE" });
    toast("Customer deleted.", "success");
    loadCustomers();
    loadCheckoutCustomers();
  } catch (e) {
    toast(errMessage(e), "error");
  }
}

// --- Sales
async function loadSales() {
  const sk = $("#sales-skeleton");
  const tb = $("#sales-table");
  const body = $("#sales-tbody");
  sk.classList.remove("hidden");
  tb.classList.add("hidden");
  tb.hidden = true;

  try {
    const rows = await apiFetch("/sales/");
    const list = Array.isArray(rows) ? rows : rows.results || [];
    body.innerHTML = "";
    list.forEach((s) => {
      const tr = document.createElement("tr");
      const when = s.created_at ? new Date(s.created_at).toLocaleString() : "—";
      tr.innerHTML = `
        <td>#${s.id}</td>
        <td>${escapeHtml(when)}</td>
        <td>${escapeHtml(s.cashier_name || "—")}</td>
        <td>${formatCurrency(s.grand_total)}</td>
        <td>${escapeHtml(s.payment_method || "—")}</td>
        <td><button type="button" class="btn btn-ghost btn-xs" data-sale="${s.id}">View</button></td>
      `;
      body.appendChild(tr);
    });

    body.querySelectorAll("[data-sale]").forEach((b) =>
      b.addEventListener("click", () => openSaleModal(+b.getAttribute("data-sale")))
    );

    sk.classList.add("hidden");
    tb.classList.remove("hidden");
    tb.hidden = false;
  } catch (e) {
    sk.classList.add("hidden");
    toast(errMessage(e), "error");
  }
}

async function openSaleModal(id) {
  const modal = $("#modal-sale");
  const box = $("#sale-detail-body");
  box.innerHTML = '<p class="muted">Loading…</p>';
  modal.hidden = false;

  try {
    const s = await apiFetch(`/sales/${id}/`);
    const items = (s.items || [])
      .map(
        (it) =>
          `<tr><td>${escapeHtml(it.product_name || "")}</td><td>${it.quantity}</td><td>${formatCurrency(it.unit_price)}</td><td>${formatCurrency(it.subtotal)}</td></tr>`
      )
      .join("");
    box.innerHTML = `
      <dl>
        <dt>ID</dt><dd>#${s.id}</dd>
        <dt>Cashier</dt><dd>${escapeHtml(s.cashier_name || "—")}</dd>
        <dt>Created</dt><dd>${s.created_at ? escapeHtml(new Date(s.created_at).toLocaleString()) : "—"}</dd>
        <dt>Subtotal</dt><dd>${formatCurrency(s.total_amount)}</dd>
        <dt>Discount</dt><dd>${formatCurrency(s.discount)}</dd>
        <dt>Tax</dt><dd>${formatCurrency(s.tax)}</dd>
        <dt>Grand total</dt><dd><strong>${formatCurrency(s.grand_total)}</strong></dd>
        <dt>Payment</dt><dd>${escapeHtml(s.payment_method || "")}</dd>
        <dt>Amount paid</dt><dd>${formatCurrency(s.amount_paid)}</dd>
        <dt>Change</dt><dd>${formatCurrency(s.change_given)}</dd>
      </dl>
      <table>
        <thead><tr><th>Product</th><th>Qty</th><th>Unit</th><th>Sub</th></tr></thead>
        <tbody>${items}</tbody>
      </table>
    `;
  } catch (e) {
    box.innerHTML = `<p class="muted">${escapeHtml(errMessage(e))}</p>`;
  }
}

// --- Reports
function sumRevenue(rows) {
  return rows.reduce((acc, sale) => acc + Number(sale.grand_total || 0), 0);
}

function renderTrendChart(dailyRevenue, weeklyRevenue, monthlyRevenue) {
  const chart = $("#reports-chart");
  const maxValue = Math.max(dailyRevenue, weeklyRevenue, monthlyRevenue, 1);
  const bars = [
    { label: "Daily", value: dailyRevenue },
    { label: "Weekly", value: weeklyRevenue },
    { label: "Monthly", value: monthlyRevenue },
  ];
  chart.innerHTML = bars
    .map(
      (item) => `
      <div class="chart-row">
        <span class="chart-label">${item.label}</span>
        <div class="chart-bar-wrap"><div class="chart-bar" style="width:${Math.max(8, (item.value / maxValue) * 100)}%"></div></div>
        <span class="chart-value">${formatCurrency(item.value)}</span>
      </div>
    `
    )
    .join("");
}

function renderTopProducts(rows) {
  const body = $("#report-top-products-body");
  body.innerHTML = "";
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="2" class="muted">No sales data yet.</td></tr>';
    return;
  }
  rows.forEach((item) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(item.product__name || "Unknown product")}</td>
      <td>${item.total_sold ?? 0}</td>
    `;
    body.appendChild(tr);
  });
}

function downloadCSVReport(report) {
  const lines = [
    "Metric,Value",
    `Total Sales,${report.totalSales}`,
    `Daily Revenue,${formatMoney(report.dailyRevenue)}`,
    `Weekly Revenue,${formatMoney(report.weeklyRevenue)}`,
    `Monthly Revenue,${formatMoney(report.monthlyRevenue)}`,
    "",
    "Top Products",
    "Product,Units Sold",
    ...report.topProducts.map((item) => `"${(item.product__name || "Unknown").replaceAll('"', '""')}",${item.total_sold ?? 0}`),
  ];
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `pos-report-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function downloadPDFReport(report) {
  const win = window.open("", "_blank");
  if (!win) {
    toast("Enable popups to download PDF.", "error");
    return;
  }
  win.document.write(`
    <html><head><title>POS Report</title></head><body>
      <h2>POS Report</h2>
      <p>Total Sales: ${report.totalSales}</p>
      <p>Daily Revenue: ${formatCurrency(report.dailyRevenue)}</p>
      <p>Weekly Revenue: ${formatCurrency(report.weeklyRevenue)}</p>
      <p>Monthly Revenue: ${formatCurrency(report.monthlyRevenue)}</p>
      <h3>Top Products</h3>
      <table border="1" cellpadding="6" cellspacing="0">
        <tr><th>Product</th><th>Units Sold</th></tr>
        ${report.topProducts
          .map((item) => `<tr><td>${escapeHtml(item.product__name || "Unknown")}</td><td>${item.total_sold ?? 0}</td></tr>`)
          .join("")}
      </table>
    </body></html>
  `);
  win.document.close();
  win.focus();
  win.print();
}

async function loadReports() {
  const fallback = $("#reports-fallback");
  fallback.classList.add("hidden");
  fallback.hidden = true;
  try {
    const [salesResp, topProducts] = await Promise.all([
      apiFetch("/sales/"),
      apiFetch("/reports/top_products/"),
    ]);
    const sales = Array.isArray(salesResp) ? salesResp : salesResp.results || [];
    const now = new Date();
    const dailyKey = now.toISOString().slice(0, 10);
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - 6);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const dailySales = sales.filter((s) => (s.created_at || "").slice(0, 10) === dailyKey);
    const weeklySales = sales.filter((s) => new Date(s.created_at) >= weekStart);
    const monthlySales = sales.filter((s) => new Date(s.created_at) >= monthStart);

    const report = {
      totalSales: sales.length,
      dailyRevenue: sumRevenue(dailySales),
      weeklyRevenue: sumRevenue(weeklySales),
      monthlyRevenue: sumRevenue(monthlySales),
      topProducts: Array.isArray(topProducts) ? topProducts : [],
    };
    state.latestReport = report;

    $("#report-total-sales").textContent = String(report.totalSales);
    $("#report-daily-revenue").textContent = formatCurrency(report.dailyRevenue);
    $("#report-weekly-revenue").textContent = formatCurrency(report.weeklyRevenue);
    $("#report-monthly-revenue").textContent = formatCurrency(report.monthlyRevenue);
    renderTrendChart(report.dailyRevenue, report.weeklyRevenue, report.monthlyRevenue);
    renderTopProducts(report.topProducts);
  } catch (e) {
    fallback.classList.remove("hidden");
    fallback.hidden = false;
    toast("Report data could not be loaded.", "error");
  }
}

function wireReports() {
  $("#btn-reports-refresh").addEventListener("click", loadReports);
  $("#btn-download-report").addEventListener("click", () => {
    if (!state.latestReport) {
      toast("Load reports before downloading.", "error");
      return;
    }
    const format = $("#report-download-format").value;
    if (format === "pdf") {
      downloadPDFReport(state.latestReport);
      return;
    }
    downloadCSVReport(state.latestReport);
  });
}

// --- Inventory
async function loadInventory() {
  const sk = $("#inventory-skeleton");
  const tb = $("#inventory-table");
  const body = $("#inventory-tbody");
  sk.classList.remove("hidden");
  tb.classList.add("hidden");
  tb.hidden = true;

  try {
    const rows = await apiFetch("/inventory/");
    const list = Array.isArray(rows) ? rows : rows.results || [];
    body.innerHTML = "";
    list.slice(0, 50).forEach((log) => {
      const tr = document.createElement("tr");
      const when = log.timestamp ? new Date(log.timestamp).toLocaleString() : "—";
      tr.innerHTML = `
        <td>${escapeHtml(when)}</td>
        <td>${escapeHtml(log.product_name || "—")}</td>
        <td>${log.change}</td>
        <td>${escapeHtml(log.reason || "—")}</td>
        <td>${escapeHtml(log.done_by_name || "—")}</td>
      `;
      body.appendChild(tr);
    });
    sk.classList.add("hidden");
    tb.classList.remove("hidden");
    tb.hidden = false;
  } catch (e) {
    sk.classList.add("hidden");
    toast(errMessage(e), "error");
  }
}

async function submitInventoryAdjust(ev) {
  ev.preventDefault();
  const btn = $("#form-inventory-adjust").querySelector('button[type="submit"]');
  const payload = {
    product_id: parseInt($("#adj-product").value, 10),
    change: parseInt($("#adj-change").value, 10),
    reason: $("#adj-reason").value,
    note: $("#adj-note").value.trim(),
  };
  if (Number.isNaN(payload.product_id) || Number.isNaN(payload.change)) {
    toast("Product ID and change must be numbers.", "error");
    return;
  }

  setLoading(btn, true);
  try {
    await apiFetch("/inventory/adjust/", { method: "POST", json: payload });
    toast("Stock adjusted.", "success");
    $("#form-inventory-adjust").reset();
    loadInventory();
  } catch (e) {
    toast(errMessage(e), "error");
  } finally {
    setLoading(btn, false);
  }
}

// --- Team (admin)
async function loadTeam() {
  const sk = $("#team-skeleton");
  const tb = $("#team-table");
  const body = $("#team-tbody");
  sk.classList.remove("hidden");
  tb.classList.add("hidden");
  tb.hidden = true;

  try {
    const rows = await apiFetch("/users/");
    const list = Array.isArray(rows) ? rows : rows.results || [];
    body.innerHTML = "";
    list.forEach((u) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${escapeHtml(u.username)}</td>
        <td>${escapeHtml(u.email || "—")}</td>
        <td>${escapeHtml(u.role || "—")}</td>
      `;
      body.appendChild(tr);
    });
    sk.classList.add("hidden");
    tb.classList.remove("hidden");
    tb.hidden = false;
  } catch (e) {
    sk.classList.add("hidden");
    toast(errMessage(e), "error");
  }
}

// --- Init
function bindGlobals() {
  $("#form-login").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const btn = $("#btn-login");
    const u = $("#login-username").value.trim();
    const p = $("#login-password").value;
    setLoading(btn, true);
    try {
      await login(u, p);
      await bootAuthenticated();
      toast("Welcome back.", "success");
    } catch (e) {
      toast(errMessage(e), "error");
    } finally {
      setLoading(btn, false);
    }
  });

  $("#btn-logout").addEventListener("click", () => {
    logout();
    toast("Signed out.", "success");
  });

  $$(".sidebar-nav .nav-item").forEach((btn) => {
    btn.addEventListener("click", () => navigate(btn.dataset.nav));
  });

  $("#dash-go-checkout").addEventListener("click", () => navigate("checkout"));
  $("#dash-go-products").addEventListener("click", () => navigate("products"));

  $("#form-product-search").addEventListener("submit", (ev) => {
    ev.preventDefault();
    searchProducts("q");
  });
  $("#btn-barcode-search").addEventListener("click", () => searchProducts("barcode"));

  $("#checkout-discount").addEventListener("input", () => updateTotals());
  $("#checkout-tax").addEventListener("input", () => updateTotals());
  $("#checkout-payment").addEventListener("change", () => {
    const isMobile = $("#checkout-payment").value === "mobile";
    $("#btn-checkout-submit").classList.toggle("hidden", isMobile);
    $("#btn-checkout-submit").hidden = isMobile;
    $("#btn-paystack-pay").classList.toggle("hidden", !isMobile);
    $("#btn-paystack-pay").hidden = !isMobile;
  });
  $("#form-checkout").addEventListener("submit", (ev) => {
    ev.preventDefault();
    submitCheckout();
  });
  $("#btn-paystack-pay").addEventListener("click", payWithPaystack);
  $("#product-checkout-quantity").addEventListener("input", updateProductCheckoutTotal);
  $("#form-product-checkout").addEventListener("submit", submitProductCheckout);
  $("#btn-product-receipt-download").addEventListener("click", downloadReceipt);

  $("#btn-products-refresh").addEventListener("click", () => loadProducts());
  $("#btn-low-stock-only").addEventListener("click", () => {
    state.productsView = state.productsView === "low" ? "all" : "low";
    $("#btn-low-stock-only").textContent =
      state.productsView === "low" ? "Show all products" : "Show low stock";
    loadProducts();
  });

  $("#btn-product-new").addEventListener("click", () => openProductModal(null));
  $("#form-product").addEventListener("submit", saveProduct);

  $("#form-customer-search").addEventListener("submit", (ev) => {
    ev.preventDefault();
    loadCustomers($("#customer-search").value.trim());
  });
  $("#btn-customer-new").addEventListener("click", () => openCustomerModal(null));
  $("#form-customer").addEventListener("submit", saveCustomer);

  $("#btn-sales-refresh").addEventListener("click", () => loadSales());

  $("#form-inventory-adjust").addEventListener("submit", submitInventoryAdjust);
  $("#btn-inventory-refresh").addEventListener("click", () => loadInventory());

  document.querySelectorAll("[data-close-modal]").forEach((el) => {
    el.addEventListener("click", closeModals);
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") closeModals();
  });

  wireReports();
}

document.addEventListener("DOMContentLoaded", () => {
  bindGlobals();
  $("#checkout-payment").dispatchEvent(new Event("change"));

  state.token = getToken();
  const storedRole = localStorage.getItem(STORAGE_ROLE);
  if (storedRole) {
    state.allowedSections = ROLE_SECTION_ACCESS[storedRole] || [];
  }
  if (state.token) {
    loadMe()
      .then(() => bootAuthenticated())
      .catch(() => {
        setToken(null);
        toast("Session expired. Sign in again.", "error");
      });
  }
});
