# Runs argv[1:] with its stdout a pipe in O_NONBLOCK mode, read only after a pause
# (as a parent that shares a non-blocking pipe, or reads slowly, gives it), then
# copies what came to this process's stdout and exits with the command's code.
import os, subprocess, sys, time
r, w = os.pipe()
os.set_blocking(w, False)
p = subprocess.Popen(sys.argv[1:], stdout=w)
os.close(w)
time.sleep(1.5)
out = sys.stdout.buffer
while True:
    chunk = os.read(r, 65536)
    if not chunk:
        break
    out.write(chunk)
out.flush()
sys.exit(p.wait() if p.wait() >= 0 else 128 - p.wait())
