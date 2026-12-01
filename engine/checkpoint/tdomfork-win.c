/* tdomfork-win.c — the process-control bridge of tdomfork.c, for Windows.
 *
 * The checkpoint engine freezes TeX states by fork(): the parent process IS
 * the snapshot, children are alternative continuations. Windows has no
 * fork(); ntdll clones a process's address space copy-on-write instead
 * (RtlCloneUserProcess), and this library builds the same API on it.
 *
 * What differs from a POSIX child, and what is done about it here:
 *  - A clone receives only handles marked inheritable: files, directories,
 *    registry keys and sections are marked before every clone.
 *  - A clone does not receive the shared views Windows maps into a process
 *    at start (see "views a clone does not receive").
 *  - Winsock does not work in a clone, so the daemon talks to the engine
 *    over a named pipe (`transport`), read and written with plain
 *    ReadFile/WriteFile.
 *  - A clone is not known to the Windows subsystem server: it cannot start
 *    another program (CreateProcess).
 *
 * Nothing is linked against Lua or the host's C runtime: the Lua API and the
 * runtime that owns LuaTeX's file descriptors are looked up in the modules
 * of the host process when the library is loaded.
 *   gcc -O2 -shared -o tdomfork.so tdomfork-win.c
 */
#define WIN32_LEAN_AND_MEAN
#define PSAPI_VERSION 2
#include <windows.h>
#include <psapi.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

typedef struct lua_State lua_State;
typedef long long lua_Integer;
typedef int (*lua_CFunction)(lua_State *);

static void (*L_pushinteger)(lua_State *, lua_Integer);
static lua_Integer (*L_tointegerx)(lua_State *, int, int *);
static const char *(*L_tolstring)(lua_State *, int, size_t *);
static void (*L_createtable)(lua_State *, int, int);
static void (*L_pushcclosure)(lua_State *, lua_CFunction, int);
static void (*L_pushboolean)(lua_State *, int);
static void (*L_setfield)(lua_State *, int, const char *);
static const char *(*L_pushlstring)(lua_State *, const char *, size_t);
static void (*L_pushnil)(lua_State *);
static void (*L_pushnumber)(lua_State *, double);
static void (*L_pushvalue)(lua_State *, int);
static void (*L_callk)(lua_State *, int, int, intptr_t, void *);
static int (*L_loadbufferx)(lua_State *, const char *, size_t, const char *, const char *);

#define BIND(var, proc) do { FARPROC found_ = (proc); memcpy(&(var), &found_, sizeof(found_)); } while (0)

/* ---- the host's C runtime ---------------------------------------------
 * LuaTeX's FILE buffers and descriptor table live in the runtime LuaTeX was
 * linked against. Flushing and redirecting descriptors must happen there. */

typedef void (*quiet_handler)(const wchar_t *, const wchar_t *, const wchar_t *, unsigned, uintptr_t);
static struct {
  int (*fflush)(void *);
  int (*dup2)(int, int);
  int (*close)(int);
  intptr_t (*get_osfhandle)(int);
  int (*open_osfhandle)(intptr_t, int);
  int (*setmode)(int, int);
  quiet_handler (*set_quiet)(quiet_handler);
} crt;
static HMODULE lua_host;
static char crt_name[64];

#define CRT_O_RDONLY 0x0000
#define CRT_O_BINARY 0x8000

typedef LONG NTSTATUS_T;
typedef struct { HANDLE UniqueProcess; HANDLE UniqueThread; } CLIENT_ID_T;
typedef struct {
  ULONG Length;
  HANDLE Process;
  HANDLE Thread;
  CLIENT_ID_T ClientId;
  unsigned char ImageInformation[128];
} CLONE_INFO;
#define CLONE_INHERIT_HANDLES 0x2
#define STATUS_PROCESS_CLONED_T 0x00000129

static NTSTATUS_T (NTAPI *RtlCloneUserProcess_p)(ULONG, void *, void *, HANDLE, CLONE_INFO *);
static NTSTATUS_T (NTAPI *NtQueryObject_p)(HANDLE, ULONG, void *, ULONG, ULONG *);
static NTSTATUS_T (NTAPI *NtQueryInformationProcess_p)(HANDLE, ULONG, void *, ULONG, ULONG *);
static NTSTATUS_T (NTAPI *NtTerminateProcess_p)(HANDLE, NTSTATUS_T);

static char last_error[256];

static void fail(const char *what, unsigned long code) {
  snprintf(last_error, sizeof(last_error), "%s (%08lX)", what, code);
}

static void die(int code) {
  NtTerminateProcess_p(GetCurrentProcess(), code);
  TerminateProcess(GetCurrentProcess(), (UINT)code);
}

/* ---- handles ----------------------------------------------------------
 * Events, thread pool objects and ports stay with the process whose threads
 * use them: a clone that shared them would wake its parent's waits. */

typedef struct {
  HANDLE HandleValue;
  ULONG_PTR HandleCount;
  ULONG_PTR PointerCount;
  ULONG GrantedAccess;
  ULONG ObjectTypeIndex;
  ULONG HandleAttributes;
  ULONG Reserved;
} HANDLE_ENTRY;
typedef struct {
  ULONG_PTR NumberOfHandles;
  ULONG_PTR Reserved;
  HANDLE_ENTRY Handles[1];
} HANDLE_SNAPSHOT;

#define TYPE_SLOTS 256
static signed char type_wanted[TYPE_SLOTS]; /* 0: unknown, 1: goes to a clone, -1: stays */

static int wants_inherit(HANDLE h, ULONG index) {
  if (index < TYPE_SLOTS && type_wanted[index]) return type_wanted[index] > 0;
  unsigned char buffer[1024];
  ULONG got = 0;
  int want = 0;
  if (NtQueryObject_p(h, 2, buffer, sizeof(buffer), &got) >= 0) {
    /* PUBLIC_OBJECT_TYPE_INFORMATION begins with a UNICODE_STRING */
    USHORT length = *(USHORT *)buffer;
    const WCHAR *text = *(WCHAR **)(buffer + sizeof(void *));
    static const WCHAR *const kinds[] = { L"File", L"Directory", L"Key", L"Section" };
    for (int i = 0; i < 4; i++) {
      size_t n = wcslen(kinds[i]);
      if (length == n * sizeof(WCHAR) && !wcsncmp(text, kinds[i], n)) want = 1;
    }
    if (index < TYPE_SLOTS) type_wanted[index] = want ? 1 : -1;
  }
  return want;
}

