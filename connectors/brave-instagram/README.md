# Instagram 私訊讀取擴充功能

適用於你已登入的 Brave。擴充功能只讀取 Instagram 當前顯示的收件匣和已開啟對話，並將快照交給本機 hub。

1. 依照 [hub 說明](../../app/README.md)啟動 hub，使用預設的 `127.0.0.1:3419`。
   Start the local hub on port 3419.
2. 在原本登入 Instagram 的 Brave 開啟 `brave://extensions`，開啟「開發人員模式」。
   Open Brave Extensions and enable Developer mode.
3. 按「載入未封裝項目」，選取此 repo 的 `connectors/brave-instagram/` 目錄。
   Load this directory as an unpacked extension.
4. 開啟 [Instagram 收件匣](https://www.instagram.com/direct/inbox/)。若收件匣已開啟，請重新整理該分頁。
   Open or refresh the Instagram inbox.
5. 在 [本機收件匣](http://127.0.0.1:3419/)查看 Instagram 對話和草稿。若要讀取對話內容，由你在 Brave 開啟該對話。Instagram 可能在你開啟對話時送出已讀。草稿可複製到 Instagram 手動傳送。
   View previews and drafts in the hub. Brave shares messages from a thread you open yourself.

擴充功能的主機權限限於 `https://www.instagram.com/*` 和 `http://127.0.0.1:3419/*`。快照傳到本機 hub，草稿則由 hub 設定的模型產生。首次接收收件匣時會儲存可見預覽，並為其中未讀的來訊預覽排入草稿。
The two host permissions cover Instagram and the loopback hub. Draft generation uses the hub's configured backend.

## DOM structure observed

On 2026-12-03 JST, the inbox used `div[role="button"][tabindex]` rows with nested title spans carrying `title`. The preview lived in a `span[dir="auto"]` under a `data-visualcompletion` container. The time was an `abbr` and the unread indicator was an SVG with an accessible label beside the title. The inspected thread rows exposed no thread href.

Open-thread parsing has synthetic fixture coverage.

## Limitations

- Two conversations with the same display title and no visible thread key can share a stored chat until the hub sees a thread key. The hub defers keyless rows when it detects a title collision. Opening a conversation lets the hub ingest the thread by its key.
- Two consecutive identical inbox previews are stored once when their displayed age and unread state stay the same and the DOM exposes no newer exact timestamp.

Instagram drafts are copy-only. A future sending feature will type only into an open `/direct/t/<id>/` thread whose ID matches the intended conversation.
