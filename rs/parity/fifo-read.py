# Prints what is waiting in the FIFO argv[1] without waiting for more: what a
# command wrote into it while something held it open.
import os, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NONBLOCK)
data = b""
while True:
    try:
        chunk = os.read(fd, 65536)
    except BlockingIOError:
        break
    if not chunk:
        break
    data += chunk
sys.stdout.write(f"{len(data)} bytes: {data[:40].decode('latin1')}\n")