static void *snapshot_buffer;
static ULONG snapshot_size;

static void mark_inheritable(void) {
  for (int tries = 0; tries < 6; tries++) {
    if (!snapshot_buffer) {
      if (!snapshot_size) snapshot_size = 1 << 16;
      snapshot_buffer = HeapAlloc(GetProcessHeap(), 0, snapshot_size);
      if (!snapshot_buffer) return;
    }
    ULONG got = 0;
    if (NtQueryInformationProcess_p(GetCurrentProcess(), 51, snapshot_buffer, snapshot_size, &got) >= 0) break;
    HeapFree(GetProcessHeap(), 0, snapshot_buffer);
    snapshot_buffer = NULL;
    snapshot_size = got > snapshot_size ? got + 8192 : snapshot_size * 2;
    if (tries == 5) return;
  }
  HANDLE_SNAPSHOT *snap = (HANDLE_SNAPSHOT *)snapshot_buffer;
  for (ULONG_PTR i = 0; i < snap->NumberOfHandles; i++) {
    HANDLE_ENTRY *e = &snap->Handles[i];
    int want = wants_inherit(e->HandleValue, e->ObjectTypeIndex);
    int has = (e->HandleAttributes & 0x2) != 0;
    if (want != has) SetHandleInformation(e->HandleValue, HANDLE_FLAG_INHERIT, want ? HANDLE_FLAG_INHERIT : 0);
  }
}

static NTSTATUS_T clone_now(CLONE_INFO *info) {
  memset(info, 0, sizeof(*info));
  info->Length = sizeof(*info);
  return RtlCloneUserProcess_p(CLONE_INHERIT_HANDLES, NULL, NULL, NULL, info);
}

/* ---- views a clone does not receive -----------------------------------
 * Windows maps a few shared sections into every process at start (the
 * subsystem server's static data, win32k's shared info, ...) with a
 * disposition that keeps them out of a clone. The clone's kernel32 and
 * user32 still hold pointers into them, so its first GetWindowsDirectory or
 * GetSystemMetrics reads unmapped memory (kpathsea does both).
 *
 * Which views those are is found by asking a clone (scout): it reports the
 * mapped regions of its parent that it lacks, and the parent keeps a copy of
 * each (1.8 MB on Windows 11 24H2). A clone reserves their addresses the
 * moment it exists, so that nothing else lands there, and puts the copy in
 * place the first time one is read (on_exception). The copies are read-only
 * data of the session; a clone reads the values its root saw at boot. */

#define LOST_MAX 128
typedef struct {
  uintptr_t base;
  size_t size;
  uintptr_t allocation;
  DWORD protect;
  unsigned char *copy; /* NULL: could not be read */
} lost_view;
static lost_view lost[LOST_MAX];
static int lost_count;
static DWORD scouted_modules;

typedef struct { uintptr_t base; size_t size; uintptr_t allocation; DWORD protect; } view;
#define VIEW_MAX 4096
static view views[VIEW_MAX];
static unsigned char view_gone[VIEW_MAX];

static int is_lost(uintptr_t base) {
  for (int i = 0; i < lost_count; i++) if (lost[i].base == base) return 1;
  return 0;
}

static int list_views(void) {
  MEMORY_BASIC_INFORMATION mbi;
  uintptr_t at = 0x10000;
  int n = 0;
  while (n < VIEW_MAX && VirtualQuery((void *)at, &mbi, sizeof(mbi)) == sizeof(mbi)) {
    uintptr_t base = (uintptr_t)mbi.BaseAddress;
    if (mbi.State == MEM_COMMIT && mbi.Type == MEM_MAPPED && !is_lost(base)) {
      views[n].base = base;
      views[n].size = mbi.RegionSize;
      views[n].allocation = (uintptr_t)mbi.AllocationBase;
      views[n].protect = mbi.Protect;
      n++;
    }
    uintptr_t next = base + mbi.RegionSize;
    if (next <= at) break;
    at = next;
  }
  return n;
}

static void reserve_lost(void) {
  for (int i = 0; i < lost_count; i++) {
    MEMORY_BASIC_INFORMATION mbi;
    uintptr_t a = lost[i].allocation;
    if (i > 0 && lost[i - 1].allocation == a) continue;
    if (VirtualQuery((void *)a, &mbi, sizeof(mbi)) != sizeof(mbi) || mbi.State != MEM_FREE) continue;
    uintptr_t end = a;
    for (int j = i; j < lost_count && lost[j].allocation == a; j++) end = lost[j].base + lost[j].size;
    VirtualAlloc((void *)a, end - a, MEM_RESERVE, PAGE_NOACCESS);
  }
}

static int restore_lost(uintptr_t addr) {
  for (int i = 0; i < lost_count; i++) {
    lost_view *v = &lost[i];
    if (addr < v->base || addr >= v->base + v->size || !v->copy) continue;
    MEMORY_BASIC_INFORMATION mbi;
    if (VirtualQuery((void *)v->base, &mbi, sizeof(mbi)) != sizeof(mbi)) return 0;
    if (mbi.State == MEM_FREE) reserve_lost();
    else if (mbi.State != MEM_RESERVE) return 0; /* it is there: the fault is not about this */
    if (!VirtualAlloc((void *)v->base, v->size, MEM_COMMIT, PAGE_READWRITE)) return 0;
    memcpy((void *)v->base, v->copy, v->size);
    DWORD old = 0;
    if (!(v->protect & (PAGE_READWRITE | PAGE_WRITECOPY | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY))) {
      VirtualProtect((void *)v->base, v->size, PAGE_READONLY, &old);
    }
    return 1;
  }
  return 0;
}

static LONG CALLBACK on_exception(EXCEPTION_POINTERS *info) {
  if (info->ExceptionRecord->ExceptionCode == EXCEPTION_ACCESS_VIOLATION &&
      info->ExceptionRecord->NumberParameters > 1 &&
      restore_lost((uintptr_t)info->ExceptionRecord->ExceptionInformation[1])) {
    return EXCEPTION_CONTINUE_EXECUTION;
  }
  return EXCEPTION_CONTINUE_SEARCH;
}

/* Views of this kind come with the modules that ask the system for them, so
 * the question is asked again only after another module has been loaded.
 * (A file LuaTeX maps itself, a font for one, does reach a clone.) */
