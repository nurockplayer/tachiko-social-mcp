let pending;
let lastSent = '';
function publishInstagramSnapshot() {
  const snapshot = instagramSnapshot(document, location);
  if (!snapshot.inbox.length && !snapshot.thread) return;
  const serialized = JSON.stringify(snapshot);
  if (serialized === lastSent) return;
  lastSent = serialized;
  chrome.runtime.sendMessage({ ...snapshot, observedAt: Date.now() }).then(result => {
    if (!result?.ok) throw new Error('Instagram ingest failed');
  }).catch(() => {
    if (lastSent === serialized) lastSent = '';
    console.warn('Could not send Instagram snapshot to the local hub');
  });
}

function scheduleInstagramSnapshot() {
  clearTimeout(pending);
  pending = setTimeout(publishInstagramSnapshot, 300);
}

new MutationObserver(scheduleInstagramSnapshot).observe(document.body, {
  childList: true, subtree: true, characterData: true, attributes: true,
  attributeFilter: ['aria-label', 'aria-selected', 'aria-current', 'href', 'title', 'datetime'],
});
scheduleInstagramSnapshot();
