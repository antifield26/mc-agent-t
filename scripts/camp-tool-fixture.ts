import { MineflayerAdapter } from "../packages/engine/embodiment/mineflayer.ts";

// Isolated agent only. Hide the selected tool in client observations just
// before the first coal dig. Leave the real server inventory untouched.
const act = MineflayerAdapter.prototype.act;
let once = true;
MineflayerAdapter.prototype.act = async function (...args) {
  const [action] = args;
  if (
    once &&
    action.id === "collectBlock" &&
    action.args.block === "coal_ore"
  ) {
    once = false;
    const snapshot = this.snapshot.bind(this);
    // The slot may already have disappeared after equipItem. The harness
    // checks the verified equip action recorded before this observation.
    this.snapshot = () => {
      const world = snapshot();
      delete world.inventory.wooden_pickaxe;
      delete world.equipment.hand;
      return world;
    };
    this.events.once("disconnect", () => {
      this.snapshot = snapshot;
    });
    throw Error("fixture: selected pick missing before dig");
  }
  return act.apply(this, args);
};