static void scout(void) {
  DWORD needed = 0;
  K32EnumProcessModules(GetCurrentProcess(), NULL, 0, &needed);
  if (needed == scouted_modules) return;
  scouted_modules = needed;
  int n = list_views();
  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
  HANDLE rd = NULL, wr = NULL;
  if (n == 0 || !CreatePipe(&rd, &wr, &sa, 0)) return;
  mark_inheritable();
  CLONE_INFO info;
  NTSTATUS_T st = clone_now(&info);
  if (st == STATUS_PROCESS_CLONED_T) {
    for (int i = 0; i < n; i++) {
      MEMORY_BASIC_INFORMATION mbi;
      view_gone[i] = VirtualQuery((void *)views[i].base, &mbi, sizeof(mbi)) != sizeof(mbi) ||
                     mbi.State != MEM_COMMIT || mbi.Type != MEM_MAPPED;
    }
    DWORD wrote = 0;
    WriteFile(wr, view_gone, (DWORD)n, &wrote, NULL);
    die(0);
  }
  CloseHandle(wr);
  if (st < 0) {
    CloseHandle(rd);
    return;
  }
  DWORD got = 0, total = 0;
  while (total < (DWORD)n && ReadFile(rd, view_gone + total, (DWORD)n - total, &got, NULL) && got > 0) total += got;
  CloseHandle(rd);
  WaitForSingleObject(info.Process, 5000);
  CloseHandle(info.Thread);
  CloseHandle(info.Process);
  if (total < (DWORD)n) return;
  for (int i = 0; i < n && lost_count < LOST_MAX; i++) {
    if (!view_gone[i]) continue;
    lost_view *v = &lost[lost_count++];
    v->base = views[i].base;
    v->size = views[i].size;
    v->allocation = views[i].allocation;
    v->protect = views[i].protect;
    v->copy = NULL;
    if (v->size <= ((size_t)64 << 20) && !(v->protect & (PAGE_NOACCESS | PAGE_GUARD))) {
      unsigned char *copy = (unsigned char *)VirtualAlloc(NULL, v->size, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
      SIZE_T read = 0;
      if (copy && ReadProcessMemory(GetCurrentProcess(), (void *)v->base, copy, v->size, &read) && read == v->size) v->copy = copy;
      else if (copy) VirtualFree(copy, 0, MEM_RELEASE);
    }
  }
}

static void own_tree(void);

/* The clone's pid in the parent, 0 in the clone, -1 on failure. */
static lua_Integer do_fork(void) {
  own_tree();
  scout();
  mark_inheritable();
  CLONE_INFO info;
  NTSTATUS_T st = clone_now(&info);
  if (st == STATUS_PROCESS_CLONED_T) {
    reserve_lost();
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    return 0;
  }
  if (st < 0) {
    fail("RtlCloneUserProcess", (unsigned long)st);
    return -1;
  }
  /* (no status to collect later: an exited clone goes away with its last handle) */
  CloseHandle(info.Thread);
  CloseHandle(info.Process);
  return (lua_Integer)(DWORD)(ULONG_PTR)info.ClientId.UniqueProcess;
}

/* Windows has no process groups to signal. Before its first clone, the
 * process that loaded this library (a resident or shipping root) joins a job
 * that Windows ends when the job's last handle closes, and whose one lasting
 * handle is held by the process that started the root: the engine. Clones
 * belong to their parent's job, so every tree ends with the engine however
 * the engine ends. The job is named after the engine, and every root of that
 * engine joins the same one. (A root must not hold the handle itself: a
 * shipping root finishes its document and exits while its page checkpoints
 * live on.) */
static int tree_owned;

static void own_tree(void) {
  if (tree_owned) return;
  tree_owned = 1;
  struct { LONG_PTR ExitStatus; void *Peb; ULONG_PTR Affinity; LONG_PTR Priority; ULONG_PTR Pid; ULONG_PTR ParentPid; } basic;
  ULONG got = 0;
  if (NtQueryInformationProcess_p(GetCurrentProcess(), 0, &basic, sizeof(basic), &got) < 0) return;
  HANDLE parent = OpenProcess(PROCESS_DUP_HANDLE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)basic.ParentPid);
  if (!parent) return;
  /* (a pid can be given again: the starter is older than this process) */
  FILETIME made, theirs, unused1, unused2, unused3;
  int older = GetProcessTimes(GetCurrentProcess(), &made, &unused1, &unused2, &unused3) &&
              GetProcessTimes(parent, &theirs, &unused1, &unused2, &unused3) && CompareFileTime(&theirs, &made) <= 0;
  if (older) {
    WCHAR name[96];
    _snwprintf(name, 96, L"Local\\tdom-tree-%lu-%08lx%08lx", (unsigned long)basic.ParentPid,
               (unsigned long)theirs.dwHighDateTime, (unsigned long)theirs.dwLowDateTime);
    HANDLE job = CreateJobObjectW(NULL, name);
    if (job && GetLastError() == ERROR_ALREADY_EXISTS) {
      /* an earlier root of this engine made it, and the engine holds it */
      AssignProcessToJobObject(job, GetCurrentProcess());
    } else if (job) {
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
      memset(&limits, 0, sizeof(limits));
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      HANDLE held = NULL;
      if (SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) &&
          DuplicateHandle(GetCurrentProcess(), job, parent, &held, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
        AssignProcessToJobObject(job, GetCurrentProcess());
      } else {
        /* nobody outside the tree holds it: closing ours must end nothing */
        limits.BasicLimitInformation.LimitFlags = 0;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
      }
    }
    if (job) CloseHandle(job);
  }
  CloseHandle(parent);
}

/* ---- descriptors ------------------------------------------------------ */

static void quiet(const wchar_t *a, const wchar_t *b, const wchar_t *c, unsigned d, uintptr_t e) {
  (void)a; (void)b; (void)c; (void)d; (void)e;
}

/* The handle behind a descriptor of the host runtime, or NULL. (The
 * universal runtime ends the process on a closed descriptor unless the
 * thread has its own handler for invalid parameters.) */
static HANDLE fd_handle(int fd) {
  quiet_handler before = crt.set_quiet ? crt.set_quiet(quiet) : NULL;
  intptr_t h = crt.get_osfhandle(fd);
  if (crt.set_quiet) crt.set_quiet(before);
  return h == -1 || h == -2 ? NULL : (HANDLE)h;
}

