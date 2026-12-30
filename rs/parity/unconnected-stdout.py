# On macOS a write here gives ENOTCONN every time, without having to
# time the closing of a socket pair against a large write.
import os, socket, sys

out = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
os.dup2(out.fileno(), 1)
os.execvp(sys.argv[1], sys.argv[1:])
