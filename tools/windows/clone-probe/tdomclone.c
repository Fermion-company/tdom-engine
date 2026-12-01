/* tdomclone.c — probe: does a Windows clone of a running LuaTeX keep working?
 *
 * The checkpoint engine needs fork(): the parent process is the snapshot, the
 * child an alternative continuation. Windows has no fork(), but ntdll can
 * clone a process's address space copy-on-write (RtlCloneUserProcess). This
 * library exposes that to Lua together with the diagnostics the probe needs.
 *
 * Nothing is linked against Lua or a particular C runtime: the Lua API is
 * looked up in the modules of the host process at load time.
 *   gcc -O2 -shared -o tdomfork.dll tdomclone.c
 *   cl /O2 /LD tdomclone.c /Fe:tdomfork.dll
 */
#define WIN32_LEAN_AND_MEAN
#define PSAPI_VERSION 2
#include <windows.h>
#include <psapi.h>
#include <tlhelp32.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>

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

static HMODULE lua_host;
static HMODULE crt_host;
static char crt_name[64];
static int (*crt_fflush)(void *);

#define BIND(var, proc) do { FARPROC found_ = (proc); memcpy(&(var), &found_, sizeof(found_)); } while (0)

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

static char trace_path[1024];
static LONG last_status;

static void trace_line(const char *text) {
  if (!trace_path[0]) return;
  HANDLE h = CreateFileA(trace_path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return;
  DWORD n = 0;
  WriteFile(h, text, (DWORD)strlen(text), &n, NULL);
  WriteFile(h, "\r\n", 2, &n, NULL);
  CloseHandle(h);
}

static LONG CALLBACK on_exception(EXCEPTION_POINTERS *info) {
  DWORD code = info->ExceptionRecord->ExceptionCode;
  if (code < 0xC0000000u || code == 0xE06D7363u) return EXCEPTION_CONTINUE_SEARCH;
  char module[MAX_PATH] = "?";
  HMODULE mod = NULL;
  void *addr = info->ExceptionRecord->ExceptionAddress;
  if (GetModuleHandleExA(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                         (LPCSTR)addr, &mod) && mod) {
    GetModuleFileNameA(mod, module, sizeof(module));
  }
  char line[1400];
  snprintf(line, sizeof(line), "[%lu] EXCEPTION code=%08lX addr=%p module=%s+%llX info0=%llX info1=%llX",
           (unsigned long)GetCurrentProcessId(), (unsigned long)code, addr, module,
           (unsigned long long)((uintptr_t)addr - (uintptr_t)mod),
           (unsigned long long)(info->ExceptionRecord->NumberParameters > 0 ? info->ExceptionRecord->ExceptionInformation[0] : 0),
           (unsigned long long)(info->ExceptionRecord->NumberParameters > 1 ? info->ExceptionRecord->ExceptionInformation[1] : 0));
  trace_line(line);
  return EXCEPTION_CONTINUE_SEARCH;
}

/* ---- handles ----------------------------------------------------------
 * A clone receives only the handles marked inheritable. Files, directories,
 * registry keys and sections go to the child; events, thread pool objects
 * and ports stay with the process whose threads use them. */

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
static char type_names[TYPE_SLOTS][32];

static const char *type_of(HANDLE h, ULONG index) {
  if (index < TYPE_SLOTS && type_names[index][0]) return type_names[index];
  unsigned char buffer[1024];
  ULONG got = 0;
  static char scratch[32];
  char *out = index < TYPE_SLOTS ? type_names[index] : scratch;
  out[0] = '?'; out[1] = 0;
  if (NtQueryObject_p && NtQueryObject_p(h, 2, buffer, sizeof(buffer), &got) >= 0) {
    /* PUBLIC_OBJECT_TYPE_INFORMATION begins with a UNICODE_STRING */
    USHORT length = *(USHORT *)buffer;
    WCHAR *text = *(WCHAR **)(buffer + sizeof(void *));
    int n = length / 2;
    if (n > 31) n = 31;
    for (int i = 0; i < n; i++) out[i] = (char)text[i];
    out[n] = 0;
  }
  return out;
}

static HANDLE_SNAPSHOT *handle_snapshot(void) {
  ULONG size = 1 << 16;
  for (int tries = 0; tries < 6; tries++) {
    HANDLE_SNAPSHOT *snap = (HANDLE_SNAPSHOT *)HeapAlloc(GetProcessHeap(), 0, size);
    if (!snap) return NULL;
    ULONG got = 0;
    NTSTATUS_T st = NtQueryInformationProcess_p(GetCurrentProcess(), 51, snap, size, &got);
    if (st >= 0) return snap;
    HeapFree(GetProcessHeap(), 0, snap);
    size = got > size ? got + 4096 : size * 2;
  }
  return NULL;
}

static int inherit_mode; /* 0: files, directories, keys, sections; 1: every handle; 2: files only */

static int wants_inherit(const char *type) {
  if (inherit_mode == 1) return 1;
  if (!strcmp(type, "File")) return 1;
  if (inherit_mode == 2) return 0;
  return !strcmp(type, "Directory") || !strcmp(type, "Key") || !strcmp(type, "Section");
}

static int mark_inheritable(void) {
  HANDLE_SNAPSHOT *snap = handle_snapshot();
  if (!snap) return -1;
  int marked = 0;
  for (ULONG_PTR i = 0; i < snap->NumberOfHandles; i++) {
    HANDLE_ENTRY *e = &snap->Handles[i];
    const char *type = type_of(e->HandleValue, e->ObjectTypeIndex);
    int want = wants_inherit(type);
    int has = (e->HandleAttributes & 0x2) != 0;
    if (want != has && SetHandleInformation(e->HandleValue, HANDLE_FLAG_INHERIT, want ? HANDLE_FLAG_INHERIT : 0)) marked++;
  }
  HeapFree(GetProcessHeap(), 0, snap);
  return marked;
}

static int l_handles(lua_State *L) {
  HANDLE_SNAPSHOT *snap = handle_snapshot();
  if (!snap) { L_pushnil(L); return 1; }
  char out[8192];
  size_t at = 0;
  int counts[TYPE_SLOTS] = {0};
  for (ULONG_PTR i = 0; i < snap->NumberOfHandles; i++) {
    HANDLE_ENTRY *e = &snap->Handles[i];
    type_of(e->HandleValue, e->ObjectTypeIndex);
    if (e->ObjectTypeIndex < TYPE_SLOTS) counts[e->ObjectTypeIndex]++;
  }
  at += (size_t)snprintf(out + at, sizeof(out) - at, "total=%llu", (unsigned long long)snap->NumberOfHandles);
  for (int i = 0; i < TYPE_SLOTS && at < sizeof(out) - 64; i++) {
    if (counts[i]) at += (size_t)snprintf(out + at, sizeof(out) - at, " %s=%d", type_names[i], counts[i]);
  }
  HeapFree(GetProcessHeap(), 0, snap);
  L_pushlstring(L, out, at);
  return 1;
}

/* ---- processes -------------------------------------------------------- */

#define KEPT 256
static DWORD kept_pid[KEPT];
static HANDLE kept_handle[KEPT];

static void keep(DWORD pid, HANDLE process) {
  for (int i = 0; i < KEPT; i++) {
    if (!kept_handle[i]) { kept_pid[i] = pid; kept_handle[i] = process; return; }
  }
  CloseHandle(process);
}

static HANDLE take(DWORD pid) {
  for (int i = 0; i < KEPT; i++) {
    if (kept_handle[i] && kept_pid[i] == pid) {
      HANDLE h = kept_handle[i];
      kept_handle[i] = NULL;
      return h;
    }
  }
  return OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, FALSE, pid);
}

