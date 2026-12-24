package mcagent;

import java.util.HashSet;
import java.util.List;
import java.util.Random;
import java.util.Set;
import static mcagent.RetreatPath.*;

public class RetreatPathTest {
    static final Cell START = new Cell(0,64,0);
    static final Point MOB = new Point(-8,64,0.5);

    // Independent bounded-depth reference. Distance is strictly increasing,
    // so the search cannot revisit an ancestor or require a cycle detector.
    private static int search(Cell at, Point enemy, Set<Cell> ground, int length) {
        if (!ground.contains(at)) return Integer.MAX_VALUE;
        double d = enemy.distance(at);
        if (d >= 12) return length;
        if (length == 12) return Integer.MAX_VALUE;
        int best = Integer.MAX_VALUE;
        for (int x = -1; x <= 1; x++) for (int z = -1; z <= 1; z++) {
            if (x*x + z*z != 1) continue;
            var next = new Cell(at.x()+x, at.y(), at.z()+z);
            if (enemy.distance(next) > d + 0.05)
                best = Math.min(best, search(next,enemy,ground,length+1));
        }
        return best;
    }

    public static void main(String[] args) {
        var plan = plan(START,8.5,MOB,c -> true);
        assert plan.size()==5;
        assert plan.get(plan.size()-1).equals(new Cell(4,64,0));
        for (double d : new double[]{0, 6.99999, 9.00001, Double.NaN, Double.POSITIVE_INFINITY})
            assert plan(START,d,MOB,c -> true).isEmpty();
        for (double d : new double[]{7,9})
            assert !plan(START,d,new Point(0.5-d,64,0.5),c->true).isEmpty();
        assert plan(START,8.5,MOB,c->c.z()==0 && c.x()<=3).isEmpty();
        assert plan(START,8.5,MOB,c->!START.equals(c)).isEmpty();
        var wrong = new RetreatPath(plan);
        assert !wrong.observe(plan.get(2),10.5,500);
        var turn = new RetreatPath(plan);
        assert turn.observe(plan.get(1),9.5,500);
        assert !turn.observe(START,8.5,510);
        assert !turn.observe(plan.get(1),9.5,499);
        assert !turn.observe(plan.get(1),6.9999,501);
        assert !turn.observe(plan.get(1),9.5,11000);
        for (int arrived : new int[]{2000,10999,11000}) {
            var r = new RetreatPath(plan);
            assert r.observe(START,7,0);
            for (int i=1;i<4;i++)assert r.observe(plan.get(i),8.5+i,300*i);
            assert r.observe(plan.get(plan.size()-1),12.5,arrived);
            assert r.phase().equals("checking");
            assert r.observe(plan.get(plan.size()-1),12.5,arrived+3999);
            assert !r.clear();
            assert r.observe(plan.get(plan.size()-1),12.5,arrived+4000) == (arrived<11000);
            assert r.clear() == (arrived<11000);
        }
        var hazard = new RetreatPath(plan);
        for (int i=1;i<=4;i++)assert hazard.observe(plan.get(i),8.5+i,300*i);
        assert !hazard.observe(plan.get(plan.size()-1),10.99,1900);

        var rnd = new Random(6239019);
        for(int i=0;i<6000;i++) {
            var ground = new HashSet<Cell>();
            for(int x=-6;x<=6;x++) for(int z=-6;z<=6;z++)
                if(rnd.nextInt(100)>=33)ground.add(new Cell(x,64,z));
            double a=2*Math.PI*rnd.nextDouble(), d=7.01+1.98*rnd.nextDouble();
            var source = new Point(0.5+d*Math.cos(a),64,0.5+d*Math.sin(a));
            List<Cell> path=plan(START,source.distance(START),source,ground::contains);
            int min=search(START,source,ground,0);
            if(min==Integer.MAX_VALUE) assert path.isEmpty();
            else {
                assert path.size()==min+1 && min<=12 && path.get(0).equals(START);
                assert source.distance(path.get(path.size()-1))>=12;
                assert ground.containsAll(path);
                for(int j=1;j<path.size();j++) {
                    var p=path.get(j-1);var q=path.get(j);
                    assert Math.abs(q.x()-p.x())+Math.abs(q.z()-p.z())==1 && q.y()==p.y();
                    assert source.distance(q)>source.distance(p)+0.05;
                }
            }
        }
        System.out.println("Retreat path safety boundaries and 6000 terrain comparisons passed");
    }
}
