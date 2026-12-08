// Time this process spent running: the wall clock less the stretches it was
// suspended for (the machine asleep, the process stopped). performance.now()
// counts through both, so a duration taken across one is too long by the whole
// stretch. A suspension shows as one beat of a short timer arriving late by
// about its length.

const BEAT_MS = 1000;
// A beat this late is a suspension; load delays a beat by far less.
const GAP_MS = 5000;

export function createAwakeClock({
  now = () => performance.now(),
  beatMs = BEAT_MS,
  gapMs = GAP_MS,
  every = (fn, ms) => setInterval(fn, ms),
} = {}) {
  let away = 0;
  let last = now();
  // How much of the time since the last beat the process was not running.
  const missed = (t) => {
    const over = t - last - beatMs;
    return over > gapMs ? over : 0;
  };
  const timer = every(() => {
    const t = now();
    away += missed(t);
    last = t;
  }, beatMs);
  timer?.unref?.();
  return {
    // A read that runs before the late beat does leaves the stretch out too.
    now() {
      const t = now();
      return t - away - missed(t);
    },
  };
}

let shared = null;

export function awakeNow() {
  shared ??= createAwakeClock();
  return shared.now();
}