static int fd_mode(int fd) {
  int mode = crt.setmode(fd, CRT_O_BINARY);
  if (mode != -1) crt.setmode(fd, mode);
  return mode;
}

static int wide(const char *utf8, WCHAR *out, int size) {
  return utf8 && MultiByteToWideChar(CP_UTF8, 0, utf8, -1, out, size) > 0;
}

#define SHARE_ALL (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)

static HANDLE open_path(const char *path, DWORD access, DWORD creation) {
  WCHAR name[4096];
  if (!wide(path, name, 4096)) return INVALID_HANDLE_VALUE;
  return CreateFileW(name, access, SHARE_ALL, NULL, creation, FILE_ATTRIBUTE_NORMAL, NULL);
}

typedef struct { DWORD volume, high, low; } file_id;

static int id_of(HANDLE h, file_id *id) {
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(h, &info)) return 0;
  id->volume = info.dwVolumeSerialNumber;
  id->high = info.nFileIndexHigh;
  id->low = info.nFileIndexLow;
  return 1;
}

/* The lowest descriptor of the host runtime open on `path`, for writing or
 * for reading. */
static int find_file_fd(const char *path, int writable) {
  WCHAR name[4096];
  if (!wide(path, name, 4096)) return -1;
  HANDLE probe = CreateFileW(name, 0, SHARE_ALL, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (probe == INVALID_HANDLE_VALUE) return -1;
  file_id wanted, got;
  int known = id_of(probe, &wanted);
  CloseHandle(probe);
  if (!known) return -1;
  quiet_handler before = crt.set_quiet ? crt.set_quiet(quiet) : NULL;
  int found = -1;
  for (int fd = 3; fd < 2048 && found < 0; fd++) {
    intptr_t value = crt.get_osfhandle(fd);
    if (value == -1 || value == -2) continue;
    HANDLE h = (HANDLE)value;
    if (GetFileType(h) != FILE_TYPE_DISK || !id_of(h, &got)) continue;
    if (got.volume != wanted.volume || got.high != wanted.high || got.low != wanted.low) continue;
    struct { ULONG Attributes; ACCESS_MASK GrantedAccess; ULONG HandleCount; ULONG PointerCount; ULONG Reserved[10]; } basic;
    ULONG size = 0;
    if (NtQueryObject_p(h, 0, &basic, sizeof(basic), &size) < 0) continue;
    int can_write = (basic.GrantedAccess & (FILE_WRITE_DATA | FILE_APPEND_DATA)) != 0;
    int can_read = (basic.GrantedAccess & FILE_READ_DATA) != 0;
    if (writable ? can_write : can_read) found = fd;
  }
  if (crt.set_quiet) crt.set_quiet(before);
  return found;
}

static int position(HANDLE h, LONGLONG *at) {
  LARGE_INTEGER zero, now;
  zero.QuadPart = 0;
  if (!SetFilePointerEx(h, zero, &now, FILE_CURRENT)) return 0;
  *at = now.QuadPart;
  return 1;
}

static int seek(HANDLE h, LONGLONG at) {
  LARGE_INTEGER to;
  to.QuadPart = at;
  return SetFilePointerEx(h, to, NULL, FILE_BEGIN) != 0;
}

/* Every byte of `source` into `output`, which is left at the position
 * `source` is at (and `source` is left where it was). */
static int copy_handle(HANDLE source, HANDLE output) {
  static char buffer[1 << 16];
  LONGLONG here = 0;
  if (!position(source, &here) || !seek(source, 0) || !seek(output, 0)) return 0;
  int ok = 1;
  for (;;) {
    DWORD n = 0;
    if (!ReadFile(source, buffer, sizeof(buffer), &n, NULL)) { ok = 0; break; }
    if (n == 0) break;
    DWORD done = 0;
    while (done < n) {
      DWORD k = 0;
      if (!WriteFile(output, buffer + done, n - done, &k, NULL) || k == 0) { ok = 0; break; }
      done += k;
    }
    if (!ok) break;
  }
  return seek(source, here) && ok && seek(output, here);
}

/* Put `h` behind descriptor `fd` (which keeps its text or binary mode). */
static int replace_fd(int fd, HANDLE h) {
  int mode = fd_mode(fd);
  int fresh = crt.open_osfhandle((intptr_t)h, 0);
  if (fresh < 0) {
    CloseHandle(h);
    return 0;
  }
  int ok = crt.dup2(fresh, fd) == 0;
  crt.close(fresh);
  if (ok && mode != -1) crt.setmode(fd, mode);
  return ok;
}

/* A file that goes away with its last handle. */
static HANDLE private_file(void) {
  static LONG serial;
  WCHAR dir[MAX_PATH], name[MAX_PATH + 64];
  DWORD n = GetTempPathW(MAX_PATH, dir);
  if (n == 0 || n >= MAX_PATH) return INVALID_HANDLE_VALUE;
  for (int tries = 0; tries < 16; tries++) {
    _snwprintf(name, MAX_PATH + 64, L"%lstdom-%lu-%lu-%lu.pdf", dir, (unsigned long)GetCurrentProcessId(),
               (unsigned long)GetTickCount(), (unsigned long)InterlockedIncrement(&serial));
    HANDLE h = CreateFileW(name, GENERIC_READ | GENERIC_WRITE, SHARE_ALL, NULL, CREATE_NEW,
                           FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE, NULL);
    if (h != INVALID_HANDLE_VALUE) return h;
  }
  return INVALID_HANDLE_VALUE;
}

/* ---- processes -------------------------------------------------------- */

static int l_fork(lua_State *L) {
  L_pushinteger(L, do_fork());
  return 1;
}

static int l_set_interactive(lua_State *L) {
  L_pushboolean(L, 1);
  return 1;
}

static int l_lower_priority(lua_State *L) {
  L_pushboolean(L, SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS) != 0);
  return 1;
}

static int l_sleep(lua_State *L) {
  Sleep((DWORD)L_tointegerx(L, 1, NULL));
  return 0;
}

/* Each resident continuation owns its PDF bytes as well as the backend's
 * in-memory object table (tdomfork.c: fork_pdf). */
