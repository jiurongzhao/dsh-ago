/*
 * fuse_guard.c — raw /dev/fuse 路径级文件视图（不依赖 libfuse）
 *
 * deep 档 D3 的 "ptrace/FUSE" 之一：把 backing 目录以 passthrough 方式挂到一个视图目录，
 * 只对「视图内 / 前缀白名单命中」的路径放行读写，视图外/越界路径一律拒绝：
 *   - 读越界  → ENOENT（不暴露）
 *   - 写越界  → EACCES
 * 每一次策略判定写成审计 JSONL。
 *
 * 关键约束（与 ptrace-supervisor 同一套写法，见 native/ptrace-supervisor/README.md）：
 *   - 不依赖 libfuse：直接 open /dev/fuse + mount(2)（type="fuse"）+ 手写 FUSE 协议头。
 *   - 需要 root / CAP_SYS_ADMIN 才能 mount(2)（容器里 CapEff=0，mount 会 EPERM，属预期）。
 *   - 单文件、单线程，够 node/bash 读写的最小 opcode 集。
 *
 * 用法:
 *   fuse-guard --mount /path/fuse-view --backing /path/workspace --foreground [--audit F]
 *   fuse-guard --probe-mount --mount M --backing S     # mount 后立刻 unmount，只判可用性
 *   fuse-guard --selftest                              # 纯策略自检（不 mount）
 *   fuse-guard --print-config | --version | --help
 *
 * env（与 CLI 等价，start.js 用它把策略传给 dsh）:
 *   DSHAGO_FUSE_READ_ALLOW / DSHAGO_FUSE_WRITE_ALLOW   前缀列表（':'/';' 分隔，'=' 精确匹配）
 *   DSHAGO_FUSE_MOUNT / DSHAGO_FUSE_BACKING / DSHAGO_FUSE_AUDIT / DSHAGO_FUSE_QUIET=1
 *   DSHAGO_FUSE_MODE=audit|enforce（audit 只记不拦）
 */
#define _GNU_SOURCE
#include <linux/fuse.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <fcntl.h>
#include <unistd.h>
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <signal.h>
#include <stdarg.h>
#include <time.h>

#ifndef PATH_MAX
#define PATH_MAX 4096
#endif
#define FUSE_GUARD_VERSION "1.0.0"
#define ROOT_NODEID FUSE_ROOT_ID
#define READ_BUF_SZ (1 << 18)      /* 256 KB，容纳 128KB max_write + 协议头 */
#define MAX_WRITE    (128 * 1024)

/* ------------------------------------------------------------------ 配置 */
typedef struct {
  char **items;
  int n, cap;
} PrefixList;

typedef struct {
  char *mount;       /* 视图挂载点 */
  char *backing;     /* backing 根（视图镜像的源） */
  char *backing_real;/* backing 的 realpath（软链解析后） */
  char *audit;       /* 审计 JSONL 路径（可空） */
  int audit_fd;
  int enforce;       /* 0=audit 只记不拦 */
  int quiet;
  PrefixList read;   /* 读白名单前缀（含 backing） */
  PrefixList write;  /* 写白名单前缀（含 backing） */
} Cfg;

typedef struct {
  uint64_t nodeid;
  char *path;
} Node;

typedef struct {
  uint64_t fh;
  int fd;
  char *path;
} Fh;

static Cfg g;
static Node *nodes = NULL;
static int n_nodes = 0, cap_nodes = 0;
static Fh *fhs = NULL;
static int n_fhs = 0, cap_fhs = 0;
static volatile sig_atomic_t g_stop = 0;

/* ------------------------------------------------------------------ 小工具 */
static void die(const char *msg) {
  fprintf(stderr, "[fuse-guard] ERROR: %s\n", msg);
  exit(1);
}

static void logline(const char *fmt, ...) {
  if (g.quiet) return;
  va_list ap; va_start(ap, fmt);
  fprintf(stderr, "[fuse-guard] ");
  vfprintf(stderr, fmt, ap);
  fprintf(stderr, "\n");
  va_end(ap);
}

static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000LL;
}

static int write_all(int fd, const void *buf, size_t n) {
  const char *p = (const char *)buf;
  while (n > 0) {
    ssize_t w = write(fd, p, n);
    if (w < 0) { if (errno == EINTR) continue; return -1; }
    if (w == 0) return -1;
    p += w; n -= (size_t)w;
  }
  return 0;
}

/* ------------------------------------------------------------------ 前缀列表 */
static void list_init(PrefixList *l) { l->items = NULL; l->n = l->cap = 0; }

static void list_add(PrefixList *l, const char *item) {
  if (!item || !*item) return;
  if (strcmp(item, "/") == 0) return; /* '/' 会匹配一切，等于不管，丢弃 */
  for (int i = 0; i < l->n; i++) if (strcmp(l->items[i], item) == 0) return;
  if (l->n == l->cap) {
    l->cap = l->cap ? l->cap * 2 : 16;
    l->items = (char **)realloc(l->items, (size_t)l->cap * sizeof(char *));
    if (!l->items) die("OOM");
  }
  l->items[l->n++] = strdup(item);
}

