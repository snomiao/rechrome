# Runs argv[2:] with a file-size limit of argv[1] bytes (RLIMIT_FSIZE, as
# `ulimit -f` sets it), and SIGXFSZ at its default (python ignores it, and an
# ignored signal stays ignored across exec), so that a write past the limit
# kills a program that does not ignore it, as it does from a shell.
import os, resource, signal, sys
limit = int(sys.argv[1])
resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
os.execvp(sys.argv[2], sys.argv[2:])
