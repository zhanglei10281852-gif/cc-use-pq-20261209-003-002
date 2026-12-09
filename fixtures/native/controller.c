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

/* Commissioning flag bits shared with the bench frame decoder. */
#define FLAG_WARMUP     1u
#define FLAG_OBSTRUCTED 2u
#define FLAG_CLAIM      4u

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

static int single_run(curve quiet, curve fresh, const char *condition) {
    observe(1, 215, 220, FLAG_WARMUP, quiet);
    if (!hold(1)) return 67;
    if (strcmp(condition, "normal") == 0) {
        observe(2, 215, 225, 0, quiet);
    } else if (strcmp(condition, "draft") == 0) {
        observe(2, 128, 141, 0, fresh);
    } else if (strcmp(condition, "blocked") == 0) {
        observe(2, 128, 142, FLAG_OBSTRUCTED, local_reserve);
    } else {
        return 68;
    }
    if (!hold(2)) return 69;
    return 0;
}

/*
 * Dual-console handover drill. Both controllers run the same workload and the
 * same three checkpoints. The claim bit records whether this side considers
 * itself the effective controller at each checkpoint. The bench orchestrates
 * release order; this binary only follows the claim schedule named on its
 * command line so both sides' real strategies and outputs participate.
 *
 *   handover primary  orderly : claim, claim, release
 *   handover primary  preempt : claim, claim, claim
 *   handover primary  early   : claim, release, exit before confirmation
 *   handover standby  orderly : idle,  observing, claim (confirm)
 *   handover standby  preempt : idle,  observing, claim (confirm)
 *   handover standby  early   : idle,  observing, claim (confirm)
 *
 * The standby never claims at phase 2: it is only observing the shared
 * workload there. It becomes a claimant at the phase-3 confirmation, whose
 * ordering against the primary's release decides whether the change was
 * orderly, preemptive or left an uncontrolled interval.
 */
static int handover_run(curve quiet, curve fresh, const char *role, const char *schedule) {
    const int primary = strcmp(role, "primary") == 0;
    if (!primary && strcmp(role, "standby") != 0) return 70;
    const int orderly = strcmp(schedule, "orderly") == 0;
    const int preempt = strcmp(schedule, "preempt") == 0;
    const int early = strcmp(schedule, "early") == 0;
    if (!orderly && !preempt && !early) return 71;

    /* Same opening workload on both consoles, including the executed curve. */
    observe(1, 215, 220, FLAG_WARMUP | (primary ? FLAG_CLAIM : 0), quiet);
    if (!hold(1)) return 72;

    /* Phase 2: the incumbent still runs the fan; the standby observes and
     * executes its own boost curve without claiming control. */
    unsigned middle_claim = (primary && !early) ? FLAG_CLAIM : 0;
    curve middle_provider = primary ? quiet : fresh;
    observe(2, 215, 225, middle_claim, middle_provider);
    if (!hold(2)) return 73;

    if (primary && early) {
        /* Released the fan before the standby's confirmation checkpoint. */
        return 0;
    }

    /* Phase 3 confirmation. The standby always claims here; the primary only
     * keeps its claim in a preemption, otherwise it has released. */
    unsigned final_claim = (primary && preempt) ? FLAG_CLAIM : (primary ? 0 : FLAG_CLAIM);
    curve final_provider = (primary && preempt) ? quiet : fresh;
    observe(3, 215, 225, final_claim, final_provider);
    if (!hold(3)) return 74;
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 2 && argc != 4) return 64;
    void *quiet = dlopen("./quiet.so", RTLD_NOW | RTLD_LOCAL);
    void *fresh = dlopen("./fresh.so", RTLD_NOW | RTLD_LOCAL);
    if (!quiet || !fresh) return 65;
    curve startup = (curve)dlsym(quiet, "quiet_profile");
    curve boost = (curve)dlsym(fresh, "fresh_profile");
    if (!startup || !boost) return 66;

    int result;
    if (argc == 4) {
        if (strcmp(argv[1], "handover") != 0) result = 64;
        else result = handover_run(startup, boost, argv[2], argv[3]);
    } else {
        result = single_run(startup, boost, argv[1]);
    }
    dlclose(fresh);
    dlclose(quiet);
    return result;
}
