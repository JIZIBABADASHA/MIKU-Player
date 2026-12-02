// WebAssembly build (Web Audio): built with -fno-exceptions, so an exception the C++ library would throw (out of
// memory, a length error) stops the module instead; and two helpers for the page to hand buffers over.
#include <cstddef>
#include <cstdlib>
#include <new>
#include "prodsp.h"

// miku/prodsp-wasm.js writes prodsp_config by these offsets
static_assert(sizeof(prodsp_config) == 240, "prodsp-wasm.js CFG");
static_assert(offsetof(prodsp_config, comp) == 32 && offsetof(prodsp_config, comp_thr_db) == 72 && offsetof(prodsp_config, auto_preamp) == 144, "prodsp-wasm.js offsets");
static_assert(offsetof(prodsp_config, ir_samples) == 148 && offsetof(prodsp_config, ir_rate) == 160, "prodsp-wasm.js offsets");
static_assert(offsetof(prodsp_config, kernel_blob) == 168 && offsetof(prodsp_config, kernel_bytes) == 172 && offsetof(prodsp_config, kernel_id) == 176, "prodsp-wasm.js offsets");
static_assert(offsetof(prodsp_config, space) == 184 && offsetof(prodsp_config, hrtf_path) == 192 && offsetof(prodsp_config, hrtf_data) == 196 &&
              offsetof(prodsp_config, hrtf_bytes) == 200 && offsetof(prodsp_config, space_angle) == 208 && offsetof(prodsp_config, space_head) == 232, "prodsp-wasm.js offsets");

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