/* fork(): the child's pid in the parent, 0 in the child, -1 on failure
 * (second result: the NTSTATUS). */
static int l_fork(lua_State *L) {
  if (crt_fflush) crt_fflush(NULL);
  mark_inheritable();
  CLONE_INFO info;
  memset(&info, 0, sizeof(info));
  info.Length = sizeof(info);
  NTSTATUS_T st = RtlCloneUserProcess_p(CLONE_INHERIT_HANDLES, NULL, NULL, NULL, &info);
  if (st == STATUS_PROCESS_CLONED_T) {
    /* the handles of processes the parent forked earlier are not ours */
    memset(kept_handle, 0, sizeof(kept_handle));
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    L_pushinteger(L, 0);
    return 1;
  }
  last_status = st;
  if (st < 0) {
    L_pushinteger(L, -1);
    L_pushinteger(L, (lua_Integer)(unsigned long)st);
    return 2;
  }
  DWORD pid = (DWORD)(ULONG_PTR)info.ClientId.UniqueProcess;
  CloseHandle(info.Thread);
  keep(pid, info.Process);
  L_pushinteger(L, (lua_Integer)pid);
  return 1;
}

/* wait(pid, ms): the exit code, or nil when it is still running after ms. */
static int l_wait(lua_State *L) {
  DWORD pid = (DWORD)L_tointegerx(L, 1, NULL);
  DWORD ms = (DWORD)L_tointegerx(L, 2, NULL);
  HANDLE h = take(pid);
  if (!h) { L_pushinteger(L, -1); return 1; }
  DWORD r = WaitForSingleObject(h, ms);
  if (r != WAIT_OBJECT_0) {
    keep(pid, h);
    L_pushnil(L);
    return 1;
  }
  DWORD code = 0;
  GetExitCodeProcess(h, &code);
  CloseHandle(h);
  L_pushinteger(L, (lua_Integer)code);
  return 1;
}

