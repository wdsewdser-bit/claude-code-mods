import ctypes
import ctypes.wintypes as wt
import json
import subprocess
import sys
import threading
import os
import time

k32 = ctypes.WinDLL('kernel32', use_last_error=True)

HPCON = wt.HANDLE
INFINITE = 0xFFFFFFFF
EXTENDED_STARTUPINFO_PRESENT = 0x00080000
PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016
STARTF_USESHOWWINDOW = 0x00000001
STARTF_USESTDHANDLES = 0x00000100
SW_HIDE = 0


class COORD(ctypes.Structure):
    _fields_ = [('X', ctypes.c_short), ('Y', ctypes.c_short)]


class STARTUPINFOEXW(ctypes.Structure):
    _fields_ = [
        ('cb', wt.DWORD),
        ('lpReserved', wt.LPWSTR),
        ('lpDesktop', wt.LPWSTR),
        ('lpTitle', wt.LPWSTR),
        ('dwX', wt.DWORD),
        ('dwY', wt.DWORD),
        ('dwXSize', wt.DWORD),
        ('dwYSize', wt.DWORD),
        ('dwXCountChars', wt.DWORD),
        ('dwYCountChars', wt.DWORD),
        ('dwFillAttribute', wt.DWORD),
        ('dwFlags', wt.DWORD),
        ('wShowWindow', wt.WORD),
        ('cbReserved2', wt.WORD),
        ('lpReserved2', ctypes.POINTER(ctypes.c_byte)),
        ('hStdInput', wt.HANDLE),
        ('hStdOutput', wt.HANDLE),
        ('hStdError', wt.HANDLE),
        ('lpAttributeList', ctypes.c_void_p),
    ]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ('hProcess', wt.HANDLE),
        ('hThread', wt.HANDLE),
        ('dwProcessId', wt.DWORD),
        ('dwThreadId', wt.DWORD),
    ]


k32.CreatePipe.argtypes = [ctypes.POINTER(wt.HANDLE), ctypes.POINTER(wt.HANDLE), ctypes.c_void_p, wt.DWORD]
k32.CreatePipe.restype = wt.BOOL
k32.CreatePseudoConsole.argtypes = [COORD, wt.HANDLE, wt.HANDLE, wt.DWORD, ctypes.POINTER(HPCON)]
k32.CreatePseudoConsole.restype = ctypes.c_long
k32.ClosePseudoConsole.argtypes = [HPCON]
k32.ClosePseudoConsole.restype = None
k32.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, wt.DWORD, wt.DWORD, ctypes.POINTER(ctypes.c_size_t)]
k32.InitializeProcThreadAttributeList.restype = wt.BOOL
k32.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, wt.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p]
k32.UpdateProcThreadAttribute.restype = wt.BOOL
k32.DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
k32.DeleteProcThreadAttributeList.restype = None
k32.CreateProcessW.argtypes = [
    wt.LPCWSTR, wt.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wt.BOOL, wt.DWORD,
    ctypes.c_void_p, wt.LPCWSTR, ctypes.POINTER(STARTUPINFOEXW), ctypes.POINTER(PROCESS_INFORMATION),
]
k32.CreateProcessW.restype = wt.BOOL
k32.ReadFile.argtypes = [wt.HANDLE, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(wt.DWORD), ctypes.c_void_p]
k32.ReadFile.restype = wt.BOOL
k32.WriteFile.argtypes = [wt.HANDLE, ctypes.c_void_p, wt.DWORD, ctypes.POINTER(wt.DWORD), ctypes.c_void_p]
k32.WriteFile.restype = wt.BOOL
k32.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
k32.WaitForSingleObject.restype = wt.DWORD
k32.GetExitCodeProcess.argtypes = [wt.HANDLE, ctypes.POINTER(wt.DWORD)]
k32.GetExitCodeProcess.restype = wt.BOOL
k32.TerminateProcess.argtypes = [wt.HANDLE, wt.UINT]
k32.TerminateProcess.restype = wt.BOOL
k32.CloseHandle.argtypes = [wt.HANDLE]
k32.CloseHandle.restype = wt.BOOL


def parse_args(argv):
    if '--' not in argv:
        raise ValueError('missing -- separator before command')
    sep = argv.index('--')
    opts = argv[:sep]
    cmd = argv[sep + 1:]
    if not cmd:
        raise ValueError('missing command after --')
    cwd = None
    screen = None
    i = 0
    while i < len(opts):
        if opts[i] == '--cwd' and i + 1 < len(opts):
            cwd = opts[i + 1]
            i += 2
        elif opts[i] == '--screen' and i + 1 < len(opts):
            screen = opts[i + 1]
            i += 2
        else:
            raise ValueError(f'unknown option: {opts[i]}')
    return cwd, screen, cmd


def write_all(handle, data):
    view = memoryview(data)
    written = wt.DWORD(0)
    offset = 0
    while offset < len(data):
        chunk = bytes(view[offset:])
        if not k32.WriteFile(handle, chunk, len(chunk), ctypes.byref(written), None):
            return False
        if written.value == 0:
            return False
        offset += written.value
    return True


