'use strict';

function formatUgx(n) {
  try {
    return new Intl.NumberFormat('en-UG', { style: 'currency', currency: 'UGX', maximumFractionDigits: 0 }).format(Number(n) || 0);
  } catch (e) {
    return 'UGX ' + (Number(n) || 0);
  }
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMonths(months) {
  var root = document.getElementById('months-list');
  if (!root) return;
  if (!months || !months.length) {
    root.innerHTML = '<div class="empty-soft">No published monthly reports yet.</div>';
    return;
  }
  root.innerHTML = months.map(function (m) {
    return (
      '<div class="update-card report-card">' +
        '<div class="report-head">' +
          '<h3>' + escapeHtml(m.label || m.year_month) + '</h3>' +
          '<span class="pill-soft pill-ok">published</span>' +
        '</div>' +
        '<div class="report-row">' +
          '<div><span>Sales</span><b>' + formatUgx(m.sales_ugx) + '</b></div>' +
          '<div><span>Costs</span><b>' + formatUgx(m.costs_ugx) + '</b></div>' +
          '<div><span>Profit</span><b>' + formatUgx(m.profit_ugx) + '</b></div>' +
          '<div><span>Per share</span><b class="gold-text">' + formatUgx(m.profit_per_share) + '</b></div>' +
        '</div>' +
        (m.notes ? '<p class="report-note">' + escapeHtml(m.notes) + '</p>' : '') +
        '<small>Shares in pool: ' + escapeHtml(m.total_shares) + ' · ' + escapeHtml(m.published_at || m.year_month) + '</small>' +
      '</div>'
    );
  }).join('');
}

function renderUpdates(updates) {
  var root = document.getElementById('updates-list');
  if (!root) return;
  if (!updates || !updates.length) {
    root.innerHTML = '<div class="empty-soft">Farm notes will appear here shortly.</div>';
    return;
  }
  root.innerHTML = updates.map(function (u) {
    var badge = u.live
      ? '<span class="pill-soft pill-live">live</span>'
      : '<span class="pill-soft pill-ok">official</span>';
    return (
      '<div class="update-card' + (u.live ? ' live-update' : '') + '">' +
        '<div class="report-head">' +
          '<h3>' + escapeHtml(u.title) + '</h3>' + badge +
        '</div>' +
        '<p>' + escapeHtml(u.body) + '</p>' +
        (u.media_url ? '<p style="margin-top:8px"><a href="' + escapeHtml(u.media_url) + '" target="_blank" rel="noopener">View media</a></p>' : '') +
        '<small>' + escapeHtml(u.created_at || '') + '</small>' +
      '</div>'
    );
  }).join('');
}

async function refreshLive() {
  try {
    var res = await fetch('/shares/live', { headers: { 'Accept': 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) return;
    var data = await res.json();
    if (!data || !data.ok) return;
    if (data.months) renderMonths(data.months);
    if (data.updates) renderUpdates(data.updates);
    var pill = document.getElementById('updates-live-pill');
    if (pill) {
      var t = new Date();
      var hh = String(t.getHours()).padStart(2, '0');
      var mm = String(t.getMinutes()).padStart(2, '0');
      pill.textContent = 'Live · updated ' + hh + ':' + mm;
    }
  } catch (e) {}
}

document.addEventListener('DOMContentLoaded', function () {
  var input = document.getElementById('shares-input');
  var total = document.getElementById('buy-total');
  if (input && total) {
    var price = Number(input.getAttribute('data-price') || 50000);
    function sync() {
      var n = Math.max(0, Math.floor(Number(input.value) || 0));
      total.textContent = formatUgx(n * price);
    }
    input.addEventListener('input', sync);
    sync();
  }
  refreshLive();
  setInterval(refreshLive, 60 * 1000);
});