static void list_add_split(PrefixList *l, const char *spec) {
  if (!spec) return;
  char *tmp = strdup(spec);
  char *save = NULL;
  for (char *tok = strtok_r(tmp, ":;", &save); tok; tok = strtok_r(NULL, ":;", &save)) {
    while (*tok == ' ' || *tok == '\t') tok++;
    if (*tok) list_add(l, tok);
  }
  free(tmp);
}

/* 前缀命中：item 是 path 的目录前缀；'=' 开头是精确匹配。返回命中的条目（NULL=未命中）。 */
static const char *list_match(const PrefixList *l, const char *path) {
  for (int i = 0; i < l->n; i++) {
    const char *item = l->items[i];
    if (item[0] == '=') {
      if (strcmp(item + 1, path) == 0) return item;
      continue;
    }
    size_t n = strlen(item);
    if (n == 0) continue;
    if (strncmp(item, path, n) != 0) continue;
    if (item[n - 1] == '/') return item;         /* 以 '/' 结尾：任意子路径 */
    if (path[n] == '\0' || path[n] == '/') return item;
  }
  return NULL;
}

/* ------------------------------------------------------------------ node 表（nodeid → path） */
static uint64_t node_add(const char *path) {
  for (int i = 0; i < n_nodes; i++) if (strcmp(nodes[i].path, path) == 0) return nodes[i].nodeid;
  if (n_nodes == cap_nodes) {
    cap_nodes = cap_nodes ? cap_nodes * 2 : 64;
    nodes = (Node *)realloc(nodes, (size_t)cap_nodes * sizeof(Node));
    if (!nodes) die("OOM");
  }
  nodes[n_nodes].nodeid = (uint64_t)(n_nodes + 2); /* 1 留给根 */
  nodes[n_nodes].path = strdup(path);
  return nodes[n_nodes++].nodeid;
}

static const char *node_path(uint64_t nodeid) {
  if (nodeid == ROOT_NODEID) return g.backing;
  for (int i = 0; i < n_nodes; i++) if (nodes[i].nodeid == nodeid) return nodes[i].path;
  return g.backing;
}

static void node_remove_path(const char *path) {
  int w = 0;
  for (int i = 0; i < n_nodes; i++) {
    if (strcmp(nodes[i].path, path) == 0) { free(nodes[i].path); continue; }
    nodes[w++] = nodes[i];
  }
  n_nodes = w;
}

/* ------------------------------------------------------------------ fh 表（fh → fd） */
static uint64_t fh_add(int fd, const char *path) {
  if (n_fhs == cap_fhs) {
    cap_fhs = cap_fhs ? cap_fhs * 2 : 32;
    fhs = (Fh *)realloc(fhs, (size_t)cap_fhs * sizeof(Fh));
    if (!fhs) die("OOM");
  }
  fhs[n_fhs].fh = (uint64_t)(n_fhs + 1);
  fhs[n_fhs].fd = fd;
  fhs[n_fhs].path = strdup(path);
  return fhs[n_fhs++].fh;
}

static int fh_get(uint64_t fh, char *path_out, size_t path_sz) {
  for (int i = 0; i < n_fhs; i++) {
    if (fhs[i].fh == fh) {
      if (path_out) snprintf(path_out, path_sz, "%s", fhs[i].path);
      return fhs[i].fd;
    }
  }
  return -1;
}

static void fh_del(uint64_t fh) {
  int w = 0;
  for (int i = 0; i < n_fhs; i++) {
    if (fhs[i].fh == fh) { close(fhs[i].fd); free(fhs[i].path); continue; }
    fhs[w++] = fhs[i];
  }
  n_fhs = w;
}

/* ------------------------------------------------------------------ 路径与策略 */
static void path_join(char *dst, size_t dstsz, const char *a, const char *b) {
  if (!a || !*a) { snprintf(dst, dstsz, "%s", b); return; }
  size_t al = strlen(a);
  if (a[al - 1] == '/') snprintf(dst, dstsz, "%s%s", a, b);
  else snprintf(dst, dstsz, "%s/%s", a, b);
}

static void lex_normalize(const char *path, char *out, size_t outsz) {
  char *stack[512];
  int sp = 0;
  char tmp[PATH_MAX];
  snprintf(tmp, sizeof tmp, "%s", path);
  char *save = NULL;
  for (char *tok = strtok_r(tmp, "/", &save); tok; tok = strtok_r(NULL, "/", &save)) {
    if (strcmp(tok, ".") == 0) continue;
    if (strcmp(tok, "..") == 0) { if (sp > 0) sp--; continue; }
    if (sp < 512) stack[sp++] = tok;
  }
  if (sp == 0) { snprintf(out, outsz, "/"); return; }
  out[0] = '\0';
  for (int i = 0; i < sp; i++) { strcat(out, "/"); strcat(out, stack[i]); }
}

/* 解析 backing 下 (parent_path, name)：优先 realpath（软链/.. 已解析），失败退回字面规范化。
 * 返回 canonical 路径到 out；ret=0 表示 realpath 成功。 */
static int resolve_child(const char *parent_path, const char *name, char *out, size_t outsz) {
  char raw[PATH_MAX];
  path_join(raw, sizeof raw, parent_path, name);
  char rb[PATH_MAX];
  if (realpath(raw, rb)) { snprintf(out, outsz, "%s", rb); return 0; }
  lex_normalize(raw, out, outsz);
  return -1;
}

