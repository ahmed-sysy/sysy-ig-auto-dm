'use strict';

// Credentials are intentionally held only in this tab's memory.
let adminSecret = '';
let current = null;
let lastIssueKey = '';
let toastTimer;
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const labels = { overview: 'Overview', activity: 'Activity', rules: 'Rules & templates', analytics: 'Analytics', settings: 'Settings' };

function toast(message) {
  const box = $('#toast');
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 4500);
}
function setText(selector, value) { const element = $(selector); if (element) element.textContent = String(value); }
function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}
function shortId(value) { const id = String(value || ''); return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id || '—'; }
function displayTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Just now';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
}
function showView(view) {
  if (!labels[view]) return;
  $$('.view').forEach((element) => { element.hidden = element.id !== `view-${view}`; });
  $$('.nav-item').forEach((button) => { button.classList.toggle('active', button.dataset.view === view); });
  setText('#breadcrumb', labels[view]);
  $('#sidebar').classList.remove('open');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function openConnect() {
  $('#connect-dialog').hidden = false;
  $('#connect-error').hidden = true;
  $('#admin-secret').value = '';
  $('#disconnect-btn').hidden = !adminSecret;
  $('#admin-secret').focus();
}
function closeConnect() { $('#connect-dialog').hidden = true; $('#admin-secret').value = ''; }
async function api(path, { method = 'GET', body } = {}) {
  if (!adminSecret) throw new Error('Connect your workspace first.');
  const headers = { Authorization: `Bearer ${adminSecret}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' });
  let data;
  try { data = await response.json(); } catch { throw new Error(`Request failed (${response.status}).`); }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}
function requireConnection() { if (adminSecret) return true; openConnect(); return false; }
function setTag(selector, text, state = 'neutral') {
  const element = $(selector);
  element.textContent = text;
  element.className = `status-tag ${state}`;
}
function dates(days) {
  return Array.from({ length: days }, (_, index) => {
    const date = new Date();
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCDate(date.getUTCDate() - days + 1 + index);
    return date;
  });
}
function sumStats(stats) {
  const result = { sent: 0, skipped: 0, errors: 0, runs: 0 };
  for (const date of dates(30)) {
    const day = stats?.days?.[date.toISOString().slice(0, 10)] || {};
    for (const key of Object.keys(result)) result[key] += Number(day[key]) || 0;
  }
  return result;
}
function renderChart(stats, connected) {
  const svg = $('#overview-chart');
  svg.replaceChildren();
  const days = dates(7);
  const values = days.map((date) => Number(stats?.days?.[date.toISOString().slice(0, 10)]?.sent) || 0);
  const max = Math.max(4, ...values);
  const labels = $$('.chart-labels span');
  labels.forEach((label, index) => { label.textContent = String(Math.round(max * (4 - index) / 4)); });
  const dayBox = $('#chart-days');
  dayBox.replaceChildren(...days.map((date) => node('span', '', new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'UTC' }).format(date).toUpperCase())));
  setText('#chart-total', connected ? `${values.reduce((a, b) => a + b, 0)} total` : '— total');
  if (!connected) return;
  const points = values.map((value, index) => [index * (700 / 6), 180 - (value / max) * 165]);
  const ns = 'http://www.w3.org/2000/svg';
  const area = document.createElementNS(ns, 'path');
  area.setAttribute('d', `M 0 180 ${points.map(([x, y]) => `L ${x} ${y}`).join(' ')} L 700 180 Z`);
  area.setAttribute('fill', '#f2effc'); area.setAttribute('stroke', 'none');
  const line = document.createElementNS(ns, 'polyline');
  line.setAttribute('points', points.map(([x, y]) => `${x},${y}`).join(' '));
  line.setAttribute('fill', 'none'); line.setAttribute('stroke', '#a291e4'); line.setAttribute('stroke-width', '2.5'); line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(area, line);
  points.forEach(([x, y]) => { const circle = document.createElementNS(ns, 'circle'); circle.setAttribute('cx', x); circle.setAttribute('cy', y); circle.setAttribute('r', '3.2'); circle.setAttribute('fill', '#a291e4'); circle.setAttribute('stroke', '#fff'); circle.setAttribute('stroke-width', '2'); circle.setAttribute('vector-effect', 'non-scaling-stroke'); svg.append(circle); });
}
function emptyState(icon, title, message) {
  const box = node('div', 'empty-state');
  box.append(node('span', '', icon), node('strong', '', title), node('p', '', message));
  return box;
}
function eventRow(item) {
  const row = node('div', 'event-row');
  row.append(node('span', 'event-row-icon', '✳'));
  const copy = node('div', 'event-copy');
  copy.append(node('strong', '', 'New comment received'), node('p', '', `Comment ${shortId(item.commentId)} · Reel ${shortId(item.mediaId)}`));
  row.append(copy, node('span', 'event-time', displayTime(item.at)));
  return row;
}
function renderEvents(status) {
  const events = status?.webhookRecent || [];
  const activity = $('#activity-comments');
  activity.replaceChildren(...(events.length ? events.map(eventRow) : [emptyState('✳', 'No activity yet', adminSecret ? 'Verified comment notifications will appear here.' : 'Connect your workspace to see live comment notifications.')]));
  const recent = $('#recent-list');
  recent.replaceChildren(...events.slice(0, 3).map(eventRow));
  recent.hidden = events.length === 0;
  $('#recent-empty').hidden = events.length > 0;
  if (!events.length) setText('#recent-empty p', adminSecret ? 'New verified webhook events will show up here.' : 'Activity will appear once your workspace is connected.');
  setText('#nav-activity-count', events.length);
  $('#nav-activity-count').hidden = !events.length;
}
function reviewButton(label, action, id, warning = false) {
  const button = node('button', `micro-button${warning ? ' warning' : ''}`, label);
  button.type = 'button';
  button.addEventListener('click', async () => {
    if (action === 'retry' && !window.confirm('Only retry if you verified in Meta that the message was not delivered. Retrying a delivered message can create a duplicate. Continue?')) return;
    try {
      button.disabled = true;
      await api('/review', { method: 'POST', body: { commentId: id, action } });
      toast(action === 'retry' ? 'Released for a later retry.' : action === 'reset_rejection' ? 'Retry enabled for this comment.' : 'Marked as reviewed.');
      await refresh();
    } catch (error) { toast(error.message); } finally { button.disabled = false; }
  });
  return button;
}
function renderReviews(status) {
  const box = $('#review-list');
  const entries = [];
  if (status?.pendingDm) entries.push({ id: status.pendingDm.cid, title: 'Send outcome pending', detail: 'This will be recorded as uncertain on the next live run.', pending: true });
  for (const item of status?.uncertain || []) entries.push({ id: item.cid, title: 'Uncertain delivery', detail: `Reel ${shortId(item.mediaId)} · verify delivery in Meta before retrying.`, uncertain: true });
  for (const [id, info] of Object.entries(status?.rejected || {})) entries.push({ id, title: info.blocked ? 'Retry limit reached' : 'Delivery rejected', detail: `${info.error || 'Meta rejected the message'} · attempt ${info.attempt || 1}`, rejected: true });
  if (!entries.length) { box.replaceChildren(emptyState('♡', 'All clear for now', adminSecret ? 'There are no messages to review.' : 'Connect your workspace to review delivery issues.')); return; }
  box.replaceChildren(...entries.slice(0, 60).map((item) => {
    const row = node('div', 'review-row');
    const copy = node('div', 'review-copy');
    copy.append(node('strong', '', `${item.title} · ${shortId(item.id)}`), node('p', '', item.detail));
    row.append(copy);
    const actions = node('div', 'review-actions');
    if (item.uncertain) actions.append(reviewButton('Mark reviewed', 'acknowledge', item.id), reviewButton('Allow retry', 'retry', item.id, true));
    if (item.rejected) actions.append(reviewButton('Reset retry', 'reset_rejection', item.id));
    if (actions.childNodes.length) row.append(actions);
    return row;
  }));
  if (entries.length > 60) box.append(node('p', 'more-note', `Showing 60 of ${entries.length} items. Resolve these to see more.`));
}
function renderIssues(status) {
  const issues = status?.issues || [];
  const box = $('#issue-list');
  if (!issues.length) { box.replaceChildren(emptyState('✧', 'No alerts to show', adminSecret ? 'We’ll let you know when something needs attention.' : 'Connect your workspace to see alerts.')); if (adminSecret && !lastIssueKey) lastIssueKey = 'none'; return; }
  box.replaceChildren(...issues.map((issue) => {
    const row = node('div', 'issue-row');
    row.append(node('span', 'issue-icon', '!'));
    const copy = node('div', 'issue-copy');
    copy.append(node('strong', '', issue.message || 'Workspace needs attention'), node('p', '', issue.kind ? issue.kind.replaceAll('_', ' ') : 'Notification'));
    row.append(copy, node('span', 'event-time', displayTime(issue.at)));
    return row;
  }));
  const newest = issues[0];
  const key = `${newest.kind}:${newest.at}`;
  if (lastIssueKey && key !== lastIssueKey && 'Notification' in window && Notification.permission === 'granted') new Notification('Sysy workspace alert', { body: newest.message || 'Your workspace needs attention.' });
  lastIssueKey = key;
}
function renderTemplates(status) {
  const rules = status?.rulesPreview || [];
  setText('#template-count', adminSecret ? `${rules.length} ${rules.length === 1 ? 'rule' : 'rules'}` : '— rules');
  const box = $('#template-list');
  if (!rules.length) { box.replaceChildren(emptyState('✳', 'Your templates live here', adminSecret ? 'No active rules found in your Google Sheet.' : 'Connect your workspace to load your active Sheet rules.')); return; }
  box.replaceChildren(...rules.map((rule) => {
    const row = node('div', 'template-row');
    row.append(node('span', 'event-row-icon', '✳'));
    const copy = node('div', 'template-copy');
    copy.append(node('strong', '', (rule.keywords || []).join(' · ')), node('p', '', `${rule.mediaId ? `Reel ${shortId(rule.mediaId)}` : 'All Reels'} · ${(rule.variants || []).length} ${(rule.variants || []).length === 1 ? 'template' : 'templates'}`));
    row.append(copy, node('span', 'status-tag good', 'Active'));
    return row;
  }));
}
function updatePauseButton(button, paused) {
  button.disabled = !adminSecret;
  const label = button.querySelector('span');
  if (label) label.textContent = paused ? 'Resume automation' : 'Pause automation';
  else button.lastChild.textContent = paused ? ' Resume automation' : ' Pause automation';
  const use = button.querySelector('use');
  if (use) use.setAttribute('href', paused ? '#i-play' : '#i-pause');
}
function render(status) {
  const connected = !!adminSecret;
  const values = connected ? sumStats(status?.stats) : null;
  const attention = (status?.uncertain?.length || 0) + Object.keys(status?.rejected || {}).length + (status?.pendingDm ? 1 : 0);
  setText('#stat-sent', connected ? values.sent : '—');
  setText('#stat-skipped', connected ? values.skipped : '—');
  setText('#stat-attention', connected ? attention : '—');
  setText('#stat-rules', connected ? status?.activeRules || 0 : '—');
  setText('#stat-sent-caption', connected ? 'Successful private replies' : 'Connect to see your activity');
  for (const key of ['sent', 'skipped', 'errors', 'runs']) setText(`#analytics-${key}`, connected ? values[key] : '—');
  const daily = $('#daily-stats');
  daily.replaceChildren();
  if (connected) {
    const header = node('div', 'daily-row daily-header');
    for (const label of ['Date (UTC)', 'Sent', 'Skipped', 'Issues']) header.append(node('span', '', label));
    daily.append(header);
    for (const date of dates(30).reverse()) {
      const day = date.toISOString().slice(0, 10), counts = status?.stats?.days?.[day] || {};
      const row = node('div', 'daily-row');
      for (const value of [day, counts.sent || 0, counts.skipped || 0, counts.errors || 0]) row.append(node('span', '', value));
      daily.append(row);
    }
  } else daily.append(emptyState('✳', 'Connect to see your numbers', 'Daily totals will appear here.'));
  const account = status?.accountUsername ? `@${String(status.accountUsername).replace(/^@/, '')}` : 'Your workspace';
  setText('#sidebar-account', account); setText('#sidebar-user', account);
  setText('#sidebar-connection', connected ? 'Workspace connected' : 'Not connected yet');
  const statePaused = !!(status?.autoPaused || status?.halted);
  const heroAction = $('#hero-action');
  if (!connected) {
    setText('#hero-kicker', "LET'S GET YOU SET UP"); $('#hero-title').replaceChildren(document.createTextNode('Good things start'), document.createElement('br'), document.createTextNode('with a conversation'), node('span', '', '.'));
    setText('#hero-description', 'Connect your workspace to see your automation, monitor replies, and make every comment count.');
    heroAction.firstChild.textContent = 'Connect workspace ';
  } else if (statePaused) {
    setText('#hero-kicker', 'AUTOMATION IS PAUSED'); $('#hero-title').replaceChildren(document.createTextNode('Taking a little'), document.createElement('br'), document.createTextNode('breather'), node('span', '', '.'));
    setText('#hero-description', status.halted ? 'Sending stopped because the connection needs attention. Fix the issue before resuming.' : 'Sending is paused. Your comments stay queued until you’re ready.');
    heroAction.firstChild.textContent = 'Resume automation ';
  } else {
    setText('#hero-kicker', 'YOUR WORKSPACE IS CONNECTED'); $('#hero-title').replaceChildren(document.createTextNode('Every comment is'), document.createElement('br'), document.createTextNode('a chance to connect'), node('span', '', '.'));
    setText('#hero-description', 'Your rules are ready. Check your webhook and cron setup to start processing comments.');
    heroAction.firstChild.textContent = 'Pause automation ';
  }
  updatePauseButton($('#pause-btn'), statePaused); updatePauseButton($('#settings-pause'), statePaused);
  setTag('#health-token', !connected ? 'Not checked' : status?.tokenCheck?.state === 'valid' ? 'Connected' : status?.tokenCheck?.state === 'failed' || status?.tokenCheck?.state === 'missing' ? 'Needs attention' : 'Not checked', status?.tokenCheck?.state === 'valid' ? 'good' : connected && ['missing','failed'].includes(status?.tokenCheck?.state) ? 'warn' : 'neutral');
  setText('#health-token-detail', connected && status?.tokenCheck?.state === 'failed' ? 'Check token & permissions' : 'Check your connection');
  setTag('#health-sheet', !connected ? 'Not checked' : status?.sheet?.ok ? 'Connected' : 'Needs attention', !connected ? 'neutral' : status?.sheet?.ok ? 'good' : 'warn');
  setText('#health-sheet-detail', connected && !status?.sheet?.ok ? 'Unable to load rules' : 'Your rules & messages');
  setTag('#health-webhook', !connected ? 'Not set up' : status?.webhookConfigured ? 'Configured' : 'Not set up', connected && status?.webhookConfigured ? 'good' : 'neutral');
  setTag('#activity-webhook-status', !connected ? 'Not connected' : status?.webhookConfigured ? `${status.webhookQueue || 0} queued` : 'Not set up', connected && status?.webhookConfigured ? 'good' : 'neutral');
  $('#bell-dot').hidden = !(connected && (status?.issues?.length || attention));
  renderChart(status?.stats, connected); renderEvents(status); renderReviews(status); renderIssues(status); renderTemplates(status);
}
async function refresh({ check = false, silent = false } = {}) {
  if (!requireConnection()) return;
  try {
    current = await api(check ? '/status?check=1' : '/status');
    render(current);
    if (!silent) toast(check ? 'Connection check complete.' : 'Workspace refreshed.');
    return current;
  } catch (error) { if (!silent) toast(error.message); throw error; }
}
async function togglePause() {
  if (!requireConnection()) return;
  const paused = !!(current?.autoPaused || current?.halted);
  if (current?.halted && !window.confirm('Sending was halted due to an account or permission error. Confirm you have fixed it before resuming.')) return;
  if (!paused && !window.confirm('Pause all live sending, including scheduled, webhook and manual runs?')) return;
  try { await api(paused ? '/resume' : '/pause', { method: 'POST' }); toast(paused ? 'Automation resumed.' : 'Automation paused.'); await refresh({ silent: true }); }
  catch (error) { toast(error.message); }
}

$$('.nav-item').forEach((button) => button.addEventListener('click', () => showView(button.dataset.view)));
$$('[data-view-link]').forEach((button) => button.addEventListener('click', () => showView(button.dataset.viewLink)));
$$('[data-connect]').filter((element) => element.id !== 'hero-action').forEach((element) => element.addEventListener('click', openConnect));
$('#hero-action').addEventListener('click', () => { if (!adminSecret) openConnect(); else togglePause(); });
$('#pause-btn').addEventListener('click', togglePause); $('#settings-pause').addEventListener('click', togglePause);
$('#menu-toggle').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
$('#bell-button').addEventListener('click', () => showView('activity'));
$('#dialog-close').addEventListener('click', closeConnect);
$('#connect-dialog').addEventListener('click', (event) => { if (event.target === $('#connect-dialog')) closeConnect(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') { closeConnect(); $('#sidebar').classList.remove('open'); } });
$('#disconnect-btn').addEventListener('click', () => { adminSecret = ''; current = null; lastIssueKey = ''; closeConnect(); render(null); toast('Workspace disconnected.'); });
$('#connect-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  const candidate = $('#admin-secret').value;
  if (!candidate || candidate.length > 1024) return;
  const previous = adminSecret; adminSecret = candidate; button.disabled = true; $('#connect-error').hidden = true;
  try { current = await api('/status'); render(current); closeConnect(); toast('Workspace connected.'); }
  catch (error) { adminSecret = previous; $('#connect-error').textContent = error.message === 'Unauthorized' ? 'That secret didn’t match. Please try again.' : error.message; $('#connect-error').hidden = false; }
  finally { button.disabled = false; }
});
$('#refresh-btn').addEventListener('click', () => refresh().catch(() => {}));
$$('[data-refresh]').forEach((button) => button.addEventListener('click', () => refresh().catch(() => {})));
$('#check-connection').addEventListener('click', () => refresh({ check: true }).catch(() => {}));
$('#rule-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!requireConnection()) return;
  const button = event.currentTarget.querySelector('button[type="submit"]');
  const box = $('#rule-result'); button.disabled = true;
  try {
    const result = await api('/test-rule', { method: 'POST', body: { text: $('#rule-text').value, mediaId: $('#rule-media').value } });
    box.hidden = false; box.replaceChildren();
    box.append(node('strong', '', result.matched ? 'A rule matched ✳' : 'No matching rule found'));
    if (result.matched) {
      box.append(node('p', '', `Keywords: ${(result.rule.keywords || []).join(', ')}`));
      for (const [index, variant] of (result.rule.variants || []).entries()) box.append(node('p', '', `\nTemplate ${index + 1}:\n${variant}`));
    } else box.append(node('p', '', 'Try another comment or check the Reel ID in your Sheet.'));
  } catch (error) { toast(error.message); } finally { button.disabled = false; }
});
$('#dry-run').addEventListener('click', async (event) => {
  if (!requireConnection()) return;
  const button = event.currentTarget; button.disabled = true;
  try {
    const result = await api('/run?dry=1&max=5', { method: 'POST' });
    const box = $('#dry-result'); box.hidden = false; box.replaceChildren();
    box.append(node('strong', '', `Preview: ${result.sentThisRun || 0} matching comments`));
    for (const action of result.actions || []) box.append(node('p', '', action.dryRun ? `${action.user} · ${action.comment} · Reel ${shortId(action.mediaId)}` : action.error || action.warn || ''));
    if (!result.ok) box.append(node('p', '', result.reason || 'The preview encountered an issue.'));
  } catch (error) { toast(error.message); } finally { button.disabled = false; }
});
$('#copy-webhook').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(`${window.location.origin}/webhook`); toast('Webhook URL copied.'); }
  catch { toast('Could not copy. Select the URL and copy it manually.'); }
});
$('#enable-notifications').addEventListener('click', async () => {
  if (!('Notification' in window)) { toast('Browser notifications are not supported here.'); return; }
  const permission = await Notification.requestPermission();
  toast(permission === 'granted' ? 'Browser alerts enabled for this browser.' : 'Browser notifications were not enabled.');
});
setText('#webhook-url', `${window.location.origin}/webhook`);
setText('#top-date', new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).format(new Date()));
render(null);
setInterval(() => { if (adminSecret && document.visibilityState === 'visible') refresh({ silent: true }).catch(() => {}); }, 20000);
