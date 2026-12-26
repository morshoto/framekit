import Foundation

// Hold coordination until the independent parent finishes its competing writes.
let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
var error: NSError?
NSFileCoordinator().coordinate(writingItemAt: root, options: [], error: &error) { url in
    precondition(url.resolvingSymlinksInPath().path == root.resolvingSymlinksInPath().path)
    print("holding")
    fflush(stdout)
    precondition(readLine() == "release")
}
precondition(error == nil)
