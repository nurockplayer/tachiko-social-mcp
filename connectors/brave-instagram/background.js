const ingestUrl = 'http://127.0.0.1:3419/api/ingest/instagram';

chrome.runtime.onMessage.addListener((snapshot, sender, respond) => {
  if (!sender.url?.startsWith('https://www.instagram.com/direct/')) return;
  fetch(ingestUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'omit',
    redirect: 'error',
    body: JSON.stringify(snapshot),
  }).then(response => respond({ ok: response.ok }), () => respond({ ok: false }));
  return true;
});