static int l_fork_pdf(lua_State *L) {
  int fd = (int)L_tointegerx(L, 1, NULL);
  HANDLE source = fd_handle(fd);
  if (!source || crt.fflush(NULL) != 0) { L_pushinteger(L, -1); return 1; }
  HANDLE copy = private_file();
  if (copy == INVALID_HANDLE_VALUE || !copy_handle(source, copy)) {
    fail("private PDF copy", GetLastError());
    if (copy != INVALID_HANDLE_VALUE) CloseHandle(copy);
    L_pushinteger(L, -1);
    return 1;
  }
  int mode = fd_mode(fd);
  int fresh = crt.open_osfhandle((intptr_t)copy, 0);
  if (fresh < 0) {
    CloseHandle(copy);
    L_pushinteger(L, -1);
    return 1;
  }
  lua_Integer pid = do_fork();
  if (pid == 0) {
    if (crt.dup2(fresh, fd) != 0) die(125);
    if (mode != -1) crt.setmode(fd, mode);
  }
  crt.close(fresh);
  L_pushinteger(L, pid);
  return 1;
}

static int l_publish_pdf(lua_State *L) {
  int fd = (int)L_tointegerx(L, 1, NULL);
  const char *target = L_tolstring(L, 2, NULL);
  HANDLE source = fd_handle(fd);
  HANDLE output = target ? open_path(target, GENERIC_READ | GENERIC_WRITE, CREATE_ALWAYS) : INVALID_HANDLE_VALUE;
  int ok = source && output != INVALID_HANDLE_VALUE && crt.fflush(NULL) == 0 && copy_handle(source, output);
  if (ok) ok = replace_fd(fd, output);
  else if (output != INVALID_HANDLE_VALUE) CloseHandle(output);
  L_pushboolean(L, ok);
  return 1;
}

static int l_getpid(lua_State *L) {
  L_pushinteger(L, (lua_Integer)GetCurrentProcessId());
  return 1;
}

static int l_waitpid(lua_State *L) {
  DWORD pid = (DWORD)L_tointegerx(L, 1, NULL);
  DWORD code = 0;
  HANDLE h = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (h) {
    WaitForSingleObject(h, INFINITE);
    GetExitCodeProcess(h, &code);
    CloseHandle(h);
  }
  L_pushinteger(L, h ? (lua_Integer)pid : -1);
  L_pushinteger(L, (lua_Integer)code);
  return 2;
}

static int l_exit(lua_State *L) {
  die((int)L_tointegerx(L, 1, NULL));
  return 0;
}

static int l_ignore_sigchld(lua_State *L) {
  (void)L;
  return 0;
}

static int copy_path(const char *source, const char *target) {
  HANDLE input = open_path(source, GENERIC_READ, OPEN_EXISTING);
  HANDLE output = open_path(target, GENERIC_WRITE, CREATE_ALWAYS);
  int ok = input != INVALID_HANDLE_VALUE && output != INVALID_HANDLE_VALUE && copy_handle(input, output);
  if (input != INVALID_HANDLE_VALUE) CloseHandle(input);
  if (output != INVALID_HANDLE_VALUE) CloseHandle(output);
  return ok;
}

static int redirect_fd_to_path(int fd, const char *target) {
  HANDLE source = fd_handle(fd);
  HANDLE output = open_path(target, GENERIC_READ | GENERIC_WRITE, OPEN_EXISTING);
  LONGLONG at = 0;
  if (!source || output == INVALID_HANDLE_VALUE || !position(source, &at) || !seek(output, at)) {
    if (output != INVALID_HANDLE_VALUE) CloseHandle(output);
    return 0;
  }
  return replace_fd(fd, output);
}

/* Clone an already-open output file and redirect the same descriptor to the
 * clone (tdomfork.c: clone_open_fd). */
static int l_clone_open_fd(lua_State *L) {
  const char *source = L_tolstring(L, 1, NULL);
  const char *target = L_tolstring(L, 2, NULL);
  int fd = source && target ? find_file_fd(source, 1) : -1;
  int ok = fd >= 0 && crt.fflush(NULL) == 0 && copy_path(source, target) && redirect_fd_to_path(fd, target);
  L_pushboolean(L, ok);
  return 1;
}

static int l_copy_open_fd(lua_State *L) {
  const char *source = L_tolstring(L, 1, NULL);
  const char *target = L_tolstring(L, 2, NULL);
  int ok = source && target && find_file_fd(source, 1) >= 0 && crt.fflush(NULL) == 0 && copy_path(source, target);
  L_pushboolean(L, ok);
  return 1;
}

static int l_redirect_open_fd(lua_State *L) {
  const char *source = L_tolstring(L, 1, NULL);
  const char *target = L_tolstring(L, 2, NULL);
  int fd = source ? find_file_fd(source, 1) : -1;
  L_pushboolean(L, fd >= 0 && target && redirect_fd_to_path(fd, target));
  return 1;
}

/* Make the open PDF readable as well as writable, on the same descriptor:
 * fork_pdf reads it back to give each continuation its own copy. */
static int l_prepare_pdf(lua_State *L) {
  const char *source = L_tolstring(L, 1, NULL);
  int fd = source ? find_file_fd(source, 1) : -1;
  HANDLE before = fd >= 0 ? fd_handle(fd) : NULL;
  LONGLONG at = 0;
  int ok = before && crt.fflush(NULL) == 0 && position(before, &at);
  HANDLE both = ok ? open_path(source, GENERIC_READ | GENERIC_WRITE, OPEN_EXISTING) : INVALID_HANDLE_VALUE;
  ok = both != INVALID_HANDLE_VALUE && seek(both, at) && replace_fd(fd, both);
  if (!ok) fail("prepare_pdf", GetLastError());
  L_pushinteger(L, ok ? fd : -1);
  return 1;
}

/* A private continuation of an active TeX input stream (tdomfork.c:
 * prepare_read_fd): a second descriptor at the position the stream's
 * buffer will ask for next, made before the clone. */
static int l_prepare_read_fd(lua_State *L) {
  const char *source = L_tolstring(L, 1, NULL);
  int source_fd = source ? find_file_fd(source, 0) : -1;
  int prepared = -1;
  if (source_fd >= 0) {
    LONGLONG at = 0;
    HANDLE again = open_path(source, GENERIC_READ, OPEN_EXISTING);
    if (again != INVALID_HANDLE_VALUE && position(fd_handle(source_fd), &at) && seek(again, at)) {
      prepared = crt.open_osfhandle((intptr_t)again, CRT_O_RDONLY);
      int mode = fd_mode(source_fd);
      if (prepared >= 0 && mode != -1) crt.setmode(prepared, mode);
    }
    if (prepared < 0 && again != INVALID_HANDLE_VALUE) CloseHandle(again);
  }
  L_pushinteger(L, (lua_Integer)prepared);
  return 1;
}

