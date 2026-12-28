package mcagent;

/** One stationary observation. A failure is final for this login. */
final class PhantomWatch {
    private static final long DEADLINE = 15_000, HOLD = 4_000, MS = 1_000_000L;
    private final long since, began;
    private long observedAt, observed, checkingAt, checking, clearedAt;
    record Sight(double squared, double height) {
        boolean trackable() {
            return Double.isFinite(squared) && squared >= 0 && squared <= 32 * 32 && Double.isFinite(height);
        }
        boolean eligibleSecond() {
            return trackable() && squared >= 12 * 12 && squared <= 17 * 17 && height >= 8;
        }
    }
    private Sight previous, previousSecond;
    private String failure;
    final boolean recheck;
    private boolean occluded;

    static boolean eligible(double squared, double height) {
        return squared >= 8 * 8 && squared <= 9 * 9 && height >= 5 && Double.isFinite(height);
    }

    PhantomWatch(long now, long nanos, double squared, double height) {
        this(now, nanos, new Sight(squared, height), null);
    }

    PhantomWatch(long now, long nanos, Sight first, Sight second) {
        this(now, nanos, first, second, false);
    }

    PhantomWatch(long now, long nanos, Sight first, Sight second, boolean recheck) {
        this.recheck = occluded = recheck;
        if (!eligible(first.squared(), first.height()) || second != null && (recheck || !second.eligibleSecond()))
            throw new IllegalArgumentException("Invalid initial phantom observation");
        since = observedAt = now;
        began = observed = nanos;
        previous = first;
        previousSecond = second;
    }

    long since() { return since; }
    boolean clear() { return clearedAt != 0; }
    String phase() { return occluded ? "occluded" : clear() ? "clear" : checkingAt == 0 ? "watching" : "checking"; }
    boolean allows(long issuedAt) { return clear() && issuedAt > clearedAt; }

    // Both clocks must cover the full quiet interval. Either can veto a late
    // release. Duplicate samples from presence requests cannot advance time.
    String observe(long now, long nanos, double squared, double height) {
        return observe(now, nanos, squared, height, null);
    }

    String observe(long now, long nanos, double squared, double height, String ready) {
        return observe(now, nanos, new Sight(squared, height), null, ready);
    }

    // Both identities share one deadline and one quiet interval. Neither an
    // early acknowledgement nor one receding target can clear the other.
    String observe(long now, long nanos, Sight first, Sight second, String ready) {
        return observe(now, nanos, first, second, ready, true);
    }

    String observe(long now, long nanos, Sight first, Sight second, String ready, boolean visible) {
        if (failure != null || clear()) return failure;
        if (now - since >= DEADLINE || nanos - began >= DEADLINE * MS)
            return failure = "watchTimeout";
        if (now < observedAt || nanos < observed || now - observedAt > 1_000 ||
            nanos - observed > 1_000 * MS) return failure = "watchStale";
        if (first == null || !first.trackable() || previousSecond != null && second == null)
            return failure = "watchMissing";
        if (second != null) {
            if (previousSecond == null) return failure = "additional";
            if (!second.trackable()) return failure = "watchMissing";
            if (second.squared() < previousSecond.squared() || second.height() < 8)
                return failure = "approaching";
        }
        if (first.squared() < previous.squared() || first.height() < 5) return failure = "approaching";
        previous = first;
        previousSecond = second;
        observedAt = now;
        observed = nanos;
        // A blind sample never earns quiet time. Both clocks start at
        // login. Once visibility returns, even one obstruction is terminal.
        if (occluded) {
            if (now - since >= 3000 || nanos - began >= 3000 * MS)
                return failure = "watchOccluded";
            if (!visible) return null;
            occluded = false;
        } else if (!visible) return failure = "watchOccluded";
        if (first.squared() >= 12 * 12 && (second == null || second.squared() >= 12 * 12)) {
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
