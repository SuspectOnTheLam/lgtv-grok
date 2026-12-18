#!/usr/bin/env python3
"""Pass the Magic Remote through to LG, except Home on the Apple TV's input.

Grabs the remote's input device ("LGE M-RCU - Builtin [0]") so LG no longer reads it, and re-creates
it as a uinput device with the same name, id and capabilities, forwarding every event. Home (key 773):
  - on HDMI 1 (the Apple TV), never reaches LG unless held: one press is the Apple TV's Home, two
    quick presses are its Home twice (the app switcher), both sent over the network by the grokvoice
    helper (/atv/press); held for HOLD_S, it is passed on as Home, which opens LG's Home (the launcher);
  - anywhere else it is passed on at once.
The grab ends when this process exits (the kernel releases it), so LG gets the remote back at once.
  remote-grab.py [seconds]      run for that long (a test), or until killed
"""
import fcntl, os, select, struct, sys, time, json, urllib.request, threading

DEV_NAME = 'LGE M-RCU - Builtin [0]'      # found by name: the event number can change between boots
HOME = 773
QUIET_S = 0.5            # after a Home press held back: no pointer movement or 1198 for this long
QUIET_KEYS = {1198}      # sent with Home; let through alone, it (or the movement) brings the pointer up
DOUBLE_S = 0.35          # taps closer than this count together
HOLD_S = 0.6             # held this long: the launcher
ACTIVE = '/var/lib/grokvoice/remote-grab.active'   # tells the helper Home is handled here
HELPER = 'http://127.0.0.1:8791/home/pending'

EV_SYN, EV_KEY, EV_REL, EV_ABS, EV_MSC = 0, 1, 2, 3, 4
FMT = 'llHHi'; SZ = struct.calcsize(FMT)            # 32-bit: 16 bytes
IOC_READ = 2
def IOR(nr, size): return (IOC_READ << 30) | (size << 16) | (ord('E') << 8) | nr
EVIOCGID = IOR(0x02, 8)
def EVIOCGNAME(n): return IOR(0x06, n)
def EVIOCGBIT(ev, n): return IOR(0x20 + ev, n)
def EVIOCGABS(a): return IOR(0x40 + a, 24)
EVIOCGRAB = (1 << 30) | (4 << 16) | (ord('E') << 8) | 0x90
UI_SET = {'ev': 0x40045564, EV_KEY: 0x40045565, EV_REL: 0x40045566, EV_ABS: 0x40045567, EV_MSC: 0x40045568}
UI_DEV_CREATE, UI_DEV_DESTROY = 0x5501, 0x5502


