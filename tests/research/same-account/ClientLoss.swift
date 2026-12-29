// Offline subprocess only. stdin models the client connection. The provider
// queue is separate so a crash cannot revoke an already accepted event.
import Foundation
import SQLite3

let args = CommandLine.arguments
let mode = args[1], command = args[2], binding = args[3], fault = args[4]
let ephemeral = mode == "in-process"
let initialize = command == "approve" || (ephemeral && command == "run")
var db: OpaquePointer?
func stop(_ result: String) -> Never {
    print(result)
    exit(0)
}
let flags = command == "inspect" ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE
guard sqlite3_open_v2(ephemeral ? ":memory:" : "attempt.db", &db,
                      flags | (initialize ? SQLITE_OPEN_CREATE : 0), nil) == SQLITE_OK else { stop("blocked") }
sqlite3_busy_timeout(db, 5000)

// Exactly one synthetic approval per isolated trial. Only the fixture owner
// initializes this store. A missing or damaged store cannot be re-created by run.
func statement(_ sql: String) -> String {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { stop("blocked") }
    defer { sqlite3_finalize(stmt) }
    if sqlite3_bind_parameter_count(stmt) > 0 {
        guard sqlite3_bind_text(stmt, 1, binding, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self)) == SQLITE_OK
        else { stop("blocked") }
    }
    switch sqlite3_step(stmt) {
    case SQLITE_DONE: return sqlite3_changes(db) == 1 ? "changed" : "unchanged"
    case SQLITE_ROW: return String(cString: sqlite3_column_text(stmt, 0))
    default: stop("blocked")
    }
}

// This second store models a cooperating provider retaining its own claim.
// A simultaneous rollback of both stores is deliberately outside the guarantee.
if !ephemeral {
    _ = statement("ATTACH DATABASE 'provider.db' AS provider")
}
if initialize {
    if !ephemeral {
        _ = statement("CREATE TABLE provider.claim (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, used INTEGER NOT NULL)")
        guard statement("INSERT INTO provider.claim VALUES (1, ?, 0)") == "changed" else { stop("blocked") }
    }
    _ = statement("CREATE TABLE approval (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, stage TEXT NOT NULL)")
    guard statement("INSERT INTO approval VALUES (1, ?, 'approved')") == "changed" else { stop("blocked") }
    if command == "approve" { stop("approved") }
}
if command == "inspect" {
    if ephemeral { stop("unknown") }
    let stage = statement("""
        SELECT stage FROM main.approval a JOIN provider.claim c ON c.binding=a.binding
        WHERE a.id=1 AND c.id=1 AND a.binding=? AND c.used=(a.stage!='approved')
        """)
    stop(["approved", "claimed", "acknowledged"].contains(stage) ? stage : "blocked")
}
guard command == "run" else { stop("blocked") }
_ = statement("BEGIN IMMEDIATE")
if !ephemeral {
    guard statement("UPDATE provider.claim SET used=1 WHERE id=1 AND binding=? AND used=0") == "changed"
    else { stop("blocked") }
}
guard statement("UPDATE approval SET stage='claimed' WHERE binding=? AND stage='approved'") == "changed"
else { stop("blocked") }

_ = statement("COMMIT")

// The conditional update has committed before this barrier. A client closes
// its pipe here. Only the separate service can finish already approved work.
FileHandle.standardOutput.write(Data("claimed\n".utf8))
if readLine() == nil && mode != "service" { _exit(71) }
if fault == "before" { _exit(72) }
// A paused worker may still own handles to unlinked files. This snapshot
// rejects a replacement already visible at resume, not a later path swap.
if !ephemeral {
    for store in ["main", "provider"] {
        var moved: Int32 = -1
        guard sqlite3_file_control(db, store, SQLITE_FCNTL_HAS_MOVED, &moved) == SQLITE_OK,
              moved == 0 else { stop("blocked") }
    }
}
if fault == "swap-after-check" {
    FileHandle.standardOutput.write(Data("checked\n".utf8))
    guard readLine() != nil else { stop("blocked") }
}
guard let queue = FileHandle(forWritingAtPath: "provider.queue") else { stop("blocked") }
queue.seekToEndOfFile()
queue.write(Data((binding + "\n").utf8))
queue.closeFile()
if fault == "after" { _exit(73) }
if fault == "lost" || fault == "delayed" { stop("claimed") }
guard statement("UPDATE approval SET stage='acknowledged' WHERE binding=? AND stage='claimed'") == "changed"
else { stop("blocked") }
stop("acknowledged")