static int l_kill(lua_State *L) {
  DWORD pid = (DWORD)L_tointegerx(L, 1, NULL);
  HANDLE h = take(pid);
  int ok = h && TerminateProcess(h, 137);
  if (h) CloseHandle(h);
  L_pushboolean(L, ok);
  return 1;
}

static int l_getpid(lua_State *L) {
  L_pushinteger(L, (lua_Integer)GetCurrentProcessId());
  return 1;
}

static int l_exit(lua_State *L) {
  int code = (int)L_tointegerx(L, 1, NULL);
  if (crt_fflush) crt_fflush(NULL);
  if (NtTerminateProcess_p) NtTerminateProcess_p(GetCurrentProcess(), code);
  TerminateProcess(GetCurrentProcess(), (UINT)code);
  return 0;
}

static int l_flush(lua_State *L) {
  L_pushboolean(L, crt_fflush ? crt_fflush(NULL) == 0 : 0);
  return 1;
}

static int l_sleep(lua_State *L) {
  Sleep((DWORD)L_tointegerx(L, 1, NULL));
  return 0;
}

static int l_now(lua_State *L) {
  LARGE_INTEGER f, c;
  QueryPerformanceFrequency(&f);
  QueryPerformanceCounter(&c);
  L_pushnumber(L, (double)c.QuadPart * 1000.0 / (double)f.QuadPart);
  return 1;
}

static int l_threads(lua_State *L) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
  int count = 0;
  if (snap != INVALID_HANDLE_VALUE) {
    THREADENTRY32 e;
    e.dwSize = sizeof(e);
    DWORD me = GetCurrentProcessId();
    if (Thread32First(snap, &e)) {
      do { if (e.th32OwnerProcessID == me) count++; } while (Thread32Next(snap, &e));
    }
    CloseHandle(snap);
  }
  L_pushinteger(L, count);
  return 1;
}

/* mem(): working set, private bytes of this process; system commit in use,
 * system commit limit (all in KB). */
static int l_mem(lua_State *L) {
  PROCESS_MEMORY_COUNTERS_EX pm;
  memset(&pm, 0, sizeof(pm));
  pm.cb = sizeof(pm);
  K32GetProcessMemoryInfo(GetCurrentProcess(), (PROCESS_MEMORY_COUNTERS *)&pm, sizeof(pm));
  MEMORYSTATUSEX ms;
  memset(&ms, 0, sizeof(ms));
  ms.dwLength = sizeof(ms);
  GlobalMemoryStatusEx(&ms);
  L_pushinteger(L, (lua_Integer)(pm.WorkingSetSize / 1024));
  L_pushinteger(L, (lua_Integer)(pm.PrivateUsage / 1024));
  L_pushinteger(L, (lua_Integer)((ms.ullTotalPageFile - ms.ullAvailPageFile) / 1024));
  L_pushinteger(L, (lua_Integer)(ms.ullTotalPageFile / 1024));
  return 4;
}

