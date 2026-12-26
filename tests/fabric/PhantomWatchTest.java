package mcagent;

public final class PhantomWatchTest {
    private static final long LOGIN = 1_800_000_000_000L;
    private static final String READY = Long.toString(LOGIN);
    private static final long MS = 1_000_000L;
    private static PhantomWatch start() {
        return new PhantomWatch(LOGIN, 0, 64, 5);
    }

    private static void sample(PhantomWatch w, int millis, double squared) {
        assert w.observe(LOGIN + millis, millis * MS, squared, 5) == null;
    }

    public static void main(String[] args) {
        assert PhantomWatch.eligible(64, 5);
        assert PhantomWatch.eligible(81, 5);
        assert !PhantomWatch.eligible(Math.nextDown(64d), 5);
        assert !PhantomWatch.eligible(Math.nextUp(81d), 5);
        assert !PhantomWatch.eligible(72, Math.nextDown(5d));
        assert !PhantomWatch.eligible(Double.NaN, 6);
        var w = start();
        assert w.phase().equals("watching") && !w.allows(LOGIN);
        sample(w, 1_000, Math.nextDown(144d));
        assert w.phase().equals("watching");
        sample(w, 2_000, 144);
        for (int i = 0; i < 200; ++i) sample(w, 2_000, 144);
        assert w.phase().equals("checking");
        for (int i = 3; i <= 5; ++i) sample(w, i * 1_000, 144);
        assert w.observe(LOGIN + 6_000, 6_000 * MS - 1, 144, 5, READY) == null;
        assert !w.clear() && !w.allows(LOGIN + 6_000);
        sample(w, 6_000, 144);
        assert w.phase().equals("checking") && !w.allows(LOGIN + 7_000);
        for (String wrong : new String[] {Long.toString(LOGIN - 1), READY + ".1", READY + "e0", ""}) {
            assert w.observe(LOGIN + 6_000, 6_000 * MS, 144, 5, wrong) == null;
            assert !w.clear();
        }
        assert w.observe(LOGIN + 6_000, 6_000 * MS, 144, 5, READY) == null;
        assert w.clear() && w.phase().equals("clear");
        assert !w.allows(LOGIN + 5_999) && !w.allows(LOGIN + 6_000);
        assert w.allows(LOGIN + 6_001);

        // The monotonic clock alone cannot grant a permit either.
        w = start();
        for (int i = 0; i <= 3; ++i) sample(w, i * 1_000, 144);
        assert w.observe(LOGIN + 3_999, 4_000 * MS, 144, 5, READY) == null;
        assert !w.clear();
        sample(w, 4_000, 144);
        assert !w.clear();
        assert w.observe(LOGIN + 4_000, 4_000 * MS, 144, 5, READY) == null;
        assert w.clear();

        // The server finishes its four seconds first, keeps tracking and
        // rejects even a valid acknowledgement if the target closes in.
        w = start();
        for (int i = 0; i <= 6; ++i) sample(w, i * 1_000, 169);
        assert w.phase().equals("checking") && !w.allows(LOGIN + 6_001);
        assert "approaching".equals(w.observe(LOGIN + 6_001, 6_001 * MS, 168, 5, READY));
        assert !w.clear();

        for (int i = 0; i < 2; ++i) {
            w = start();
            for (int s = 1; s <= 14; ++s) sample(w, s * 1_000, s < 11 ? 64 : 144);
            assert !w.clear();
            assert "watchTimeout".equals(w.observe(LOGIN + 15_000 - i, (14_999 + i) * MS, 144, 5, READY));
            assert !w.allows(LOGIN + 15_001);
        }
        w = start();
        for (int s = 1; s <= 10; ++s) sample(w, s * 1_000, 64);
        for (int s = 11; s <= 15; ++s) sample(w, s * 1_000 - 1, 144);
        assert !w.clear();
        assert w.observe(LOGIN + 14_999, 14_999 * MS, 144, 5, READY) == null;
        assert w.clear();

        w = start();
        sample(w, 400, 100);
        assert "approaching".equals(w.observe(LOGIN + 500, 500 * MS, Math.nextDown(100d), 5));
        assert "approaching".equals(w.observe(LOGIN + 600, 600 * MS, 144, 5));
        assert !w.allows(LOGIN + 10_000);
        assert "approaching".equals(start().observe(LOGIN, 0, 120, 4.99));
        assert "watchLost".equals(start().observe(LOGIN, 0, Double.NaN, 6));
        assert "watchLost".equals(start().observe(LOGIN, 0, 1025, 6));
        assert "watchLost".equals(start().observe(LOGIN + 1001, 1000 * MS, 90, 6));
        assert "watchLost".equals(start().observe(LOGIN + 1000, 1000 * MS + 1, 90, 6));
        assert "watchLost".equals(start().observe(LOGIN - 1, 0, 90, 6));
        assert "watchLost".equals(start().observe(LOGIN, -1, 90, 6));
        System.out.println("Phantom distance, approach, loss, dual clocks and stale permits passed");
    }
}
