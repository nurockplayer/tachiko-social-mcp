import Darwin
import MachO

@_silgen_name("responsibility_spawnattrs_setdisclaim")
private func setDisclaim(_ attributes: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32) -> Int32

/// Runs axbridge again as its own privacy-responsible process, so macOS checks
/// Accessibility, Screen Recording and Full Disk Access against this binary
/// instead of the terminal, the hub's Node process or launchd job that started it.
/// Returns only in the child, or when the respawn is not possible.
func becomeResponsibleProcess() {
    let marker = "AXBRIDGE_RESPONSIBLE"
    guard getenv(marker) == nil else { return }
    setenv(marker, "1", 1)

    var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    var size = UInt32(path.count)
    var attributes: posix_spawnattr_t?
    guard _NSGetExecutablePath(&path, &size) == 0, posix_spawnattr_init(&attributes) == 0 else { return }
    defer { posix_spawnattr_destroy(&attributes) }
    var pid = pid_t()
    guard setDisclaim(&attributes, 1) == 0,
          posix_spawn(&pid, path, nil, &attributes, CommandLine.unsafeArgv, environ) == 0
    else { return }

    var status: Int32 = 0
    while waitpid(pid, &status, 0) == -1, errno == EINTR {}
    let signal = status & 0x7f
    exit(signal == 0 ? (status >> 8) & 0xff : 128 + signal)
}
