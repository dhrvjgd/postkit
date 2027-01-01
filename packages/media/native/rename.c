// Only move within the destination directory. Never emulate this with a check
// followed by a plain rename, which could overwrite a concurrent save.
#define _GNU_SOURCE
#include <stdio.h>

enum { FAILED = 1, EXISTS = 2, UNSUPPORTED = 3 };

#ifdef _WIN32
#include <windows.h>

int wmain(int argc, wchar_t **argv) {
    if (argc != 3) return FAILED;
    // Neither MOVEFILE_REPLACE_EXISTING nor MOVEFILE_COPY_ALLOWED.
    if (MoveFileExW(argv[1], argv[2], 0)) return 0;
    DWORD error = GetLastError();
    if (error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS) return EXISTS;
    if (error == ERROR_NOT_SUPPORTED || error == ERROR_INVALID_FUNCTION ||
        error == ERROR_CALL_NOT_IMPLEMENTED) return UNSUPPORTED;
    fprintf(stderr, "Windows error %lu\n", error);
    return FAILED;
}
#else
#include <errno.h>
#include <fcntl.h>

int main(int argc, char **argv) {
    if (argc != 3) return FAILED;
#if defined(__APPLE__)
    if (renamex_np(argv[1], argv[2], RENAME_EXCL) == 0) return 0;
#elif defined(__linux__)
    if (renameat2(AT_FDCWD, argv[1], AT_FDCWD, argv[2], RENAME_NOREPLACE) == 0) return 0;
#else
    return UNSUPPORTED;
#endif
    if (errno == EEXIST) return EXISTS;
    if (errno == ENOSYS || errno == ENOTSUP || errno == EOPNOTSUPP || errno == EINVAL)
        return UNSUPPORTED;
    perror("rename");
    return FAILED;
}
#endif
