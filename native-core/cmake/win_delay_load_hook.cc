// Windows delay-load hook for Luker's Node-API (.node) addon.
//
// Linking against `node_api.lib` with `/DELAYLOAD:node.exe` allows a single
// prebuilt `.node` binary to resolve standard N-API symbols from whichever
// host executable loads it (`node.exe`, Electron `Luker.exe`, `bun.exe`, etc.).
#ifdef _MSC_VER

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <delayimp.h>

#include <cstring>

static FARPROC WINAPI luker_win_delay_load_hook(unsigned int event, DelayLoadInfo* info) {
    if (event != dliNotePreLoadLibrary || info == nullptr || info->szDll == nullptr) {
        return nullptr;
    }
    if (_stricmp(info->szDll, "node.exe") != 0) {
        return nullptr;
    }
    // Resolve N-API symbols from libnode.dll if embedded as a DLL, otherwise
    // from the active host executable (node.exe, Luker.exe, bun.exe, etc.).
    HMODULE host = GetModuleHandleW(L"libnode.dll");
    if (host == nullptr) {
        host = GetModuleHandleW(nullptr);
    }
    return reinterpret_cast<FARPROC>(host);
}

decltype(__pfnDliNotifyHook2) __pfnDliNotifyHook2 = luker_win_delay_load_hook;

#endif