static int l_adopt_read_fd(lua_State *L) {
  const char *source = L_tolstring(L, 1, NULL);
  int prepared = (int)L_tointegerx(L, 2, NULL);
  int source_fd = source ? find_file_fd(source, 0) : -1;
  int ok = source_fd >= 0 && prepared >= 0 && (prepared == source_fd || crt.dup2(prepared, source_fd) == 0);
  if (prepared >= 0 && prepared != source_fd) crt.close(prepared);
  L_pushboolean(L, ok);
  return 1;
}

static int l_close_fd(lua_State *L) {
  int fd = (int)L_tointegerx(L, 1, NULL);
  L_pushboolean(L, fd < 0 || (fd_handle(fd) && crt.close(fd) == 0));
  return 1;
}

static int l_flush(lua_State *L) {
  L_pushboolean(L, crt.fflush(NULL) == 0);
  return 1;
}

/* usage(): user ms, kernel ms, page faults, copy-on-write faults (unknown). */
static int l_usage(lua_State *L) {
  FILETIME made, ended, kernel, user;
  double user_ms = 0, kernel_ms = 0;
  if (GetProcessTimes(GetCurrentProcess(), &made, &ended, &kernel, &user)) {
    user_ms = (double)(((ULONGLONG)user.dwHighDateTime << 32) | user.dwLowDateTime) / 10000.0;
    kernel_ms = (double)(((ULONGLONG)kernel.dwHighDateTime << 32) | kernel.dwLowDateTime) / 10000.0;
  }
  PROCESS_MEMORY_COUNTERS pm;
  memset(&pm, 0, sizeof(pm));
  pm.cb = sizeof(pm);
  K32GetProcessMemoryInfo(GetCurrentProcess(), &pm, sizeof(pm));
  L_pushnumber(L, user_ms);
  L_pushnumber(L, kernel_ms);
  L_pushinteger(L, (lua_Integer)pm.PageFaultCount);
  L_pushinteger(L, -1);
  return 4;
}

/* commit(): this process's private bytes and the commit the system still
 * has to give, in KB. Every clone is charged its parent's private bytes
 * whether it writes to them or not (Windows does not overcommit). */
static int l_commit(lua_State *L) {
  PROCESS_MEMORY_COUNTERS_EX pm;
  memset(&pm, 0, sizeof(pm));
  pm.cb = sizeof(pm);
  K32GetProcessMemoryInfo(GetCurrentProcess(), (PROCESS_MEMORY_COUNTERS *)&pm, sizeof(pm));
  MEMORYSTATUSEX ms;
  memset(&ms, 0, sizeof(ms));
  ms.dwLength = sizeof(ms);
  GlobalMemoryStatusEx(&ms);
  L_pushinteger(L, (lua_Integer)(pm.PrivateUsage / 1024));
  L_pushinteger(L, (lua_Integer)(ms.ullAvailPageFile / 1024));
  return 2;
}

static int l_last_error(lua_State *L) {
  L_pushlstring(L, last_error, strlen(last_error));
  return 1;
}

/* ---- what only the macOS library does ---------------------------------
 * Spare continuations and the page hints they read (tdomfork.c) rest on
 * queries about the process's own page table. Without them the daemon
 * forks an ordinary child for every job, as it does on Linux. */

static int l_false(lua_State *L) {
  L_pushboolean(L, 0);
  return 1;
}

static int l_nothing(lua_State *L) {
  (void)L;
  return 0;
}

static int l_minus_one(lua_State *L) {
  L_pushinteger(L, -1);
  return 1;
}

static int l_spare_wait(lua_State *L) {
  (void)L;
  die(0);
  return 0;
}

/* ---- the pipe to the engine ------------------------------------------- */

#define CONNS 8
#define CONN_BUFFER (1 << 16)
typedef struct {
  HANDLE h;
  char *data;
  size_t start, end;
} pipe_conn;
static pipe_conn conns[CONNS];

static pipe_conn *conn_of(lua_State *L) {
  HANDLE h = (HANDLE)(intptr_t)L_tointegerx(L, 1, NULL);
  for (int i = 0; i < CONNS; i++) if (conns[i].h && conns[i].h == h) return &conns[i];
  return NULL;
}

