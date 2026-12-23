/*
 * MAHAVARNA POS - Sales orders shared by every POS login.
 *  Save cart as a sales order -> share on WhatsApp -> customer approves (or asks for changes)
 *  -> open, edit, share again -> bill it (converts to the final tax invoice).
 * Any POS user can open, edit, share, bill or delete any sales order.
 */
(function () {
    'use strict';
    const CFG = window.__POS_CONFIG__ || {};
    const LIST = CFG.salesOrdersUrl || '/seller/pos/api/sales-orders';
    const U = (t, id) => String(t || '').replace('__ID__', encodeURIComponent(id));
    const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const beep = (k) => { try { window.MVPosBeep && window.MVPosBeep(k); } catch (_) {} };
    const ax = () => window.axios;
    const errMsg = (e, d) => e?.response?.data?.message || e?.message || d;
    const STATUS = {
        draft: ['Draft', '#6b7280', '#f3f4f6'],
        shared: ['Sent to customer', '#92400e', '#fef3c7'],
        approved: ['Approved', '#166534', '#dcfce7'],
        invoiced: ['Billed', '#3730a3', '#e0e7ff'],
    };
    const badge = (s) => { const [t, c, b] = STATUS[s] || STATUS.draft; return `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;color:${c};background:${b}">${t}</span>`; };

    let current = null; // the sales order now in the cart {id, so_number, status, customer_name}
    try { current = JSON.parse(sessionStorage.getItem('mv_pos_so') || 'null'); } catch (_) {}
    const setCurrent = (so) => {
        current = so ? { id: so.id, so_number: so.so_number, status: so.status, customer_name: so.customer_name } : null;
        try { current ? sessionStorage.setItem('mv_pos_so', JSON.stringify(current)) : sessionStorage.removeItem('mv_pos_so'); } catch (_) {}
        renderBanner();
        renderSaveBtn();
    };

    // ───────── overlay dialog ─────────
    let ov = null;
    function dialog(html, width) {
        close();
        ov = document.createElement('div');
        ov.style.cssText = 'position:fixed;inset:0;z-index:3000;background:rgba(15,23,42,.45);display:flex;align-items:flex-start;justify-content:center;padding:4vh 10px;overflow:auto';
        ov.innerHTML = `<div style="background:#fff;border-radius:14px;width:${width || 560}px;max-width:100%;box-shadow:0 20px 50px rgba(0,0,0,.25);font:14px system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#111827">${html}</div>`;
        ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
        document.body.appendChild(ov);
        return ov.firstElementChild;
    }
    function close() { if (ov) { ov.remove(); ov = null; } }
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && ov) close(); });
    const head = (t) => `<div style="display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid #eee"><b style="font-size:16px">${t}</b><button type="button" data-x="close" style="border:0;background:none;font-size:22px;cursor:pointer;line-height:1">×</button></div>`;

    // ───────── save the cart as a sales order ─────────
    function saveDialog() {
        if (!window.MVPos || !window.MVPos.size()) { window.MVPos?.error?.('Cart is empty.'); beep('error'); return; }
        const p = window.MVPos.payload();
        const name = p.walkin?.name || current?.customer_name || '';
        const mobile = p.walkin?.mobile || '';
        const box = dialog(head(current ? `Update sales order ${esc(current.so_number)}` : 'Save as sales order') + `
            <div style="padding:16px">
                <div style="color:#6b7280;margin-bottom:10px">${current ? 'Saving changes sends this order back to <b>Draft</b>. Share it again so the customer approves the latest version.' : 'The order is not billed yet. Share it with the customer on WhatsApp and bill it after they approve and pay.'}</div>
                <label style="display:block;font-weight:600;margin-bottom:4px">Customer name</label>
                <input id="mv-so-name" class="form-control" value="${esc(name)}" maxlength="255">
                <label style="display:block;font-weight:600;margin:10px 0 4px">Customer WhatsApp / mobile</label>
                <input id="mv-so-mobile" class="form-control" value="${esc(mobile)}" inputmode="tel" maxlength="32" placeholder="10-digit mobile">
                <label style="display:block;font-weight:600;margin:10px 0 4px">Note for staff <span style="color:#6b7280;font-weight:400">(optional)</span></label>
                <input id="mv-so-label" class="form-control" maxlength="120" value="${esc(p.label || '')}">
                <div style="margin-top:12px;display:flex;justify-content:space-between;font-size:15px"><span>${p.items.length} items · Qty ${p.items.reduce((a, i) => a + i.quantity, 0)}</span><b>${money(p.amount)}</b></div>
                <div id="mv-so-err" style="color:#dc2626;margin-top:8px;display:none"></div>
            </div>
            <div style="padding:12px 16px;border-top:1px solid #eee;display:flex;gap:8px;justify-content:flex-end">
                <button type="button" data-x="close" class="btn">Cancel</button>
                <button type="button" data-x="save" class="btn btn-dark">Save order</button>
                <button type="button" data-x="save-share" class="btn btn-success">Save &amp; share on WhatsApp</button>
            </div>`, 480);
        box.addEventListener('click', async (e) => {
            const b = e.target.closest('[data-x]');
            if (!b) return;
            if (b.dataset.x === 'close') return close();
            const share = b.dataset.x === 'save-share';
            const nm = box.querySelector('#mv-so-name').value.trim();
            const mb = box.querySelector('#mv-so-mobile').value.trim();
            const err = box.querySelector('#mv-so-err');
            if (share && mb.replace(/\D/g, '').length < 10) { err.textContent = 'Enter the customer\'s 10-digit WhatsApp number to share.'; err.style.display = 'block'; beep('error'); return; }
            b.disabled = true;
            try {
                const payload = Object.assign(window.MVPos.payload(box.querySelector('#mv-so-label').value.trim()), { id: current?.id || null, customer_name: nm || null, customer_mobile: mb || null });
                if (nm && !payload.walkin.name && !payload.customer) payload.walkin.name = nm;
                if (mb && !payload.walkin.mobile && !payload.customer) payload.walkin.mobile = mb;
                const res = await ax().post(LIST, payload);
                const so = res.data.data;
                setCurrent(so);
                beep('success');
                close();
                if (share) await shareOrder(so.id); else toast(`Sales order ${so.so_number} saved.`);
            } catch (ex) {
                err.textContent = errMsg(ex, 'Could not save the sales order.'); err.style.display = 'block'; beep('error');
                if (ex?.response?.status === 404 && current) setCurrent(null);
            } finally { b.disabled = false; }
        });
        setTimeout(() => box.querySelector('#mv-so-name')?.focus(), 50);
    }

    async function shareOrder(id) {
        const w = window.open('', '_blank');
        try {
            const res = await ax().post(U(CFG.salesOrderShareUrlT, id));
            const d = res.data.data;
            if (w) w.location.href = d.whatsapp; else window.open(d.whatsapp, '_blank');
            if (current && current.id === id) setCurrent(Object.assign({}, current, { status: d.status }));
            toast('Opened WhatsApp with the order details.');
        } catch (ex) {
            if (w) w.close();
            window.MVPos?.error?.(errMsg(ex, 'Could not share the order.')); beep('error');
        }
    }

    // ───────── list of sales orders (all POS users) ─────────
    let listState = { all: false, q: '' };
    async function openList() {
        const box = dialog(head('Sales orders <span style="font-weight:400;color:#6b7280;font-size:13px">· shared by all POS users</span>') + `
            <div style="padding:12px 16px;display:flex;gap:8px;flex-wrap:wrap">
                <input id="mv-so-q" class="form-control" style="flex:1;min-width:180px" placeholder="Search order no., customer, mobile" value="${esc(listState.q)}">
                <select id="mv-so-all" class="form-select" style="width:auto"><option value="0">Open orders</option><option value="1" ${listState.all ? 'selected' : ''}>All (incl. billed)</option></select>
            </div>
            <div id="mv-so-list" style="padding:0 16px 16px;max-height:65vh;overflow:auto"><div style="color:#6b7280;padding:20px;text-align:center">Loading…</div></div>`, 820);
        box.addEventListener('click', onListClick);
        let t = null;
        box.querySelector('#mv-so-q').addEventListener('input', (e) => { listState.q = e.target.value; clearTimeout(t); t = setTimeout(loadList, 300); });
        box.querySelector('#mv-so-all').addEventListener('change', (e) => { listState.all = e.target.value === '1'; loadList(); });
        loadList();
    }
    let rowsById = new Map();
    async function loadList() {
        const el = document.getElementById('mv-so-list');
        if (!el) return;
        try {
            const res = await ax().get(LIST, { params: { q: listState.q || undefined, all: listState.all ? 1 : undefined } });
            const rows = res.data.data.rows || [];
            rowsById = new Map(rows.map((r) => [r.id, r]));
            if (!rows.length) { el.innerHTML = '<div style="color:#6b7280;padding:24px;text-align:center">No sales orders. Add items to the cart and press <b>Save as order</b>.</div>'; return; }
            el.innerHTML = rows.map((r) => {
                const upd = r.updated_at ? new Date(r.updated_at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '';
                const isCur = current && current.id === r.id;
                return `<div style="border:1px solid ${isCur ? '#16a34a' : '#e5e7eb'};border-radius:10px;padding:10px 12px;margin-bottom:8px">
                    <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
                        <div><b>${esc(r.so_number)}</b> ${badge(r.status)} ${isCur ? '<span style="color:#16a34a;font-size:12px;font-weight:700">· in the cart now</span>' : ''}
                            <div>${esc(r.customer_name || 'Customer')}${r.customer_mobile ? ' · ' + esc(r.customer_mobile) : ''}</div>
                            <div style="color:#6b7280;font-size:12px">${r.item_count} items · Qty ${r.qty}${r.label ? ' · ' + esc(r.label) : ''}</div>
                            <div style="color:#6b7280;font-size:12px">Created by ${esc(r.created_by || '—')}${r.updated_by && r.updated_by !== r.created_by ? ' · last edited by ' + esc(r.updated_by) : ''} · ${esc(upd)}${r.version > 1 ? ' · version ' + r.version : ''}</div>
                        </div>
                        <div style="text-align:right"><div style="font-size:17px;font-weight:800">${money(r.amount)}</div></div>
                    </div>
                    ${r.status === 'invoiced' ? '' : `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
                        <button type="button" class="btn btn-sm btn-dark" data-a="open" data-id="${r.id}">Open / edit</button>
                        <button type="button" class="btn btn-sm btn-success" data-a="share" data-id="${r.id}">Share on WhatsApp</button>
                        ${r.status !== 'approved' ? `<button type="button" class="btn btn-sm btn-outline-success" data-a="approve" data-id="${r.id}">Customer approved</button>` : ''}
                        <button type="button" class="btn btn-sm btn-primary" data-a="bill" data-id="${r.id}">Bill now</button>
                        <button type="button" class="btn btn-sm btn-outline-danger ms-auto" data-a="del" data-id="${r.id}">Delete</button>
                    </div>`}
                </div>`;
            }).join('');
        } catch (ex) {
            el.innerHTML = `<div style="color:#dc2626;padding:20px;text-align:center">${esc(errMsg(ex, 'Could not load sales orders.'))}</div>`;
        }
    }
    async function onListClick(e) {
        if (e.target.closest('[data-x="close"]')) return close();
        const b = e.target.closest('[data-a]');
        if (!b) return;
        const id = parseInt(b.dataset.id, 10);
        const r = rowsById.get(id);
        if (!r) return;
        const a = b.dataset.a;
        if (a === 'open' || a === 'bill') {
            window.MVPos.resume(r.payload);
            setCurrent(r);
            close();
            if (a === 'bill') {
                if (r.status !== 'approved') toast('Note: the customer has not approved this order yet.', 'warning');
                setTimeout(() => document.getElementById('pos-checkout-btn')?.click(), 400);
            } else toast(`${r.so_number} opened. Change items, then press "Update order".`);
        } else if (a === 'share') {
            await shareOrder(id); loadList();
        } else if (a === 'approve') {
            try { await ax().post(U(CFG.salesOrderStatusUrlT, id), { status: 'approved' }); beep('success'); if (current?.id === id) setCurrent(Object.assign({}, current, { status: 'approved' })); loadList(); }
            catch (ex) { window.MVPos.error(errMsg(ex, 'Could not update.')); }
        } else if (a === 'del') {
            if (!confirm(`Delete sales order ${r.so_number}? This cannot be undone.`)) return;
            try { await ax().delete(U(CFG.salesOrderDeleteUrlT, id)); if (current?.id === id) setCurrent(null); beep('hold'); loadList(); }
            catch (ex) { window.MVPos.error(errMsg(ex, 'Could not delete.')); }
        }
    }

    // When the order in the cart is billed, it becomes the final tax invoice.
    window.MVPos = window.MVPos || {};
    window.MVPos.onSale = async function (order) {
        if (!current || !order || !order.id || String(order.id).startsWith('OFF-')) {
            if (current && order && String(order.id).startsWith('OFF-')) toast('Billed offline. Mark the sales order as billed when the internet is back.', 'warning');
            return;
        }
        const so = current;
        setCurrent(null);
        try { await ax().post(U(CFG.salesOrderStatusUrlT, so.id), { status: 'invoiced', order_id: order.id }); toast(`${so.so_number} billed as order #${order.id}.`, 'success'); }
        catch (_) {}
    };

    // ───────── UI pieces ─────────
    function toast(msg, icon) {
        try { if (window.Swal) { window.Swal.fire({ toast: true, position: 'top-end', timer: 3500, showConfirmButton: false, icon: icon || 'success', title: msg }); return; } } catch (_) {}
    }
    let banner = null;
    function renderBanner() {
        if (!banner) return;
        if (!current) { banner.style.display = 'none'; return; }
        banner.style.display = 'flex';
        banner.innerHTML = `<span>Sales order <b>${esc(current.so_number)}</b>${current.customer_name ? ' · ' + esc(current.customer_name) : ''} ${badge(current.status)}</span>
            <span style="display:flex;gap:6px;margin-left:auto"><button type="button" class="btn btn-sm btn-success" data-b="share">Share</button><button type="button" class="btn btn-sm" data-b="close">Close order</button></span>`;
    }
    let saveBtn = null;
    function renderSaveBtn() {
        if (!saveBtn) return;
        saveBtn.textContent = current ? 'Update order' : 'Save as order';
        saveBtn.title = current ? 'Save changes to ' + current.so_number : 'Save the cart as a sales order (not billed yet)';
    }
    function build() {
        const hold = document.getElementById('pos-hold-btn');
        if (hold && !document.getElementById('mv-so-save')) {
            saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            saveBtn.id = 'mv-so-save';
            saveBtn.className = 'btn flex-shrink-0';
            saveBtn.disabled = hold.disabled;
            hold.after(saveBtn);
            saveBtn.addEventListener('click', saveDialog);
            // Cart emptied (held, cleared or billed): the sales order is no longer in the cart.
            new MutationObserver(() => { saveBtn.disabled = hold.disabled; if (hold.disabled && current && !window.MVPos.size()) setCurrent(null); }).observe(hold, { attributes: true, attributeFilter: ['disabled'] });
            renderSaveBtn();
        }
        const held = document.getElementById('pos-held-btn');
        if (held && !document.getElementById('mv-so-list-btn')) {
            const li = document.createElement('li');
            li.innerHTML = '<button type="button" id="mv-so-list-btn" class="dropdown-item d-flex align-items-center gap-2"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="icon"><path d="M9 5h-2a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-12a2 2 0 0 0 -2 -2h-2"/><rect x="9" y="3" width="6" height="4" rx="2"/><path d="M9 12h6M9 16h6"/></svg>Sales orders</button>';
            held.closest('li').before(li);
            li.querySelector('button').addEventListener('click', openList);
        }
        // big button next to the action menu so it is one tap away
        const bar = document.querySelector('.pos-action-bar');
        if (bar && !document.getElementById('mv-so-top')) {
            const t = document.createElement('button');
            t.type = 'button'; t.id = 'mv-so-top'; t.className = 'btn'; t.title = 'Sales orders (all POS users)';
            t.innerHTML = 'Orders';
            bar.prepend(t);
            t.addEventListener('click', openList);
        }
        banner = document.createElement('div');
        banner.id = 'mv-so-banner';
        banner.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:1900;background:#fff;border:1.5px solid #16a34a;border-radius:12px;padding:8px 12px;display:none;align-items:center;gap:10px;box-shadow:0 6px 20px rgba(0,0,0,.12);font:13px system-ui,sans-serif;max-width:calc(100vw - 20px)';
        document.body.appendChild(banner);
        banner.addEventListener('click', (e) => {
            const b = e.target.closest('[data-b]');
            if (!b || !current) return;
            if (b.dataset.b === 'share') shareOrder(current.id);
            if (b.dataset.b === 'close' && confirm('Close this sales order and clear the cart? Unsaved changes are lost; the saved order stays in Sales orders.')) { window.MVPos.reset(); setCurrent(null); }
        });
        renderBanner();
        if (new URLSearchParams(location.search).get('orders') === '1') openList();
    }
    function start() { if (!window.MVPos || !window.MVPos.payload) return setTimeout(start, 100); build(); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
