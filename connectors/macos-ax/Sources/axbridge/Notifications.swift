import Foundation
import SQLite3

enum NotificationPlatform: String, Encodable {
    case line, discord
}

struct DeliveredNotification: Encodable, Equatable {
    let platform: NotificationPlatform
    let title: String
    let subtitle: String?
    let body: String
    let threadId: String?
    let messageId: String?
    let deliveredAt: Double
    let recordId: Int64

    enum CodingKeys: String, CodingKey {
        case platform, title, subtitle, body, threadId, messageId, deliveredAt, recordId
    }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(platform, forKey: .platform)
        try fields.encode(title, forKey: .title)
        try fields.encode(subtitle, forKey: .subtitle)
        try fields.encode(body, forKey: .body)
        try fields.encode(threadId, forKey: .threadId)
        try fields.encode(messageId, forKey: .messageId)
        try fields.encode(deliveredAt, forKey: .deliveredAt)
        try fields.encode(recordId, forKey: .recordId)
    }
}

func parseNotification(_ data: Data, platform: NotificationPlatform, deliveredAt: Double,
                       recordId: Int64) throws -> DeliveredNotification {
    guard let root = (try? PropertyListSerialization.propertyList(from: data, format: nil)) as? [String: Any],
          let request = root["req"] as? [String: Any],
          let title = request["titl"] as? String, let body = request["body"] as? String
    else { throw BridgeError("Unreadable \(platform.rawValue) notification record \(recordId)") }
    let thread = platform == .discord ? request["thre"] as? String : nil
    return DeliveredNotification(platform: platform, title: title, subtitle: request["subt"] as? String,
                                 body: body, threadId: thread,
                                 messageId: thread == nil ? nil : request["iden"] as? String,
                                 deliveredAt: deliveredAt, recordId: recordId)
}

func readNotifications(since: Double?, platform: NotificationPlatform?) throws -> [DeliveredNotification] {
    let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
        "Library/Group Containers/group.com.apple.usernoted/db2/db"
    )
    var db: OpaquePointer?
    let opened = sqlite3_open_v2(url.absoluteString + "?mode=ro", &db,
                                 SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil)
    defer { sqlite3_close(db) }
    guard opened == SQLITE_OK else { throw BridgeError("Could not open Notification Center database (SQLite \(opened))") }
    func checkSQLite(_ status: Int32, _ action: String) throws {
        guard status == SQLITE_OK else { throw BridgeError("\(action) (SQLite \(status))") }
    }

    let sql = """
        SELECT record.rec_id, app.identifier = 'com.hnc.discord', record.data,
               record.delivered_date + 978307200
        FROM record JOIN app USING (app_id)
        WHERE app.identifier IN ('jp.naver.line.mac', 'com.hnc.discord')
          AND record.delivered_date > 0
          AND (?1 IS NULL OR record.delivered_date + 978307200 >= ?1)
          AND (?2 IS NULL OR (app.identifier = 'com.hnc.discord') = ?2)
        ORDER BY record.delivered_date, record.rec_id
        """
    var rows: OpaquePointer?
    try checkSQLite(sqlite3_prepare_v2(db, sql, -1, &rows, nil), "Could not query Notification Center")
    defer { sqlite3_finalize(rows) }
    if let since {
        try checkSQLite(sqlite3_bind_double(rows, 1, since), "Could not bind notification time")
    }
    if let platform {
        try checkSQLite(sqlite3_bind_int(rows, 2, platform == .discord ? 1 : 0), "Could not bind notification app")
    }
    var notifications: [DeliveredNotification] = []
    var status = sqlite3_step(rows)
    while status == SQLITE_ROW {
        let id = sqlite3_column_int64(rows, 0)
        let source: NotificationPlatform = sqlite3_column_int(rows, 1) == 1 ? .discord : .line
        guard let bytes = sqlite3_column_blob(rows, 2)
        else { throw BridgeError("Missing payload for \(source.rawValue) notification record \(id)") }
        let data = Data(bytes: bytes, count: Int(sqlite3_column_bytes(rows, 2)))
        notifications.append(try parseNotification(data, platform: source,
                                                    deliveredAt: sqlite3_column_double(rows, 3), recordId: id))
        status = sqlite3_step(rows)
    }
    guard status == SQLITE_DONE else { throw BridgeError("Could not read Notification Center records (SQLite \(status))") }
    return notifications
}
