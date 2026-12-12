// Instrument the real C ABI. Hold a latency read open while another thread disposes the stage.
#define prodsp_latency actual_latency
#define prodsp_destroy actual_destroy
#define prodsp_configure actual_configure
#include "prodsp.cpp"
#undef prodsp_latency
#undef prodsp_destroy
#undef prodsp_configure
#include <thread>

static std::atomic<int> gate{0}, destroyed{0}, configs{0};
extern "C" {
int probe_configs() { return configs.load(); }
int probe_destroyed() { return destroyed.load(); }
int probe_gate(int state) { return state < 0 ? gate.load() : gate.exchange(state); }
int prodsp_latency(const prodsp* p) {
    int latency = actual_latency(p);
    int waiting = 1;
    if (gate.compare_exchange_strong(waiting, 2))
        while (gate.load() == 2) std::this_thread::yield();
    return latency;
}
void prodsp_destroy(prodsp* p) {
    ++destroyed;
    actual_destroy(p);
}
int prodsp_configure(prodsp* p, const prodsp_config* c, char* err, int len) {
    ++configs;
    return actual_configure(p, c, err, len);
}
}
