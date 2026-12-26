package mcagent;

/** One stationary observation. A failure is final for this login. */
final class PhantomWatch {
    private static final long DEADLINE = 15_000, HOLD = 4_000, MS = 1_000_000L;
    private final long since, began;
    private long observedAt, observed, checkingAt, checking, clearedAt;
    private double previous;
    private String failure;

    static boolean eligible(double squared, double height) {
        return squared >= 8 * 8 && squared <= 9 * 9 && height >= 5 && Double.isFinite(height);
    }

    PhantomWatch(long now, long nanos, double squared, double height) {
        if (!eligible(squared, height)) throw new IllegalArgumentException("Invalid initial phantom observation");
        since = observedAt = now;
        began = observed = nanos;
        previous = squared;
    }

    long since() { return since; }
    boolean clear() { return clearedAt != 0; }
    String phase() { return clear() ? "clear" : checkingAt == 0 ? "watching" : "checking"; }
    boolean allows(long issuedAt) { return clear() && issuedAt > clearedAt; }

    // Both clocks must cover the full quiet interval. Either can veto a late
    // release. Duplicate samples from presence requests cannot advance time.
    String observe(long now, long nanos, double squared, double height) {
        return observe(now, nanos, squared, height, null);
    }

    // Never latch a premature acknowledgement. Keep observing every tick
    // until both parties are ready on the same fresh sample.
    String observe(long now, long nanos, double squared, double height, String ready) {
        if (failure != null || clear()) return failure;
        if (now - since >= DEADLINE || nanos - began >= DEADLINE * MS)
            return failure = "watchTimeout";
        if (now < observedAt || nanos < observed || now - observedAt > 1_000 ||
            nanos - observed > 1_000 * MS || !Double.isFinite(squared) ||
            !Double.isFinite(height) || squared > 32 * 32) return failure = "watchLost";
        if (squared < previous || height < 5) return failure = "approaching";
        previous = squared;
        observedAt = now;
        observed = nanos;
        if (squared >= 12 * 12) {
            if (checkingAt == 0) {
                checkingAt = now;
                checking = nanos;
            } else if (now - checkingAt >= HOLD && nanos - checking >= HOLD * MS &&
                       ready != null && Long.toString(since).equals(ready)) {
                clearedAt = now;
            }
        }
        return null;
    }
}
