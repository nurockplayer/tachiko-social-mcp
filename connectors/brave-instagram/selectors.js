// Keep Instagram's rendered DOM selectors here. These scripts run in an isolated world.
const instagramSelectors = {
  threadLink: 'a[href*="/direct/t/"]',
  inboxButton: '[role="button"][tabindex]:not(li *)',
  inboxTitle: 'span[dir="auto"] [title]',
  inboxTitleText: 'span[dir="auto"]',
  inboxPreview: '[data-visualcompletion] span[dir="auto"]',
  inboxTime: 'time, abbr',
  unread: '[aria-label="Unread" i], svg[role="img"][aria-label]',
  selected: '[aria-current="true"], [aria-current="page"], [aria-selected="true"]',
  messageRow: '[role="row"], [data-message-id]',
  threadTitle: 'header h2, header h3, header [role="heading"]',
  body: '[data-message-text], [dir="auto"]',
  sender: '[data-sender], a[href^="/"] img[alt], [role="link"] img[alt]',
  controls: '[aria-hidden="true"], button, [role="button"], [contenteditable], [aria-label*="reaction" i]',
  media: 'video, audio, img, a[href*="/reel/"], a[href*="/p/"], [role="img"]',
  reaction: '[aria-label*="reaction" i], [data-reaction]',
};

const instagramThreadKey = path => /^\/direct\/t\/([^/?#]+)\/?$/.exec(path)?.[1] ?? null;
const instagramText = node => (node?.innerText ?? node?.textContent ?? '').trim();

function instagramSnapshot(document, location) {
  const s = instagramSelectors;
  const key = instagramThreadKey(location.pathname);
  let selectedTitle;
  const inbox = [];
  const rowsInInbox = [...document.querySelectorAll(s.threadLink + ', ' + s.inboxButton)];
  const selectedRows = rowsInInbox.filter(row => row.matches(s.selected));
  for (const row of rowsInInbox) {
    const link = row.closest(s.threadLink);
    if (link && link !== row) continue;
    const titleNode = row.querySelector(s.inboxTitle);
    const previewNode = row.querySelector(s.inboxPreview);
    const title = instagramText(titleNode);
    if (!title || !previewNode) continue;
    const href = link?.getAttribute('href');
    const selected = selectedRows.length === 1 && selectedRows[0] === row;
    const threadKey = href ? instagramThreadKey(new URL(href, location.href).pathname) : selected ? key : null;
    const rawPreview = instagramText(previewNode);
    const self = /^(?:You|你|您|あなた)\s*[:：]\s*/i.exec(rawPreview);
    const timeNode = row.querySelector(s.inboxTime);
    const time = instagramText(timeNode);
    const datetime = timeNode?.getAttribute('datetime');
    const timestamp = datetime ? Date.parse(datetime) : NaN;
    const titleLine = titleNode.closest(s.inboxTitleText).parentElement.parentElement;
    const unread = Boolean(titleLine.querySelector(s.unread));
    inbox.push({ key: threadKey, title, preview: self ? rawPreview.slice(self[0].length) : rawPreview,
      time, unread, direction: self ? 'out' : 'in',
      ...(Number.isFinite(timestamp) && { timestamp: new Date(timestamp).toISOString() }) });
    if ((threadKey && threadKey === key) || selected) selectedTitle = title;
  }

  if (!key) return { inbox, thread: null };
  const rows = [...document.querySelectorAll(s.messageRow)].filter(row => !row.parentElement.closest(s.messageRow));
  const messages = [];
  let groupSender = null;
  for (const row of rows) {
    const senderNode = row.querySelector(s.sender);
    const sender = senderNode?.getAttribute('data-sender') || senderNode?.getAttribute('alt') ||
      instagramText(senderNode) || null;
    const body = [...row.querySelectorAll(s.body)].find(node =>
      !node.closest(s.controls) && !node.closest(s.sender) && instagramText(node));
    const media = [...row.querySelectorAll(s.media)].find(node => !node.closest(s.sender) && !node.closest(s.reaction));
    const bubble = body ?? media ?? row.querySelector(s.reaction);
    if (!bubble) {
      // Date separators and unloaded rows end a sender group.
      groupSender = null;
      continue;
    }
    const direction = instagramDirection(row, bubble);
    groupSender = direction === 'in' ? sender ?? groupSender : null;
    messages.push({ direction, sender: groupSender,
      text: body ? instagramText(body) : media ? '[media]' : '[reaction]',
      time: row.querySelector('time[datetime]')?.getAttribute('datetime') ?? '' });
  }
  const title = selectedTitle ?? (instagramText(document.querySelector(s.threadTitle)) || null);
  return { inbox, thread: { key, title, messages } };
}

function instagramDirection(row, bubble) {
  const rendered = row.getAttribute('data-direction');
  if (rendered === 'in' || rendered === 'out') return rendered;
  const outer = row.getBoundingClientRect();
  const inner = bubble.getBoundingClientRect();
  // Bubbles align with the start (incoming) or end (outgoing) of the row.
  const leftAligned = inner.left - outer.left <= outer.right - inner.right;
  const rtl = row.ownerDocument.defaultView.getComputedStyle(row).direction === 'rtl';
  return leftAligned !== rtl ? 'in' : 'out';
}
