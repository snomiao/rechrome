# Runs argv[3:] with its stdout (argv[1] == "stdout") or stderr ("stderr") a pipe in
# O_NONBLOCK mode that another writer has already filled with argv[2] bytes (as a
# parent that shares a non-blocking pipe with other writers, and reads it slowly,
# gives it). After a pause it reads the pipe, drops what the other writer put in,
# copies the rest to the same stream of this process, and exits with the command's code.
import os, subprocess, sys, time
which, prefill, cmd = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
r, w = os.pipe()
os.set_blocking(w, False)
n = 0
while n < prefill:
    try:
        n += os.write(w, b"." * min(4096, prefill - n))
    except BlockingIOError:
        break
p = subprocess.Popen(cmd, **({"stdout": w} if which == "stdout" else {"stderr": w}))
os.close(w)
time.sleep(1.5)
data = b""
while True:
    chunk = os.read(r, 65536)
    if not chunk:
        break
    data += chunk
out = sys.stdout.buffer if which == "stdout" else sys.stderr.buffer
out.write(data[n:])
out.flush()
code = p.wait()
sys.exit(code if code >= 0 else 128 - code)
