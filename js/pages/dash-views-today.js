(function () {
  'use strict';
  var OD = window.OD;
  var MM = window.MM;
  var esc = OD.esc;
  OD.views = OD.views || {};

  var S = (OD.session = OD.session || {});
  S.status = S.status || {};
  S.texted = S.texted || {};
  S.log = S.log || [];
  S.approved = S.approved || {};
  S.replied = S.replied || {};
  S.done = S.done || {};
  S.recovered = S.recovered || {};
  OD.ui = OD.ui || { customersSeg: 'resellers', ordersSeg: 'open' };

  /* ---------- Real texting through the store (Twilio). Falls back to the preview when the store is not reachable. ---------- */
  S.srv = S.srv || {};
  S.queued = S.queued || {};
  var API = (OD.textApi = OD.textApi || { base: window.OD_TEXT_BASE || '/wp-json/mm/v1/owner/texts', live: null, info: null, bootP: null });
  OD.wooId = function (orderId) {
    var m = /^ord_(\d+)$/.exec(String(orderId));
    return m ? parseInt(m[1], 10) : null;
  };
  API.call = function (path, method, body) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, 25000) : null;
    var opts = { method: method || 'GET', credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' } };
    if (ctl) opts.signal = ctl.signal;
    if (opts.method !== 'GET') {
      opts.headers['Content-Type'] = 'application/json';
      opts.headers['X-MM-Owner'] = '1';
      opts.body = JSON.stringify(body || {});
    }
    return fetch(API.base + path, opts)
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { http: r.status, json: j }; }); })
      .catch(function () { return { http: 0, json: null }; })
      .then(function (x) { if (timer) clearTimeout(timer); return x; });
  };
  API.applyInfo = function (info) {
    API.info = info;
    var M = OD.data && OD.data.messages;
    if (!M) return;
    M.log = (info.log || []).map(function (l) {
      return { id: l.id, order_number: l.order_number, customer_label: l.customer_label, template: l.template, sent_at: l.sent_at, state: l.state, failure_reason: l.failure_reason, triggered_by: l.triggered_by };
    });
    var sent = 0, failed = 0;
    M.log.forEach(function (l) { if (l.state === 'sent') sent++; else if (l.state === 'failed') failed++; });
    M.texts_30d = { sent: sent, delivered: sent, failed: failed, sample: false };
    if (M.opt_in) { M.opt_in.opted_out = info.opted_out; M.opt_in.sample = false; }
    S.log = [];
    if (OD.data.settings && OD.data.settings.texts) OD.data.settings.texts.send_pickup_ready_automatically = !!(info.settings && info.settings.enabled && info.settings.auto_ready);
  };
  API.probe = function () {
    if (API.live !== null) return Promise.resolve(API.live);
    if (!API.probing) {
      API.probing = API.call('', 'GET').then(function (x) {
        API.live = !!(x.json && x.json.ok === true && x.json.settings);
        if (API.live) API.applyInfo(x.json);
        return API.live;
      });
    }
    return API.probing;
  };
  API.loadStates = function () {
    var ids = [];
    (OD.data.queue.queue || []).forEach(function (q) { var w = OD.wooId(q.order_id); if (w) ids.push(w); });
    if (!ids.length) return Promise.resolve();
    return API.call('/orders?ids=' + ids.slice(0, 60).join(','), 'GET').then(function (x) {
      if (!x.json || x.json.ok !== true) return;
      Object.keys(x.json.orders || {}).forEach(function (k) { S.srv['ord_' + k] = x.json.orders[k]; });
      document.dispatchEvent(new CustomEvent('od:changed', { detail: { silent: true } }));
    });
  };
  API.refreshInfo = function () {
    return API.call('', 'GET').then(function (x) {
      if (x.json && x.json.ok === true) API.applyInfo(x.json);
    });
  };
  // Safe to call from every view: runs once, then the dashboard knows who opted in and what was already texted.
  OD.textBoot = function () {
    if (!API.bootP) {
      API.bootP = API.probe().then(function (live) {
        if (!live) return;
        return API.loadStates().then(function () { document.dispatchEvent(new CustomEvent('od:changed', { detail: { silent: true } })); });
      });
    }
    return API.bootP;
  };
  OD.textLive = function () { return API.live === true; };

  OD.nowLabel = function () {
    try {
      return OD.now().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' });
    } catch (e) {
      return '';
    }
  };

  var _cust = null;
  OD.custMap = function () {
    if (!_cust) {
      _cust = {};
      OD.data.customers.customers.forEach(function (c) { _cust[c.id] = c; });
    }
    return _cust;
  };
  var _orders = null;
  OD.orderById = function (id) {
    if (!_orders) {
      _orders = {};
      OD.data.orders.orders.forEach(function (o) { _orders[o.id] = o; });
    }
    return _orders[id];
  };

  OD.eff = function (o) {
    var id = o.order_id || o.id;
    var status = S.status[id] || o.status;
    var text = S.texted[id] ? { state: 'sent', sent_at_label: S.texted[id] } : o.pickup_text;
    var srv = S.srv[id];
    if (srv && !S.texted[id]) {
      if (!srv.consent) text = { state: 'not_opted_in' };
      else if (srv.opted_out) text = { state: 'not_opted_in', opted_out: true };
      else if (srv.ready_at) text = { state: 'sent', sent_at: srv.ready_at };
      else if (S.queued[id]) text = { state: 'queued', label: S.queued[id] };
      else text = { state: 'not_sent' };
    } else if (!S.texted[id] && S.queued[id]) {
      text = { state: 'queued', label: S.queued[id] };
    }
    if (!srv && status !== o.status && status === 'ready' && !S.texted[id]) {
      var base = OD.orderById(id);
      var cust = base ? OD.custMap()[base.customer_id] : null;
      text = cust && cust.sms_opt_in === false ? { state: 'not_opted_in' } : { state: 'not_sent' };
    }
    return { status: status, text: text };
  };

  function changed(detail) {
    document.dispatchEvent(new CustomEvent('od:changed', { detail: detail || {} }));
  }
  OD.changed = changed;

  function lookup(orderId) {
    var o = OD.orderById(orderId);
    if (o) return { label: o.customer_label, num: o.number };
    var q = (OD.data.queue.queue || []).filter(function (x) { return x.order_id === orderId; })[0];
    return { label: q ? q.customer_label : 'customer', num: q ? q.number : orderId };
  }
  function btnBusy(btn, on) {
    if (!btn) return;
    btn.classList.toggle('is-sending', on);
    btn.disabled = on;
  }
  var KIND_LABEL = { ready: 'ready', reminder: 'reminder', art: 'art' };
  // Sends one text. Returns a Promise of { ok, state, message, preview }. With a real store behind the dashboard it goes
  // out through Twilio; on the preview copy (or for sample orders) it only shows what would happen and says so.
  OD.sendText = function (orderId, btn, kind, quiet, extra) {
    var info = lookup(orderId);
    var label = info.label, num = info.num;
    var wid = OD.wooId(orderId);
    var k = kind && KIND_LABEL[kind] ? kind : 'ready';
    btnBusy(btn, true);
    var preview = function () {
      return new Promise(function (resolve) {
        var finish = function () {
          var t = OD.nowLabel();
          if (!kind || kind === 'ready' || kind === 'reminder') S.texted[orderId] = t;
          S.log.unshift({ id: 'sess_' + Date.now(), order_number: num, customer_label: label, template: kind || 'ready', sent_at_label: t, state: 'delivered', triggered_by: 'Sent by you from the dashboard (preview)' });
          if (!quiet) OD.toast('Text sent to ' + label + ' about ' + num + '. This is a preview, nothing was really sent.', { icon: 'send' });
          btnBusy(btn, false);
          changed({ id: orderId });
          resolve({ ok: true, state: 'sent', preview: true, message: 'Preview only.' });
        };
        if (OD.reduce) finish();
        else setTimeout(finish, 700);
      });
    };
    if (wid == null) return preview();
    return API.probe().then(function (live) {
      if (!live) {
        btnBusy(btn, false);
        var msg = 'Nothing was sent. This copy of the dashboard is not connected to the store, so texts cannot go out from here.';
        if (!quiet) OD.toast(msg, { icon: 'warn' });
        return { ok: false, state: 'unavailable', message: msg };
      }
      return API.call('/send', 'POST', { order_id: wid, kind: k, issue: extra && extra.issue, resend: !!(extra && extra.resend) }).then(function (x) {
        var r = x.json;
        btnBusy(btn, false);
        if (!r || typeof r !== 'object') {
          var why = x.http === 401 || x.http === 403 ? 'You were signed out. Sign in again, then try once more.' : 'The store did not answer, so nothing was sent. Try again in a minute.';
          if (!quiet) OD.toast(why, { icon: 'warn' });
          return { ok: false, state: 'error', message: why };
        }
        var t = OD.nowLabel();
        var rec = S.srv[orderId] || (S.srv[orderId] = { consent: true });
        if (r.state === 'sent') {
          if (k === 'ready') { S.texted[orderId] = t; rec.ready_at = r.sent_at || new Date().toISOString(); S.status[orderId] = 'ready'; }
          if (k === 'reminder') rec.reminder_at = r.sent_at || '';
          delete S.queued[orderId];
        } else if (r.state === 'queued') {
          S.queued[orderId] = r.queued_for ? OD.timeOf(r.queued_for) + ' ' + OD.dateDow(r.queued_for) : 'at opening';
        } else if (r.state === 'already_sent') {
          rec.ready_at = r.sent_at || rec.ready_at || new Date().toISOString();
          S.texted[orderId] = r.sent_at ? OD.timeOf(r.sent_at) : t;
        } else if (r.state === 'not_opted_in') {
          rec.consent = false;
        } else if (r.state === 'opted_out') {
          rec.opted_out = true;
        }
        if (!quiet || !r.ok) OD.toast(r.message || (r.ok ? 'Done.' : 'That text did not go out.'), { icon: r.ok ? 'send' : 'alert' });
        return API.refreshInfo().then(function () { changed({ id: orderId }); return r; });
      });
    });
  };

  OD.markReady = function (orderId) {
    S.status[orderId] = 'ready';
    var o = OD.orderById(orderId);
    OD.toast((o ? o.number : 'Order') + ' is marked ready. You can text the customer now.', { icon: 'check' });
    changed({ id: orderId, ready: true });
  };

  OD.textButton = function (q, eff) {
    var id = q.order_id || q.id;
    if (eff.status === 'ready') {
      if (eff.text && eff.text.state === 'sent') {
        return '<span class="od-sent">' + OD.icon('check') + '<span>Texted ' + esc(eff.text.sent_at_label || OD.timeOf(eff.text.sent_at)) + '</span></span>';
      }
      if (eff.text && eff.text.state === 'not_opted_in') return '<span class="od-quiet">' + (eff.text.opted_out ? 'Replied STOP' : 'No text opt-in') + '</span>';
      if (eff.text && eff.text.state === 'queued') return '<span class="od-quiet">Text waits for ' + esc(eff.text.label) + '</span>';
      return '<button class="od-btn od-text-btn" type="button" data-send-text="' + id + '"><span class="od-btn__label">' + OD.icon('send') + 'Text: ready</span><span class="od-btn__spin" aria-hidden="true"></span></button>';
    }
    return '';
  };

  OD.rowPill = function (q, e) {
    if (e.status !== 'ready' && e.status !== 'picked_up' && e.status !== 'shipped') {
      if (q.risk === 'late') return OD.tonePill('Late', 'bad');
      if (q.risk === 'blocked') return OD.tonePill('Payment failed', 'bad');
      if (q.risk === 'art') return OD.tonePill('Art flagged', 'warn');
      if (q.risk === 'due_soon') return OD.tonePill('Due soon', 'warn');
    }
    return OD.pill(e.status);
  };

  OD.orderRow = function (x, i) {
    var e = OD.eff(x);
    var meta = x.customer_label + (x.gang_sheets ? ', ' + x.gang_sheets + ' sheet' + (x.gang_sheets > 1 ? 's' : '') : '');
    return (
      '<li class="od-row" data-row="' + x.order_id + '" style="--i:' + Math.min(i, 10) + '">' +
      '<button class="od-row__hit" type="button" data-open-order="' + x.order_id + '" aria-label="Open order ' + esc(x.number) + '"></button>' +
      '<span class="od-row__time">' + esc(OD.timeOf(x.promised_at)) + (x.dayLabel ? '<small>' + esc(x.dayLabel) + '</small>' : '') + '</span>' +
      '<div class="od-row__main"><p class="od-row__title">' + esc(x.number) + ' <span>' + esc(meta) + '</span></p><p class="od-row__sub">' + esc(x.summary) + '</p></div>' +
      '<div class="od-row__status">' + OD.rowPill(x, e) + '</div>' +
      '<div class="od-row__action">' + OD.textButton(x, e) + '</div></li>'
    );
  };

  /* ---------- Needs you ---------- */
  function queueItems() {
    return OD.data.queue.queue;
  }

  function goTo(route, seg) {
    if (route === 'customers') OD.ui.customersSeg = seg || 'resellers';
    if (route === 'orders') OD.ui.ordersSeg = seg || 'open';
    location.hash = '#/' + route;
  }

  function liveSite() { return !!(OD.textLive() || OD.isLive()); }

  function needsCandidates() {
    var D = OD.data;
    var out = [];
    queueItems().forEach(function (x) {
      var e = OD.eff(x);
      if (e.status === 'ready') return;
      if ((x.risk === 'late' || x.risk === 'art') && !S.done['late:' + x.order_id]) {
        out.push({ key: 'late:' + x.order_id, orderId: x.order_id, title: x.risk === 'art' ? x.number + ' for ' + x.customer_label + ' has an art problem' : x.number + ' for ' + x.customer_label + ' is late', sub: x.risk_reason, label: x.risk === 'art' ? 'Text about art' : (OD.textLive() ? 'Open order' : 'Text customer'), noDone: x.risk !== 'art' && OD.textLive(), run: function (btn, fin) {
          if (x.risk !== 'art' && OD.textLive()) { btn.disabled = false; OD.openOrder(x.order_id); return; }
          var issue = x.art_issue || 'some of the artwork may be low resolution or overlapping';
          if (OD.textLive() && OD.wooId(x.order_id)) {
            var ans = window.prompt('What should ' + x.customer_label + ' fix? This goes in the text.', issue);
            if (ans == null) { fin(false); return; }
            issue = ans;
          }
          OD.sendText(x.order_id, btn, 'art', false, { issue: issue }).then(function (r) { fin(r && r.ok ? undefined : false); });
        } });
      }
    });
    queueItems().forEach(function (x) {
      if (x.risk === 'blocked' && !S.done['pay:' + x.order_id]) {
        out.push({ key: 'pay:' + x.order_id, orderId: x.order_id, title: x.number + ': ' + x.customer_label + ' payment failed', sub: 'Not charged. A text with a retry link usually fixes it.', label: liveSite() ? 'Open order' : 'Text to retry', noDone: liveSite(), run: function (btn, fin) {
          if (liveSite()) { btn.disabled = false; OD.openOrder(x.order_id); return; }
          btn.classList.add('is-sending');
          setTimeout(function () { OD.toast('Retry link sent to ' + x.customer_label + '. This is a preview, nothing was really sent.', { icon: 'send' }); fin(); }, OD.reduce ? 0 : 700);
        } });
      }
    });
    var toText = queueItems().filter(function (x) {
      var e = OD.eff(x);
      return e.status === 'ready' && e.text && e.text.state === 'not_sent';
    });
    if (toText.length) {
      out.push({ key: 'texts', go: ['orders', 'ready'], title: toText.length + ' ready order' + (toText.length > 1 ? 's still need' : ' still needs') + ' a pickup text', sub: 'Customers do not know yet. One tap sends them all.', label: 'Text all ' + toText.length, run: function (btn, fin) {
        btn.classList.add('is-sending');
        var sent = 0, notSent = [], preview = false, i = 0, list = toText.slice();
        (function next() {
          if (i >= list.length) {
            if (preview) OD.toast('Pickup texts sent to ' + list.length + ' customers. This is a preview, nothing was really sent.', { icon: 'send' });
            else OD.toast('Texted ' + sent + ' of ' + list.length + ' customers.' + (notSent.length ? ' Not sent: ' + notSent.slice(0, 2).join(' ') + (notSent.length > 2 ? ' (and ' + (notSent.length - 2) + ' more)' : '') : ''), { icon: sent ? 'send' : 'alert' });
            fin(preview || sent > 0 ? undefined : false);
            return;
          }
          var x = list[i++];
          OD.sendText(x.order_id, null, undefined, true).then(function (r) {
            if (r && r.preview) preview = true;
            if (r && r.ok) sent++; else notSent.push(x.number + ': ' + (r && r.message ? r.message.replace(/\.$/, '') : 'did not send') + '.');
            setTimeout(next, OD.reduce ? 0 : (preview ? 220 : 250));
          });
        })();
      } });
    }
    // Ready for a day or more and no reminder yet (real store only).
    queueItems().forEach(function (x) {
      var srv = S.srv[x.order_id], e = OD.eff(x);
      if (!srv || !srv.ready_at || srv.reminder_at || e.status !== 'ready' || S.done['remind:' + x.order_id]) return;
      if (OD.now().getTime() - new Date(srv.ready_at).getTime() < 20 * 36e5) return;
      out.push({ key: 'remind:' + x.order_id, orderId: x.order_id, title: x.number + ' for ' + x.customer_label + ' is still waiting for pickup', sub: 'Texted ' + OD.dateDow(srv.ready_at) + ' ' + OD.timeOf(srv.ready_at) + '. A friendly reminder usually does it.', label: 'Text a reminder', run: function (btn, fin) {
        OD.sendText(x.order_id, btn, 'reminder').then(function (r) { fin(r && r.ok ? undefined : false); });
      } });
    });
    var quotes = D.messages.quotes.filter(function (q) { return q.state === 'new' && !S.replied[q.id]; }).sort(function (a, b) { return b.hours_waiting - a.hours_waiting; });
    if (quotes.length) {
      var q = quotes[0];
      out.push({ key: 'quote:' + q.id, go: ['customers', 'quotes'], title: q.label + ' is waiting on a quote', sub: q.summary + ', waiting ' + OD.ageText(q.hours_waiting), label: 'Reply', run: function (btn, fin) {
        btn.classList.add('is-sending');
        setTimeout(function () { S.replied[q.id] = true; OD.toast('Reply drafted to ' + q.label + ' from sales@mandmvinyl.com (preview).', { icon: 'send' }); fin(); }, OD.reduce ? 0 : 600);
      } });
    }
    var apps = D.customers.applications.filter(function (a) { return !S.approved[a.id]; });
    if (apps.length) {
      out.push({ key: 'apps', go: ['customers', 'applications'], title: apps.length + ' reseller application' + (apps.length > 1 ? 's are' : ' is') + ' waiting', sub: 'Approving unlocks their tier prices on the site.', label: 'Review', run: function () { goTo('customers', 'applications'); }, noDone: true });
    }
    queueItems().forEach(function (x) {
      var e = OD.eff(x);
      if (x.risk === 'due_soon' && e.status !== 'ready' && !S.done['soon:' + x.order_id]) {
        out.push({ key: 'soon:' + x.order_id, orderId: x.order_id, title: x.number + ' is due ' + OD.timeOf(x.promised_at), sub: x.customer_label + ' is ' + (e.status === 'new' ? 'not started yet' : e.status === 'art_check' ? 'in art check' : 'printing') + '.', label: 'Mark ready', run: function (btn, fin) { OD.markReady(x.order_id); fin(); } });
      }
    });
    D.customers.customers.filter(function (c) { return OD.isAccount(c) && c.cadence_status === 'slipping'; }).sort(function (a, b) { return b.spend_90d_cents - a.spend_90d_cents; }).forEach(function (c) {
      if (!S.done['nudge:' + c.id]) {
        out.push({ key: 'nudge:' + c.id, go: ['customers', 'resellers'], title: c.label + ' has gone quiet', sub: 'No order in ' + c.days_since_last_order + ' days. They usually order every ' + c.typical_gap_days + '.', label: 'Text a nudge', run: function (btn, fin) {
          if (liveSite()) { OD.toast('Nothing was sent. Texts to customers who have not ordered need their own Twilio approval and the customer\'s okay, so they are not turned on.', { icon: 'warn' }); fin(false); return; }
          btn.classList.add('is-sending');
          setTimeout(function () { OD.toast('Nudge sent to ' + c.label + '. This is a preview, nothing was really sent.', { icon: 'send' }); fin(); }, OD.reduce ? 0 : 700);
        } });
      }
    });
    return out;
  }
  OD.needsCandidates = needsCandidates;

  function nextReady() {
    var open = queueItems().filter(function (x) { return OD.eff(x).status !== 'ready'; }).sort(function (a, b) { return a.promised_at < b.promised_at ? -1 : 1; });
    return open[0] || null;
  }

  var shownNeeds = [];
  var needsLock = false;
  function needsHtml() {
    var all = needsCandidates();
    var top = all.slice(0, 5);
    shownNeeds = top;
    if (!top.length) {
      var nr = nextReady();
      return '<div class="od-caught"><svg class="od-caught__mark" viewBox="0 0 88 88" aria-hidden="true"><circle class="od-caught__halo" cx="44" cy="44" r="40"/><circle class="od-caught__ring" cx="44" cy="44" r="30" pathLength="1"/><path class="od-caught__check" d="m30 45 10 10 19-21" pathLength="1"/></svg><div class="od-caught__text"><b>You are all caught up.</b><span>Nothing needs you right now.</span></div></div>' +
        '<dl class="od-next"><div><dt>Next cutoff</dt><dd data-next-cutoff>Checking the clock...</dd></div><div><dt>Next order to be ready</dt><dd>' + (nr ? esc(nr.number + ' for ' + nr.customer_label + ', promised ' + OD.timeOf(nr.promised_at)) : 'Nothing in the shop right now') + '</dd></div></dl>';
    }
    return '<ul class="od-needs" data-needs-list>' + top.map(function (n, i) {
      return '<li class="od-need" data-need="' + esc(n.key) + '" style="--i:' + i + '"><span class="od-need__n">' + (i + 1) + '</span><div class="od-need__main"><p class="od-need__title">' + esc(n.title) + '</p><p class="od-need__sub" title="' + esc(n.sub) + '">' + esc(n.sub) + '</p></div><button class="od-btn" type="button" data-need-run="' + i + '"><span class="od-btn__label">' + esc(n.label) + '</span><span class="od-btn__spin" aria-hidden="true"></span></button></li>';
    }).join('') + '</ul>' + (all.length > 5 ? '<p class="od-more-note">' + (all.length - 5) + ' more will show up here as you clear these.</p>' : '');
  }

  /* ---------- Board ---------- */
  var BOARD = { seg: 'open', page: 0, per: 5 };
  function boardList() {
    return queueItems().filter(function (x) {
      var e = OD.eff(x);
      return BOARD.seg === 'ready' ? e.status === 'ready' : e.status !== 'ready';
    });
  }
  function boardHtml() {
    var q = boardList();
    var pages = Math.max(1, Math.ceil(q.length / BOARD.per));
    if (BOARD.page >= pages) BOARD.page = pages - 1;
    var rows = q.slice(BOARD.page * BOARD.per, (BOARD.page + 1) * BOARD.per).map(OD.orderRow).join('');
    if (!rows) rows = '<li class="od-empty">' + OD.icon('check') + '<p>Nothing here.</p></li>';
    return '<ul class="od-list">' + rows + '</ul>' + OD.pager('board', BOARD.page, BOARD.per, q.length);
  }
  function boardCounts() {
    var open = 0, ready = 0;
    queueItems().forEach(function (x) { if (OD.eff(x).status === 'ready') ready++; else open++; });
    return { open: open, ready: ready };
  }

  function lastFullDays(arr, n) {
    var asOf = OD.data.queue.meta.as_of.slice(0, 10);
    return arr.filter(function (d) { return OD.dowOf(d.date) !== 0 && d.date < asOf; }).slice(-n);
  }
  function isLive() { return OD.data.sales.meta && OD.data.sales.meta.sample === false; }
  function weekSales(daysBack, offset) {
    var asOf = OD.data.sales.meta.as_of.slice(0, 10);
    var rows = OD.data.sales.daily.filter(function (d) { return OD.dowOf(d.date) !== 0 && (!isLive() || d.date < asOf); });
    var end = rows.length - offset;
    return rows.slice(Math.max(0, end - daysBack), end).reduce(function (n, d) { return n + d.web_cents + (d.store_cents || 0); }, 0);
  }
  OD.rollingSales = weekSales;

  function stripCell(label, valueHtml, note, series, caption, real) {
    return '<div class="od-cell"><div class="od-cell__top"><span class="od-cell__label">' + esc(label) + (real ? OD.realTag() : '') + '</span></div><b class="od-cell__value">' + valueHtml + '</b><span class="od-cell__note">' + note + '</span><div class="od-cell__spark">' + OD.charts.spark(series, { w: 200, h: 44, fluid: true, label: caption }) + '<span class="od-cell__cap">' + esc(caption) + '</span></div></div>';
  }

  function socialCell() {
    var S = OD.data.social;
    if (!S || !S.meta || !S.meta.connected || S.followers == null) {
      return '';
    }
    var reach = S.posts.filter(function (p) { return p.reach != null; }).map(function (p) { return p.reach; }).reverse();
    var last = S.posts[0];
    var note = last && last.reach != null ? 'Latest post reached ' + last.reach.toLocaleString() : S.meta.snapshot && S.as_of ? 'Snapshot, ' + esc(S.as_of) : S.username ? '@' + esc(S.username) : 'Instagram';
    var spark = reach.length > 1 ? '<div class="od-cell__spark">' + OD.charts.spark(reach, { w: 200, h: 44, fluid: true, label: 'Reach, last posts' }) + '<span class="od-cell__cap">Reach, last ' + reach.length + ' posts</span></div>' : '';
    return '<div class="od-cell"><div class="od-cell__top"><span class="od-cell__label">Instagram followers' + OD.realTag() + '</span></div><b class="od-cell__value">' + S.followers.toLocaleString() + '</b><span class="od-cell__note">' + note + '</span>' + spark + '</div>';
  }

  OD.views.today = function () {
    var D = OD.data;
    var c = boardCounts();
    var cur = weekSales(6, 0);
    var prev = weekSales(6, 6);
    var G = D.gangsheets.month_totals;
    var d = OD.delta(cur, prev);
    var sheets = lastFullDays(D.gangsheets.daily, 21).map(function (x) { return x.total; });
    var orders = lastFullDays(D.sales.daily, 21).map(function (x) { return x.orders_web + (x.orders_store || 0); });
    var sales = lastFullDays(D.sales.daily, 21).map(function (x) { return x.web_cents + (x.store_cents || 0); });
    var seg = function (key, label, n) {
      return '<button type="button" class="od-seg__b' + (BOARD.seg === key ? ' is-on' : '') + '" data-board-seg="' + key + '">' + label + ' <em>' + n + '</em></button>';
    };
    var html =
      '<section class="od-card od-card--strip"><div class="od-cells">' +
      stripCell('Gang sheets, ' + OD.months().curLabel, '<span data-od-count="' + OD.months().cur + '">' + OD.months().cur + '</span>', OD.months().priorLabel + ': ' + OD.months().prior, sheets, (isLive() ? 'Last 21 open days' : 'Sample trend'), true) +
      stripCell('Orders today', '<span data-od-count="' + D.kpis.today.orders_today + '">' + D.kpis.today.orders_today + '</span>', 'so far today', orders, (isLive() ? 'Last 21 open days' : 'Sample trend')) +
      stripCell('Sales, last 6 open days', '<span data-od-count="' + cur + '" data-money="1">' + OD.money(cur, { cents: false }) + '</span>', (d == null ? 'no prior week to compare' : '<span class="od-delta od-delta--' + (d >= 0 ? 'good' : 'bad') + '">' + (d >= 0 ? 'Up ' : 'Down ') + Math.abs(d).toFixed(1) + '%</span> vs prior 6'), sales, (isLive() ? 'Last 21 open days' : 'Sample trend')) +
      socialCell() +
      '</div></section>' +
      '<div class="od-today">' +
      OD.card('What needs you now', '<div data-needs>' + needsHtml() + '</div>', { cls: 'od-card--lead' }) +
      OD.card('What is on the board', '<div class="od-seg" role="group" aria-label="Board">' + seg('open', 'In the shop', c.open) + seg('ready', 'Ready', c.ready) + '</div><div data-board>' + boardHtml() + '</div>', {}) +
      '</div>';
    return {
      title: 'Today',
      html: html,
      mount: function (root) {
        OD.textBoot();
        var needsEl = root.querySelector('[data-needs]');
        var board = root.querySelector('[data-board]');
        var kbd = false;
        function redrawBoard() {
          board.innerHTML = boardHtml();
          var cc = boardCounts();
          root.querySelectorAll('[data-board-seg]').forEach(function (b) {
            b.querySelector('em').textContent = cc[b.getAttribute('data-board-seg') === 'open' ? 'open' : 'ready'];
          });
        }
        function renderNeeds(focusIdx) {
          needsEl.innerHTML = needsHtml();
          needsEl.querySelectorAll('.od-need').forEach(function (x) { x.classList.add('od-static'); });
          if (kbd && focusIdx != null) {
            var bs = needsEl.querySelectorAll('[data-need-run]');
            var b = bs[Math.min(focusIdx, bs.length - 1)];
            if (b) b.focus();
          }
        }
        root.addEventListener('click', function (e) {
          var run = e.target.closest('[data-need-run]');
          if (run) {
            var idx = +run.getAttribute('data-need-run');
            var n = shownNeeds[idx];
            if (!n) return;
            var li = run.closest('.od-need');
            needsLock = !n.noDone;
            var fin = function (keep) {
              needsLock = false;
              if (keep === false) {
                run.disabled = false;
                run.classList.remove('is-sending');
                return;
              }
              if (!n.noDone) S.done[n.key] = true;
              li.classList.add('is-leaving');
              setTimeout(function () {
                renderNeeds(idx);
                redrawBoard();
                OD.changed({ silent: true });
              }, OD.reduce ? 0 : 220);
            };
            run.disabled = true;
            n.run(run, fin);
            return;
          }
          var sg = e.target.closest('[data-board-seg]');
          if (sg) {
            BOARD.seg = sg.getAttribute('data-board-seg');
            BOARD.page = 0;
            root.querySelectorAll('[data-board-seg]').forEach(function (b) { b.classList.toggle('is-on', b === sg); });
            redrawBoard();
            return;
          }
          var pg = e.target.closest('[data-pg]');
          if (pg && pg.getAttribute('data-pg').indexOf('board:') === 0) {
            BOARD.page += pg.getAttribute('data-pg') === 'board:next' ? 1 : -1;
            redrawBoard();
          }
        });
        OD.keys = {
          move: function (dir) {
            var bs = [].slice.call(needsEl.querySelectorAll('[data-need-run]'));
            if (!bs.length) return;
            var cur = bs.indexOf(document.activeElement);
            var next = cur === -1 ? (dir > 0 ? 0 : bs.length - 1) : Math.max(0, Math.min(bs.length - 1, cur + dir));
            kbd = true;
            bs[next].focus();
          },
          expand: function () {
            var li = document.activeElement && document.activeElement.closest && document.activeElement.closest('.od-need');
            if (!li) return false;
            var n = shownNeeds.filter(function (x) { return x.key === li.getAttribute('data-need'); })[0];
            if (!n) return false;
            if (n.orderId) OD.openOrder(n.orderId);
            else if (n.go) goTo(n.go[0], n.go[1]);
            return true;
          }
        };
        function onChange(ev) {
          redrawBoard();
          if (needsLock || (ev && ev.detail && ev.detail.silent)) return;
          var fresh = needsHtml();
          if (!needsEl.querySelector('.is-leaving') && needsEl.innerHTML.replace(/data-need-run="\d+"/g, '') !== fresh.replace(/data-need-run="\d+"/g, '')) renderNeeds();
        }
        document.addEventListener('od:changed', onChange);
        root.__cleanup = function () { document.removeEventListener('od:changed', onChange); OD.keys = null; };
      },
      tick: function (root) {
        var st = MM.cutoff ? MM.cutoff.getStatus(OD.now(), MM.config.schedule) : null;
        var greet = document.querySelector('[data-greeting]');
        var n = Math.min(5, needsCandidates().length);
        if (st && greet) {
          var fact = st.state === 'open' ? 'Same-day orders close in ' + MM.cutoff.formatRemaining(st.msRemaining) + '.' : 'Same-day is closed. ' + st.message + '.';
          greet.textContent = OD.partOfDay() + ' ' + fact + ' ' + (n ? n + (n === 1 ? ' thing needs' : ' things need') + ' you.' : 'You are all caught up.');
        }
        var nc = root.querySelector('[data-next-cutoff]');
        if (nc && st) {
          nc.textContent = st.state === 'open' ? 'Today at ' + (function () { var sc = MM.cutoff.scheduleFor(MM.cutoff.zoneParts(OD.now(), MM.config.schedule.timeZone), MM.config.schedule); return MM.cutoff.formatTime(sc.cutoff); })() + ', in ' + MM.cutoff.formatRemaining(st.msRemaining) : st.message.replace('Next same-day window opens ', 'Opens ');
        }
      }
    };
  };
})();