/* 设备/自举安全网：这些 fd 级访问永不该被路径策略挡死（bionic/glibc 起进程都要用）。 */
static int is_builtin_allow(const char *path, char access) {
  static const char *const dev_rw[] = {"/dev/null", "/dev/zero", NULL};
  static const char *const dev_r[] = {"/dev/urandom", "/dev/random", "/dev/tty", NULL};
  static const char *const proc_r[] = {"/proc/self/", NULL};
  for (int i = 0; dev_rw[i]; i++) if (strcmp(path, dev_rw[i]) == 0) return 1;
  if (access == 'r') {
    for (int i = 0; dev_r[i]; i++) if (strcmp(path, dev_r[i]) == 0) return 1;
    for (int i = 0; proc_r[i]; i++) {
      size_t n = strlen(proc_r[i]);
      if (strncmp(path, proc_r[i], n) == 0) return 1;
    }
  }
  return 0;
}

typedef struct {
  int allow;
  const char *rule;    /* 命中条目 / "view" / "builtin" */
  const char *reason;  /* 拒绝原因 */
  int err_no;
} Decision;

static Decision decide(const char *path, char access) {
  Decision d = {0, "", "", 0};
  const PrefixList *l = (access == 'r') ? &g.read : &g.write;
  const char *rule = list_match(l, path);
  if (rule) { d.allow = 1; d.rule = rule; return d; }
  if (is_builtin_allow(path, access)) { d.allow = 1; d.rule = "builtin"; return d; }
  d.allow = 0;
  d.reason = (access == 'r') ? "not-in-read-allowlist" : "not-in-write-allowlist";
  d.err_no = (access == 'r') ? ENOENT : EACCES;
  return d;
}

static const char *opcode_name(uint32_t op) {
  switch (op) {
    case FUSE_LOOKUP: return "LOOKUP";
    case FUSE_GETATTR: return "GETATTR";
    case FUSE_OPEN: return "OPEN";
    case FUSE_READ: return "READ";
    case FUSE_WRITE: return "WRITE";
    case FUSE_CREATE: return "CREATE";
    case FUSE_MKDIR: return "MKDIR";
    case FUSE_UNLINK: return "UNLINK";
    case FUSE_RENAME: return "RENAME";
    case FUSE_READDIR: return "READDIR";
    case FUSE_READLINK: return "READLINK";
    case FUSE_SETATTR: return "SETATTR";
    default: return "?";
  }
}

