#define _GNU_SOURCE
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <linux/openat2.h>
#include <linux/magic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <sys/syscall.h>
#include <unistd.h>

/* Replies are ordered. File bytes are provisional until the final 'A'. */
static void fail(const char *what) {
  int e = errno;
  fprintf(stderr, "safe-source: %s: %s\n", what, strerror(e));
  exit(1);
}

static int open_beneath(int dir, const char *path, uint64_t flags, uint64_t resolve) {
  struct open_how how = { .flags = flags, .resolve = resolve };
  return (int)syscall(SYS_openat2, dir, path, &how, sizeof(how));
}

static void emit(const void *buffer, size_t length) {
  const char *p = buffer;
  while (length) {
    ssize_t n = write(STDOUT_FILENO, p, length);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) fail("write");
    p += n;
    length -= (size_t)n;
  }
}

static int safe_path(const char *path) {
  if (!*path || *path == '/') return 0;
  const char *p = path;
  while (*p) {
    const char *end = strchr(p, '/');
    size_t n = end ? (size_t)(end - p) : strlen(p);
    if (!n || (n == 1 && p[0] == '.') || (n == 2 && p[0] == '.' && p[1] == '.') ||
        (n == 4 && p[0] == '.' && (p[1] == 'g' || p[1] == 'G') &&
         (p[2] == 'i' || p[2] == 'I') && (p[3] == 't' || p[3] == 'T')) ||
        memchr(p, '\\', n)) return 0;
    if (!end) break;
    p = end + 1;
    if (!*p) return 0;
  }
  return 1;
}

/* EOF is clean only between requests. */
static int receive(void *buffer, size_t length, int allow_eof) {
  char *p = buffer;
  while (length) {
    ssize_t n = read(STDIN_FILENO, p, length);
    if (n < 0 && errno == EINTR) continue;
    if (!n && allow_eof && p == buffer) return 0;
    if (n <= 0) { errno = EPIPE; fail("incomplete request"); }
    p += n;
    length -= (size_t)n;
  }
  return 1;
}

/* Wire integers are unsigned and big-endian, with no struct padding. */
static uint32_t u32(const unsigned char *p) {
  uint32_t n;
  memcpy(&n, p, sizeof(n));
  return be32toh(n);
}

static void reply(char kind, uint32_t mode, uint32_t size) {
  unsigned char header[9] = { (unsigned char)kind };
  mode = htobe32(mode);
  size = htobe32(size);
  memcpy(header + 1, &mode, 4);
  memcpy(header + 5, &size, 4);
  emit(header, sizeof(header));
}

static int unchanged(const struct stat *a, const struct stat *b) {
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino &&
    a->st_mode == b->st_mode && a->st_nlink == b->st_nlink &&
    a->st_size == b->st_size && a->st_mtim.tv_sec == b->st_mtim.tv_sec &&
    a->st_mtim.tv_nsec == b->st_mtim.tv_nsec &&
    a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
}

static int open_root(int slash, const char *path) {
  return open_beneath(slash, path, O_PATH | O_DIRECTORY | O_CLOEXEC,
    RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS);
}