def bits(fd, ev, nbits):
    buf = bytearray((nbits + 7) // 8)
    try: fcntl.ioctl(fd, EVIOCGBIT(ev, len(buf)), buf)
    except OSError: return []
    return [i for i in range(nbits) if buf[i // 8] & (1 << (i % 8))]


def make_clone(src):
    name = bytearray(80); fcntl.ioctl(src, EVIOCGNAME(80), name)
    ident = bytearray(8); fcntl.ioctl(src, EVIOCGID, ident)
    ui = os.open('/dev/uinput', os.O_WRONLY | os.O_NONBLOCK)
    absmax, absmin, absfuzz, absflat = [0] * 64, [0] * 64, [0] * 64, [0] * 64
    for ev, nbits in ((EV_KEY, 0x300 * 2), (EV_REL, 16), (EV_ABS, 64), (EV_MSC, 8)):
        codes = bits(src, ev, nbits)
        if not codes: continue
        fcntl.ioctl(ui, UI_SET['ev'], ev)
        for c in codes:
            fcntl.ioctl(ui, UI_SET[ev], c)
            if ev == EV_ABS:
                info = bytearray(24); fcntl.ioctl(src, EVIOCGABS(c), info)
                _, mn, mx, fz, fl, _ = struct.unpack('6i', info)
                absmin[c], absmax[c], absfuzz[c], absflat[c] = mn, mx, fz, fl
    dev = bytes(name).split(b'\0')[0].ljust(80, b'\0')[:80] + bytes(ident) + struct.pack('I', 0) + \
        struct.pack('64i', *absmax) + struct.pack('64i', *absmin) + struct.pack('64i', *absfuzz) + struct.pack('64i', *absflat)
    os.write(ui, dev)
    fcntl.ioctl(ui, UI_DEV_CREATE)
    return ui, bytes(name).split(b'\0')[0].decode(errors='replace')


EMIT_LOCK = threading.Lock()
def emit(ui, typ, code, val):
    with EMIT_LOCK:
        os.write(ui, struct.pack(FMT, 0, 0, typ, code, val))


# Key presses asked for by the grokvoice helper (one key code per line), sent as if from the remote:
# LG does as its own button says (power off, for one, which the luna service refuses to do).
KEYS_FIFO = '/var/lib/grokvoice/remote-grab.keys'
ALLOWED_KEYS = {116}     # KEY_POWER
def serve_keys(ui):
    try: os.unlink(KEYS_FIFO)
    except OSError: pass
    os.mkfifo(KEYS_FIFO, 0o600)
    while True:
        with open(KEYS_FIFO) as f:
            for line in f:
                try: code = int(line.strip())
                except ValueError: continue
                if code not in ALLOWED_KEYS: continue
                print('key from helper:', code, flush=True)
                with EMIT_LOCK:
                    for v in (1, 0):
                        os.write(ui, struct.pack(FMT, 0, 0, EV_KEY, code, v))
                        os.write(ui, struct.pack(FMT, 0, 0, EV_SYN, 0, 0))
                        time.sleep(0.08)


def tap_home(ui):
    emit(ui, EV_KEY, HOME, 1); emit(ui, EV_SYN, 0, 0)
    emit(ui, EV_KEY, HOME, 0); emit(ui, EV_SYN, 0, 0)


def atv_home(times):
    try:
        urllib.request.urlopen('http://127.0.0.1:8791/atv/press?button=home&times=%d' % min(times, 2), timeout=8).read()
        print('apple tv home x%d' % min(times, 2), flush=True)
    except Exception as e:
        print('apple tv home failed:', e, flush=True)


# Every key press, told to the grokvoice helper as it happens (it learns which one is the mic button
# and opens Grok at once, instead of ~0.9 s later through LG's system log). A background thread
# sends them, so the remote never waits.
import queue
KEYQ = queue.Queue(maxsize=50)
def report_keys():
    while True:
        code = KEYQ.get()
        try: urllib.request.urlopen('http://127.0.0.1:8791/remote/key?code=%d' % code, timeout=1).read()
        except Exception: pass
def report_key(code):
    try: KEYQ.put_nowait(code)
    except queue.Full: pass


# What's in front, kept fresh in the background (motion comes too often to ask each time).
FRONT = {'app': ''}
NO_POINTER = '/var/lib/grokvoice/pointer-on-hdmi'   # this file: keep the pointer on HDMI inputs
def watch_front():
    while True:
        try:
            with urllib.request.urlopen(HELPER, timeout=1) as r:
                FRONT['app'] = json.load(r).get('front') or ''
        except Exception:
            pass
        time.sleep(0.4)


def pointer_off():
    return FRONT['app'].startswith('com.webos.app.hdmi') and not os.path.exists(NO_POINTER)


def front_is_appletv():
    try:
        with urllib.request.urlopen(HELPER, timeout=0.3) as r:
            return json.load(r).get('front') == 'com.webos.app.hdmi1'
    except Exception:
        return False


def find_device():
    for blk in open('/proc/bus/input/devices').read().split('\n\n'):
        if 'N: Name="%s"' % DEV_NAME in blk:
            for w in blk.split('H: Handlers=')[1].split('\n')[0].split():
                if w.startswith('event'): return '/dev/input/' + w
    return None


def main():
    run_for = float(sys.argv[1]) if len(sys.argv) > 1 else 0
    DEV = find_device()
    if not DEV:
        print('no device named', DEV_NAME, flush=True); sys.exit(2)
    src = os.open(DEV, os.O_RDONLY | os.O_NONBLOCK)
    ui, name = make_clone(src)
    time.sleep(0.3)                           # let LG pick up the new device before taking the old one
    fcntl.ioctl(src, EVIOCGRAB, 1)
    print('grabbed', DEV, 'as', repr(name), flush=True)
    # Home on the Apple TV: taps are counted and sent to the Apple TV once they stop (one: Home, two:
    # Home twice, its app switcher); a hold opens LG's Home (the launcher) as soon as it is one.
    down_at = None            # Home held since
    held_fired = False
    taps = 0
    tap_deadline = 0
    on_atv = False
    quiet_until = 0           # pointer movement dropped until then
    dropped = {}
    open(ACTIVE, 'w').write(str(os.getpid()))
    threading.Thread(target=watch_front, daemon=True).start()
    threading.Thread(target=report_keys, daemon=True).start()
    threading.Thread(target=serve_keys, args=(ui,), daemon=True).start()
    end = time.time() + run_for if run_for else None
    try:
        while end is None or time.time() < end:
            r, _, _ = select.select([src], [], [], 0.04)
            now = time.time()
            if down_at and not held_fired and now - down_at >= HOLD_S:     # a hold: the launcher
                held_fired = True
                taps = 0
                tap_home(ui)
            if taps and now >= tap_deadline and not down_at:
                atv_home(taps)
                taps = 0
            if not r: continue
            try:
                data = os.read(src, SZ * 64)
            except OSError as e:                  # the remote went away: let go (LG reads the new one)
                print('device lost:', e, flush=True)
                break
            for i in range(0, len(data) - SZ + 1, SZ):
                _, _, typ, code, val = struct.unpack_from(FMT, data, i)
                now = time.time()
                if typ == EV_KEY and val == 1 and code != HOME: report_key(code)
                if typ == EV_KEY and code == HOME:
                    if val == 1:
                        on_atv = taps > 0 or front_is_appletv()
                        if not on_atv:                         # anywhere else: Home as LG has it
                            tap_home(ui)
                            continue
                        down_at, held_fired = now, False
                        quiet_until = now + 30                 # until it is let go
                    elif val == 0 and down_at:
                        if not held_fired:
                            taps += 1
                            tap_deadline = now + DOUBLE_S
                        down_at = None
                        quiet_until = now + QUIET_S
                    continue                                   # Home itself never goes to LG directly
                # While Home is down and just after, the remote's movement (and key 1198) would bring
                # LG's pointer up on its own, with no Home press to put it away again.
                if now < quiet_until and (typ in (EV_REL, EV_ABS) or (typ == EV_KEY and code in QUIET_KEYS)):
                    dropped[(typ, code)] = dropped.get((typ, code), 0) + 1
                    continue
                # On HDMI inputs: no pointer. Its movement (and 1198) never reach LG; the wheel and
                # every button still do.
                if pointer_off() and ((typ == EV_REL and code in (0, 1)) or typ == EV_ABS or (typ == EV_KEY and code in QUIET_KEYS)):
                    continue
                if dropped and now >= quiet_until:
                    print('held back with Home:', ', '.join('type %d code %d x%d' % (t, c, n) for (t, c), n in dropped.items()), flush=True)
                    dropped = {}
                emit(ui, typ, code, val)
    finally:
        try: os.unlink(ACTIVE)
        except OSError: pass
        try: fcntl.ioctl(src, EVIOCGRAB, 0)
        except OSError: pass
        try: fcntl.ioctl(ui, UI_DEV_DESTROY)
        except OSError: pass
        print('released', flush=True)


if __name__ == '__main__':
    main()