static int l_set_trace(lua_State *L) {
  const char *p = L_tolstring(L, 1, NULL);
  if (p) { strncpy(trace_path, p, sizeof(trace_path) - 1); trace_path[sizeof(trace_path) - 1] = 0; }
  return 0;
}

static int l_trace(lua_State *L) {
  const char *p = L_tolstring(L, 1, NULL);
  if (p) trace_line(p);
  return 0;
}

static int l_set_inherit(lua_State *L) {
  inherit_mode = (int)L_tointegerx(L, 1, NULL);
  return 0;
}

static int l_loadlib_test(lua_State *L) {
  const char *name = L_tolstring(L, 1, NULL);
  HMODULE mod = name ? LoadLibraryA(name) : NULL;
  L_pushboolean(L, mod != NULL);
  L_pushinteger(L, (lua_Integer)GetLastError());
  return 2;
}

/* ---- a named pipe client ---------------------------------------------- */

static int l_pipe_connect(lua_State *L) {
  const char *name = L_tolstring(L, 1, NULL);
  HANDLE h = INVALID_HANDLE_VALUE;
  for (int tries = 0; name && tries < 50; tries++) {
    h = CreateFileA(name, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, 0, NULL);
    if (h != INVALID_HANDLE_VALUE) break;
    if (GetLastError() != ERROR_PIPE_BUSY) break;
    WaitNamedPipeA(name, 200);
  }
  if (h == INVALID_HANDLE_VALUE) {
    L_pushnil(L);
    L_pushinteger(L, (lua_Integer)GetLastError());
    return 2;
  }
  L_pushinteger(L, (lua_Integer)(intptr_t)h);
  return 1;
}

static int l_pipe_send(lua_State *L) {
  HANDLE h = (HANDLE)(intptr_t)L_tointegerx(L, 1, NULL);
  size_t len = 0;
  const char *data = L_tolstring(L, 2, &len);
  int ok = data != NULL;
  while (ok && len > 0) {
    DWORD n = 0;
    if (!WriteFile(h, data, (DWORD)len, &n, NULL) || n == 0) { ok = 0; break; }
    data += n;
    len -= n;
  }
  L_pushboolean(L, ok);
  if (!ok) { L_pushinteger(L, (lua_Integer)GetLastError()); return 2; }
  return 1;
}

static int l_pipe_recv_line(lua_State *L) {
  HANDLE h = (HANDLE)(intptr_t)L_tointegerx(L, 1, NULL);
  char line[4096];
  size_t at = 0;
  for (;;) {
    char c;
    DWORD n = 0;
    if (!ReadFile(h, &c, 1, &n, NULL) || n == 0) {
      L_pushnil(L);
      L_pushinteger(L, (lua_Integer)GetLastError());
      return 2;
    }
    if (c == '\n') break;
    if (at < sizeof(line) - 1) line[at++] = c;
  }
  L_pushlstring(L, line, at);
  return 1;
}

static int l_pipe_close(lua_State *L) {
  HANDLE h = (HANDLE)(intptr_t)L_tointegerx(L, 1, NULL);
  L_pushboolean(L, CloseHandle(h));
  return 1;
}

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

/* The C runtime the host's FILE buffers live in: flushing before a clone
 * must reach those, not this library's own runtime. */
static void find_crt(char *imports, size_t size) {
  BYTE *base = (BYTE *)lua_host;
  IMAGE_DOS_HEADER *dos = (IMAGE_DOS_HEADER *)base;
  IMAGE_NT_HEADERS *nt = (IMAGE_NT_HEADERS *)(base + dos->e_lfanew);
  IMAGE_DATA_DIRECTORY dir = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
  size_t at = 0;
  imports[0] = 0;
  if (!dir.VirtualAddress) return;
  IMAGE_IMPORT_DESCRIPTOR *imp = (IMAGE_IMPORT_DESCRIPTOR *)(base + dir.VirtualAddress);
  for (; imp->Name; imp++) {
    const char *name = (const char *)(base + imp->Name);
    at += (size_t)snprintf(imports + at, at < size ? size - at : 0, "%s ", name);
    if (at >= size) at = size - 1;
    if (crt_name[0]) continue;
    if (!_stricmp(name, "msvcrt.dll") || !_stricmp(name, "ucrtbase.dll")) {
      strncpy(crt_name, name, sizeof(crt_name) - 1);
    } else if (!_strnicmp(name, "api-ms-win-crt-", 15)) {
      strcpy(crt_name, "ucrtbase.dll");
    }
  }
  if (crt_name[0]) {
    crt_host = GetModuleHandleA(crt_name);
    if (crt_host) BIND(crt_fflush, GetProcAddress(crt_host, "fflush"));
  }
}