/* Reopen already-pinned regular inodes via the kernel's procfs portal. */
static int open_descriptors(void) {
  int proc = open("/proc", O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  struct statfs proc_stat;
  if (proc < 0 || fstatfs(proc, &proc_stat) || (unsigned long)proc_stat.f_type != PROC_SUPER_MAGIC) {
    errno = ENOTSUP; fail("trusted procfs is required");
  }
  char descriptors_path[64];
  int path_len = snprintf(descriptors_path, sizeof(descriptors_path), "%jd/fd", (intmax_t)getpid());
  if (path_len < 0 || (size_t)path_len >= sizeof(descriptors_path)) { errno = EOVERFLOW; fail("proc path"); }
  int descriptors = open_beneath(proc, descriptors_path, O_PATH | O_DIRECTORY | O_CLOEXEC,
    RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV);
  if (descriptors < 0) fail("open proc descriptors");
  close(proc);
  return descriptors;
}

static void serve_file(int file, const struct stat *path_stat, int descriptors, uint32_t limit) {
  struct stat before, after;
  char descriptor[32];
  int descriptor_len = snprintf(descriptor, sizeof(descriptor), "%d", file);
  if (descriptor_len < 0 || (size_t)descriptor_len >= sizeof(descriptor)) { errno = EOVERFLOW; fail("descriptor"); }
  int readable = openat(descriptors, descriptor, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  if (readable < 0) fail("reopen pinned source");
  close(file);
  file = readable;
  if (fstat(file, &before)) fail("stat reopened source");
  if (!unchanged(path_stat, &before) || !S_ISREG(before.st_mode) || before.st_nlink != 1) {
    errno = ESTALE; fail("source changed before reading");
  }
  uint32_t mode = (uint32_t)(before.st_mode & 0777);
  /* Preserve the original "F <decimal-mode>\n" + payload budget. */
  uint32_t overhead = mode >= 100 ? 6 : mode >= 10 ? 5 : 4;
  if (limit < overhead || (uintmax_t)before.st_size > limit - overhead) {
    close(file);
    reply('L', 0, 0);
    return;
  }
  reply('F', mode, (uint32_t)before.st_size);
  char buffer[65536];
  uintmax_t count = 0;
  for (;;) {
    ssize_t read_count = read(file, buffer, sizeof(buffer));
    if (read_count < 0 && errno == EINTR) continue;
    if (read_count < 0) fail("read source");
    if (!read_count) break;
    count += (uintmax_t)read_count;
    if (count > (uintmax_t)before.st_size) { errno = ESTALE; fail("source grew"); }
    emit(buffer, (size_t)read_count);
  }
  if (fstat(file, &after)) fail("restat source");
  if (!unchanged(&before, &after) || count != (uintmax_t)before.st_size) {
    errno = ESTALE; fail("source changed while reading");
  }
  if (close(file)) fail("close source");
  emit("A", 1);
}

int main(int argc, char **argv) {
  if (argc != 2 || argv[1][0] != '/') { errno = EINVAL; fail("arguments"); }
  int slash = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
  if (slash < 0) fail("open filesystem root");
  const char *path = argv[1][1] ? argv[1] + 1 : ".";
  int root = open_root(slash, path);
  struct stat pinned;
  if (root < 0 || fstat(root, &pinned)) fail("pin project root");
  unsigned char hello[17] = { 'R' };
  uint64_t dev = htobe64((uint64_t)pinned.st_dev), ino = htobe64((uint64_t)pinned.st_ino);
  memcpy(hello + 1, &dev, 8);
  memcpy(hello + 9, &ino, 8);
  emit(hello, sizeof(hello));

  int descriptors = -1;
  unsigned char request[9];
  char selected[PATH_MAX];
  while (receive(request, sizeof(request), 1)) {
    char op = (char)request[0];
    uint32_t limit = u32(request + 1), size = u32(request + 5);
    if ((op != 'F' && op != 'D' && op != 'V') || size >= sizeof(selected) ||
        (op == 'V') != (size == 0) || limit > 256U * 1024U * 1024U) {
      errno = EINVAL; fail("request");
    }
    receive(selected, size, 0);
    selected[size] = '\0';
    if (size && (memchr(selected, '\0', size) || !safe_path(selected))) {
      errno = EINVAL; fail("path");
    }
    int current = open_root(slash, path);
    struct stat identity;
    if (current < 0 || fstat(current, &identity) || identity.st_dev != pinned.st_dev ||
        identity.st_ino != pinned.st_ino) { errno = ESTALE; fail("project root changed"); }
    close(current);
    if (op == 'V') { reply('V', 0, 0); continue; }

    int file = open_beneath(root, selected, O_PATH | O_CLOEXEC,
      RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV);
    if (file < 0) {
      if (errno == ENOENT) reply(limit < 2 ? 'L' : 'M', 0, 0);
      else reply('E', 0, 0);
      continue;
    }
    struct stat entry;
    if (fstat(file, &entry)) fail("stat source");
    if (op == 'D') {
      if (S_ISDIR(entry.st_mode)) reply('D', (uint32_t)(entry.st_mode & 07777), 0);
      else reply('E', 0, 0);
      close(file);
    } else if (!S_ISREG(entry.st_mode) || entry.st_nlink != 1 || entry.st_size < 0) {
      close(file);
      reply('E', 0, 0);
    } else {
      if (descriptors < 0) descriptors = open_descriptors();
      serve_file(file, &entry, descriptors, limit);
    }
  }
  return 0;
}
