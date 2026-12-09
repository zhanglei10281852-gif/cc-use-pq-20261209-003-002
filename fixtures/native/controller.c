#include <dlfcn.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

typedef int (*curve)(int);

struct sample {
    uint32_t magic;
    uint16_t abi;
    uint16_t size;
    uint32_t generation;
    int32_t ambient;
    int32_t inlet;
    int32_t output;
    uint32_t flags;
    uint32_t reserved;
    curve selected;
};

_Static_assert(sizeof(struct sample) == 40, "commissioning frame width");
_Static_assert(offsetof(struct sample, selected) == 32, "commissioning pointer offset");
volatile struct sample live_state = { .magic = 0x544e4556, .abi = 1, .size = 40 };

int local_reserve(int inlet) {
    return inlet / 10 + 10;
}

static void observe(unsigned generation, int ambient, int inlet, unsigned flags, curve selected) {
    live_state.generation = generation;
    live_state.ambient = ambient;
    live_state.inlet = inlet;
    live_state.output = selected(inlet);
    live_state.flags = flags;
    live_state.selected = selected;
}

static int hold(unsigned phase) {
    char line[32];
    return printf("HOLD %u\n", phase) > 0 && fflush(stdout) == 0 &&
        fgets(line, sizeof(line), stdin) && strcmp(line, "continue\n") == 0;
}

int main(int argc, char **argv) {
    if (argc != 2) return 64;
    void *quiet = dlopen("./quiet.so", RTLD_NOW | RTLD_LOCAL);
    void *fresh = dlopen("./fresh.so", RTLD_NOW | RTLD_LOCAL);
    if (!quiet || !fresh) return 65;
    curve startup = (curve)dlsym(quiet, "quiet_profile");
    curve boost = (curve)dlsym(fresh, "fresh_profile");
    if (!startup || !boost) return 66;

    observe(1, 215, 220, 1, startup);
    if (!hold(1)) return 67;
    if (strcmp(argv[1], "normal") == 0) {
        observe(2, 215, 225, 0, startup);
    } else if (strcmp(argv[1], "draft") == 0) {
        observe(2, 128, 141, 0, boost);
    } else if (strcmp(argv[1], "blocked") == 0) {
        observe(2, 128, 142, 2, local_reserve);
    } else {
        return 68;
    }
    if (!hold(2)) return 69;
    dlclose(fresh);
    dlclose(quiet);
    return 0;
}
