#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif
// The caller retains the same open file description. Do not unlock or unlink.
if flock(3, LOCK_EX | LOCK_NB) != 0 {
    let error = errno
    if error == EWOULDBLOCK || error == EAGAIN { exit(73) }
    exit(74)
}
exit(0)