static char host_imports[4096];

static int l_info(lua_State *L) {
  char module[MAX_PATH] = "?", exe[MAX_PATH] = "?";
  GetModuleFileNameA(lua_host, module, sizeof(module));
  GetModuleFileNameA(NULL, exe, sizeof(exe));
  OSVERSIONINFOEXW os;
  memset(&os, 0, sizeof(os));
  os.dwOSVersionInfoSize = sizeof(os);
  NTSTATUS_T (NTAPI *version)(OSVERSIONINFOEXW *) = NULL;
  BIND(version, GetProcAddress(GetModuleHandleA("ntdll.dll"), "RtlGetVersion"));
  if (version) version(&os);
  char out[6000];
  int n = snprintf(out, sizeof(out), "exe=%s luaHost=%s crt=%s fflush=%s windows=%lu.%lu.%lu imports=%s",
                   exe, module, crt_name[0] ? crt_name : "?", crt_fflush ? "yes" : "no",
                   (unsigned long)os.dwMajorVersion, (unsigned long)os.dwMinorVersion, (unsigned long)os.dwBuildNumber,
                   host_imports);
  L_pushlstring(L, out, (size_t)(n < 0 ? 0 : (n >= (int)sizeof(out) ? (int)sizeof(out) - 1 : n)));
  return 1;
}

#define NEED(var, name) do { BIND(var, host_export(name)); if (!var) { missing = name; } } while (0)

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
  if (missing) {
    char line[256];
    snprintf(line, sizeof(line), "tdomfork: the host process exports no %s\n", missing);
    DWORD n = 0;
    WriteFile(GetStdHandle(STD_ERROR_HANDLE), line, (DWORD)strlen(line), &n, NULL);
    return 0;
  }
  HMODULE ntdll = GetModuleHandleA("ntdll.dll");
  BIND(RtlCloneUserProcess_p, GetProcAddress(ntdll, "RtlCloneUserProcess"));
  BIND(NtQueryObject_p, GetProcAddress(ntdll, "NtQueryObject"));
  BIND(NtQueryInformationProcess_p, GetProcAddress(ntdll, "NtQueryInformationProcess"));
  BIND(NtTerminateProcess_p, GetProcAddress(ntdll, "NtTerminateProcess"));
  if (!RtlCloneUserProcess_p || !NtQueryObject_p || !NtQueryInformationProcess_p) return 0;
  find_crt(host_imports, sizeof(host_imports));
  AddVectoredExceptionHandler(1, on_exception);
  L_createtable(L, 0, 24);
  reg(L, "fork", l_fork);
  reg(L, "wait", l_wait);
  reg(L, "kill", l_kill);
  reg(L, "getpid", l_getpid);
  reg(L, "_exit", l_exit);
  reg(L, "flush", l_flush);
  reg(L, "sleep", l_sleep);
  reg(L, "now", l_now);
  reg(L, "threads", l_threads);
  reg(L, "mem", l_mem);
  reg(L, "handles", l_handles);
  reg(L, "set_trace", l_set_trace);
  reg(L, "trace", l_trace);
  reg(L, "set_inherit", l_set_inherit);
  reg(L, "loadlib_test", l_loadlib_test);
  reg(L, "pipe_connect", l_pipe_connect);
  reg(L, "pipe_send", l_pipe_send);
  reg(L, "pipe_recv_line", l_pipe_recv_line);
  reg(L, "pipe_close", l_pipe_close);
  reg(L, "info", l_info);
  return 1;
}
