package mcagent;

import java.time.Instant;

public final class BreadBudgetTest {
    private static void invalid(Runnable test) {
        try {
            test.run();
            throw new AssertionError("Unverified history accepted");
        } catch (IllegalArgumentException | IllegalStateException expected) {
            // Expected closed decision.
        }
    }

    public static void main(String[] args) {
        long midnight = Instant.parse("2026-01-31T16:00:00Z").toEpochMilli();
        var prior = new BreadBudget(4, 4, 12, midnight - 1);
        var next = new BreadBudget(4, 4, 12, midnight);
        assert prior.day.toString().equals("2026-01-31");
        assert next.day.toString().equals("2026-02-01");
        assert prior.available(4, 0, 64) == 0;
        assert prior.available(7, 0, 64) == 3;
        assert prior.available(8, 3, 64) == 1;
        assert prior.available(8, 1, 2) == 2;
        assert prior.available(8, 1, 0) == 0;
        prior.account(prior.day, 3, 3, 3);
        assert prior.available(9, 1, 4) == 1;
        prior.account(prior.day, 1, 4, 4);
        assert prior.available(9, 0, 4) == 0;
        next.account(prior.day, 3, 3, 3);
        next.account(prior.day, 1, 4, 4);
        assert next.today() == 0 && next.used() == 4;
        assert next.available(9, 0, 4) == 4;
        for (int limit : new int[]{12,16}) {
            var budget = new BreadBudget(4,4,limit,midnight);
            for (int i = 1; i <= 3; i++)
                budget.account(next.day.minusDays(4-i), 4, 4, 4*i);
            assert budget.today() == 0 && budget.used() == 12;
            assert budget.available(12, 0, 4) == limit-12;
        }
        invalid(() -> BreadBudget.validate(0, 4, 12));
        invalid(() -> BreadBudget.validate(4, 5, 4));
        invalid(() -> prior.account(next.day, 1, 1, 5));
        invalid(() -> next.account(prior.day.minusDays(1), 1, 1, 5));
        invalid(() -> next.account(next.day, 1, 1, 6));
        invalid(() -> next.account(next.day, 1, 2, 5));
        invalid(() -> next.account(next.day, 5, 5, 9));
        System.out.println("Bread budget: Beijing midnight, reserve, capacity, caps, replenishment and invalid records passed");
    }
}
