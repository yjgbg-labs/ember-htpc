/*
 * ember-rumble: zero-dependency Linux evdev FF_RUMBLE haptic pulse helper.
 * Usage: ember-rumble <evdev_path> <strong_0_65535> <weak_0_65535> <duration_ms> [pulses] [gap_ms]
 */
#include <fcntl.h>
#include <linux/input.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

static void sleep_ms(int ms) {
    if (ms <= 0) return;
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
}

int main(int argc, char **argv) {
    if (argc < 5) {
        fprintf(stderr, "Usage: %s <event_dev> <strong> <weak> <duration_ms> [pulses] [gap_ms]\n", argv[0]);
        return 2;
    }
    const char *dev = argv[1];
    int strong = atoi(argv[2]);
    int weak = atoi(argv[3]);
    int duration_ms = atoi(argv[4]);
    int pulses = argc >= 6 ? atoi(argv[5]) : 1;
    int gap_ms = argc >= 7 ? atoi(argv[6]) : 70;

    if (strong < 0) strong = 0;
    if (strong > 65535) strong = 65535;
    if (weak < 0) weak = 0;
    if (weak > 65535) weak = 65535;
    if (duration_ms < 10) duration_ms = 10;
    if (duration_ms > 3000) duration_ms = 3000;
    if (pulses < 1) pulses = 1;
    if (pulses > 5) pulses = 5;

    int fd = open(dev, O_RDWR | O_CLOEXEC);
    if (fd < 0) {
        return 1;
    }

    struct ff_effect effect;
    memset(&effect, 0, sizeof(effect));
    effect.type = FF_RUMBLE;
    effect.id = -1;
    effect.u.rumble.strong_magnitude = (uint16_t)strong;
    effect.u.rumble.weak_magnitude = (uint16_t)weak;
    effect.replay.length = (uint16_t)duration_ms;
    effect.replay.delay = 0;

    if (ioctl(fd, EVIOCSFF, &effect) < 0) {
        close(fd);
        return 1;
    }

    for (int i = 0; i < pulses; i++) {
        struct input_event play;
        memset(&play, 0, sizeof(play));
        play.type = EV_FF;
        play.code = (uint16_t)effect.id;
        play.value = 1;
        if (write(fd, &play, sizeof(play)) < 0) break;
        sleep_ms(duration_ms);

        struct input_event stop;
        memset(&stop, 0, sizeof(stop));
        stop.type = EV_FF;
        stop.code = (uint16_t)effect.id;
        stop.value = 0;
        ssize_t ignored = write(fd, &stop, sizeof(stop));
        (void)ignored;
        if (i + 1 < pulses) sleep_ms(gap_ms);
    }

    (void)ioctl(fd, EVIOCRMFF, effect.id);
    close(fd);
    return 0;
}
