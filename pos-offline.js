/*
 * MAHAVARNA POS - works without internet + sounds.
 *
 * Offline:
 *  - the POS screen and its files are kept on this device (service worker /pos-sw.js)
 *  - the product list of the shop is kept on this device and searched locally when offline
 *  - a sale billed offline (cash / UPI / other counter payment) is saved on this device,
 *    a receipt can be printed, and the sale is uploaded automatically when the internet is back
 * Sounds: success, error, hold (park sale), notification, barcode scan. Mute with the bell in the status pill.
 */
(function () {
    'use strict';
    if (window.__MV_POS_OFFLINE__) return;
    window.__MV_POS_OFFLINE__ = true;

    const CFG = window.__POS_CONFIG__ || {};
    const SYNC_URL = CFG.offlineSyncUrl || '/seller/pos/api/orders/offline-sync';
    const SHOP = CFG.shopName || 'Maha Varna';
    const GST_HOME = 'Andhra Pradesh';
    const path = (u) => { try { return new URL(u, location.origin).pathname.replace(/\/+$/, ''); } catch (_) { return String(u || ''); } };
    const P = {
        products: path(CFG.productsUrl || '/seller/pos/api/products'),
        barcode: path(CFG.barcodeLookupUrl || '/seller/pos/api/products/by-barcode'),
        categories: path(CFG.categoriesUrl || '/seller/pos/api/categories'),
        orders: path(CFG.ordersCreateUrl || '/seller/pos/api/orders'),
        parked: path(CFG.parkedCreateUrl || '/seller/pos/api/parked'),
    };

    // ───────────────────────── storage (IndexedDB) ─────────────────────────
    let dbp = null;
    function db() {
        if (dbp) return dbp;
        dbp = new Promise((resolve, reject) => {
            const r = indexedDB.open('mv-pos', 1);
            r.onupgradeneeded = () => {
                const d = r.result;
                if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
                if (!d.objectStoreNames.contains('sales')) d.createObjectStore('sales', { keyPath: 'ref' });
            };
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
        });
        return dbp;
    }
    async function tx(store, mode, fn) {
        const d = await db();
        return new Promise((resolve, reject) => {
            const t = d.transaction(store, mode);
            const s = t.objectStore(store);
            let out;
            Promise.resolve(fn(s)).then((v) => { out = v; });
            t.oncomplete = () => resolve(out);
            t.onerror = () => reject(t.error);
        });
    }
    const req2p = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const kvGet = (k) => tx('kv', 'readonly', (s) => req2p(s.get(k))).catch(() => undefined);
    const kvSet = (k, v) => tx('kv', 'readwrite', (s) => { s.put(v, k); }).catch(() => {});
    const salesAll = () => tx('sales', 'readonly', (s) => req2p(s.getAll())).catch(() => []);
    const salePut = (v) => tx('sales', 'readwrite', (s) => { s.put(v); }).catch(() => {});
    const saleGet = (k) => tx('sales', 'readonly', (s) => req2p(s.get(k))).catch(() => undefined);
    const saleDel = (k) => tx('sales', 'readwrite', (s) => { s.delete(k); }).catch(() => {});

    // ───────────────────────── sounds ─────────────────────────
    let muted = localStorage.getItem('mv_pos_mute') === '1';
    let actx = null;
    const TUNES = {
        success: [[880, 0.09, 'sine'], [1320, 0.16, 'sine']],
        error: [[300, 0.18, 'square'], [200, 0.3, 'square']],
        hold: [[660, 0.08, 'triangle'], [0, 0.05], [660, 0.08, 'triangle']],
        notify: [[988, 0.1, 'sine'], [1319, 0.14, 'sine']],
        scan: [[1600, 0.05, 'square']],
        offline: [[520, 0.12, 'triangle'], [390, 0.2, 'triangle']],
    };
    let lastBeep = { k: '', t: 0 };
    function beep(kind) {
        if (muted || !TUNES[kind]) return;
        const now = Date.now();
        if (lastBeep.k === kind && now - lastBeep.t < 350) return; // no double beeps
        lastBeep = { k: kind, t: now };
        try {
            actx = actx || new (window.AudioContext || window.webkitAudioContext)();
            if (actx.state === 'suspended') actx.resume();
            let at = actx.currentTime + 0.01;
            for (const [f, d, type] of TUNES[kind]) {
                if (f > 0) {
                    const o = actx.createOscillator();
                    const g = actx.createGain();
                    o.type = type || 'sine';
                    o.frequency.value = f;
                    g.gain.setValueAtTime(0.0001, at);
                    g.gain.exponentialRampToValueAtTime(0.25, at + 0.01);
                    g.gain.exponentialRampToValueAtTime(0.0001, at + d);
                    o.connect(g).connect(actx.destination);
                    o.start(at);
                    o.stop(at + d + 0.02);
                }
                at += d + 0.03;
            }
        } catch (_) {}
    }
    window.MVPosBeep = beep;
    // Browsers only allow sound after the first tap/key.
    ['pointerdown', 'keydown'].forEach((ev) => window.addEventListener(ev, () => {
        try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); actx.resume(); } catch (_) {}
    }, { once: true, capture: true }));

    // ───────────────────────── helpers ─────────────────────────
    const money = (n) => (CFG.currencySymbol || '₹') + Number(n || 0).toFixed(2);
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content
        || window.axios?.defaults?.headers?.common?.['X-CSRF-TOKEN'] || '';
    const storeIdNow = () => parseInt(document.getElementById('pos-store-select')?.value || CFG.initialStoreId || 0, 10) || 0;
    function axErr(message, status) {
        const e = new Error(message);
        e.response = { status: status || 503, data: { success: false, message, data: null } };
        e.mvOffline = true;
        return e;
    }
    const axRes = (config, data, status) => ({ data, status: status || 200, statusText: 'OK (offline)', headers: {}, config, request: {} });

    // ───────────────────────── online / offline state ─────────────────────────
    let offline = !navigator.onLine;
    function setOffline(v) {
        if (offline === v) return;
        offline = v;
        if (v) beep('offline'); else { beep('notify'); syncSoon(500); refreshCatalogueSoon(3000); }
        renderPill();
    }
    window.addEventListener('online', () => probe());
    window.addEventListener('offline', () => setOffline(true));
    async function probe() {
        try {
            const r = await fetch('/favicon.ico?mvping=' + Date.now(), { cache: 'no-store', method: 'GET' });
            setOffline(!(r.ok || r.status === 404));
        } catch (_) { setOffline(true); }
    }
    setInterval(() => { if (offline) probe(); }, 15000);

    // ───────────────────────── catalogue kept on this device ─────────────────────────
    async function fetchJson(url, params) {
        const u = new URL(url, location.origin);
        Object.entries(params || {}).forEach(([k, v]) => { if (v !== undefined && v !== null) u.searchParams.set(k, v); });
        const r = await fetch(u, { credentials: 'include', headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' } });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }
    async function allProducts(storeId, categoryId) {
        const out = [];
        for (let page = 1; page <= 50; page++) {
            const j = await fetchJson(CFG.productsUrl, { store_id: storeId, page, per_page: 100, include_out_of_stock: 1, category_id: categoryId || undefined, q: '' });
            const d = j?.data || {};
            out.push(...(d.products || []));
            if (page >= (parseInt(d.last_page, 10) || 1)) break;
        }
        return out;
    }
    let catBusy = false;
    async function refreshCatalogue() {
        const storeId = storeIdNow();
        if (!storeId || catBusy || offline) return;
        catBusy = true;
        try {
            const products = await allProducts(storeId);
            const byCat = {};
            try {
                const cj = await fetchJson(CFG.categoriesUrl, { store_id: storeId });
                const cats = cj?.data?.categories || [];
                await kvSet('get:' + P.categories + '?' + JSON.stringify({ store_id: storeId }), cj);
                for (const c of cats) {
                    byCat[c.id] = (await allProducts(storeId, c.id)).map((p) => p.product_id);
                }
            } catch (_) {}
            // keep stock reduced by sales still waiting to upload
            const pending = (await salesAll()).filter((s) => s.status !== 'synced' && s.storeId === storeId);
            for (const s of pending) applyStock(products, s.payload.items, -1);
            await kvSet('cat:' + storeId, { at: Date.now(), products, byCat });
            renderPill();
        } catch (e) {
            console.warn('POS offline catalogue refresh failed', e);
        } finally { catBusy = false; }
    }
    let catTimer = null;
    function refreshCatalogueSoon(ms) { clearTimeout(catTimer); catTimer = setTimeout(refreshCatalogue, ms || 1000); }
    setInterval(() => refreshCatalogueSoon(10), 15 * 60 * 1000);

    function applyStock(products, items, sign) {
        const map = new Map();
        for (const p of products) for (const v of p.variants || []) map.set(v.store_product_variant_id, [p, v]);
        for (const it of items || []) {
            const hit = map.get(it.store_product_variant_id);
            if (hit) {
                hit[1].stock = Math.max(0, (hit[1].stock || 0) + sign * (it.quantity || 0));
                if (hit[0].default_variant && hit[0].default_variant.store_product_variant_id === hit[1].store_product_variant_id) hit[0].default_variant.stock = hit[1].stock;
            }
        }
    }
    const norm = (s) => String(s || '').toLowerCase();
    async function localSearch(config) {
        const p = config.params || {};
        const cat = await kvGet('cat:' + (parseInt(p.store_id, 10) || storeIdNow()));
        if (!cat) throw axErr('No internet, and the product list is not saved on this device yet. Open the POS once while online.');
        let list = cat.products;
        if (p.category_id && cat.byCat[p.category_id]) {
            const ids = new Set(cat.byCat[p.category_id]);
            list = list.filter((x) => ids.has(x.product_id));
        }
        const q = norm(p.q).trim();
        if (q) list = list.filter((x) => norm(x.title).includes(q) || (x.variants || []).some((v) => norm(v.sku).includes(q) || norm(v.title).includes(q)));
        if (!(p.include_out_of_stock === true || p.include_out_of_stock === 'true' || p.include_out_of_stock == 1)) list = list.filter((x) => (x.variants || []).some((v) => v.stock > 0));
        const per = parseInt(p.per_page, 10) || 24;
        const page = parseInt(p.page, 10) || 1;
        return { success: true, message: 'Offline', data: { current_page: page, last_page: Math.max(1, Math.ceil(list.length / per)), per_page: per, total: list.length, products: list.slice((page - 1) * per, page * per) } };
    }
    async function localBarcode(config) {
        const p = config.params || {};
        const cat = await kvGet('cat:' + (parseInt(p.store_id, 10) || storeIdNow()));
        const code = norm(p.code).trim();
        const hit = cat && cat.products.find((x) => (x.variants || []).some((v) => norm(v.sku) === code) || String(x.product_id) === code);
        if (!hit) throw axErr('No match found (offline).', 404);
        return { success: true, message: 'Offline', data: { product: hit } };
    }

    // ───────────────────────── offline sales ─────────────────────────
    function newRef() {
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        return 'OFF-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    }
    async function queueSale(config) {
        let payload = config.data;
        if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch (_) { payload = {}; } }
        payload = payload || {};
        if (!['cash', 'upi', 'custom'].includes(payload.payment_method)) throw axErr('No internet: online card/QR payments need a connection. Take cash, UPI or another counter payment.');
        if (payload.promo_code) throw axErr('No internet: promo codes need a connection. Remove the promo code or use a bill discount.');
        if (payload.wallet_amount > 0) throw axErr('No internet: wallet payment needs a connection.');
        if (payload.payment_method === 'custom' && /^credit/i.test(payload.custom_payment_method_name || '') && !payload.customer_id) {
            if (String(payload.walkin_customer_mobile || '').replace(/\D/g, '').length < 10 || !String(payload.walkin_customer_name || '').trim()) throw axErr('Credit sale: enter the customer\'s name and 10-digit mobile number.', 422);
        }
        const storeId = parseInt(payload.store_id, 10) || storeIdNow();
        const cat = await kvGet('cat:' + storeId);
        if (!cat) throw axErr('No internet, and the product list is not saved on this device yet.');
        const idx = new Map();
        for (const p of cat.products) for (const v of p.variants || []) idx.set(v.store_product_variant_id, [p, v]);
        const lines = [];
        let sub = 0;
        let rate = 0;
        for (const it of payload.items || []) {
            const hit = idx.get(it.store_product_variant_id);
            if (!hit) throw axErr('No internet: an item in the bill is not in the saved product list.');
            const [p, v] = hit;
            if ((v.stock || 0) < it.quantity) throw axErr(`Only ${v.stock || 0} left of ${p.title}${v.title && v.title !== 'Default' ? ' (' + v.title + ')' : ''}.`, 422);
            let unit = Number(v.effective_price || v.price || 0);
            const addons = [];
            for (const a of it.addons || []) {
                const g = (v.addon_groups || []).find((x) => x.addon_group_id === a.addon_group_id);
                const ai = g && (g.items || []).find((x) => x.addon_item_id === a.addon_item_id);
                if (ai) { unit += Number(ai.price || 0); addons.push(ai.title); }
            }
            rate = Math.max(rate, Number(p.tax_percent || 0));
            const line = unit * it.quantity;
            sub += line;
            lines.push({ title: p.title, variant: v.title && v.title !== 'Default' ? v.title : '', addons, qty: it.quantity, unit, line });
        }
        let discount = 0;
        if (payload.discount_type && payload.discount_value > 0) discount = payload.discount_type === 'percent' ? sub * Math.min(100, payload.discount_value) / 100 : Math.min(sub, payload.discount_value);
        const charges = [['Booking charges', Number(payload.booking_charge || 0)], ['Transport charges', Number(payload.transport_charge || 0)]].filter((c) => c[1] > 0);
        const total = Math.round((sub - discount + charges.reduce((a, c) => a + c[1], 0)) * 100) / 100;
        const ref = newRef();
        const sale = {
            ref, storeId, payload, status: 'pending', error: null, orderId: null, tries: 0,
            soldAt: new Date().toISOString(),
            receipt: {
                lines, sub, discount, total, rate, charges,
                method: payload.payment_method === 'custom' ? (payload.custom_payment_method_name || 'Other') : payload.payment_method.toUpperCase(),
                reference: payload.payment_reference || '',
                customer: payload.walkin_customer_name || (payload.customer_id ? 'Customer #' + payload.customer_id : 'Walk-in customer'),
                mobile: payload.walkin_customer_mobile || '',
                note: payload.order_note || '',
            },
        };
        await salePut(sale);
        applyStock(cat.products, payload.items, -1);
        await kvSet('cat:' + storeId, cat);
        renderPill();
        syncSoon(3000);
        return axRes(config, { success: true, message: 'Saved on this device - will upload when online.', data: { order: { id: ref, offline: true } } }, 201);
    }

    // ───────────────────────── receipts for offline sales ─────────────────────────
    function receiptHtml(s) {
        const r = s.receipt;
        const d = new Date(s.soldAt);
        const chg = r.charges || [];
        const goods = r.total - chg.reduce((a, c) => a + c[1], 0);
        const tax = r.rate > 0 ? goods * r.rate / (100 + r.rate) : 0;
        const half = Math.round(tax / 2 * 100) / 100;
        const grp = new Map();
        for (const l of r.lines) {
            const k = l.title + '|' + Number(l.unit).toFixed(2);
            const g = grp.get(k) || { title: l.title, unit: l.unit, qty: 0, line: 0 };
            g.qty += l.qty; g.line += l.line; grp.set(k, g);
        }
        const rows = [...grp.values()].map((l, n) => `<tr><td colspan=3 style="border:0;padding-top:6px">${n + 1}. ${esc(String(l.title).toUpperCase())}</td></tr><tr><td>${l.qty} pcs</td><td class=r>${Number(l.unit).toFixed(2)}</td><td class=r>${Number(l.line).toFixed(2)}</td></tr>`).join('');
        return `<!doctype html><html><head><meta charset="utf-8"><title>Receipt ${esc(s.orderId ? '#' + s.orderId : s.ref)}</title><meta name="viewport" content="width=device-width">
<style>body{font:16px/1.45 Arial,Helvetica,sans-serif;font-weight:600;color:#000;margin:0;padding:14px;max-width:80mm}h1{font-size:21px;margin:0 0 2px;text-align:center}.c{text-align:center}.m{color:#000;font-size:14px}table{width:100%;border-collapse:collapse;margin:8px 0}td,th{padding:4px 0;border-bottom:1px dashed #555;vertical-align:top;font-size:15px}th{text-align:left;font-size:14px;color:#000;font-weight:800}.r{text-align:right}.tot td{border:0;padding:2px 0}.big td{font-size:23px;font-weight:900;border-top:2px solid #000;padding-top:6px}.tag{display:inline-block;border:1px solid #111;border-radius:4px;padding:1px 6px;font-size:10px;margin-top:4px}@media print{.np{display:none}body{padding:0}}</style></head><body>
<h1>${esc(SHOP)}</h1><div class="c m">Cash bill${s.orderId ? ' · Order #' + s.orderId : ''}<br>${esc(s.ref)}<br>${d.toLocaleString('en-IN')}</div>
<div class="c"><span class="tag">${s.status === 'synced' ? 'Uploaded' : 'Billed offline - will upload when online'}</span></div>
<div class="m" style="margin-top:8px">${esc(r.customer)}${r.mobile ? ' · ' + esc(r.mobile) : ''}</div>
<table><tr><th colspan=3># Item</th></tr><tr><th>Qty</th><th class=r>Price</th><th class=r>Amount</th></tr>${rows}</table>
<table class="tot"><tr><td>Subtotal</td><td class=r>${money(r.sub)}</td></tr>${r.discount > 0 ? `<tr><td>Discount</td><td class=r>- ${money(r.discount)}</td></tr>` : ''}
${tax > 0 ? `<tr><td class=m>CGST ${r.rate / 2}% (included)</td><td class="r m">${money(half)}</td></tr><tr><td class=m>SGST ${r.rate / 2}% (included)</td><td class="r m">${money(tax - half)}</td></tr>` : ''}
${chg.map((c) => `<tr><td>${esc(c[0])}</td><td class=r>${money(c[1])}</td></tr>`).join('')}
<tr class="big"><td>Total</td><td class=r>${money(r.total)}</td></tr><tr><td class=m>Paid by</td><td class="r m">${esc(r.method)}${r.reference ? ' · ' + esc(r.reference) : ''}</td></tr></table>
<div class="c" style="font-weight:800;margin-top:6px">Thank you! Visit again.</div><div class="c">For online shopping, visit<br><b>www.mahavarna.com</b></div>
<div class="c np" style="margin-top:12px"><button onclick="print()" style="padding:8px 16px;font:inherit">Print</button></div>
<script>setTimeout(function(){try{print()}catch(e){}},300)</script></body></html>`;
    }
    async function openOfflineReceipt(ref, win) {
        const s = await saleGet(ref);
        if (!s) { if (win) win.close(); return; }
        if (s.orderId && !offline && CFG.receiptUrlTemplate) {
            const u = CFG.receiptUrlTemplate.replace('__ID__', String(s.orderId));
            if (win) win.location.href = u; else window.open(u, '_blank');
            return;
        }
        const w = win || window.open('', '_blank');
        if (!w) return;
        w.document.open();
        w.document.write(receiptHtml(s));
        w.document.close();
    }
    const refFromUrl = (u) => (String(u || '').match(/\/orders\/(OFF-[A-Za-z0-9-]+)/) || [])[1];
    const realOpen = window.open.bind(window);
    window.open = function (url, target, features) {
        const ref = refFromUrl(url);
        if (ref) {
            const w = realOpen('', '_blank');
            openOfflineReceipt(ref, w);
            return w;
        }
        return realOpen(url, target, features);
    };
    document.addEventListener('click', (e) => {
        const a = e.target.closest && e.target.closest('a[href*="/orders/OFF-"]');
        if (!a) return;
        e.preventDefault();
        openOfflineReceipt(refFromUrl(a.getAttribute('href')));
    }, true);

    // ───────────────────────── upload when online ─────────────────────────
    let syncing = false;
    let authProblem = false;
    let syncTimer = null;
    function syncSoon(ms) { clearTimeout(syncTimer); syncTimer = setTimeout(syncAll, ms || 1000); }
    async function freshToken() {
        try {
            const r = await fetch(location.pathname, { credentials: 'include', cache: 'no-store' });
            const html = await r.text();
            const t = (html.match(/name="csrf-token"\s+content="([^"]+)"/) || [])[1];
            if (t) {
                document.querySelector('meta[name="csrf-token"]')?.setAttribute('content', t);
                if (window.axios) window.axios.defaults.headers.common['X-CSRF-TOKEN'] = t;
            }
            return t;
        } catch (_) { return null; }
    }
    async function postSale(s, token) {
        return fetch(SYNC_URL, {
            method: 'POST', credentials: 'include',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-TOKEN': token },
            body: JSON.stringify({ client_ref: s.ref, sold_at: s.soldAt, payload: s.payload }),
        });
    }
    async function syncAll() {
        if (syncing || offline) return;
        const pending = (await salesAll()).filter((s) => s.status === 'pending').sort((a, b) => a.soldAt.localeCompare(b.soldAt));
        if (!pending.length) { cleanup(); return; }
        syncing = true;
        renderPill();
        let uploaded = 0;
        let token = csrf();
        try {
            for (const s of pending) {
                let r;
                try { r = await postSale(s, token); } catch (_) { setOffline(true); break; }
                if (r.status === 419) { token = await freshToken(); try { r = await postSale(s, token); } catch (_) { break; } }
                if (r.status === 401 || r.status === 419 || r.redirected) { authProblem = true; break; }
                authProblem = false;
                let j = {};
                try { j = await r.json(); } catch (_) {}
                s.tries = (s.tries || 0) + 1;
                if (r.ok && j.success) {
                    s.status = 'synced'; s.orderId = j.data?.order_id || null; s.error = null; s.syncedAt = new Date().toISOString();
                    uploaded++;
                } else if (j?.data?.permanent) {
                    s.status = 'failed'; s.error = j.message || 'Could not upload this sale.';
                    beep('error');
                } else {
                    s.error = j.message || ('Upload failed (' + r.status + '), will retry.');
                }
                await salePut(s);
            }
        } finally {
            syncing = false;
            renderPill();
        }
        if (uploaded) {
            beep('notify');
            toast(`${uploaded} offline sale${uploaded > 1 ? 's' : ''} uploaded.`, 'success');
            refreshCatalogueSoon(2000);
        }
    }
    async function cleanup() {
        const old = Date.now() - 3 * 86400000;
        for (const s of await salesAll()) if (s.status === 'synced' && new Date(s.syncedAt || s.soldAt).getTime() < old) await saleDel(s.ref);
    }
    setInterval(() => syncSoon(10), 30000);

    // ───────────────────────── axios: answer from this device when offline ─────────────────────────
    function keyOf(config) {
        return 'get:' + path(config.url) + '?' + JSON.stringify(config.params || {});
    }
    async function offlineAnswer(config) {
        const m = (config.method || 'get').toLowerCase();
        const p = path(config.url);
        if (m === 'get') {
            if (p === P.products) return axRes(config, await localSearch(config));
            if (p === P.barcode) return axRes(config, await localBarcode(config));
            const hit = await kvGet(keyOf(config));
            if (hit) return axRes(config, hit);
            throw axErr('No internet - this needs a connection.');
        }
        if (m === 'post' && p === P.orders) return queueSale(config);
        throw axErr('No internet - this needs a connection. You can still bill cash/UPI sales; they upload automatically later.');
    }
    function install() {
        const ax = window.axios;
        if (!ax) return setTimeout(install, 30);
        const real = typeof ax.getAdapter === 'function' ? ax.getAdapter(ax.defaults.adapter) : ax.defaults.adapter;
        ax.defaults.adapter = async function (config) {
            if (offline) return offlineAnswer(config);
            try {
                const res = await real(config);
                const m = (config.method || 'get').toLowerCase();
                const p = path(config.url);
                if (m === 'get' && res.status === 200 && p !== P.products) kvSet(keyOf(config), res.data);
                if (m === 'get' && p === P.barcode && res.data?.data?.product) beep('scan');
                if (m === 'post' && p === P.parked && res.status < 300) beep('hold');
                return res;
            } catch (e) {
                if (!e.response && (e.code === 'ERR_NETWORK' || e.message === 'Network Error' || !navigator.onLine)) {
                    setOffline(true);
                    return offlineAnswer(config);
                }
                throw e;
            }
        };
    }
    install();

    // ───────────────────────── beeps from what the screen shows ─────────────────────────
    function watchScreen() {
        const mo = new MutationObserver((muts) => {
            for (const m of muts) {
                if (m.type === 'childList') {
                    m.addedNodes.forEach((n) => {
                        if (n.nodeType !== 1) return;
                        const pop = n.classList?.contains('swal2-popup') ? n : n.querySelector?.('.swal2-popup');
                        if (pop) {
                            const c = pop.className;
                            if (/swal2-icon-success/.test(c)) beep('success');
                            else if (/swal2-icon-(error|warning)/.test(c)) beep('error');
                            else beep('notify');
                            return;
                        }
                        if (n.matches?.('.alert-success') && n.closest('#pos-toast-host')) beep('success');
                        else if (n.matches?.('.alert-danger, .toast-error')) beep('error');
                        else if (n.matches?.('.toast, .alert-info, .notification-item')) beep('notify');
                    });
                } else if (m.type === 'attributes' && m.target.id && /error/i.test(m.target.id)) {
                    const t = m.target;
                    if (!t.classList.contains('d-none') && (t.textContent || '').trim() && /d-none/.test(m.oldValue || '')) beep('error');
                }
            }
        });
        mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
    }

    // ───────────────────────── status pill ─────────────────────────
    let pill = null;
    let panel = null;
    function toast(msg, kind) {
        try {
            if (window.Swal) { window.Swal.fire({ toast: true, position: 'top-end', timer: 3500, showConfirmButton: false, icon: kind || 'info', title: msg }); return; }
        } catch (_) {}
    }
    async function renderPill() {
        if (!pill) return;
        const sales = await salesAll();
        const pending = sales.filter((s) => s.status === 'pending').length;
        const failed = sales.filter((s) => s.status === 'failed').length;
        const cat = await kvGet('cat:' + storeIdNow());
        let dot = '#16a34a';
        let text = 'Online';
        if (offline) { dot = '#dc2626'; text = 'Offline - billing saved on this device'; }
        if (syncing) { dot = '#2563eb'; text = 'Uploading offline sales…'; }
        if (authProblem) { dot = '#d97706'; text = 'Sign in again to upload offline sales'; }
        const extra = [pending ? `${pending} waiting to upload` : '', failed ? `<b style="color:#dc2626">${failed} need attention</b>` : ''].filter(Boolean).join(' · ');
        pill.innerHTML = `<span style="width:9px;height:9px;border-radius:50%;background:${dot};display:inline-block"></span><span>${text}${extra ? ' · ' + extra : ''}</span>`
            + `<button type="button" data-mv="mute" title="${muted ? 'Sounds off' : 'Sounds on'}" style="border:0;background:none;padding:0 0 0 4px;cursor:pointer;font-size:14px">${muted ? '🔕' : '🔔'}</button>`;
        pill.title = cat ? 'Products saved for offline use: ' + new Date(cat.at).toLocaleString('en-IN') : 'Products not saved for offline use yet';
        if (panel && panel.style.display !== 'none') renderPanel();
    }
    async function renderPanel() {
        const sales = (await salesAll()).sort((a, b) => b.soldAt.localeCompare(a.soldAt)).slice(0, 50);
        const label = { pending: '<span style="color:#d97706">Waiting</span>', synced: '<span style="color:#16a34a">Uploaded</span>', failed: '<span style="color:#dc2626">Not uploaded</span>' };
        panel.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><b>Offline sales on this device</b><button type="button" data-mv="close" style="border:0;background:none;font-size:18px;cursor:pointer">×</button></div>`
            + (sales.length ? sales.map((s) => `<div style="border-top:1px solid #eee;padding:6px 0;font-size:12px"><div style="display:flex;justify-content:space-between"><span>${new Date(s.soldAt).toLocaleString('en-IN')}</span><b>${money(s.receipt.total)}</b></div>`
                + `<div style="display:flex;justify-content:space-between;gap:6px"><span>${label[s.status] || s.status}${s.orderId ? ' · Order #' + s.orderId : ''}</span><span><a href="#" data-mv="receipt" data-ref="${esc(s.ref)}">Receipt</a>`
                + (s.status === 'failed' ? ` · <a href="#" data-mv="retry" data-ref="${esc(s.ref)}">Retry</a> · <a href="#" data-mv="remove" data-ref="${esc(s.ref)}" style="color:#dc2626">Remove</a>` : '') + `</span></div>`
                + (s.error && s.status !== 'synced' ? `<div style="color:#dc2626">${esc(s.error)}</div>` : '') + `</div>`).join('')
                : '<div style="font-size:12px;color:#666">No offline sales. When the internet is down you can keep billing cash and UPI sales; they are saved here and uploaded automatically.</div>')
            + `<div style="margin-top:8px;display:flex;gap:6px"><button type="button" data-mv="sync" class="btn btn-sm btn-outline-dark">Upload now</button><button type="button" data-mv="refresh" class="btn btn-sm btn-outline-dark">Update product list</button></div>`;
    }
    function buildUi() {
        pill = document.createElement('div');
        pill.id = 'mv-pos-net';
        pill.setAttribute('role', 'status');
        pill.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2000;background:#fff;border:1px solid #d1d5db;border-radius:999px;padding:6px 12px;font:12px system-ui,sans-serif;color:#111827;display:flex;align-items:center;gap:7px;box-shadow:0 4px 14px rgba(0,0,0,.12);cursor:pointer;max-width:calc(100vw - 24px)';
        panel = document.createElement('div');
        panel.style.cssText = 'position:fixed;left:12px;bottom:52px;z-index:2001;background:#fff;border:1px solid #d1d5db;border-radius:12px;padding:12px;width:340px;max-width:calc(100vw - 24px);max-height:60vh;overflow:auto;box-shadow:0 10px 30px rgba(0,0,0,.18);font:13px system-ui,sans-serif;color:#111827;display:none';
        document.body.append(pill, panel);
        pill.addEventListener('click', (e) => {
            if (e.target.closest('[data-mv="mute"]')) {
                muted = !muted;
                localStorage.setItem('mv_pos_mute', muted ? '1' : '0');
                if (!muted) beep('notify');
                renderPill();
                return;
            }
            panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
            renderPanel();
        });
        panel.addEventListener('click', async (e) => {
            const b = e.target.closest('[data-mv]');
            if (!b) return;
            e.preventDefault();
            const ref = b.dataset.ref;
            const act = b.dataset.mv;
            if (act === 'close') panel.style.display = 'none';
            if (act === 'receipt') openOfflineReceipt(ref);
            if (act === 'sync') { if (offline) await probe(); syncAll(); }
            if (act === 'refresh') { if (offline) await probe(); refreshCatalogue().then(() => toast('Product list saved for offline use.', 'success')); }
            if (act === 'retry') { const s = await saleGet(ref); if (s) { s.status = 'pending'; s.error = null; await salePut(s); syncSoon(100); renderPanel(); } }
            if (act === 'remove' && confirm('Remove this sale from this device? It has NOT been uploaded, so it will not appear in reports.')) { await saleDel(ref); renderPill(); }
        });
        document.getElementById('pos-store-select')?.addEventListener('change', () => refreshCatalogueSoon(500));
        renderPill();
    }

    // ───────────────────────── service worker (keeps the POS screen on this device) ─────────────────────────
    async function registerSw() {
        if (!('serviceWorker' in navigator)) return;
        try {
            const reg = await navigator.serviceWorker.register('/pos-sw.js', { scope: '/seller/pos' });
            const sw = reg.active || reg.installing || reg.waiting;
            const send = (w) => {
                const urls = performance.getEntriesByType('resource').map((r) => r.name)
                    .filter((u) => /\.(css|js|woff2?|ttf|png|jpe?g|webp|svg|ico)(\?|$)/i.test(u) && !/\/api\//.test(u));
                w.postMessage({ type: 'mv-precache', urls: [{ page: true, url: location.origin + location.pathname }, ...urls] });
            };
            if (sw && sw.state === 'activated') send(sw);
            else navigator.serviceWorker.ready.then((r) => r.active && send(r.active));
        } catch (e) { console.warn('POS offline: service worker not registered', e); }
    }

    function start() {
        buildUi();
        watchScreen();
        if (navigator.onLine) probe();
        registerSw();
        refreshCatalogueSoon(2500);
        syncSoon(4000);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
