// Python process that executes notebook cells inside the isolated execution directory.

import { spawn } from "node:child_process";

export const pythonRunner = String.raw`
import ast
import base64
import contextlib
import errno
import io
import json
import os
import pathlib
import sys
import traceback
try:
    import resource
except ImportError:
    resource = None
try:
    import fcntl
except ImportError:
    fcntl = None

payload = json.load(sys.stdin)
namespace = {}
results = []
MAX_CAPTURE = 250_000
WORKSPACE = pathlib.Path.cwd().resolve()
if resource is not None:
    try:
        resource.setrlimit(resource.RLIMIT_CPU, (25, 30))
        resource.setrlimit(resource.RLIMIT_FSIZE, (10 * 1024 * 1024, 10 * 1024 * 1024))
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    except (AttributeError, OSError, ValueError):
        pass

SANDBOX_UNAVAILABLE_EXIT = 78

def confine_linux(workspace):
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    syscall = libc.syscall
    syscall.restype = ctypes.c_long

    def check(result, what):
        if result < 0:
            error = ctypes.get_errno()
            raise OSError(error, f"{what}: {os.strerror(error)}")
        return result

    abi = check(syscall(ctypes.c_long(444), None, ctypes.c_size_t(0), ctypes.c_uint32(1)), "Landlock is unavailable")
    # Every filesystem write, create, remove, and rename right; reads stay governed by the audit hook.
    access = 0x2 | 0x10 | 0x20 | 0x40 | 0x80 | 0x100 | 0x200 | 0x400 | 0x800 | 0x1000
    if abi >= 2:
        access |= 0x2000
    if abi >= 3:
        access |= 0x4000

    class RulesetAttr(ctypes.Structure):
        _fields_ = [("handled_access_fs", ctypes.c_uint64)]

    class PathBeneathAttr(ctypes.Structure):
        _pack_ = 1
        _fields_ = [("allowed_access", ctypes.c_uint64), ("parent_fd", ctypes.c_int32)]

    ruleset = RulesetAttr(access)
    ruleset_fd = check(syscall(ctypes.c_long(444), ctypes.byref(ruleset), ctypes.c_size_t(ctypes.sizeof(ruleset)), ctypes.c_uint32(0)), "landlock_create_ruleset")
    try:
        workspace_fd = os.open(workspace, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            rule = PathBeneathAttr(access, workspace_fd)
            check(syscall(ctypes.c_long(445), ctypes.c_int(ruleset_fd), ctypes.c_int(1), ctypes.byref(rule), ctypes.c_uint32(0)), "landlock_add_rule")
        finally:
            os.close(workspace_fd)
        check(libc.prctl(ctypes.c_int(38), ctypes.c_ulong(1), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)), "PR_SET_NO_NEW_PRIVS")
        check(syscall(ctypes.c_long(446), ctypes.c_int(ruleset_fd), ctypes.c_uint32(0)), "landlock_restrict_self")
    finally:
        os.close(ruleset_fd)

def darwin_write_rules(workspace):
    quoted = str(workspace).replace("\\", "\\\\").replace('"', '\\"')
    # file-write* matches file-write-* only. file-mknod and file-link are separate
    # operations, so a cell could otherwise create fifos and hard links outside
    # the execution directory after (allow default).
    outside = f'(require-not (subpath "{quoted}"))'
    return f"(deny file-write* {outside})(deny file-mknod {outside})(deny file-link {outside})"

# Audit events are not emitted by the C helpers that actually create processes
# (_posixsubprocess.fork_exec, _winapi.CreateProcess), so process creation is
# blocked by the operating system before any cell runs. Cells never run unlocked.
def lock_linux_process_creation(ctypes):
    import platform
    import struct
    machine = platform.machine().lower()
    if machine in {"x86_64", "amd64"}:
        arch = 0xC000003E
        clone_nr = 56
        denied = [57, 58, 59, 322, 101, 310, 311]
        x32_bit = 0x40000000
    elif machine in {"aarch64", "arm64"}:
        arch = 0xC00000B7
        clone_nr = 220
        denied = [221, 281, 117, 270, 271]
        x32_bit = None
    else:
        raise OSError(f"unsupported architecture {machine}")
    clone3_nr = 435
    ld_abs, jeq, jge, jset, ret = 0x20, 0x15, 0x35, 0x45, 0x06
    allow, kill = 0x7FFF0000, 0x80000000
    eperm, enosys = 0x00050000 | 1, 0x00050000 | 38
    clone_thread = 0x00010000
    program = [
        (ld_abs, 0, 0, 4),
        (jeq, 1, 0, arch),
        (ret, 0, 0, kill),
        (ld_abs, 0, 0, 0),
    ]
    if x32_bit is not None:
        program += [(jge, 0, 1, x32_bit), (ret, 0, 0, eperm)]
    for nr in denied:
        program += [(jeq, 0, 1, nr), (ret, 0, 0, eperm)]
    program += [(jeq, 0, 1, clone3_nr), (ret, 0, 0, enosys)]
    program += [
        (jeq, 0, 4, clone_nr),
        (ld_abs, 0, 0, 16),
        (jset, 0, 1, clone_thread),
        (ret, 0, 0, allow),
        (ret, 0, 0, eperm),
        (ret, 0, 0, allow),
    ]
    raw = b"".join(struct.pack("=HBBI", *instruction) for instruction in program)
    filters = ctypes.create_string_buffer(raw, len(raw))

    class SockFprog(ctypes.Structure):
        _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]

    fprog = SockFprog(len(program), ctypes.cast(filters, ctypes.c_void_p))
    libc = ctypes.CDLL(None, use_errno=True)
    prctl = libc.prctl
    prctl.restype = ctypes.c_int
    prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong]
    if prctl(38, 1, None, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "PR_SET_NO_NEW_PRIVS failed")
    if prctl(22, 2, ctypes.addressof(fprog), 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "PR_SET_SECCOMP failed")

def lock_windows_process_creation(ctypes):
    from ctypes import wintypes

    class BasicLimits(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel32.SetInformationJobObject.restype = wintypes.BOOL
    kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
    kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        raise OSError(ctypes.get_last_error(), "CreateJobObjectW failed")
    try:
        limits = BasicLimits()
        limits.LimitFlags = 0x00000008
        limits.ActiveProcessLimit = 1
        if not kernel32.SetInformationJobObject(job, 2, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise OSError(ctypes.get_last_error(), "SetInformationJobObject failed")
        if not kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess()):
            raise OSError(ctypes.get_last_error(), "AssignProcessToJobObject failed")
    except Exception:
        kernel32.CloseHandle(job)
        raise
    # The job is unnamed, so it cannot be reopened. Closing the last handle
    # leaves the active-process limit in force and gives the cell nothing to
    # pass to SetInformationJobObject.
    if not kernel32.CloseHandle(job):
        raise OSError(ctypes.get_last_error(), "CloseHandle failed")
    return None

def lock_macos_process_creation(ctypes):
    libsystem = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    sandbox_init = libsystem.sandbox_init
    sandbox_init.restype = ctypes.c_int
    sandbox_init.argtypes = [ctypes.c_char_p, ctypes.c_uint64, ctypes.POINTER(ctypes.c_char_p)]
    error = ctypes.c_char_p()
    # sandbox_init can be applied once per process, so this one profile also
    # confines filesystem writes to the execution directory. The audit hook
    # lives in the cell's own interpreter, so signalling other processes is
    # denied here too, where a cell cannot undo it.
    profile = (
        "(version 1)(allow default)(deny process-fork)(deny process-exec*)"
        "(deny signal)(allow signal (target self))" + darwin_write_rules(WORKSPACE)
    ).encode("utf-8")
    if sandbox_init(profile, 0, ctypes.byref(error)) != 0:
        detail = error.value.decode("utf-8", "replace") if error.value else "sandbox_init failed"
        raise OSError(detail)

def lock_process_creation():
    import ctypes
    if sys.platform.startswith("linux"):
        return lock_linux_process_creation(ctypes)
    if sys.platform == "win32":
        return lock_windows_process_creation(ctypes)
    if sys.platform == "darwin":
        return lock_macos_process_creation(ctypes)
    raise OSError(f"unsupported platform {sys.platform}")

try:
    lock_process_creation()
except Exception as exc:
    sys.stderr.write(f"Notebook execution is unavailable because process creation could not be blocked: {exc}\n")
    sys.exit(SANDBOX_UNAVAILABLE_EXIT)

# The audit hook cannot see every call that creates filesystem nodes (os.mkfifo and os.mknod raise
# no audit event), so writes are confined by the kernel: Landlock on Linux, and the Seatbelt
# profile applied above on macOS. The confinement cannot be lifted by the cell.
if sys.platform.startswith("linux"):
    try:
        confine_linux(WORKSPACE)
    except Exception as exc:
        sys.stderr.write(
            "Notebook execution needs a filesystem sandbox that confines writes to its temporary "
            f"directory (Landlock on Linux), and it could not be enabled: {exc}\n"
        )
        sys.exit(SANDBOX_UNAVAILABLE_EXIT)

READ_ROOTS = [WORKSPACE]
NATIVE_ROOTS = []
for entry in [sys.base_prefix, sys.prefix, *sys.path]:
    if entry:
        try:
            resolved_entry = pathlib.Path(entry).resolve()
        except (OSError, TypeError):
            continue
        READ_ROOTS.append(resolved_entry)
        if resolved_entry != WORKSPACE:
            NATIVE_ROOTS.append(resolved_entry)
WORKSPACE_ALIASES = []
for entry in [str(WORKSPACE), os.getcwd(), os.environ.get("TMPDIR"), os.environ.get("HOME")]:
    try:
        alias = pathlib.PurePath(entry)
        if (
            alias.is_absolute()
            and ".." not in alias.parts
            and alias not in WORKSPACE_ALIASES
            and pathlib.Path(entry).resolve() == WORKSPACE
        ):
            WORKSPACE_ALIASES.append(alias)
    except (OSError, TypeError, ValueError):
        pass
WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_TRUNC

class LimitedBuffer(io.StringIO):
    def __init__(self, limit):
        super().__init__()
        self.limit = limit
        self.written = 0
        self.truncated = False

    def write(self, value):
        value = str(value)
        remaining = self.limit - self.written
        if remaining <= 0:
            self.truncated = True
            return len(value)
        chunk = value[:remaining]
        self.written += len(chunk)
        if len(chunk) < len(value):
            self.truncated = True
        super().write(chunk)
        return len(value)

    def value(self):
        suffix = "\n[output truncated]" if self.truncated else ""
        return self.getvalue() + suffix

def resolve_path(value):
    if isinstance(value, int):
        return None
    try:
        return pathlib.Path(value).resolve()
    except (OSError, TypeError, ValueError):
        raise PermissionError("Unable to resolve filesystem path")

def under(path_value, roots):
    if path_value is None:
        return True
    return any(path_value == root or root in path_value.parents for root in roots)

IS_LINUX = sys.platform.startswith("linux")
DENIED_EVENTS = {
    "os.system", "os.posix_spawn", "os.spawn", "os.exec", "os.fork", "os.forkpty",
    "os.startfile", "os.startfile/2",
    "os.kill", "os.killpg", "os.pidfd_send_signal",
    "signal.pthread_kill", "signal.pidfd_send_signal",
    "_winapi.CreateProcess", "_winapi.OpenProcess", "_winapi.TerminateProcess",
}
SIGNAL_OWNER_FCNTL = {8, 10, 15} if IS_LINUX else set()
if fcntl is not None:
    SIGNAL_OWNER_FCNTL.update(
        getattr(fcntl, name) for name in ("F_SETOWN", "F_SETOWN_EX", "F_SETSIG") if hasattr(fcntl, name)
    )
SIGNAL_OWNER_IOCTL = {0x8901, 0x8902} if IS_LINUX else {0x8004667C, 0x80047308}

GENERIC_LINUX_SYSCALLS = {
    "kill": 129, "tkill": 130, "tgkill": 131, "rt_sigqueueinfo": 138, "rt_tgsigqueueinfo": 240,
    "pidfd_send_signal": 424, "ptrace": 117, "process_vm_writev": 271, "pidfd_getfd": 438,
    "execve": 221, "execveat": 281, "fcntl": 25, "ioctl": 29, "prlimit64": 261,
}
LINUX_SYSCALLS = {
    "x86_64": (0xC000003E, True, {
        "kill": 62, "tkill": 200, "tgkill": 234, "rt_sigqueueinfo": 129, "rt_tgsigqueueinfo": 297,
        "pidfd_send_signal": 424, "ptrace": 101, "process_vm_writev": 311, "pidfd_getfd": 438,
        "execve": 59, "execveat": 322, "fcntl": 72, "ioctl": 16, "prlimit64": 302,
    }),
    "aarch64": (0xC00000B7, False, GENERIC_LINUX_SYSCALLS),
    "arm64": (0xC00000B7, False, GENERIC_LINUX_SYSCALLS),
    "riscv64": (0xC00000F3, False, GENERIC_LINUX_SYSCALLS),
}
DENIED_LINUX_SYSCALLS = (
    "kill", "tkill", "tgkill", "rt_sigqueueinfo", "rt_tgsigqueueinfo", "pidfd_send_signal",
    "ptrace", "process_vm_writev", "pidfd_getfd", "execve", "execveat",
)

def seccomp_program(arch, check_x32, numbers):
    allow = 0x7FFF0000
    deny = 0x00050000 | errno.EPERM
    load, jeq, jge, ret = 0x20, 0x15, 0x35, 0x06
    args0, args1 = 16, 24
    source = [(load, 0, 0, 4), (jeq, 0, "deny", arch), (load, 0, 0, 0)]
    if check_x32:
        source.append((jge, "deny", 0, 0x40000000))
    source += [(jeq, "deny", 0, numbers[name]) for name in DENIED_LINUX_SYSCALLS]
    source += [
        (jeq, "fcntl", 0, numbers["fcntl"]),
        (jeq, "ioctl", 0, numbers["ioctl"]),
        (jeq, "prlimit", 0, numbers["prlimit64"]),
        (ret, 0, 0, allow),
        "fcntl", (load, 0, 0, args1), (jeq, "deny", 0, 8), (jeq, "deny", 0, 10), (jeq, "deny", 0, 15),
        (ret, 0, 0, allow),
        "ioctl", (load, 0, 0, args1), (jeq, "deny", 0, 0x8901), (jeq, "deny", 0, 0x8902),
        (ret, 0, 0, allow),
        "prlimit", (load, 0, 0, args0), (jeq, "own_limits", 0, 0), (jeq, 0, "deny", os.getpid()),
        "own_limits", (ret, 0, 0, allow),
        "deny", (ret, 0, 0, deny),
    ]
    labels = {}
    program = []
    for item in source:
        if isinstance(item, str):
            labels[item] = len(program)
        else:
            program.append(item)
    resolved = []
    for index, (code, jt, jf, k) in enumerate(program):
        jt, jf = (labels[value] - index - 1 if isinstance(value, str) else value for value in (jt, jf))
        if not (0 <= jt <= 255 and 0 <= jf <= 255):
            raise ValueError("Process filter jump out of range")
        resolved.append((code, jt, jf, k))
    return resolved

def restrict_process_control():
    # CPython raises no audit event for signal.pidfd_send_signal, signal.raise_signal or
    # _posixsubprocess.fork_exec, and programs a cell manages to exec are not bound by the
    # audit hook, so on Linux signal delivery, tracing and exec are denied in the kernel.
    try:
        import _posixsubprocess
    except ImportError:
        _posixsubprocess = None
    if _posixsubprocess is not None:
        def fork_exec(*args, **kwargs):
            raise PermissionError("_posixsubprocess.fork_exec is disabled in notebook execution")
        _posixsubprocess.fork_exec = fork_exec
    if not IS_LINUX:
        if resource is not None and hasattr(resource, "RLIMIT_NPROC"):
            try:
                resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))
            except (OSError, ValueError):
                pass
        return
    machine = os.uname().machine
    if machine not in LINUX_SYSCALLS or sys.byteorder != "little" or sys.maxsize <= 2**32:
        raise RuntimeError(f"no process filter is available for this Python build ({machine})")
    import ctypes

    class SockFilter(ctypes.Structure):
        _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte), ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint32)]

    class SockFprog(ctypes.Structure):
        _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.POINTER(SockFilter))]

    program = seccomp_program(*LINUX_SYSCALLS[machine])
    filters = (SockFilter * len(program))(*(SockFilter(*instruction) for instruction in program))
    fprog = SockFprog(len(program), filters)
    prctl = ctypes.CDLL(None, use_errno=True).prctl
    prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
    prctl.restype = ctypes.c_int
    pr_set_seccomp, pr_set_no_new_privs, seccomp_mode_filter = 22, 38, 2
    if prctl(pr_set_no_new_privs, 1, 0, 0, 0) != 0 or prctl(
        pr_set_seccomp, seccomp_mode_filter, ctypes.addressof(fprog), 0, 0
    ) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))

# Metadata, link, rename and chdir targets are checked lexically rather than by
# resolving them, because a cell can swap symlinks between this hook and the
# syscall. A path without ".." under a workspace alias stays inside the
# workspace only while every symlink in it also points inside without "..",
# which the os.symlink, os.link and os.rename checks below preserve.
def text_path(value):
    if type(value) is bytes:
        value = os.fsdecode(value)
    if type(value) is not str:
        raise PermissionError("Filesystem changes through file descriptors are disabled")
    return pathlib.PurePath(value)

def lexically_in_workspace(candidate, allow_root=True):
    if any(alias in candidate.parents for alias in WORKSPACE_ALIASES):
        return True
    return allow_root and candidate in WORKSPACE_ALIASES

def require_workspace_change(value, allow_root=True):
    candidate = text_path(value)
    if ".." in candidate.parts:
        raise PermissionError("Filesystem changes through '..' are disabled in the isolated workspace")
    if not candidate.is_absolute():
        if candidate.anchor:
            raise PermissionError("Filesystem changes outside the isolated workspace are disabled")
        try:
            candidate = pathlib.PurePath(os.getcwd()) / candidate
        except OSError:
            raise PermissionError("Unable to resolve the current directory")
    if not lexically_in_workspace(candidate, allow_root):
        raise PermissionError("Filesystem changes outside the isolated workspace are disabled")

def require_workspace_link_target(value):
    target = text_path(value)
    if ".." in target.parts or (target.anchor and not lexically_in_workspace(target)):
        raise PermissionError("Symlinks must point inside the isolated workspace without '..'; others are disabled")

def require_default_dir_fd(value):
    if value is not None and value != -1:
        raise PermissionError("Directory-relative filesystem changes are disabled")

def audit(event, args):
    if event.startswith(("socket.", "subprocess.", "ctypes.", "pty.")) or event in DENIED_EVENTS:
        raise PermissionError(f"{event} is disabled in notebook execution")
    if event == "import" and args and args[0] == "_posixsubprocess":
        raise PermissionError("Loading _posixsubprocess is disabled in notebook execution")
    if event == "fcntl.fcntl" and len(args) > 1 and args[1] in SIGNAL_OWNER_FCNTL:
        raise PermissionError("Changing signal ownership is disabled in notebook execution")
    if event == "fcntl.ioctl" and len(args) > 1 and (args[1] & 0xFFFFFFFF) in SIGNAL_OWNER_IOCTL:
        raise PermissionError("Changing signal ownership is disabled in notebook execution")
    if event == "resource.prlimit" and args and args[0] not in (0, os.getpid()):
        raise PermissionError("Changing another process's limits is disabled in notebook execution")
    if event == "import":
        filename = args[1] if len(args) > 1 else None
        if filename:
            try:
                resolved = pathlib.Path(filename).resolve()
            except (OSError, TypeError, ValueError):
                raise PermissionError("Loading native extension modules is disabled in notebook execution")
            if not under(resolved, NATIVE_ROOTS):
                raise PermissionError("Loading native extension modules outside the interpreter is disabled in notebook execution")
    if event == "open":
        target = resolve_path(args[0])
        mode = args[1] if len(args) > 1 else None
        flags = args[2] if len(args) > 2 and type(args[2]) is int and args[2] >= 0 else 0
        write_mode = (
            isinstance(mode, str) and any(flag in mode for flag in ("w", "a", "x", "+"))
        ) or bool(flags & WRITE_FLAGS)
        roots = [WORKSPACE] if write_mode else READ_ROOTS
        if not under(target, roots):
            raise PermissionError("Filesystem access outside the isolated workspace is disabled")
    if event in {"os.listdir", "os.scandir"} and args:
        if not under(resolve_path(args[0]), READ_ROOTS):
            raise PermissionError("Directory access outside the isolated workspace is disabled")
    if event == "os.chdir" and args:
        require_workspace_change(args[0])
    if event in {
        "os.remove", "os.rmdir", "os.mkdir", "os.chmod", "os.chown", "os.truncate"
    } and args:
        if not under(resolve_path(args[0]), [WORKSPACE]):
            raise PermissionError("Filesystem changes outside the isolated workspace are disabled")
    if event in {"os.utime", "os.chflags", "os.setxattr", "os.removexattr"} and args:
        require_workspace_change(args[0])
        if event == "os.utime" and len(args) > 3:
            require_default_dir_fd(args[3])
    if event == "os.symlink" and len(args) >= 2:
        require_workspace_link_target(args[0])
        require_workspace_change(args[1], allow_root=False)
        require_default_dir_fd(args[2] if len(args) > 2 else None)
    if event in {"os.link", "os.rename", "os.replace"} and len(args) >= 2:
        for value in args[:2]:
            require_workspace_change(value, allow_root=False)
        for value in args[2:4]:
            require_default_dir_fd(value)
    if event == "_winapi.CreateJunction":
        raise PermissionError("Junctions are disabled in notebook execution")

try:
    restrict_process_control()
except Exception as exc:
    sys.stderr.write(f"Notebook execution is unavailable because the process sandbox could not be enabled: {exc}\n")
    sys.exit(1)
sys.addaudithook(audit)

def rich_repr(value):
    data = {}
    if value is None:
        return data
    try:
        html_method = getattr(value, "_repr_html_", None)
        if callable(html_method):
            html = html_method()
            if html:
                data["text/html"] = str(html)[:MAX_CAPTURE]
    except Exception:
        pass
    try:
        png_method = getattr(value, "_repr_png_", None)
        if callable(png_method):
            png = png_method()
            if png:
                if isinstance(png, tuple):
                    png = png[0]
                data["image/png"] = base64.b64encode(png).decode("ascii")
    except Exception:
        pass
    rendered = repr(value)
    data["text/plain"] = rendered[:MAX_CAPTURE]
    if len(rendered) > MAX_CAPTURE:
        data["text/plain"] += "\n[result truncated]"
    return data

def capture_figures():
    displays = []
    pyplot = sys.modules.get("matplotlib.pyplot")
    if pyplot is None:
        return displays
    for number in pyplot.get_fignums():
        buffer = io.BytesIO()
        pyplot.figure(number).savefig(buffer, format="png", bbox_inches="tight")
        displays.append({"image/png": base64.b64encode(buffer.getvalue()).decode("ascii")})
        buffer.close()
    pyplot.close("all")
    return displays

def run_cell(cell, index):
    stdout = LimitedBuffer(MAX_CAPTURE)
    stderr = LimitedBuffer(MAX_CAPTURE)
    result_data = {}
    displays = []
    error = None
    code = cell.get("code") or ""
    try:
        tree = ast.parse(code, filename=f"<cell {index + 1}>", mode="exec")
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            if tree.body and isinstance(tree.body[-1], ast.Expr):
                last_expr = ast.Expression(tree.body[-1].value)
                tree.body = tree.body[:-1]
                ast.fix_missing_locations(tree)
                ast.fix_missing_locations(last_expr)
                if tree.body:
                    exec(compile(tree, f"<cell {index + 1}>", "exec"), namespace, namespace)
                value = eval(compile(last_expr, f"<cell {index + 1}>", "eval"), namespace, namespace)
                result_data = rich_repr(value)
            else:
                exec(compile(tree, f"<cell {index + 1}>", "exec"), namespace, namespace)
            displays = capture_figures()
    except Exception as exc:
        error = {
            "ename": exc.__class__.__name__,
            "evalue": str(exc),
            "traceback": traceback.format_exc().splitlines(),
        }
    return {
        "id": cell.get("id"),
        "stdout": stdout.value(),
        "stderr": stderr.value(),
        "resultData": result_data,
        "displays": displays,
        "error": error,
    }

for index, cell in enumerate(payload.get("cells", [])):
    results.append(run_cell(cell, index))
    if results[-1]["error"] is not None and payload.get("stopOnError", True):
        break

print(json.dumps({"results": results}))
`;

export const sandboxUnavailableExitCode = 78;

const supportedRuntimes = ["python3", "python"];

// Notebook metadata is untrusted, so it may only pick one of the supported interpreters.
export function runtimeCommands(preferredRuntime) {
    if (!preferredRuntime) {
        return [...supportedRuntimes];
    }
    return supportedRuntimes.includes(preferredRuntime) ? [preferredRuntime] : null;
}

export function pythonRunnerEnv(executionDir) {
    return {
        HOME: executionDir,
        LANG: "C.UTF-8",
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        PYTHONIOENCODING: "utf-8",
        PYTHONUNBUFFERED: "1",
        TMPDIR: executionDir,
    };
}

export function spawnPythonRunner(command, executionDir, detached) {
    return spawn(command, ["-I", "-c", pythonRunner], {
        cwd: executionDir,
        detached,
        env: pythonRunnerEnv(executionDir),
        stdio: ["pipe", "pipe", "pipe"],
    });
}