def main():
    try:
        cwd, screen_path, cmd = parse_args(sys.argv[1:])
    except ValueError as e:
        print(json.dumps({'event': 'error', 'error': str(e)}), flush=True)
        sys.exit(2)

    in_r, in_w = wt.HANDLE(), wt.HANDLE()
    out_r, out_w = wt.HANDLE(), wt.HANDLE()
    if not k32.CreatePipe(ctypes.byref(in_r), ctypes.byref(in_w), None, 0):
        raise ctypes.WinError(ctypes.get_last_error())
    if not k32.CreatePipe(ctypes.byref(out_r), ctypes.byref(out_w), None, 0):
        raise ctypes.WinError(ctypes.get_last_error())

    hpc = HPCON()
    hr = k32.CreatePseudoConsole(COORD(120, 40), in_r, out_w, 0, ctypes.byref(hpc))
    if hr != 0:
        raise OSError(f'CreatePseudoConsole failed: 0x{hr & 0xFFFFFFFF:08x}')

    sz = ctypes.c_size_t(0)
    k32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(sz))
    attr_buf = ctypes.create_string_buffer(sz.value)
    if not k32.InitializeProcThreadAttributeList(attr_buf, 1, 0, ctypes.byref(sz)):
        raise ctypes.WinError(ctypes.get_last_error())
    if not k32.UpdateProcThreadAttribute(
        attr_buf, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hpc, ctypes.sizeof(HPCON), None, None
    ):
        raise ctypes.WinError(ctypes.get_last_error())

    si = STARTUPINFOEXW()
    si.cb = ctypes.sizeof(STARTUPINFOEXW)
    si.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES
    si.wShowWindow = SW_HIDE
    si.lpAttributeList = ctypes.cast(attr_buf, ctypes.c_void_p)
    pi = PROCESS_INFORMATION()

    cmdline = ctypes.create_unicode_buffer(subprocess.list2cmdline(cmd))
    if not k32.CreateProcessW(
        None, cmdline, None, None, False, EXTENDED_STARTUPINFO_PRESENT,
        None, cwd, ctypes.byref(si), ctypes.byref(pi)
    ):
        err = ctypes.get_last_error()
        k32.ClosePseudoConsole(hpc)
        k32.DeleteProcThreadAttributeList(attr_buf)
        raise ctypes.WinError(err)

    k32.CloseHandle(in_r)
    k32.CloseHandle(out_w)

    print(json.dumps({'event': 'started', 'pid': pi.dwProcessId}), flush=True)

    screen_file = open(screen_path, 'ab') if screen_path else None
    write_lock = threading.Lock()

    def read_output():
        buf = ctypes.create_string_buffer(4096)
        n = wt.DWORD(0)
        while k32.ReadFile(out_r, buf, 4096, ctypes.byref(n), None) and n.value > 0:
            if screen_file is not None:
                try:
                    screen_file.write(buf.raw[:n.value])
                    screen_file.flush()
                except Exception:
                    pass

    def read_stdin():
        fd = sys.stdin.fileno()
        buf = b''
        while True:
            while b'\n' not in buf:
                try:
                    chunk = os.read(fd, 4096)
                except OSError:
                    return
                if not chunk:
                    return
                buf += chunk
            raw, buf = buf.split(b'\n', 1)
            line = raw.decode('utf-8', errors='replace').strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            t = msg.get('type')
            if t == 'input':
                text = str(msg.get('text', ''))
                paste = bool(msg.get('paste', False))
                with write_lock:
                    if text:
                        payload = text.encode('utf-8')
                        if paste:
                            payload = b'\x1b[200~' + payload + b'\x1b[201~'
                        write_all(in_w, payload)
                        time.sleep(0.05)
                    write_all(in_w, b'\r')
            elif t == 'kill':
                k32.TerminateProcess(pi.hProcess, 1)
                break

    out_thread = threading.Thread(target=read_output, daemon=True)
    in_thread = threading.Thread(target=read_stdin, daemon=True)
    out_thread.start()
    in_thread.start()

    k32.WaitForSingleObject(pi.hProcess, INFINITE)
    exit_code = wt.DWORD(0)
    k32.GetExitCodeProcess(pi.hProcess, ctypes.byref(exit_code))

    k32.ClosePseudoConsole(hpc)
    out_thread.join(1.0)
    if screen_file is not None:
        try:
            screen_file.close()
        except Exception:
            pass

    k32.DeleteProcThreadAttributeList(attr_buf)
    k32.CloseHandle(pi.hProcess)
    k32.CloseHandle(pi.hThread)
    k32.CloseHandle(in_w)
    k32.CloseHandle(out_r)

    print(json.dumps({'event': 'exit', 'code': exit_code.value}), flush=True)


if __name__ == '__main__':
    main()
