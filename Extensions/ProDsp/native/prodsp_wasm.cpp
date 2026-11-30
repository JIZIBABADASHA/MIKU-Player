// WebAssembly build (Web Audio): built with -fno-exceptions, so an exception the C++ library would throw (out of
// memory, a length error) stops the module instead; and two helpers for the page to hand buffers over.
#include <cstdlib>
#include <new>
#include "prodsp.h"

extern "C" {
void *__cxa_allocate_exception(size_t) { std::abort(); }
void __cxa_throw(void *, void *, void (*)(void *)) { std::abort(); }
PRODSP_API void *prodsp_alloc(int bytes) { return std::malloc(size_t(bytes > 0 ? bytes : 1)); }
PRODSP_API void prodsp_free(void *p) { std::free(p); }
}
void *operator new(size_t n) { void *p = std::malloc(n ? n : 1); if (!p) std::abort(); return p; }
void *operator new[](size_t n) { return operator new(n); }
void operator delete(void *p) noexcept { std::free(p); }
void operator delete[](void *p) noexcept { std::free(p); }
void operator delete(void *p, size_t) noexcept { std::free(p); }
void operator delete[](void *p, size_t) noexcept { std::free(p); }