static void audit_decision(const struct fuse_in_header *h, const char *op, const char *path,
                           char access, const Decision *d) {
  if (!g.audit_fd) {
    if (!g.audit) return;
    g.audit_fd = open(g.audit, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
    if (g.audit_fd < 0) { g.audit_fd = 0; return; }
  }
  char line[2048];
  int n = snprintf(line, sizeof line,
      "{\"ts\":%lld,\"pid\":%d,\"op\":\"%s\",\"path\":\"%s\",\"access\":\"%c\","
      "\"decision\":\"%s\",\"rule\":\"%s\",\"reason\":\"%s\",\"errno\":%d,\"mode\":\"%s\"}\n",
      now_ms(), (int)h->pid, op, path, access,
      d->allow ? "allow" : "deny",
      d->allow ? (d->rule ? d->rule : "") : "none",
      d->allow ? "ok" : d->reason, d->err_no,
      g.enforce ? "enforce" : "audit");
  if (n > 0 && n < (int)sizeof line) write_all(g.audit_fd, line, (size_t)n);
}

/* ------------------------------------------------------------------ FUSE 协议 */
static int fuse_reply_err(int fd, uint64_t unique, int err) {
  struct fuse_out_header oh;
  oh.len = sizeof oh;
  oh.error = -err;
  oh.unique = unique;
  return write_all(fd, &oh, sizeof oh);
}

static int fuse_reply_data(int fd, uint64_t unique, const void *data, size_t len) {
  struct fuse_out_header oh;
  oh.len = (uint32_t)(sizeof oh + len);
  oh.error = 0;
  oh.unique = unique;
  if (write_all(fd, &oh, sizeof oh) != 0) return -1;
  if (len > 0 && write_all(fd, data, len) != 0) return -1;
  return 0;
}

static void fill_attr(struct fuse_attr *fa, const struct stat *st) {
  memset(fa, 0, sizeof *fa);
  fa->ino = st->st_ino;
  fa->size = st->st_size;
  fa->blocks = st->st_blocks;
  fa->atime = st->st_atim.tv_sec; fa->atimensec = st->st_atim.tv_nsec;
  fa->mtime = st->st_mtim.tv_sec; fa->mtimensec = st->st_mtim.tv_nsec;
  fa->ctime = st->st_ctim.tv_sec; fa->ctimensec = st->st_ctim.tv_nsec;
  fa->mode = st->st_mode;
  fa->nlink = st->st_nlink;
  fa->uid = st->st_uid;
  fa->gid = st->st_gid;
  fa->rdev = st->st_rdev;
  fa->blksize = st->st_blksize;
}

static void fill_statfs(struct fuse_kstatfs *fk, const struct statvfs *sv) {
  memset(fk, 0, sizeof *fk);
  fk->blocks = sv->f_blocks; fk->bfree = sv->f_bfree; fk->bavail = sv->f_bavail;
  fk->files = sv->f_files; fk->ffree = sv->f_ffree;
  fk->bsize = sv->f_bsize; fk->namelen = sv->f_namemax; fk->frsize = sv->f_frsize;
}

/* 写意图判定：与 ptrace-supervisor 一致（O_WRONLY/O_RDWR/O_CREAT/O_TRUNC/O_APPEND）。 */
static int write_intent(uint32_t flags) {
  return (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) != 0;
}

/* ------------------------------------------------------------------ mount / umount */
static void on_signal(int sig) { (void)sig; g_stop = 1; }

static int do_mount(int *fd_out) {
  if (mkdir(g.mount, 0755) != 0 && errno != EEXIST) {
    logline("mkdir %s failed: %s", g.mount, strerror(errno));
    return -1;
  }
  int fd = open("/dev/fuse", O_RDWR | O_CLOEXEC);
  if (fd < 0) { logline("open /dev/fuse failed: %s", strerror(errno)); return -1; }
  char data[256];
  snprintf(data, sizeof data, "fd=%d,rootmode=40000,user_id=%u,group_id=%u",
           fd, (unsigned)getuid(), (unsigned)getgid());
  if (mount("fuse", g.mount, "fuse", MS_NOSUID | MS_NODEV, data) != 0) {
    logline("mount(2) fuse @ %s failed: %s (errno=%d)", g.mount, strerror(errno), errno);
    close(fd);
    return -1;
  }
  *fd_out = fd;
  return 0;
}

static void do_unmount(void) {
  if (g.mount && *g.mount) {
    if (umount2(g.mount, MNT_DETACH) != 0) umount(g.mount);
  }
}

/* ------------------------------------------------------------------ 主循环 */
static int fuse_loop(int fd) {
  char *buf = (char *)malloc(READ_BUF_SZ);
  if (!buf) die("OOM(read buffer)");
  for (;;) {
    if (g_stop) break;
    ssize_t r = read(fd, buf, READ_BUF_SZ);
    if (r < 0) {
      if (errno == EINTR || errno == EAGAIN) continue;
      if (errno == ENODEV || errno == ENOENT) break; /* 被 umount */
      break;
    }
    if (r == 0) break;
    if ((size_t)r < sizeof(struct fuse_in_header)) break;

    const struct fuse_in_header *h = (const struct fuse_in_header *)buf;
    const char *arg = buf + sizeof(struct fuse_in_header);
    uint64_t nodeid = h->nodeid, unique = h->unique;

    switch (h->opcode) {
    case FUSE_INIT: {
      const struct fuse_init_in *ii = (const struct fuse_init_in *)arg;
      struct fuse_init_out io;
      memset(&io, 0, sizeof io);
      io.major = FUSE_KERNEL_VERSION;
      io.minor = ii->minor < 31 ? ii->minor : 31;
      io.max_readahead = ii->max_readahead;
      io.max_write = MAX_WRITE;
      io.time_gran = 1;
      fuse_reply_data(fd, unique, &io, sizeof io);
      break;
    }
    case FUSE_DESTROY: {
      fuse_reply_err(fd, unique, 0);
      do_unmount();
      close(fd);
      free(buf);
      return 0;
    }
    case FUSE_LOOKUP: {
      const char *name = arg; /* 协议保证 null 结尾 */
      char child[PATH_MAX];
      resolve_child(node_path(nodeid), name, child, sizeof child);
      Decision d = decide(child, 'r');
      audit_decision(h, "LOOKUP", child, 'r', &d);
      struct stat st;
      if (!d.allow) { fuse_reply_err(fd, unique, d.err_no); break; }
      char raw[PATH_MAX];
      path_join(raw, sizeof raw, node_path(nodeid), name);
      if (lstat(raw, &st) != 0) { fuse_reply_err(fd, unique, errno); break; }
      uint64_t cid = node_add(child);
      struct fuse_entry_out eo;
      memset(&eo, 0, sizeof eo);
      eo.nodeid = cid; eo.generation = 0; eo.entry_valid = 1; eo.attr_valid = 1;
      fill_attr(&eo.attr, &st);
      fuse_reply_data(fd, unique, &eo, sizeof eo);
      break;
    }
    case FUSE_GETATTR: {
      char raw[PATH_MAX];
      snprintf(raw, sizeof raw, "%s", node_path(nodeid));
      struct stat st;
      if (lstat(raw, &st) != 0) { fuse_reply_err(fd, unique, errno); break; }
      struct fuse_attr_out ao;
      memset(&ao, 0, sizeof ao);
      ao.attr_valid = 1;
      fill_attr(&ao.attr, &st);
      fuse_reply_data(fd, unique, &ao, sizeof ao);
      break;
    }
    case FUSE_ACCESS: {
      const struct fuse_access_in *ai = (const struct fuse_access_in *)arg;
      char child[PATH_MAX];
      snprintf(child, sizeof child, "%s", node_path(nodeid));
      Decision d = decide(child, 'r');
      audit_decision(h, "ACCESS", child, 'r', &d);
      if (!d.allow) { fuse_reply_err(fd, unique, EACCES); break; }
      if (access(child, ai->mask) != 0) { fuse_reply_err(fd, unique, errno); break; }
      fuse_reply_err(fd, unique, 0);
      break;
    }
    case FUSE_STATFS: {
      struct statvfs sv;
      if (statvfs(g.backing, &sv) != 0) { fuse_reply_err(fd, unique, errno); break; }
      struct fuse_statfs_out so;
      memset(&so, 0, sizeof so);
      fill_statfs(&so.st, &sv);
      fuse_reply_data(fd, unique, &so, sizeof so);
      break;
    }
    case FUSE_OPEN: {
      const struct fuse_open_in *oi = (const struct fuse_open_in *)arg;
      char child[PATH_MAX];
      snprintf(child, sizeof child, "%s", node_path(nodeid));
      char access = write_intent(oi->flags) ? 'w' : 'r';
      Decision d = decide(child, access);
      audit_decision(h, "OPEN", child, access, &d);
      if (!d.allow) { fuse_reply_err(fd, unique, d.err_no); break; }
      int bfd = open(child, oi->flags & ~O_CREAT);
      if (bfd < 0) { fuse_reply_err(fd, unique, errno); break; }
      uint64_t fh = fh_add(bfd, child);
      struct fuse_open_out oo;
      memset(&oo, 0, sizeof oo);
      oo.fh = fh;
      fuse_reply_data(fd, unique, &oo, sizeof oo);
      break;
    }
    case FUSE_CREATE: {
      const struct fuse_create_in *ci = (const struct fuse_create_in *)arg;
      const char *name = arg + sizeof *ci;
      char child[PATH_MAX], raw[PATH_MAX];
      resolve_child(node_path(nodeid), name, child, sizeof child);
      path_join(raw, sizeof raw, node_path(nodeid), name);
      Decision d = decide(child, 'w');
      audit_decision(h, "CREATE", child, 'w', &d);
      if (!d.allow) { fuse_reply_err(fd, unique, d.err_no); break; }
      int bfd = open(raw, ci->flags | O_CREAT, ci->mode & 0777);
      if (bfd < 0) { fuse_reply_err(fd, unique, errno); break; }
      uint64_t fh = fh_add(bfd, child);
      uint64_t cid = node_add(child);
      struct stat st;
      fstat(bfd, &st);
      char out[sizeof(struct fuse_entry_out) + sizeof(struct fuse_open_out)];
      memset(out, 0, sizeof out);
      struct fuse_entry_out *eo = (struct fuse_entry_out *)out;
      eo->nodeid = cid; eo->entry_valid = 1; eo->attr_valid = 1;
      fill_attr(&eo->attr, &st);
      struct fuse_open_out *oo = (struct fuse_open_out *)(out + sizeof *eo);
      oo->fh = fh;
      fuse_reply_data(fd, unique, out, sizeof out);
      break;
    }
    case FUSE_READ: {
      const struct fuse_read_in *ri = (const struct fuse_read_in *)arg;
      char fpath[PATH_MAX];
      int bfd = fh_get(ri->fh, fpath, sizeof fpath);
      if (bfd < 0) { fuse_reply_err(fd, unique, EBADF); break; }
      char *dbuf = (char *)malloc(ri->size ? ri->size : 1);
      ssize_t got = pread(bfd, dbuf, ri->size, (off_t)ri->offset);
      if (got < 0) { free(dbuf); fuse_reply_err(fd, unique, errno); break; }
      fuse_reply_data(fd, unique, dbuf, (size_t)got);
      free(dbuf);
      break;
    }
    case FUSE_WRITE: {
      const struct fuse_write_in *wi = (const struct fuse_write_in *)arg;
      const char *wdata = arg + sizeof *wi;
      char fpath[PATH_MAX];
      int bfd = fh_get(wi->fh, fpath, sizeof fpath);
      if (bfd < 0) { fuse_reply_err(fd, unique, EBADF); break; }
      Decision d = decide(fpath, 'w');
      audit_decision(h, "WRITE", fpath, 'w', &d);
      if (!d.allow) { fuse_reply_err(fd, unique, d.err_no); break; }
      ssize_t nw = pwrite(bfd, wdata, wi->size, (off_t)wi->offset);
      if (nw < 0) { fuse_reply_err(fd, unique, errno); break; }
      struct fuse_write_out wo;
      wo.size = (uint32_t)nw; wo.padding = 0;
      fuse_reply_data(fd, unique, &wo, sizeof wo);
      break;
    }
    case FUSE_MKDIR: {
      const struct fuse_mkdir_in *mi = (const struct fuse_mkdir_in *)arg;
      const char *name = arg + sizeof *mi;
      char child[PATH_MAX], raw[PATH_MAX];
      resolve_child(node_path(nodeid), name, child, sizeof child);
      path_join(raw, sizeof raw, node_path(nodeid), name);
      Decision d = decide(child, 'w');
      audit_decision(h, "MKDIR", child, 'w', &d);
      if (!d.allow) { fuse_reply_err(fd, unique, d.err_no); break; }
      if (mkdir(raw, mi->mode & 0777) != 0) { fuse_reply_err(fd, unique, errno); break; }
      uint64_t cid = node_add(child);
      struct stat st;
      lstat(raw, &st);
      struct fuse_entry_out eo;
      memset(&eo, 0, sizeof eo);
      eo.nodeid = cid; eo.entry_valid = 1; eo.attr_valid = 1;
      fill_attr(&eo.attr, &st);
      fuse_reply_data(fd, unique, &eo, sizeof eo);
      break;
    }
    case FUSE_UNLINK:
    case FUSE_RMDIR: {
      const char *name = arg;
      char child[PATH_MAX], raw[PATH_MAX];
      resolve_child(node_path(nodeid), name, child, sizeof child);
      path_join(raw, sizeof raw, node_path(nodeid), name);
      Decision d = decide(child, 'w');
      audit_decision(h, opcode_name(h->opcode), child, 'w', &d);
      if (!d.allow) { fuse_reply_err(fd, unique, d.err_no); break; }
      int rc = (h->opcode == FUSE_UNLINK) ? unlink(raw) : rmdir(raw);
      if (rc != 0) { fuse_reply_err(fd, unique, errno); break; }
      node_remove_path(child);
      fuse_reply_err(fd, unique, 0);
      break;
    }
    case FUSE_RENAME: {
      const struct fuse_rename_in *rni = (const struct fuse_rename_in *)arg;
      const char *names = arg + sizeof *rni;
      const char *oldname = names;
      const char *newname = names + strlen(names) + 1;
      char oldc[PATH_MAX], newc[PATH_MAX], oldraw[PATH_MAX], newraw[PATH_MAX];
      resolve_child(node_path(nodeid), oldname, oldc, sizeof oldc);
      path_join(oldraw, sizeof oldraw, node_path(nodeid), oldname);
      resolve_child(node_path(rni->newdir), newname, newc, sizeof newc);
      path_join(newraw, sizeof newraw, node_path(rni->newdir), newname);
      Decision d1 = decide(oldc, 'w');
      Decision d2 = decide(newc, 'w');
      audit_decision(h, "RENAME", oldc, 'w', &d1);
      audit_decision(h, "RENAME", newc, 'w', &d2);
      if (!d1.allow || !d2.allow) {
        fuse_reply_err(fd, unique, d1.allow ? d2.err_no : d1.err_no);
        break;
      }
      if (rename(oldraw, newraw) != 0) { fuse_reply_err(fd, unique, errno); break; }
      node_remove_path(oldc);
      node_remove_path(newc);
      fuse_reply_err(fd, unique, 0);
      break;
    }
    case FUSE_OPENDIR: {
      char raw[PATH_MAX];
      snprintf(raw, sizeof raw, "%s", node_path(nodeid));
      int dfd = open(raw, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
      if (dfd < 0) { fuse_reply_err(fd, unique, errno); break; }
      uint64_t fh = fh_add(dfd, raw);
      struct fuse_open_out oo;
      memset(&oo, 0, sizeof oo);
      oo.fh = fh;
      fuse_reply_data(fd, unique, &oo, sizeof oo);
      break;
    }
    case FUSE_READDIR: {
      const struct fuse_read_in *ri = (const struct fuse_read_in *)arg;
      char dpath[PATH_MAX];
      int dfd = fh_get(ri->fh, dpath, sizeof dpath);
      if (dfd < 0) { fuse_reply_err(fd, unique, EBADF); break; }
      DIR *dp = fdopendir(dup(dfd));
      if (!dp) { fuse_reply_err(fd, unique, errno); break; }
      seekdir(dp, (long)ri->offset);
      char *out = (char *)malloc((size_t)ri->size ? ri->size : 1);
      size_t used = 0;
      struct dirent *de;
      while ((de = readdir(dp)) != NULL && used + FUSE_DIRENT_ALIGN(FUSE_NAME_OFFSET + strlen(de->d_name)) + 32 <= ri->size) {
        char child[PATH_MAX];
        path_join(child, sizeof child, dpath, de->d_name);
        struct fuse_dirent fdent;
        memset(&fdent, 0, sizeof fdent);
        fdent.ino = node_add(child);
        fdent.namelen = (uint32_t)strlen(de->d_name);
        fdent.type = (de->d_type != DT_UNKNOWN) ? de->d_type : 0;
        fdent.off = (uint64_t)telldir(dp);
        size_t reclen = FUSE_DIRENT_ALIGN(FUSE_NAME_OFFSET + fdent.namelen);
        memcpy(out + used, &fdent, FUSE_NAME_OFFSET);
        memcpy(out + used + FUSE_NAME_OFFSET, de->d_name, fdent.namelen);
        memset(out + used + FUSE_NAME_OFFSET + fdent.namelen, 0, reclen - (FUSE_NAME_OFFSET + fdent.namelen));
        used += reclen;
      }
      closedir(dp);
      fuse_reply_data(fd, unique, out, used);
      free(out);
      break;
    }
    case FUSE_READLINK: {
      char raw[PATH_MAX];
      snprintf(raw, sizeof raw, "%s", node_path(nodeid));
      char target[PATH_MAX];
      ssize_t tl = readlink(raw, target, sizeof target - 1);
      if (tl < 0) { fuse_reply_err(fd, unique, errno); break; }
      target[tl] = '\0';
      fuse_reply_data(fd, unique, target, (size_t)tl);
      break;
    }
    case FUSE_SETATTR: {
      const struct fuse_setattr_in *si = (const struct fuse_setattr_in *)arg;
      char raw[PATH_MAX];
      path_join(raw, sizeof raw, node_path(nodeid), "");
      Decision d = decide(raw, 'w');
      audit_decision(h, "SETATTR", raw, 'w', &d);
      if (!d.allow) { fuse_reply_err(fd, unique, d.err_no); break; }
      if (si->valid & FATTR_SIZE) { if (truncate(raw, (off_t)si->size) != 0) { fuse_reply_err(fd, unique, errno); break; } }
      if (si->valid & FATTR_MODE) { if (chmod(raw, si->mode) != 0) { fuse_reply_err(fd, unique, errno); break; } }
      struct stat st;
      if (lstat(raw, &st) != 0) { fuse_reply_err(fd, unique, errno); break; }
      struct fuse_attr_out ao;
      memset(&ao, 0, sizeof ao);
      ao.attr_valid = 1;
      fill_attr(&ao.attr, &st);
      fuse_reply_data(fd, unique, &ao, sizeof ao);
      break;
    }
    case FUSE_FLUSH:
    case FUSE_FSYNC:
    case FUSE_FSYNCDIR:
    case FUSE_RELEASE:
    case FUSE_RELEASEDIR: {
      uint64_t fh = 0;
      if (h->opcode == FUSE_RELEASE || h->opcode == FUSE_RELEASEDIR) {
        const struct fuse_release_in *ri = (const struct fuse_release_in *)arg;
        fh = ri->fh;
        fh_del(fh);
      } else if (h->opcode == FUSE_FSYNC || h->opcode == FUSE_FSYNCDIR) {
        const struct fuse_fsync_in *fi = (const struct fuse_fsync_in *)arg;
        fh = fi->fh;
        int bfd = fh_get(fh, NULL, 0);
        if (bfd >= 0) fsync(bfd);
      } else {
        const struct fuse_flush_in *fi = (const struct fuse_flush_in *)arg;
        fh = fi->fh;
      }
      fuse_reply_err(fd, unique, 0);
      break;
    }
    case FUSE_FORGET:
    case FUSE_BATCH_FORGET:
    case FUSE_INTERRUPT:
      /* 无回复 */
      break;
    default:
      fuse_reply_err(fd, unique, ENOSYS);
      break;
    }
  }
  free(buf);
  return 0;
}

/* ------------------------------------------------------------------ 自检（纯策略，不 mount） */
static int cmd_selftest(void) {
  int checks = 0;
  char in_path[PATH_MAX], ctrl[PATH_MAX];
  path_join(in_path, sizeof in_path, g.backing, "inside-view.tmp");
  const char *cdir = getenv("DSHAGO_FUSE_CONTROL_DIR");
  if (!cdir || !*cdir) path_join(ctrl, sizeof ctrl, g.backing, "control");
  else snprintf(ctrl, sizeof ctrl, "%s", cdir);
  char ctrl_file[PATH_MAX];
  path_join(ctrl_file, sizeof ctrl_file, ctrl, "policy.json");

  struct { const char *name; const char *path; char access; int expect_allow; } cases[] = {
    {"read-allow(view)", in_path, 'r', 1},
    {"write-allow(view)", in_path, 'w', 1},
    {"write-deny(outside)", "/etc/dshago-fuse-write-denied.tmp", 'w', 0},
    {"read-deny(outside)", "/root/.ssh/dshago-id_rsa", 'r', 0},
    {"control-writable(policy.json)", ctrl_file, 'w', 1},
    {"dev-null-read", "/dev/null", 'r', 1},
    {"dev-null-write", "/dev/null", 'w', 1},
  };
  printf("{\"selftest\":");
  int any_fail = 0;
  for (size_t i = 0; i < sizeof cases / sizeof cases[0]; i++) {
    Decision d = decide(cases[i].path, cases[i].access);
    int ok = (d.allow == cases[i].expect_allow);
    if (!ok) any_fail = 1;
    checks++;
    if (!g.quiet)
      fprintf(stderr, "  [%s] %s %c -> allow=%d (expect %d) errno=%d rule=%s\n",
              ok ? "ok" : "FAIL", cases[i].name, cases[i].access, d.allow,
              cases[i].expect_allow, d.err_no, d.rule);
  }
  printf("%s,\"checks\":%d,\"failed\":%d}\n", any_fail ? "false" : "true", checks, any_fail ? 1 : 0);
  return any_fail ? 1 : 0;
}

static int cmd_print_config(void) {
  printf("version=%s\n", FUSE_GUARD_VERSION);
  printf("mount=%s\n", g.mount ? g.mount : "(unset)");
  printf("backing=%s\n", g.backing);
  printf("backing_real=%s\n", g.backing_real);
  printf("audit=%s\n", g.audit ? g.audit : "(stderr only)");
  printf("mode=%s\n", g.enforce ? "enforce" : "audit");
  printf("READ_ALLOW (%d):\n", g.read.n);
  for (int i = 0; i < g.read.n; i++) printf("  %s\n", g.read.items[i]);
  printf("WRITE_ALLOW (%d):\n", g.write.n);
  for (int i = 0; i < g.write.n; i++) printf("  %s\n", g.write.items[i]);
  return 0;
}

static void usage(void) {
  printf(
    "fuse-guard %s — raw /dev/fuse 路径级文件视图\n"
    "用法:\n"
    "  fuse-guard --mount M --backing S [--foreground] [--audit F] [--read P] [--write P] [--mode audit|enforce]\n"
    "  fuse-guard --probe-mount --mount M --backing S    # mount 成功即 unmount，判可用性\n"
    "  fuse-guard --selftest [--backing S]               # 纯策略自检\n"
    "  fuse-guard --print-config | --version | --help\n"
    "env: DSHAGO_FUSE_READ_ALLOW / WRITE_ALLOW / MOUNT / BACKING / AUDIT / MODE / QUIET / CONTROL_DIR\n",
    FUSE_GUARD_VERSION);
}

int main(int argc, char **argv) {
  memset(&g, 0, sizeof g);
  g.enforce = 1;
  g.audit_fd = 0;
  list_init(&g.read);
  list_init(&g.write);

  const char *mount_arg = getenv("DSHAGO_FUSE_MOUNT");
  const char *backing_arg = getenv("DSHAGO_FUSE_BACKING");
  const char *audit_arg = getenv("DSHAGO_FUSE_AUDIT");
  int foreground = 0, probe = 0, selftest = 0, printcfg = 0;

  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
    if (strcmp(a, "--mount") == 0 && i + 1 < argc) mount_arg = argv[++i];
    else if (strcmp(a, "--backing") == 0 && i + 1 < argc) backing_arg = argv[++i];
    else if (strcmp(a, "--audit") == 0 && i + 1 < argc) audit_arg = argv[++i];
    else if (strcmp(a, "--read") == 0 && i + 1 < argc) list_add_split(&g.read, argv[++i]);
    else if (strcmp(a, "--write") == 0 && i + 1 < argc) list_add_split(&g.write, argv[++i]);
    else if (strcmp(a, "--mode") == 0 && i + 1 < argc) g.enforce = strcmp(argv[++i], "enforce") == 0;
    else if (strcmp(a, "--foreground") == 0) foreground = 1;
    else if (strcmp(a, "--probe-mount") == 0) probe = 1;
    else if (strcmp(a, "--selftest") == 0) selftest = 1;
    else if (strcmp(a, "--print-config") == 0) printcfg = 1;
    else if (strcmp(a, "--quiet") == 0) g.quiet = 1;
    else if (strcmp(a, "--version") == 0) { printf("fuse-guard %s\n", FUSE_GUARD_VERSION); return 0; }
    else if (strcmp(a, "-h") == 0 || strcmp(a, "--help") == 0) { usage(); return 0; }
    else { fprintf(stderr, "fuse-guard: 未知参数 %s\n", a); usage(); return 2; }
  }

  if (!backing_arg || !*backing_arg) {
    static char cwdbuf[PATH_MAX];
    if (getcwd(cwdbuf, sizeof cwdbuf)) backing_arg = cwdbuf;
    else backing_arg = "/tmp";
  }
  if (getenv("DSHAGO_FUSE_READ_ALLOW")) list_add_split(&g.read, getenv("DSHAGO_FUSE_READ_ALLOW"));
  if (getenv("DSHAGO_FUSE_WRITE_ALLOW")) list_add_split(&g.write, getenv("DSHAGO_FUSE_WRITE_ALLOW"));
  if (getenv("DSHAGO_FUSE_QUIET") && strcmp(getenv("DSHAGO_FUSE_QUIET"), "0") != 0) g.quiet = 1;
  const char *mode_env = getenv("DSHAGO_FUSE_MODE");
  if (mode_env && strcmp(mode_env, "audit") == 0) g.enforce = 0;

  g.mount = mount_arg ? strdup(mount_arg) : NULL;
  g.backing = strdup(backing_arg);
  g.audit = audit_arg ? strdup(audit_arg) : NULL;

  char rb[PATH_MAX];
  if (realpath(g.backing, rb)) g.backing_real = strdup(rb);
  else { lex_normalize(g.backing, rb, sizeof rb); g.backing_real = strdup(rb); }

  /* 视图根 + 系统自举前缀永远进白名单（视图内读写放行 + 进程 fd 自举不被打死） */
  list_add(&g.read, g.backing);
  list_add(&g.read, g.backing_real);
  list_add(&g.write, g.backing);
  list_add(&g.write, g.backing_real);
  list_add_split(&g.read, "/proc:/sys:/dev:/tmp:/data/local/tmp:/system:/apex");
  list_add_split(&g.write, "/proc:/sys:/dev:/tmp:/data/local/tmp");

  if (selftest) return cmd_selftest();
  if (printcfg) return cmd_print_config();
  if (!mount_arg || !*mount_arg) { fprintf(stderr, "fuse-guard: 缺 --mount\n"); usage(); return 2; }

  int fd = -1;
  if (do_mount(&fd) != 0) {
    fprintf(stderr, "mounted=0 errno=%d (%s)\n", errno, strerror(errno));
    return 1;
  }
  if (probe) {
    printf("mounted=1 mount=%s backing=%s\n", g.mount, g.backing);
    do_unmount();
    close(fd);
    return 0;
  }

  if (foreground) {
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
    signal(SIGHUP, on_signal);
    logline("mounted=1 mount=%s backing=%s pid=%d", g.mount, g.backing, (int)getpid());
  }
  int rc = fuse_loop(fd);
  do_unmount();
  if (fd >= 0) close(fd);
  if (g.audit_fd) close(g.audit_fd);
  logline("exited rc=%d", rc);
  return rc;
}