static int l_pipe_connect(lua_State *L) {
  const char *given = L_tolstring(L, 1, NULL);
  char name[512];
  pipe_conn *c = NULL;
  for (int i = 0; i < CONNS && !c; i++) if (!conns[i].h) c = &conns[i];
  if (!given || !c || strlen(given) >= sizeof(name)) { L_pushnil(L); return 1; }
  /* (the name travels through TeX with forward slashes) */
  for (size_t i = 0; i <= strlen(given); i++) name[i] = given[i] == '/' ? '\\' : given[i];
  HANDLE h = INVALID_HANDLE_VALUE;
  for (int tries = 0; tries < 100; tries++) {
    h = CreateFileA(name, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
    if (h != INVALID_HANDLE_VALUE || GetLastError() != ERROR_PIPE_BUSY) break;
    WaitNamedPipeA(name, 100);
  }
  if (h == INVALID_HANDLE_VALUE) {
    fail("pipe connect", GetLastError());
    L_pushnil(L);
    return 1;
  }
  if (!c->data) c->data = (char *)HeapAlloc(GetProcessHeap(), 0, CONN_BUFFER);
  if (!c->data) { CloseHandle(h); L_pushnil(L); return 1; }
  c->h = h;
  c->start = c->end = 0;
  L_pushinteger(L, (lua_Integer)(intptr_t)h);
  return 1;
}

static int l_pipe_send(lua_State *L) {
  pipe_conn *c = conn_of(L);
  size_t len = 0;
  const char *data = L_tolstring(L, 2, &len);
  int ok = c && data;
  while (ok && len > 0) {
    DWORD n = 0;
    DWORD chunk = len > (1u << 20) ? (1u << 20) : (DWORD)len;
    if (!WriteFile(c->h, data, chunk, &n, NULL) || n == 0) ok = 0;
    data += n;
    len -= n;
  }
  L_pushboolean(L, ok);
  return 1;
}

static int fill(pipe_conn *c) {
  if (c->start == c->end) c->start = c->end = 0;
  if (c->end == CONN_BUFFER) {
    if (c->start == 0) return 0; /* a line longer than the buffer */
    memmove(c->data, c->data + c->start, c->end - c->start);
    c->end -= c->start;
    c->start = 0;
  }
  DWORD n = 0;
  if (!ReadFile(c->h, c->data + c->end, (DWORD)(CONN_BUFFER - c->end), &n, NULL) || n == 0) return 0;
  c->end += n;
  return 1;
}

/* pipe_line(h): the next line without its end, or nil once the engine is gone. */
static int l_pipe_line(lua_State *L) {
  pipe_conn *c = conn_of(L);
  size_t seen = 0;
  for (;;) {
    if (!c) { L_pushnil(L); return 1; }
    char *nl = (char *)memchr(c->data + c->start + seen, '\n', c->end - c->start - seen);
    if (nl) {
      size_t len = (size_t)(nl - (c->data + c->start));
      size_t text = len > 0 && nl[-1] == '\r' ? len - 1 : len;
      L_pushlstring(L, c->data + c->start, text);
      c->start += len + 1;
      return 1;
    }
    seen = c->end - c->start;
    if (!fill(c)) { L_pushnil(L); return 1; }
  }
}

/* pipe_read(h, n): exactly n bytes; or nil and the bytes that did arrive. */
static int l_pipe_read(lua_State *L) {
  pipe_conn *c = conn_of(L);
  lua_Integer want = L_tointegerx(L, 2, NULL);
  if (!c || want < 0) { L_pushnil(L); return 1; }
  size_t n = (size_t)want, got = 0;
  char *out = (char *)HeapAlloc(GetProcessHeap(), 0, n ? n : 1);
  if (!out) { L_pushnil(L); return 1; }
  size_t held = c->end - c->start;
  if (held > n) held = n;
  memcpy(out, c->data + c->start, held);
  c->start += held;
  got = held;
  int ok = 1;
  while (got < n) {
    DWORD k = 0;
    DWORD chunk = n - got > (1u << 20) ? (1u << 20) : (DWORD)(n - got);
    if (!ReadFile(c->h, out + got, chunk, &k, NULL) || k == 0) { ok = 0; break; }
    got += k;
  }
  if (ok) {
    L_pushlstring(L, out, got);
    HeapFree(GetProcessHeap(), 0, out);
    return 1;
  }
  L_pushnil(L);
  L_pushlstring(L, out, got);
  HeapFree(GetProcessHeap(), 0, out);
  return 2;
}

static int l_pipe_close(lua_State *L) {
  pipe_conn *c = conn_of(L);
  if (c) {
    CloseHandle(c->h);
    c->h = NULL;
    c->start = c->end = 0;
  }
  return 0;
}

static int l_pipe_buffered(lua_State *L) {
  pipe_conn *c = conn_of(L);
  L_pushboolean(L, c && c->end > c->start);
  return 1;
}

/* wait_readable(h, ms): whether the pipe has something to read within ms. */
static int l_wait_readable(lua_State *L) {
  pipe_conn *c = conn_of(L);
  lua_Integer ms = L_tointegerx(L, 2, NULL);
  if (!c) { L_pushboolean(L, 1); return 1; }
  ULONGLONG until = GetTickCount64() + (ULONGLONG)(ms < 0 ? 0 : ms);
  for (;;) {
    DWORD waiting = 0;
    if (c->end > c->start || !PeekNamedPipe(c->h, NULL, 0, NULL, &waiting, NULL) || waiting > 0) {
      L_pushboolean(L, 1);
      return 1;
    }
    if (GetTickCount64() >= until) break;
    Sleep(1);
  }
  L_pushboolean(L, 0);
  return 1;
}

/* What daemon.lua and shipd.lua use of a LuaSocket connection, on the pipe. */
static const char TRANSPORT[] =
  "local fk = ...\n"
  "local C = {}\n"
  "C.__index = C\n"
  "function C:send(data)\n"
  "  if self.h and fk.pipe_send(self.h, data) then return #data end\n"
  "  return nil, 'closed'\n"
  "end\n"
  "function C:receive(what)\n"
  "  if not self.h then return nil, 'closed' end\n"
  "  if what == nil or what == '*l' then\n"
  "    local line = fk.pipe_line(self.h)\n"
  "    if line then return line end\n"
  "    return nil, 'closed'\n"
  "  end\n"
  "  local data, partial = fk.pipe_read(self.h, what)\n"
  "  if data then return data end\n"
  "  return nil, 'closed', partial or ''\n"
  "end\n"
  "function C:close()\n"
  "  if self.h then fk.pipe_close(self.h) end\n"
  "  self.h = nil\n"
  "  return 1\n"
  "end\n"
  "function C:setoption() return 1 end\n"
  "function C:settimeout() return 1 end\n"
  "function C:getfd() return self.h or -1 end\n"
  "function C:dirty() return self.h ~= nil and fk.pipe_buffered(self.h) end\n"
  "return { connect = function(_, name)\n"
  "  local h = fk.pipe_connect(tostring(name))\n"
  "  if not h then return nil, 'cannot reach the engine: ' .. fk.last_error() end\n"
  "  return setmetatable({ h = h }, C)\n"
  "end }\n";

/* ---- the host --------------------------------------------------------- */

static FARPROC host_export(const char *name) {
  if (lua_host) return GetProcAddress(lua_host, name);
  HMODULE exe = GetModuleHandleW(NULL);
  FARPROC f = GetProcAddress(exe, name);
  if (f) { lua_host = exe; return f; }
  static HMODULE mods[2048];
  DWORD needed = 0;
  if (!K32EnumProcessModules(GetCurrentProcess(), mods, sizeof(mods), &needed)) return NULL;
  DWORD count = needed / sizeof(HMODULE);
  if (count > 2048) count = 2048;
  for (DWORD i = 0; i < count; i++) {
    f = GetProcAddress(mods[i], name);
    if (f) { lua_host = mods[i]; return f; }
  }
  return NULL;
}

/* The runtime the module that holds Lua imports: TeX Live's LuaTeX and its
 * Lua library are built against the same one. */
static int find_crt(void) {
  BYTE *base = (BYTE *)lua_host;
  IMAGE_DOS_HEADER *dos = (IMAGE_DOS_HEADER *)base;
  IMAGE_NT_HEADERS *nt = (IMAGE_NT_HEADERS *)(base + dos->e_lfanew);
  IMAGE_DATA_DIRECTORY dir = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
  if (dir.VirtualAddress) {
    IMAGE_IMPORT_DESCRIPTOR *imp = (IMAGE_IMPORT_DESCRIPTOR *)(base + dir.VirtualAddress);
    for (; imp->Name && !crt_name[0]; imp++) {
      const char *name = (const char *)(base + imp->Name);
      if (!_stricmp(name, "msvcrt.dll") || !_stricmp(name, "ucrtbase.dll")) strncpy(crt_name, name, sizeof(crt_name) - 1);
      else if (!_strnicmp(name, "api-ms-win-crt-", 15)) strcpy(crt_name, "ucrtbase.dll");
    }
  }
  HMODULE mod = crt_name[0] ? GetModuleHandleA(crt_name) : NULL;
  if (!mod) return 0;
  BIND(crt.fflush, GetProcAddress(mod, "fflush"));
  BIND(crt.dup2, GetProcAddress(mod, "_dup2"));
  BIND(crt.close, GetProcAddress(mod, "_close"));
  BIND(crt.get_osfhandle, GetProcAddress(mod, "_get_osfhandle"));
  BIND(crt.open_osfhandle, GetProcAddress(mod, "_open_osfhandle"));
  BIND(crt.setmode, GetProcAddress(mod, "_setmode"));
  BIND(crt.set_quiet, GetProcAddress(mod, "_set_thread_local_invalid_parameter_handler"));
  return crt.fflush && crt.dup2 && crt.close && crt.get_osfhandle && crt.open_osfhandle && crt.setmode;
}

static void complain(const char *text) {
  DWORD n = 0;
  WriteFile(GetStdHandle(STD_ERROR_HANDLE), text, (DWORD)strlen(text), &n, NULL);
}

#define NEED(var, name) do { BIND(var, host_export(name)); if (!var) missing = name; } while (0)

static void reg(lua_State *L, const char *name, lua_CFunction fn) {
  L_pushcclosure(L, fn, 0);
  L_setfield(L, -2, name);
}

__declspec(dllexport) int luaopen_tdomfork(lua_State *L) {
  const char *missing = NULL;
  NEED(L_pushinteger, "lua_pushinteger");
  NEED(L_tointegerx, "lua_tointegerx");
  NEED(L_tolstring, "lua_tolstring");
  NEED(L_createtable, "lua_createtable");
  NEED(L_pushcclosure, "lua_pushcclosure");
  NEED(L_pushboolean, "lua_pushboolean");
  NEED(L_setfield, "lua_setfield");
  NEED(L_pushlstring, "lua_pushlstring");
  NEED(L_pushnil, "lua_pushnil");
  NEED(L_pushnumber, "lua_pushnumber");
  NEED(L_pushvalue, "lua_pushvalue");
  NEED(L_callk, "lua_callk");
  NEED(L_loadbufferx, "luaL_loadbufferx");
  if (missing) {
    complain("tdomfork: the host process does not export the Lua API\n");
    return 0;
  }
  HMODULE ntdll = GetModuleHandleA("ntdll.dll");
  BIND(RtlCloneUserProcess_p, GetProcAddress(ntdll, "RtlCloneUserProcess"));
  BIND(NtQueryObject_p, GetProcAddress(ntdll, "NtQueryObject"));
  BIND(NtQueryInformationProcess_p, GetProcAddress(ntdll, "NtQueryInformationProcess"));
  BIND(NtTerminateProcess_p, GetProcAddress(ntdll, "NtTerminateProcess"));
  if (!RtlCloneUserProcess_p || !NtQueryObject_p || !NtQueryInformationProcess_p || !NtTerminateProcess_p) {
    complain("tdomfork: this Windows cannot clone a process\n");
    return 0;
  }
  if (!find_crt()) {
    complain("tdomfork: the C runtime of the host process was not found\n");
    return 0;
  }
  static int loaded;
  if (!loaded) {
    AddVectoredExceptionHandler(1, on_exception);
    loaded = 1;
  }
  L_createtable(L, 0, 40);
  reg(L, "fork", l_fork);
  reg(L, "set_interactive", l_set_interactive);
  reg(L, "getpid", l_getpid);
  reg(L, "waitpid", l_waitpid);
  reg(L, "_exit", l_exit);
  reg(L, "ignore_sigchld", l_ignore_sigchld);
  reg(L, "clone_open_fd", l_clone_open_fd);
  reg(L, "copy_open_fd", l_copy_open_fd);
  reg(L, "prepare_pdf", l_prepare_pdf);
  reg(L, "fork_pdf", l_fork_pdf);
  reg(L, "publish_pdf", l_publish_pdf);
  reg(L, "redirect_open_fd", l_redirect_open_fd);
  reg(L, "prepare_read_fd", l_prepare_read_fd);
  reg(L, "adopt_read_fd", l_adopt_read_fd);
  reg(L, "close_fd", l_close_fd);
  reg(L, "flush", l_flush);
  reg(L, "hints_init", l_false);
  reg(L, "hints_record", l_nothing);
  reg(L, "wait_readable", l_wait_readable);
  reg(L, "usage", l_usage);
  reg(L, "fonts_put", l_false);
  reg(L, "fonts_get", l_nothing);
  reg(L, "spare_fork", l_minus_one);
  reg(L, "spare_drop", l_nothing);
  reg(L, "spare_send", l_false);
  reg(L, "spare_wait", l_spare_wait);
  reg(L, "lower_priority", l_lower_priority);
  reg(L, "sleep", l_sleep);
  reg(L, "commit", l_commit);
  reg(L, "last_error", l_last_error);
  reg(L, "pipe_connect", l_pipe_connect);
  reg(L, "pipe_send", l_pipe_send);
  reg(L, "pipe_line", l_pipe_line);
  reg(L, "pipe_read", l_pipe_read);
  reg(L, "pipe_close", l_pipe_close);
  reg(L, "pipe_buffered", l_pipe_buffered);
  if (L_loadbufferx(L, TRANSPORT, sizeof(TRANSPORT) - 1, "=tdomfork transport", NULL) != 0) {
    complain("tdomfork: the pipe transport did not load\n");
    return 0;
  }
  L_pushvalue(L, -2);
  L_callk(L, 1, 1, 0, NULL);
  L_setfield(L, -2, "transport");
  return 1;
}
